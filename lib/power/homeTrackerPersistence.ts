/**
 * One home's power-tracker state and its persistence — the Main home and every
 * meter area alike. The durable copy lives in the userdata store
 * (`trackerStore.ts`), one row per bucket; a persist hands the store the
 * whole state and the store writes the rows that changed since what it holds.
 *
 * The store either answers or throws. A failed persist is logged and the
 * next one is tried. The one read that must not be lost to a transient is
 * the boot hydration: a store that could not be read then is read again
 * before the first persist, and until that read succeeds nothing is written
 * — a blank tracker diffed against the rows on disk would delete the history
 * the failed read never adopted. What the process holds always stands — an
 * empty store at boot is never a reset, and the next persist writes it.
 *
 * Boot hydration has two shapes. A meter area is hydrated by the runtime
 * registry before construction (`trackerMeterIdentity.ts`, which prepares the
 * stored tracker for the area's meter). The Main home hydrates itself through
 * `hydrate` at its boot step: a stored tracker is adopted, an unwritten one
 * leaves the in-memory state standing.
 */
import type { Logger as PinoLogger } from '../logging/logger';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { TimerRegistry } from '../utils/timerRegistry';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import { withoutEntries } from '../utils/settingsHolder';
import type {
  PowerSampleReading,
  PowerTrackerMeterIdentity,
  PowerTrackerState,
} from './trackerTypes';
import {
  prunePowerTrackerHistoryForApp,
  type PowerTrackerPersistReason,
} from './sampleIngest';
import { getHourBucketKey } from '../utils/hourBuckets';
import { normalizeError } from '../utils/errorUtils';
import { traceRuntimeWork } from '../utils/runtimeTrace';
import { addPerfDuration, incPerfCounter } from '../utils/perfCounters';
import type { HomeId } from '../utils/settingsKeys';
import { VOLATILE_WRITE_THROTTLE_MS } from '../utils/timingConstants';
import type { TrackerStore } from './trackerStore';
import { hasPowerMeasurement } from './lastTotalPower';
import { BackdatedRun, isBehindRestored } from './backdatedRun';
import { CLOCK_STEP_MIN_MS, readWallOffsetMs, withClockStep, type SampleAdmission } from './clockStep';
import { withHeldReadingAfterRestart } from './heldReading';
import { HOURLY_RETENTION_DAYS } from './tracker';
import { getDateKeyInTimeZone, getDateKeyStartMs } from '../../packages/shared-domain/src/utils/dateUtils';

// The hourly prune counts from boot, as the half-hourly Flow scan does
// (`startPostStartupBackgroundTasks`, three minutes past each half hour). Starting at
// seven minutes keeps it four minutes after a scan and off the five-minute timers.
const TRACKER_PRUNE_INITIAL_DELAY_MS = 7 * 60 * 1000;
const TRACKER_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * `current` with `stored`'s history under it: the run's scalars and entries
 * win, and every keyed family keeps the stored entries the run has not
 * touched.
 */
/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export const withHistoryUnder = (current: PowerTrackerState, stored: PowerTrackerState): PowerTrackerState => {
  const merged: PowerTrackerState & Record<string, unknown> = { ...stored, ...current };
  for (const [key, storedValue] of Object.entries(stored)) {
    const currentValue: unknown = current[key as keyof PowerTrackerState];
    if (!isUnknownRecord(storedValue) || !isUnknownRecord(currentValue)) continue;
    merged[key] = key === 'deviceBuckets'
      ? mergeDeviceBuckets(storedValue as DeviceBuckets, currentValue as DeviceBuckets)
      : Object.assign({}, storedValue, currentValue);
  }
  return merged;
};
/* eslint-enable functional/immutable-data */

const mergeLateCapacityQuarter = (
  current: PowerTrackerState['capacityQuarter'],
  stored: PowerTrackerState['capacityQuarter'],
): PowerTrackerState['capacityQuarter'] => {
  if (current === undefined) return stored;
  if (stored === undefined) return current;
  // Different quarters: the later one is the active quarter.
  if (current.startMs !== stored.startMs) return current.startMs > stored.startMs ? current : stored;
  return {
    startMs: current.startMs,
    energyKWh: stored.energyKWh + current.energyKWh,
    trackedMs: stored.trackedMs + current.trackedMs,
    ...(stored.spansSilentGap || current.spansSilentGap ? { spansSilentGap: true } : {}),
  };
};

