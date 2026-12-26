import type { Logger as PinoLogger } from '../../lib/logging/logger';
import {
  createHomeTrackerPersistence, type HomeTrackerPersistence, type TrackerMeterBinding,
} from '../../lib/power/homeTrackerPersistence';
import { MeterSilenceMonitor } from '../../lib/power/meterSilence';
import { resolvePowerCycleReading } from '../../lib/power/powerCycleReading';
import { POWER_SAMPLE_STALE_SHED_TIMEOUT_MS } from '../../lib/power/sampleFreshness';
import { createTrackerStore, type TrackerStore } from '../../lib/power/trackerStore';
import { bookPowerSample } from '../../lib/power/tracker';
import { BACKDATED_RUN_MAX_MS, BACKDATED_RUN_MAX_SAMPLES } from '../../lib/power/backdatedRun';
import type { PowerSampleReading, PowerTrackerState } from '../../lib/power/trackerTypes';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import { meterSilenceLimitReads } from '../helpers/meterSilenceLimitReads';
import { partialDouble } from '../helpers/partialDouble';

const UNBOUND: TrackerMeterBinding = { kind: 'unbound' };
const BOUND: TrackerMeterBinding = { kind: 'bound', identity: { powerSource: 'homey_energy', meterDeviceId: 'meter-a' } };

/** The reading behind a state these specs write by hand; only its watts matter to them. */
const readingOf = (state: PowerTrackerState): PowerSampleReading => ({
  currentPowerW: state.lastPowerW ?? 0,
  generationSegments: [],
  managedDraw: { totalW: 0, loadKey: 0 },
  timeZone: 'Europe/Oslo',
});

const build = (
  meterBinding: TrackerMeterBinding,
  initialState: PowerTrackerState = {},
  store?: TrackerStore,
) => {
  const timers = new TimerRegistry();
  const events: Array<Record<string, unknown>> = [];
  const logger = partialDouble<PinoLogger>({
    error: (fields: unknown) => { events.push(fields as Record<string, unknown>); },
    info: (fields: unknown) => { events.push(fields as Record<string, unknown>); },
    warn: () => {},
    debug: () => {},
  });
  const onPersisted = vi.fn();
  const observeExportEvidence = vi.fn<(state: PowerTrackerState) => void>();
  const trackerStore = store ?? createTrackerStore(openUserdataDatabase(IN_MEMORY_DATABASE));
  const persistence = createHomeTrackerPersistence({
    deps: {
      getStore: () => trackerStore,
      nowMs: () => Date.now(),
      timers,
      getLogger: () => logger,
      reportError: () => {},
      getTimeZone: () => 'Europe/Oslo',
      isTornDown: () => false,
      onPersisted,
      observeExportEvidence,
    },
    homeId: 'main',
    initialState,
    meterBinding,
    timerKey: (suffix) => suffix,
  });
  const tracker = {
    ...persistence,
    save: (next: PowerTrackerState, reading = readingOf(next)): void => persistence.save(next, reading),
    adoptAdmittedSample: (next: PowerTrackerState): void => persistence.adoptAdmittedSample(next, readingOf(next)),
  };
  const has = (event: string): boolean => events.some((e) => e.event === event);
  const stored = (): PowerTrackerState | null => trackerStore.load('main');
  return {
    timers, tracker, store: trackerStore, stored, has, onPersisted, observeExportEvidence,
  };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('HomeTrackerPersistence recent meter evidence', () => {
  it('judges the tracker evidence with the current injected clock', () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-11-18T16:30:00Z');
    vi.setSystemTime(now);
    const { tracker } = build(UNBOUND);
    expect(tracker.hasRecentMeterEvidence()).toBe(false);
    tracker.adopt({ lastTimestamp: now, lastPowerW: 1000 });
    expect(tracker.hasRecentMeterEvidence()).toBe(true);
    vi.setSystemTime(now + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS);
    expect(tracker.hasRecentMeterEvidence()).toBe(false);
  });
});