const mergeLateCapacityPeak = (
  current: PowerTrackerState['capacityMonthlyPeak'],
  stored: PowerTrackerState['capacityMonthlyPeak'],
): PowerTrackerState['capacityMonthlyPeak'] => {
  if (current === undefined) return stored;
  if (stored === undefined) return current;
  // Different months: only the later month's peak is still current.
  if (current.monthKey !== stored.monthKey) return current.monthKey > stored.monthKey ? current : stored;
  return { monthKey: current.monthKey, peakKw: Math.max(stored.peakKw, current.peakKw) };
};

const withLateHydratedEvidence = (
  current: PowerTrackerState,
  stored: PowerTrackerState,
): PowerTrackerState => {
  const {
    capacityQuarter: _unmergedQuarter,
    capacityMonthlyPeak: _unmergedPeak,
    importCounter: _unmergedCounter,
    ...history
  } = withHistoryUnder(current, stored);
  const capacityQuarter = mergeLateCapacityQuarter(current.capacityQuarter, stored.capacityQuarter);
  const capacityMonthlyPeak = mergeLateCapacityPeak(current.capacityMonthlyPeak, stored.capacityMonthlyPeak);
  return {
    ...history,
    ...(capacityQuarter === undefined ? {} : { capacityQuarter }),
    ...(capacityMonthlyPeak === undefined ? {} : { capacityMonthlyPeak }),
    // The stored counter counts bookings up to the stored latch, not this run's.
    ...(current.importCounter === undefined ? {} : { importCounter: current.importCounter }),
  };
};

const listProfiledDeviceIds = (state: PowerTrackerState): string[] => [
  ...Object.keys(state.objectiveProfiles ?? {}),
  ...Object.entries(state.carObjectiveProfiles ?? {})
    .flatMap(([carId, chargers]) => [carId, ...Object.keys(chargers)]),
];

/** `state` without what was learned about `ids`, as a device, a car or a car's charger; itself when nothing was. */
const withoutDeviceProfiles = (state: PowerTrackerState, ids: ReadonlySet<string>): PowerTrackerState => {
  const held = (id: string): boolean => ids.has(id);
  if (!listProfiledDeviceIds(state).some(held)) return state;
  const cars = Object.entries(state.carObjectiveProfiles ?? {})
    .filter(([carId]) => !held(carId))
    .map(([carId, chargers]) => [carId, { ...withoutEntries(chargers, held) }] as const)
    .filter(([, chargers]) => Object.keys(chargers).length > 0);
  return {
    ...state,
    objectiveProfiles: { ...withoutEntries(state.objectiveProfiles ?? {}, held) },
    carObjectiveProfiles: Object.fromEntries(cars),
  };
};

type DeviceBuckets = Record<string, Record<string, number>>;

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
const mergeDeviceBuckets = (stored: DeviceBuckets, current: DeviceBuckets): DeviceBuckets => {
  const merged: DeviceBuckets = { ...stored };
  for (const [deviceId, hours] of Object.entries(current)) {
    merged[deviceId] = Object.assign({}, stored[deviceId], hours);
  }
  return merged;
};
/* eslint-enable functional/immutable-data */

const crossesHourBoundary = (
  previous: PowerTrackerState,
  next: PowerTrackerState,
): boolean => {
  const previousTs = previous.lastTimestamp;
  const nextTs = next.lastTimestamp;
  if (
    typeof previousTs !== 'number' || typeof nextTs !== 'number'
    || !Number.isFinite(previousTs) || !Number.isFinite(nextTs)
  ) return false;
  return getHourBucketKey(previousTs) !== getHourBucketKey(nextTs);
};

/**
 * Which meter a tracker's samples belong to. A meter area's tracker is BOUND
 * to its configured meter: the identity is stamped on every persisted state,
 * and the registry prepares a stored tracker for the area's meter before the
 * bundle is built. The Main home's tracker is UNBOUND: its meter is governed
 * at runtime by the Main-meter authority and the sampled-meter identity, and
 * its persisted state carries no identity.
 */