describe('HomeTrackerPersistence across a system clock correction', () => {
  // A Homey that starts on a clock 26 days behind and has it corrected later.
  const BOOT = Date.parse('2026-11-19T08:34:25Z');
  const CORRECTED = Date.parse('2026-12-15T03:37:41Z');
  const MINUTE = 60_000;

  const silenceMonitor = (tracker: HomeTrackerPersistence) => new MeterSilenceMonitor({
    homeId: 'main',
    nowMs: () => Date.now(),
    structuredLog: () => ({ info: vi.fn(), warn: vi.fn() }),
    ...meterSilenceLimitReads(tracker.getState, () => true),
  });
  const readCycle = (tracker: HomeTrackerPersistence) => resolvePowerCycleReading({
    powerTracker: tracker.getState(), nowMs: Date.now(), phaseReading: { kind: 'none' },
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BOOT);
  });

  it('keeps a live meter live when the clock jumps forward between two samples', () => {
    const { tracker, has } = build(UNBOUND);
    const monitor = silenceMonitor(tracker);
    tracker.save({ lastTimestamp: BOOT, lastPowerW: 12_637 });
    vi.advanceTimersByTime(10_000);
    vi.setSystemTime(CORRECTED);

    expect(monitor.shedPassOwedFor()).toBeNull();
    expect(readCycle(tracker).isMeasured).toBe(true);
    expect(tracker.hasRecentMeterEvidence()).toBe(true);
    expect(tracker.getState().lastTimestamp).toBe(CORRECTED - 10_000);
    expect(has('power_sample_clock_step_followed')).toBe(true);
  });

  it('still owes the pass after twelve real minutes without a sample, whichever way the clock moved', () => {
    for (const correctedTo of [CORRECTED, BOOT - 26 * 24 * 60 * MINUTE]) {
      vi.setSystemTime(BOOT);
      const { tracker } = build(UNBOUND);
      const monitor = silenceMonitor(tracker);
      tracker.save({ lastTimestamp: BOOT, lastPowerW: 1000 });
      vi.advanceTimersByTime(4 * MINUTE);
      vi.setSystemTime(correctedTo);
      vi.advanceTimersByTime(POWER_SAMPLE_STALE_SHED_TIMEOUT_MS - 4 * MINUTE - 1);
      expect(monitor.shedPassOwedFor()).toBeNull();
      vi.advanceTimersByTime(1);
      expect(monitor.shedPassOwedFor()).toEqual({ silentSinceMs: correctedTo - 4 * MINUTE, cause: 'no_samples' });
      expect(readCycle(tracker).isMeasured).toBe(false);
    }
  });

  it('ages a restored sample by the system clock, so a restart does not shorten an outage', () => {
    const { tracker, store } = build(UNBOUND);
    store.replace('main', { lastTimestamp: CORRECTED - 60 * MINUTE, lastPowerW: 1000 });
    tracker.hydrate();
    const monitor = silenceMonitor(tracker);
    expect(monitor.shedPassOwedFor()).toBeNull();
    vi.setSystemTime(CORRECTED);
    expect(monitor.shedPassOwedFor()).toEqual({ silentSinceMs: CORRECTED - 60 * MINUTE, cause: 'no_samples' });
  });

  it('keeps the first admission when the same sample is saved again after the correction', () => {
    const { tracker } = build(UNBOUND);
    const sample = { lastTimestamp: BOOT, lastPowerW: 1000 };
    tracker.save(sample);
    vi.setSystemTime(CORRECTED);
    tracker.save({ ...sample, lastExemptPowerW: 0 });
    expect(tracker.getState().lastTimestamp).toBe(CORRECTED);
  });

  it('persists the corrected sample, with its held reading, as a state the store accepts', () => {
    const { tracker, stored } = build(UNBOUND);
    tracker.save({
      lastTimestamp: BOOT,
      lastPowerW: 1000,
      capacityQuarter: { startMs: Date.parse('2026-11-19T08:30:00Z'), energyKWh: 0.1, trackedMs: 1000 },
      heldReading: {
        powerW: 1000, sinceMs: BOOT - MINUTE, atMs: BOOT, baseline: { totalW: 0, loadKey: 0 },
        contradictedAtMs: null, longHoldEndedAtMs: null, replacedSinceMs: BOOT - 2 * MINUTE,
      },
    });
    vi.setSystemTime(CORRECTED);
    tracker.stopAndFlush();
    expect(stored()).toEqual({
      lastTimestamp: CORRECTED,
      lastPowerW: 1000,
      heldReading: {
        powerW: 1000, sinceMs: CORRECTED - MINUTE, atMs: CORRECTED, baseline: { totalW: 0, loadKey: 0 },
        contradictedAtMs: null, longHoldEndedAtMs: null, replacedSinceMs: CORRECTED - 2 * MINUTE,
      },
    });
  });
});

describe('HomeTrackerPersistence history of a run that started on a clock behind it', () => {
  const MINUTE = 60_000;
  const WRONG_BOOT = Date.parse('2026-11-19T08:34:25Z');
  const TRUE_BOOT = Date.parse('2026-12-15T03:25:39Z');
  const STEP = TRUE_BOOT - WRONG_BOOT;
  const METER = 'meter-1';

  const RESTORED: PowerTrackerState = {
    lastTimestamp: Date.parse('2026-12-15T03:23:24Z'),
    lastPowerW: 4000,
    buckets: { '2026-11-19T08:00:00.000Z': 1.5, '2026-12-15T03:00:00.000Z': 1.2 },
    capacityQuarter: { startMs: Date.parse('2026-12-15T03:15:00Z'), energyKWh: 0.5, trackedMs: 504_000 },
    capacityMonthlyPeak: { monthKey: '2026-12', peakKw: 7 },
    importCounter: {
      meterDeviceId: METER, importedKWh: 1000, observedAtMs: Date.parse('2026-12-15T03:23:20Z'),
      bookedSinceKWh: 0.004, verified: true, pendingStepKWh: 0, pendingBookedKWh: 0,
    },
  };

  /** Sample every `everyMs` for `minutes`, as the pipeline does: book onto the live state, then save. */
  const run = (tracker: ReturnType<typeof build>['tracker'], minutes: number, everyMs = 30_000, fromMinute = 0): void => {
    const count = (minutes * MINUTE) / everyMs;
    for (let index = 0; index < count; index += 1) {
      const nowMs = Date.now();
      const elapsedHours = (fromMinute * MINUTE + index * everyMs) / 3_600_000;
      const reading: PowerSampleReading = {
        ...readingOf({ lastPowerW: 12_000 + (index % 3) * 1000 }),
        controlledPowerW: 2000,
        exemptPowerW: 500,
        generationW: 300,
        generationSegments: [{ startMs: nowMs - everyMs, endMs: nowMs, watts: 300 }],
        currentDevicePowerWById: { heater: 2000 },
        importCounter: { meterDeviceId: METER, importedKWh: 1000.2 + 13 * elapsedHours, observedAtMs: nowMs },
        hourBudgetKWh: 15,
      };
      tracker.save(bookPowerSample({ ...reading, state: tracker.getState(), nowMs }), reading);
      vi.advanceTimersByTime(everyMs);
    }
  };

  const restart = (bootMs: number) => {
    vi.setSystemTime(bootMs);
    const rig = build(UNBOUND);
    rig.store.replace('main', RESTORED);
    rig.tracker.hydrate();
    return rig;
  };

  beforeEach(() => { vi.useFakeTimers(); });

  it('ends with the history the same run has on a right clock', () => {
    const right = restart(TRUE_BOOT);
    run(right.tracker, 40);
    const expected = right.tracker.getState();

    const wrong = restart(WRONG_BOOT);
    run(wrong.tracker, 40);
    vi.setSystemTime(Date.now() + STEP);

    expect(wrong.tracker.getState()).toEqual(expected);
    expect(wrong.has('power_history_rebooked_after_clock_step')).toBe(true);
    // The old day keeps what it had, and the peak is this month's.
    expect(expected.buckets?.['2026-11-19T08:00:00.000Z']).toBe(1.5);
    expect(expected.capacityMonthlyPeak?.monthKey).toBe('2026-12');
    expect(expected.capacityMonthlyPeak?.peakKw).toBeGreaterThan(7);
  });

  it('leaves the stored history alone until the clock is corrected, then writes the rebooked one', () => {
    const { tracker, stored } = restart(WRONG_BOOT);
    run(tracker, 12);
    tracker.prune();
    tracker.stopAndFlush();
    expect(stored()).toEqual(RESTORED);

    vi.setSystemTime(Date.now() + STEP);
    run(tracker, 2, 30_000, 12);
    tracker.stopAndFlush();
    expect(stored()?.lastTimestamp).toBeGreaterThan(TRUE_BOOT + 12 * MINUTE);
    expect(Object.keys(stored()?.buckets ?? {})).toEqual(Object.keys(RESTORED.buckets ?? {}));
    expect(stored()?.buckets?.['2026-11-19T08:00:00.000Z']).toBe(1.5);
  });

  it('keeps the total energy when a fast meter sends more samples than the run keeps', () => {
    const right = restart(TRUE_BOOT);
    run(right.tracker, 20, 1000);
    const wrong = restart(WRONG_BOOT);
    run(wrong.tracker, 20, 1000);
    vi.setSystemTime(Date.now() + STEP);

    expect((20 * MINUTE) / 1000).toBeGreaterThan(BACKDATED_RUN_MAX_SAMPLES);
    const hour = '2026-12-15T03:00:00.000Z';
    const expected = right.tracker.getState().buckets?.[hour] ?? 0;
    const actual = wrong.tracker.getState().buckets?.[hour] ?? 0;
    expect(Math.abs(actual - expected)).toBeLessThan(0.02 * expected);
  });

  it('keeps device learning from the run', () => {
    const { tracker } = restart(WRONG_BOOT);
    run(tracker, 1);
    const objectiveProfiles: PowerTrackerState['objectiveProfiles'] = {};
    tracker.saveDeviceProfiles({ objectiveProfiles, carObjectiveProfiles: undefined });
    vi.setSystemTime(Date.now() + STEP);
    expect(tracker.getState().objectiveProfiles).toBe(objectiveProfiles);
  });

  it('takes the clock as it is when no correction comes', () => {
    const { tracker, stored } = restart(WRONG_BOOT);
    run(tracker, BACKDATED_RUN_MAX_MS / MINUTE + 5);
    tracker.stopAndFlush();
    expect(stored()?.lastTimestamp).toBeGreaterThan(WRONG_BOOT + BACKDATED_RUN_MAX_MS);
    expect(stored()?.lastTimestamp).toBeLessThan(TRUE_BOOT);
  });

  it('puts the restored history back when the meter is swapped before the correction', () => {
    const { tracker, stored } = restart(WRONG_BOOT);
    run(tracker, 12);
    expect(tracker.resetFreshness()).toBe(true);
    expect(stored()?.buckets).toEqual(RESTORED.buckets);
    expect(stored()?.lastTimestamp).toBeUndefined();
  });
});