export type TrackerMeterBinding =
  | { kind: 'bound'; identity: PowerTrackerMeterIdentity }
  | { kind: 'unbound' };

export type HomeTrackerPersistence = {
  getState: () => PowerTrackerState;
  hasRestoredMeterReading: () => boolean;
  readMeterSetup: () => 'unknown' | 'never' | 'received';
  getHistoryForRecovery: () => PowerTrackerState;
  getHistoryRevision: () => number;
  /**
   * Whether the history held is the stored one. A meter area's tracker is
   * hydrated before construction, so it always is. The Main tracker is once its
   * boot read has answered, or a failed one was settled by a later read or by
   * the owner replacing the history: `false` until then.
   */
  isHistoryRead: () => boolean;
  appendMissingHours: (
    hours: Readonly<Record<string, number>>, expectedRevision: number, nowMs: number,
  ) => HourHistoryAppendResult;
  /**
   * Take `next` as the current state without starting a persist: a pending
   * debounced persist, the prune, and the next save all read the state at
   * the moment they write. The daily-budget cap recorder rewrites the tracker
   * this way after every sample it has just been saved for.
   */
  adopt: (next: PowerTrackerState) => void;
  /** Persist device learning independently of household meter evidence. */
  saveDeviceProfiles: (next: Pick<PowerTrackerState, 'objectiveProfiles' | 'carObjectiveProfiles'>) => void;
  /** What this home has learned about each device's and car's charging, as clearable per-device data. */
  readonly deviceProfiles: DeviceDataHolder;
  /** Adopt a sample accepted by this run's meter pipeline. */
  adoptAdmittedSample: (next: PowerTrackerState, reading: PowerSampleReading) => void;
  /** Pipeline save path: `adopt` + `commit` against the state before it. */
  save: (next: PowerTrackerState, reading: PowerSampleReading) => void;
  /**
   * Decide the persist for the transition from `previous` to the current
   * state: a crossed hour boundary persists at once, anything else joins the
   * debounce. Lets a caller adopt a sample, let the cap recorder rewrite the
   * tracker, and still commit the whole transition in one write.
   */
  commit: (previous: PowerTrackerState) => void;
  /**
   * Owner-driven replacement (the settings UI's reset): adopt + persist now,
   * dropping the home's rows and writing `next` whole. `false` only when the
   * write itself fails, which the caller must surface, never swallow.
   */
  replace: (next: PowerTrackerState) => boolean;
  /** Boot hydration of the Main home: adopt the stored tracker, if any. */
  hydrate: () => void;
  /**
   * Meter swap: drop the held sample and unfinished quarter so the next meter
   * re-primes them. A failed live-runtime write schedules its own retry; false
   * lets torn-down bundle owners retain their stronger external retry fence.
   */
  resetFreshness: () => boolean;
  /** Aggregate and prune history, then persist. */
  prune: () => void;
  startPruning: () => void;
  /** Flush a pending debounced persist, then stop the tracker timers. */
  stopAndFlush: () => void;
};

/**
 * The Main home's tracker as the app context hands it on: its state, the
 * cap recorder's rewrite, the meter-swap re-prime and the boot hydration. The
 * sample pipeline's save and the teardown flush stay with the composition root.
 */
export type MainPowerTracker = Pick<HomeTrackerPersistence, 'getState' | 'adopt' | 'resetFreshness' | 'hydrate'>;

export type HourHistoryAppendResult =
  | { state: 'saved'; addedHours: number; firstHour?: string; lastHour?: string }
  | { state: 'stale' | 'failed' };

/**
 * The collaborators this controller needs, flat.
 *
 * It used to take the whole `AppContext`, which is why it could only live in
 * the wiring layer: `no-domain-to-app-layer` forbids a domain module from
 * naming that type. The bag was never the concept — each field below is a
 * separate seam.
 */