describe('HomeTrackerPersistence additive hourly recovery', () => {
  const nowMs = Date.parse('2026-11-18T16:30:00Z');
  const oldHour = '2026-11-16T12:00:00.000Z';
  const existingHour = '2026-11-17T12:00:00.000Z';
  const initial: PowerTrackerState = {
    lastTimestamp: nowMs, lastPowerW: 3200, buckets: { [existingHour]: 2.4 },
    controlledBuckets: { [existingHour]: 1.1 }, hourlySampleCounts: { [existingHour]: 100 },
    unreliablePeriods: [{ start: 1, end: 2 }],
  };

  it('persists missing completed hours only and keeps all live state and attribution', () => {
    const { tracker, stored } = build(UNBOUND, initial);
    tracker.hydrate();
    const result = tracker.appendMissingHours({
      [oldHour]: 3.2, [existingHour]: 99,
      '2026-11-18T00:00:00.000Z': 7, '2026-10-01T00:00:00.000Z': 7,
    }, tracker.getHistoryRevision(), nowMs);
    expect(result).toEqual({ state: 'saved', addedHours: 1, firstHour: oldHour, lastHour: oldHour });
    expect(tracker.getState()).toEqual({ ...initial, buckets: { ...initial.buckets, [oldHour]: 3.2 } });
    expect(stored()).toEqual(tracker.getState());
    expect(tracker.appendMissingHours({ [oldHour]: 55 }, tracker.getHistoryRevision(), nowMs))
      .toEqual({ state: 'saved', addedHours: 0 });
  });

  it('excludes the last observed hour and its open accounting gap', () => {
    const { tracker } = build(UNBOUND, { ...initial, lastTimestamp: Date.parse('2026-11-16T12:30:00Z') });
    tracker.hydrate();
    expect(tracker.appendMissingHours({ [oldHour]: 3.2, '2026-11-17T00:00:00.000Z': 4 },
      tracker.getHistoryRevision(), nowMs)).toEqual({ state: 'saved', addedHours: 0 });
  });

  it('refuses before hydration, fences replacements and meter freshness resets', () => {
    const { tracker } = build(UNBOUND, initial);
    expect(tracker.appendMissingHours({ [oldHour]: 3.2 }, tracker.getHistoryRevision(), nowMs)).toEqual({ state: 'failed' });
    expect(tracker.isHistoryRead()).toBe(false);
    tracker.hydrate();
    expect(tracker.isHistoryRead()).toBe(true);
    const revision = tracker.getHistoryRevision();
    tracker.replace(initial);
    expect(tracker.appendMissingHours({ [oldHour]: 3.2 }, revision, nowMs)).toEqual({ state: 'stale' });
    const afterReset = tracker.getHistoryRevision();
    tracker.resetFreshness();
    expect(tracker.appendMissingHours({ [oldHour]: 3.2 }, afterReset, nowMs)).toEqual({ state: 'stale' });
  });

  it('settles owed hydration before overlap reads and additive persistence', () => {
    const { store } = build(UNBOUND);
    store.save('main', initial);
    const { tracker } = build(UNBOUND, { lastTimestamp: nowMs, lastPowerW: 4000 }, store);
    vi.spyOn(store, 'load').mockImplementationOnce(() => { throw new Error('busy'); });
    tracker.hydrate();
    expect(tracker.getHistoryForRecovery()).toEqual({ ...initial, lastPowerW: 4000 });
    expect(tracker.appendMissingHours({ [oldHour]: 3.2 }, tracker.getHistoryRevision(), nowMs).state).toBe('saved');
    expect(tracker.getState().buckets).toEqual({ ...initial.buckets, [oldHour]: 3.2 });
  });

  it('does not publish recovered hours if persistence fails', () => {
    const { tracker, store, onPersisted } = build(UNBOUND, initial);
    tracker.hydrate();
    vi.spyOn(store, 'save').mockImplementation(() => { throw new Error('disk full'); });
    expect(tracker.appendMissingHours({ [oldHour]: 3.2 }, tracker.getHistoryRevision(), nowMs)).toEqual({ state: 'failed' });
    expect(tracker.getState()).toEqual(initial);
    expect(onPersisted).not.toHaveBeenCalled();
  });

  it('retains durable success when the notification listener fails', () => {
    const { tracker, stored, onPersisted } = build(UNBOUND, initial);
    tracker.hydrate();
    onPersisted.mockImplementation(() => { throw new Error('listener failed'); });
    expect(tracker.appendMissingHours({ [oldHour]: 3.2 }, tracker.getHistoryRevision(), nowMs).state).toBe('saved');
    expect(stored()?.buckets?.[oldHour]).toBe(3.2);
  });
});

describe('HomeTrackerPersistence boot hydration', () => {
  it('adopts the stored tracker and, unbound, stamps no meter identity on what it persists', () => {
    const { store } = build(UNBOUND);
    store.save('main', { lastPowerW: 900, lastTimestamp: 1_000 });
    const { tracker, stored } = build(UNBOUND, {}, store);
    tracker.hydrate();
    expect(tracker.getState()).toEqual({ lastPowerW: 900, lastTimestamp: 1_000 });
    tracker.replace({ lastPowerW: 1_200, lastTimestamp: 2_000 });
    expect(stored()).toEqual({ lastPowerW: 1_200, lastTimestamp: 2_000 });
  });

  it('stops treating a restored reading as restored when the meter reports at the same timestamp', () => {
    const { tracker, store } = build(UNBOUND);
    store.save('main', { lastPowerW: 900, lastTimestamp: 1_000 });
    tracker.hydrate();
    expect(tracker.hasRestoredMeterReading()).toBe(true);

    tracker.saveDeviceProfiles({ objectiveProfiles: {}, carObjectiveProfiles: {} });
    expect(tracker.getState()).toMatchObject({ lastPowerW: 900, lastTimestamp: 1_000 });
    expect(tracker.hasRestoredMeterReading()).toBe(true);
    tracker.adopt({ ...tracker.getState(), buckets: { hour: 2 } });
    expect(tracker.hasRestoredMeterReading()).toBe(true);
    tracker.adoptAdmittedSample({ ...tracker.getState(), lastPowerW: 800 });
    expect(tracker.hasRestoredMeterReading()).toBe(false);
  });

  it('counts an old reading after restart and while the selected meter stays silent', () => {
    const { tracker, store } = build(UNBOUND);
    store.save('main', { lastPowerW: 0, lastTimestamp: 1_000 });
    tracker.hydrate();
    expect(tracker.hasRecentMeterEvidence()).toBe(false);
    expect(tracker.readMeterSetup()).toBe('received');
  });

  it('recognizes a restored reading from a late store read before the first sample', () => {
    const { tracker, store } = build(UNBOUND);
    store.save('main', { lastPowerW: 900, lastTimestamp: 1_000 });
    vi.spyOn(store, 'load').mockImplementationOnce(() => { throw new Error('disk busy'); });
    expect(tracker.readMeterSetup()).toBe('unknown');
    tracker.hydrate();
    expect(tracker.readMeterSetup()).toBe('unknown');
    expect(tracker.hasRestoredMeterReading()).toBe(false);
    expect(tracker.getHistoryForRecovery().lastPowerW).toBe(900);
    expect(tracker.readMeterSetup()).toBe('received');
    expect(tracker.hasRestoredMeterReading()).toBe(true);
    tracker.resetFreshness();
    expect(tracker.readMeterSetup()).toBe('never');
    expect(tracker.hasRestoredMeterReading()).toBe(false);
  });

  it('hands the export latch the hydrated history, so a later reset cannot take its evidence', () => {
    // An upgrading home's export already sits in the stored tracker. The
    // latch must see it at boot, before the owner can reset it away.
    const exported: PowerTrackerState = { exportDailyTotals: { '2026-08-05': 3 } };
    const { store } = build(UNBOUND);
    store.save('main', exported);
    const { tracker, observeExportEvidence } = build(UNBOUND, {}, store);
    tracker.hydrate();
    expect(observeExportEvidence).toHaveBeenLastCalledWith(exported);
  });

  it('hands the export latch every state it adopts', () => {
    const { tracker, observeExportEvidence } = build(UNBOUND);
    const next: PowerTrackerState = { lastPowerW: -800, lastTimestamp: 2_000, exportBuckets: { h: 0.1 } };
    tracker.save(next);
    expect(observeExportEvidence).toHaveBeenLastCalledWith(next);
  });

  it('keeps the in-memory state when nothing is persisted', () => {
    const { tracker } = build(UNBOUND, { lastPowerW: 500, lastTimestamp: 1_000 });
    tracker.hydrate();
    expect(tracker.getState()).toEqual({ lastPowerW: 500, lastTimestamp: 1_000 });
  });

  // One transient read at boot must not wipe persisted history: a blank
  // tracker diffed against the rows on disk would delete everything the
  // failed read never adopted. So the read is owed again before the first
  // persist, nothing is written until it succeeds, and when it does the
  // stored history is adopted under what the run accrued meanwhile.
  it('keeps persistence closed after a failed boot read until the read succeeds, then persists both', async () => {
    vi.useFakeTimers();
    const {
      tracker, store, stored, has, timers,
    } = build(UNBOUND);
    store.save('main', {
      lastPowerW: 400, lastTimestamp: 1_000, buckets: { old: 2 }, dailyTotals: { yesterday: 9 },
    });
    let reads = 0;
    const originalLoad = store.load.bind(store);
    vi.spyOn(store, 'load').mockImplementation((homeId) => {
      reads += 1;
      if (reads <= 2) throw new Error('disk busy');
      return originalLoad(homeId);
    });
    const saves = vi.spyOn(store, 'save');
    expect(tracker.isHistoryRead()).toBe(false);
    tracker.hydrate();
    expect(has('home_power_tracker_hydrate_failed')).toBe(true);
    expect(tracker.getState()).toEqual({});
    expect(tracker.isHistoryRead()).toBe(false);
    // The first persist finds the store still unreadable: no write, retried later.
    tracker.save({ lastPowerW: 700, lastTimestamp: 5_000, buckets: { now: 1 } });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(saves).not.toHaveBeenCalled();
    expect(has('home_power_tracker_persist_failed')).toBe(true);
    expect(stored()).toEqual({
      lastPowerW: 400, lastTimestamp: 1_000, buckets: { old: 2 }, dailyTotals: { yesterday: 9 },
    });
    expect(timers.has('powerTrackerSave')).toBe(false);
    // The store answers again: the stored history goes under the run's state
    // and the persist carries both.
    tracker.save({ lastPowerW: 800, lastTimestamp: 6_000, buckets: { now: 1.5 } });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(has('home_power_tracker_hydrated_late')).toBe(true);
    expect(tracker.isHistoryRead()).toBe(true);
    expect(saves).toHaveBeenCalledTimes(1);
    expect(stored()).toEqual({
      lastPowerW: 800, lastTimestamp: 6_000, buckets: { old: 2, now: 1.5 }, dailyTotals: { yesterday: 9 },
    });
    expect(tracker.getState()).toEqual(stored());
  });

  it('keeps stored capacity evidence when a failed boot read settles after new samples', async () => {
    vi.useFakeTimers();
    const { tracker, store, stored } = build(UNBOUND);
    store.save('main', {
      lastPowerW: 400,
      lastTimestamp: 300_000,
      capacityQuarter: { startMs: 0, energyKWh: 0.125, trackedMs: 300_000 },
      capacityMonthlyPeak: { monthKey: '2026-09', peakKw: 4.2 },
    });
    vi.spyOn(store, 'load').mockImplementationOnce(() => { throw new Error('disk busy'); });
    tracker.hydrate();

    tracker.save({
      lastPowerW: 800,
      lastTimestamp: 600_000,
      capacityQuarter: { startMs: 0, energyKWh: 0.25, trackedMs: 300_000 },
      capacityMonthlyPeak: undefined,
    });
    await vi.advanceTimersByTimeAsync(61_000);

    expect(stored()).toEqual({
      lastPowerW: 800,
      lastTimestamp: 600_000,
      capacityQuarter: { startMs: 0, energyKWh: 0.375, trackedMs: 600_000 },
      capacityMonthlyPeak: { monthKey: '2026-09', peakKw: 4.2 },
    });
  });

  it('the owner\'s reset after a failed boot read discards the stored history by intent', () => {
    const { tracker, store, stored } = build(UNBOUND);
    store.save('main', { lastPowerW: 400, lastTimestamp: 1_000, buckets: { old: 2 } });
    vi.spyOn(store, 'load').mockImplementationOnce(() => { throw new Error('disk busy'); });
    tracker.hydrate();
    expect(tracker.replace({ lastPowerW: 0, lastTimestamp: 2_000 })).toBe(true);
    expect(stored()).toEqual({ lastPowerW: 0, lastTimestamp: 2_000 });
    // Nothing is owed after the reset: a later save writes without a read.
    const load = vi.spyOn(store, 'load');
    load.mockClear();
    tracker.resetFreshness();
    expect(load).not.toHaveBeenCalled();
  });
});