export type HomeTrackerPersistenceDeps = {
  /** The tracker store, opened at the app's first boot step; a controller is built before that. */
  getStore: () => TrackerStore;
  timers: TimerRegistry;
  /** Structured logger; absent before structured logging is wired. */
  getLogger: () => PinoLogger;
  reportError: (message: string, error: Error) => void;
  getTimeZone: () => string;
  nowMs: () => number;
  /** Teardown fence: a late pipeline continuation must not re-arm persistence. */
  isTornDown: () => boolean;
  /**
   * A persist landed in the store. The settings UI used to learn this from
   * the `settings.set` echo of the tracker key; the store is silent, so the
   * wiring turns this into the realtime push the UI refreshes on.
   */
  onPersisted: () => void;
  /**
   * Every state this home's tracker adopts or hydrates, handed over so the
   * feed's persisted export latch (`SignedExportLatch.observe`) arms where the
   * evidence appears — before a reset or a prune can take it away. Main binds
   * the latch; a meter area binds nothing, because its meter is not the
   * whole-home feed the surplus pool is measured on.
   */
  observeExportEvidence: (state: PowerTrackerState) => void;
};

type HomeTrackerPersistenceParams = {
  deps: HomeTrackerPersistenceDeps;
  homeId: HomeId;
  initialState: PowerTrackerState;
  meterBinding: TrackerMeterBinding;
  timerKey: (suffix: string) => string;
};

class HomeTrackerPersistenceController implements HomeTrackerPersistence {
  private state: PowerTrackerState;
  /** A boot read the store failed to answer; persistence stays closed until it does. */
  private hydrationOwed = false;
  private restoredSampleAtMs: number | undefined;
  /** The latched sample's admission in this run; `undefined` while the latch is a restored one, or empty. */
  private admission: SampleAdmission | undefined;
  /** Set while this run's clock is behind the history it restored; the store is left alone until it ends. */
  private backdatedRun: BackdatedRun | undefined;
  private hydrationAttempted = false;
  private historyRevision = 0;

  constructor(private readonly params: HomeTrackerPersistenceParams) {
    this.state = this.stamp(params.initialState);
  }

  getState = (): PowerTrackerState => {
    this.followClockStep();
    return this.state;
  };
  // The latched reading survives a silent meter and a restart. Missing evidence
  // only means "never" once the stored tracker has actually been read.
  readMeterSetup = (): 'unknown' | 'never' | 'received' => {
    if (hasPowerMeasurement(this.state)) return 'received';
    return !this.hydrationAttempted || this.hydrationOwed ? 'unknown' : 'never';
  };
  // State adoption can replace the tracker without admitting a sample.
  hasRestoredMeterReading = (): boolean => hasPowerMeasurement(this.state)
    && this.state.lastTimestamp === this.restoredSampleAtMs;
  getHistoryForRecovery = (): PowerTrackerState => {
    if (!this.hydrationAttempted) throw new Error('Usage history is still starting. Try recovery again shortly.');
    this.settleOwedHydration();
    return this.state;
  };
  getHistoryRevision = (): number => this.historyRevision;
  isHistoryRead = (): boolean => (
    this.params.meterBinding.kind === 'bound' || this.hydrationAttempted
  ) && !this.hydrationOwed;

  appendMissingHours = (
    hours: Readonly<Record<string, number>>, expectedRevision: number, nowMs: number,
  ): HourHistoryAppendResult => {
    const { deps, homeId } = this.params;
    if (deps.isTornDown() || expectedRevision !== this.historyRevision) return { state: 'stale' };
    this.followClockStep();
    if (!this.hydrationAttempted || this.backdatedRun !== undefined) return { state: 'failed' };
    try {
      this.settleOwedHydration();
      const lastTimestamp = this.state.lastTimestamp;
      if (lastTimestamp === undefined) return { state: 'stale' };
      const dayStart = getDateKeyStartMs(getDateKeyInTimeZone(new Date(nowMs), deps.getTimeZone()), deps.getTimeZone());
      const before = Math.min(dayStart, Math.floor(lastTimestamp / 3_600_000) * 3_600_000);
      const cutoff = nowMs - HOURLY_RETENTION_DAYS * 24 * 3_600_000;
      const additions = Object.entries(hours).filter(([key]) => {
        const hour = Date.parse(key);
        return hour >= cutoff && hour < before && !Object.hasOwn(this.state.buckets ?? {}, key);
      });
      if (additions.length === 0) return { state: 'saved', addedHours: 0 };
      const next = { ...this.state, buckets: { ...this.state.buckets, ...Object.fromEntries(additions) } };
      // Commit before publishing: a failed transaction must not expose recovered
      // hours in memory for a later ordinary sample to persist accidentally.
      deps.getStore().save(homeId, next);
      this.state = next;
      const keys = additions.map(([key]) => key).sort();
      try { deps.onPersisted(); } catch (error) {
        deps.getLogger().error({
          event: 'home_power_history_recovery_notification_failed', homeId, err: normalizeError(error),
        });
      }
      return {
        state: 'saved', addedHours: keys.length, firstHour: keys[0], lastHour: keys[keys.length - 1],
      };
    } catch (error) {
      deps.getLogger().error({
        event: 'home_power_history_recovery_persist_failed', homeId, err: normalizeError(error),
      });
      return { state: 'failed' };
    }
  };

  adopt = (next: PowerTrackerState): void => {
    this.state = this.stamp(next);
    this.params.deps.observeExportEvidence(this.state);
  };

  saveDeviceProfiles = (profiles: Pick<PowerTrackerState, 'objectiveProfiles' | 'carObjectiveProfiles'>): void => {
    if (this.params.deps.isTornDown()) return;
    const previous = this.state;
    this.state = { ...previous, objectiveProfiles: profiles.objectiveProfiles,
      carObjectiveProfiles: profiles.carObjectiveProfiles };
    this.commit(previous);
  };

  readonly deviceProfiles: DeviceDataHolder = {
    name: 'objective_profiles',
    deviceIds: () => (this.isHistoryRead() ? listProfiledDeviceIds(this.state) : null),
    clear: (ids) => this.forgetDeviceProfiles(ids),
  };

  private forgetDeviceProfiles(ids: ReadonlySet<string>): boolean {
    // While the clock is behind the stored history nothing is written, so the rows would stay.
    if (this.params.deps.isTornDown() || !this.isHistoryRead() || this.backdatedRun !== undefined) return false;
    const next = withoutDeviceProfiles(this.state, ids);
    if (next === this.state) return true;
    const previous = this.state;
    this.state = next;
    if (this.persist('write')) return true;
    this.state = previous;
    return false;
  }

  adoptAdmittedSample = (next: PowerTrackerState, reading: PowerSampleReading): void => {
    this.restoredSampleAtMs = undefined;
    const stampMs = next.lastTimestamp;
    if (stampMs !== undefined && this.admission === undefined && isBehindRestored(this.state, stampMs)) {
      this.backdatedRun = new BackdatedRun(this.state);
      this.params.deps.getLogger().warn({
        event: 'power_history_held_for_clock', homeId: this.params.homeId,
        sampleAtMs: stampMs, restoredSampleAtMs: this.state.lastTimestamp,
      });
    }
    // The same sample is handed over again when its accrual is refined; its
    // admission stays the first one.
    if (stampMs !== this.admission?.stampMs) {
      this.admission = stampMs === undefined
        ? undefined : { stampMs, wallOffsetMs: readWallOffsetMs(this.params.deps.nowMs()) };
    }
    if (this.admission !== undefined) {
      this.backdatedRun?.take(this.admission.stampMs, this.admission.wallOffsetMs, reading);
    }
    this.adopt(next);
  };

  save = (next: PowerTrackerState, reading: PowerSampleReading): void => {
    if (this.params.deps.isTornDown()) return;
    const previous = this.state;
    this.adoptAdmittedSample(next, reading);
    this.commit(previous);
  };

  commit = (previous: PowerTrackerState): void => {
    if (this.params.deps.isTornDown()) return;
    if (crossesHourBoundary(previous, this.state)) {
      incPerfCounter('power_tracker_store.forced_hour_rollover_total');
      this.persist('hour_rollover');
      return;
    }
    if (!this.params.deps.timers.has(this.params.timerKey('powerTrackerSave'))) {
      incPerfCounter('power_tracker_store.scheduled_total');
      this.params.deps.timers.registerTimeout(
        this.params.timerKey('powerTrackerSave'),
        setTimeout(() => this.persist('scheduled'), VOLATILE_WRITE_THROTTLE_MS),
      );
      return;
    }
    incPerfCounter('power_tracker_store.skipped_pending_total');
  };