describe('HomeTrackerPersistence writes', () => {
  it('replace persists at once and supersedes a pending debounced save', async () => {
    vi.useFakeTimers();
    const {
      timers, tracker, store, stored, onPersisted,
    } = build(UNBOUND);
    const saves = vi.spyOn(store, 'save');
    const replaces = vi.spyOn(store, 'replace');
    tracker.save({ lastPowerW: 100, lastTimestamp: Date.now() });
    expect(timers.has('powerTrackerSave')).toBe(true);
    expect(tracker.replace({ lastPowerW: 200, lastTimestamp: Date.now() })).toBe(true);
    expect(timers.has('powerTrackerSave')).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    // The reset is one whole-state write; the superseded debounce never lands.
    expect(replaces).toHaveBeenCalledTimes(1);
    expect(saves).not.toHaveBeenCalled();
    expect(stored()?.lastPowerW).toBe(200);
    expect(onPersisted).toHaveBeenCalledTimes(1);
  });

  it('commit after adopt persists the whole transition: a rollover write carries state adopted after the sample', () => {
    vi.useFakeTimers();
    const hour = new Date('2026-03-03T10:59:58.000Z').getTime();
    const { timers, tracker, stored } = build(UNBOUND, { lastPowerW: 100, lastTimestamp: hour });
    const previous = tracker.getState();
    tracker.adopt({ lastPowerW: 200, lastTimestamp: hour + 3_000 });
    // A second adoption, as the cap recorder makes, before the commit.
    tracker.adopt({ lastPowerW: 200, lastTimestamp: hour + 3_000, dailyBudgetCaps: { h11: 1 } });
    tracker.commit(previous);
    expect(timers.has('powerTrackerSave')).toBe(false);
    expect(stored()).toEqual({
      lastPowerW: 200,
      lastTimestamp: hour + 3_000,
      dailyBudgetCaps: { h11: 1 },
    });
  });

  // The whole point of the store: a persist touches the rows that changed,
  // not the 663 kB the settings blob re-serialised for a two-number change.
  it('a debounced save hands the store the whole state once, and the store writes only the changed rows', async () => {
    vi.useFakeTimers();
    const base: PowerTrackerState = {
      lastPowerW: 100,
      lastTimestamp: Date.now(),
      buckets: Object.fromEntries(Array.from({ length: 720 }, (_, i) => [`h${i}`, i])),
      dailyTotals: { '2026-03-01': 10, '2026-03-02': 11 },
    };
    const { tracker, store, stored } = build(UNBOUND, base);
    tracker.replace(base);
    const save = vi.spyOn(store, 'save');
    tracker.save({ ...base, lastPowerW: 150, lastTimestamp: base.lastTimestamp! + 10_000, buckets: { ...base.buckets, h719: 999 } });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(stored()?.buckets?.h719).toBe(999);
    expect(stored()?.dailyTotals).toEqual(base.dailyTotals);
  });

  // A meter area is hydrated before construction and its first save must
  // delete what it dropped, or a bucket the startup prune drops stays on
  // disk and is folded into the daily totals again after every boot. The
  // store holds the diff base — it loaded the rows — so the controller
  // carries none.
  it('a controller built from stored rows deletes on its first save what that save dropped', async () => {
    vi.useFakeTimers();
    const seeded: PowerTrackerState = {
      lastPowerW: 100, lastTimestamp: 1_000, meterIdentity: BOUND.kind === 'bound' ? BOUND.identity : undefined,
      buckets: { stale: 1, fresh: 2 },
    };
    const { store } = build(BOUND);
    store.save('main', seeded);
    const { tracker, stored } = build(BOUND, store.load('main') ?? {}, store);
    // A meter area's tracker is built from the history read for it.
    expect(tracker.isHistoryRead()).toBe(true);
    tracker.save({ ...seeded, lastTimestamp: 2_000, buckets: { fresh: 2 } });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(stored()?.buckets).toEqual({ fresh: 2 });
  });

  it('a failed persist is logged, leaves the rows as they were, and the next persist is tried', async () => {
    vi.useFakeTimers();
    const {
      tracker, store, stored, has, onPersisted,
    } = build(UNBOUND);
    tracker.replace({ lastPowerW: 1, lastTimestamp: 1_000 });
    const save = vi.spyOn(store, 'save').mockImplementationOnce(() => { throw new Error('disk full'); });
    tracker.save({ lastPowerW: 2, lastTimestamp: 2_000 });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(has('home_power_tracker_persist_failed')).toBe(true);
    expect(stored()).toEqual({ lastPowerW: 1, lastTimestamp: 1_000 });
    expect(onPersisted).toHaveBeenCalledTimes(1);
    tracker.save({ lastPowerW: 3, lastTimestamp: 3_000 });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(stored()).toEqual({ lastPowerW: 3, lastTimestamp: 3_000 });
    expect(onPersisted).toHaveBeenCalledTimes(2);
  });

  it('bound trackers stamp their meter identity on every persisted state', () => {
    const { tracker, stored } = build(BOUND);
    tracker.replace({ lastPowerW: 100, lastTimestamp: 1_000 });
    expect(stored()).toEqual({
      lastPowerW: 100,
      lastTimestamp: 1_000,
      meterIdentity: { powerSource: 'homey_energy', meterDeviceId: 'meter-a' },
    });
  });

  it('resetFreshness drops the latch, keeps the accounting, and persists at once', () => {
    const { tracker, stored, timers } = build(UNBOUND, {
      lastPowerW: 100,
      lastTimestamp: 1_000,
      capacityQuarter: { startMs: 0, energyKWh: 0.02, trackedMs: 600_000 },
      capacityMonthlyPeak: { monthKey: '2026-09', peakKw: 4.2 },
      dailyTotals: { d: 1 },
    });
    tracker.save({
      lastPowerW: 120,
      lastTimestamp: 1_500,
      capacityQuarter: { startMs: 0, energyKWh: 0.03, trackedMs: 700_000 },
      capacityMonthlyPeak: { monthKey: '2026-09', peakKw: 4.2 },
      dailyTotals: { d: 1 },
    });
    expect(tracker.resetFreshness()).toBe(true);
    expect(timers.has('powerTrackerSave')).toBe(false);
    expect(stored()).toEqual({
      capacityMonthlyPeak: { monthKey: '2026-09', peakKw: 4.2 },
      dailyTotals: { d: 1 },
    });
  });

  it('retries a failed freshness reset without waiting for another sample', async () => {
    vi.useFakeTimers();
    const { tracker, store, stored, timers } = build(UNBOUND);
    store.save('main', { lastPowerW: 800, lastTimestamp: 1_000 });
    const save = vi.spyOn(store, 'save').mockImplementationOnce(() => { throw new Error('disk busy'); });

    expect(tracker.resetFreshness()).toBe(false);
    expect(timers.has('powerTrackerSave')).toBe(true);
    expect(stored()).toEqual({ lastPowerW: 800, lastTimestamp: 1_000 });

    await vi.advanceTimersByTimeAsync(61_000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(timers.has('powerTrackerSave')).toBe(false);
    expect(stored()).toBeNull();
  });
});