  replace = (next: PowerTrackerState): boolean => {
    if (this.params.deps.isTornDown()) return false;
    this.historyRevision += 1;
    this.params.deps.timers.clear(this.params.timerKey('powerTrackerSave'));
    this.backdatedRun = undefined;
    this.state = this.stamp(next);
    // The owner is discarding whatever was there: the rows are cleared and
    // the replacement written whole, in one transaction, so a failure leaves
    // the old rows in place.
    return this.writeStore('ui_replace', true);
  };

  hydrate = (): void => {
    this.hydrationAttempted = true;
    const { deps, homeId } = this.params;
    let stored: PowerTrackerState | null;
    try {
      stored = deps.getStore().load(homeId);
    } catch (error) {
      // The in-memory state stands; the read is owed again before the first
      // persist, and nothing is written until it succeeds.
      this.hydrationOwed = true;
      deps.getLogger().error({
        event: 'home_power_tracker_hydrate_failed',
        homeId,
        err: normalizeError(error),
      });
      return;
    }
    if (stored !== null) {
      this.state = this.stamp(withHeldReadingAfterRestart(stored));
      this.restoredSampleAtMs = this.state.lastTimestamp;
    }
    deps.observeExportEvidence(this.state);
  };

  resetFreshness = (): boolean => {
    this.historyRevision += 1;
    this.restoredSampleAtMs = undefined;
    // A swap before the clock is corrected gives up what this run booked: its
    // samples are the old meter's, at times that are not known.
    const history = this.backdatedRun === undefined ? this.state : this.withCurrentProfiles(this.backdatedRun.history);
    this.backdatedRun = undefined;
    this.state = {
      ...history,
      lastTimestamp: undefined,
      lastPowerW: undefined,
      heldReading: undefined,
      capacityQuarter: undefined,
    };
    const persisted = this.persist('write');
    if (!persisted) this.scheduleFreshnessResetRetry();
    return persisted;
  };

  private scheduleFreshnessResetRetry(): void {
    const { deps } = this.params;
    if (deps.isTornDown() || deps.timers.has(this.params.timerKey('powerTrackerSave'))) return;
    deps.timers.registerTimeout(
      this.params.timerKey('powerTrackerSave'),
      setTimeout(() => {
        if (!this.persist('write')) this.scheduleFreshnessResetRetry();
      }, VOLATILE_WRITE_THROTTLE_MS),
    );
  }

  prune = (): void => {
    const { deps } = this.params;
    this.state = prunePowerTrackerHistoryForApp(
      this.state, deps.getTimeZone(), (message, error) => deps.reportError(message, error),
    );
    this.persist('prune');
  };

  startPruning = (): void => {
    const { deps, timerKey } = this.params;
    deps.timers.clear(timerKey('trackerPruneInterval'));
    deps.timers.registerTimeout(timerKey('trackerPruneInitial'), setTimeout(() => {
      deps.timers.clear(timerKey('trackerPruneInitial'));
      if (deps.isTornDown()) return;
      deps.timers.registerInterval(
        timerKey('trackerPruneInterval'),
        setInterval(() => traceRuntimeWork('power_tracker_prune', () => this.prune()), TRACKER_PRUNE_INTERVAL_MS),
      );
      this.prune();
    }, TRACKER_PRUNE_INITIAL_DELAY_MS));
  };

  stopAndFlush = (): void => {
    const { deps, timerKey } = this.params;
    if (deps.timers.has(timerKey('powerTrackerSave'))) this.persist('uninit');
    for (const suffix of ['powerTrackerSave', 'trackerPruneInitial', 'trackerPruneInterval']) {
      deps.timers.clear(timerKey(suffix));
    }
  };

  /**
   * Keep the latched sample's age true across a correction of the system clock
   * (`clockStep.ts`). Run before every read and persist of the latch. A restored sample
   * has no admission in this run and is aged by the system clock alone: how
   * long PELS was down is part of the outage.
   */
  private followClockStep(): void {
    const { admission } = this;
    if (admission === undefined || this.state.lastTimestamp !== admission.stampMs) return;
    const nowMs = this.params.deps.nowMs();
    const wallOffsetMs = readWallOffsetMs(nowMs);
    if (this.backdatedRun !== undefined && !this.backdatedRun.isBehind(nowMs)) {
      this.rebookBackdatedRun(this.backdatedRun, wallOffsetMs);
      return;
    }
    if (this.backdatedRun?.isExpired()) this.backdatedRun = undefined;
    const stepMs = Math.round(wallOffsetMs - admission.wallOffsetMs);
    if (Math.abs(stepMs) < CLOCK_STEP_MIN_MS) return;
    this.state = withClockStep(this.state, admission.stampMs, stepMs);
    this.admission = { stampMs: admission.stampMs + stepMs, wallOffsetMs };
    this.params.deps.getLogger().info({
      event: 'power_sample_clock_step_followed', homeId: this.params.homeId, stepMs,
    });
  }

  /** The clock is past the restored history: book the run's samples onto it at their true times. */
  private rebookBackdatedRun(run: BackdatedRun, wallOffsetMs: number): void {
    this.backdatedRun = undefined;
    this.historyRevision += 1;
    this.state = this.withCurrentProfiles(run.rebook(wallOffsetMs));
    const stampMs = this.state.lastTimestamp;
    this.admission = stampMs === undefined ? undefined : { stampMs, wallOffsetMs };
    this.params.deps.getLogger().info({
      event: 'power_history_rebooked_after_clock_step', homeId: this.params.homeId, lastSampleAtMs: stampMs,
    });
  }

  /** `history` with the device learning of this run, which no booking carries. */
  private withCurrentProfiles(history: PowerTrackerState): PowerTrackerState {
    const { objectiveProfiles, carObjectiveProfiles } = this.state;
    return { ...history, objectiveProfiles, carObjectiveProfiles };
  }

  /** The state as this home persists it: a bound tracker carries its meter identity. */
  private stamp(state: PowerTrackerState): PowerTrackerState {
    const { meterBinding } = this.params;
    return meterBinding.kind === 'bound' ? { ...state, meterIdentity: meterBinding.identity } : state;
  }

  private persist(reason: PowerTrackerPersistReason): boolean {
    this.params.deps.timers.clear(this.params.timerKey('powerTrackerSave'));
    return traceRuntimeWork(`power_tracker_persist(${reason})`, () => this.writeStore(reason, false));
  }

  /**
   * The boot read, owed again: adopt the stored history under what this run
   * has accrued since, so the persist that follows carries both. A throw
   * keeps the read owed and the write unmade.
   */
  private settleOwedHydration(): boolean {
    const { deps, homeId } = this.params;
    if (!this.hydrationOwed) return true;
    const stored = deps.getStore().load(homeId);
    this.hydrationOwed = false;
    if (stored !== null) {
      const hadMeasurement = hasPowerMeasurement(this.state);
      this.state = this.stamp(withLateHydratedEvidence(this.state, withHeldReadingAfterRestart(stored)));
      if (!hadMeasurement) this.restoredSampleAtMs = this.state.lastTimestamp;
    }
    deps.observeExportEvidence(this.state);
    deps.getLogger().info({ event: 'home_power_tracker_hydrated_late', homeId, stored: stored !== null });
    return true;
  }

  /**
   * Write the current state to the store: the rows that changed since what
   * the store holds, or — `whole` — every row after clearing the home's. The
   * owner's `replace` discards the stored history by intent and owes no read.
   */
  private writeStore(reason: PowerTrackerPersistReason, whole: boolean): boolean {
    const { deps, homeId } = this.params;
    try {
      const writeStart = Date.now();
      const store = deps.getStore();
      this.followClockStep();
      if (!whole && this.backdatedRun !== undefined) return true;
      if (whole) this.hydrationOwed = false;
      else this.settleOwedHydration();
      if (whole) store.replace(homeId, this.state);
      else store.save(homeId, this.state);
      addPerfDuration('power_tracker_store_write_ms', Date.now() - writeStart);
      incPerfCounter('power_tracker_store.save_total');
      incPerfCounter(`power_tracker_store.save_reason.${reason}_total`);
      deps.onPersisted();
      return true;
    } catch (error) {
      deps.getLogger().error({
        event: 'home_power_tracker_persist_failed',
        homeId,
        reason,
        err: normalizeError(error),
      });
      return false;
    }
  }
}

export const createHomeTrackerPersistence = (
  params: HomeTrackerPersistenceParams,
): HomeTrackerPersistence => new HomeTrackerPersistenceController(params);
