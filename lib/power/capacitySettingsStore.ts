/**
 * Domain-owned read boundary for the capacity scalar settings block
 * (`capacity_limit_kw`, `capacity_margin_kw`, `capacity_dry_run`,
 * `capacity_period_minutes` and `capacity_follow_month_peak`, and independent
 * Main-home grid/capacity enablement). Consumers
 * depend on this type, never on `homey.settings` — the interface does not
 * expose the SDK, so capacity code cannot read or normalise the persisted
 * scalars itself. This module implements the reader over the SDK-free
 * `SettingsPort`; setup only supplies that port.
 *
 * A store instance is scoped to one home at construction time: the main home
 * reads the historical unsuffixed keys, any other home reads home-suffixed
 * keys (`homeScopedSettingsKey` in `lib/utils/settingsKeys.ts`).
 *
 * `readHardCapConfiguration` resolves whether the hard-cap key has ever been
 * written from `getKeys()`, independently of every scalar `get()`. `read` is
 * junk-tolerant per field: a missing/non-finite numeric scalar or
 * non-boolean dry-run flag resolves to the caller-supplied last-good snapshot.
 * The period's absence is different: an unlisted key is an install that never
 * wrote the setting and may use the compatibility default, while a listed key
 * whose value is absent/malformed is a failed SDK read
 * (`notes/persisted-settings-state.md`: absence is only trustworthy from the key
 * list). That distinction keeps a transient startup miss from silently changing
 * 15-minute control into hourly control for the life of the process.
 *
 * The listed period and the Main-home control switches (Capacity limit, and
 * the grid import switch with its threshold) share one policy for such a read
 * — a malformed period, a non-boolean switch, or the grid switch on with a
 * missing or invalid threshold:
 *
 * - Until this store has ACCEPTED a well-formed value for the field, the read is
 *   `unavailable`. At boot the caller's last-good is the app's hard-coded
 *   default, a posture the owner never set, so nothing is carried from it: the
 *   safe boot posture (simulation) stands, and the read is asked again.
 * - Once a value has been accepted, the malformed field carries it, alone, and
 *   the rest of the block still resolves: a malformed grid pair must not freeze
 *   dry run or a hard-cap edit behind it. The read is `retained`, and asked
 *   again for `MALFORMED_READ_RETRY_WINDOW_MS` after the first malformed read —
 *   long enough for a failed read to heal. A value that is persistently
 *   malformed (only an external settings write produces one; the settings UI
 *   never writes it) would otherwise spin a retry every second forever. Past
 *   the window the carried value stands, without a retry, until an explicit
 *   write of one of these keys (`noteWrite`) opens a fresh window: a correction
 *   whose first read misses is still asked again.
 *
 * The month-peak switch (`capacity_follow_month_peak`, every home) follows the
 * same carry, but it starts accepted as off: a never-written key is off, and a
 * malformed read carries the last accepted value without ever making the block
 * unavailable, because the switch can only raise the held cap and off is the
 * posture every install ran on before it existed.
 */

/**
 * Identifier of a home, re-exported for capacity consumers. Single source of
 * truth in `lib/utils/settingsKeys.ts` (shared with the `lib/home` domain —
 * one identity type, no peer import; the main home is `MAIN_HOME_ID` there).
 */
import type { HomeId } from '../utils/settingsKeys';
import type {
  CapacityPeriodMinutes,
  CapacityScalarSettings,
  MainFuse,
} from '../../packages/contracts/src/capacitySettings';
import type {
  CapacityTariffCatalogueRead, CapacityTariffSelection, CapacityTariffStatus,
} from '../../packages/contracts/src/capacityTariff';
import { resolveCapacityTariffSelection } from '../../packages/shared-domain/src/settings/capacityTariff';
import type { PeakHoursTariffOwner } from './peakHoursTariffOwner';
import type { TariffCapacitySchedule } from './heldCapacityLimit';
import type { SettingsUiHardCapConfigurationRead } from '../../packages/contracts/src/settingsUi/power';
import {
  isCapacityPeriodMinutes,
  resolveCapacityPeriodMinutes,
} from '../../packages/shared-domain/src/settings/capacityPeriod';
import {
  resolveCapacityEnabledSetting,
  resolveGridImportLimitSetting,
  type PowerLimitControlRead,
} from '../../packages/shared-domain/src/settings/powerLimits';
import {
  resolveCapacityFollowMonthPeakSetting,
} from '../../packages/shared-domain/src/settings/capacityFollowMonthPeak';
import {
  MAIN_FUSE_OFF,
  resolveMainFuseSetting,
} from '../../packages/shared-domain/src/settings/mainFuse';
import { resolveGridImportCeiling, type GridImportCeiling } from './gridImportCeiling';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { TimerRegistry } from '../utils/timerRegistry';
import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_ENABLED,
  GRID_IMPORT_ENABLED,
  GRID_IMPORT_LIMIT_KW,
  MAIN_FUSE_AMPS,
  MAIN_FUSE_SUPPLY,
  MAIN_HOME_ID,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CAPACITY_PERIOD_MINUTES,
  CAPACITY_FOLLOW_MONTH_PEAK,
  CAPACITY_TARIFF,
  homeScopedSettingsKey,
} from '../utils/settingsKeys';

export type { HomeId } from '../utils/settingsKeys';

export type CapacityScalarSettingsRead =
  | { state: 'resolved'; value: CapacityScalarSettings }
  /**
   * The block resolved, but the period or a Main-home control did not read back
   * well-formed and carries the value this store last accepted for it. Applied
   * like `resolved`. `askAgain` while the store still expects the read to heal
   * (`scheduleCapacitySettingsReadRetry`); once the window is spent the carried
   * value stands — which is not a recovery, so it is never `resolved`.
   */
  | { state: 'retained'; value: CapacityScalarSettings; askAgain: boolean }
  | { state: 'unavailable' };


/**
 * How long after the first malformed read of a field it is asked again: about
 * half a minute of one-second retries. A policy bound, not a measured one —
 * long enough for a transient SDK miss to heal, short enough that a
 * persistently malformed value costs a bounded number of reloads. Measured in
 * time, not reads, because other settings handlers read the block too.
 */
const MALFORMED_READ_RETRY_WINDOW_MS = 30_000;

/** The keys whose explicit write opens a fresh retry window (base keys; a meter area's are suffixed). */
const CARRIED_FIELD_KEYS: ReadonlySet<string> = new Set([
  CAPACITY_ENABLED,
  GRID_IMPORT_ENABLED,
  GRID_IMPORT_LIMIT_KW,
  MAIN_FUSE_SUPPLY,
  MAIN_FUSE_AMPS,
  CAPACITY_PERIOD_MINUTES,
  CAPACITY_FOLLOW_MONTH_PEAK,
  CAPACITY_TARIFF,
]);

/** A field's value as this read resolved it, or the read could not produce one. */
type FieldRead<T> = PowerLimitControlRead<T>;

/** A carried field: the value this store last handed out, or none yet (boot). */
type AcceptedField<T> = { state: 'none' } | { state: 'accepted'; value: T };

const NOTHING_ACCEPTED: { state: 'none' } = { state: 'none' };

/**
 * The fields this store carries, each on its own: the Capacity limit switch,
 * the grid import pair (switch and threshold, usable only together), the
 * period and the month-peak switch. A malformed one never holds back another's
 * well-formed write.
 */
type CarriedFields<T extends 'read' | 'accepted'> = {
  capacityEnabled: T extends 'read' ? FieldRead<boolean> : AcceptedField<boolean>;
  gridImportLimitKw: T extends 'read' ? FieldRead<number | null> : AcceptedField<number | null>;
  mainFuse: T extends 'read' ? FieldRead<MainFuse> : AcceptedField<MainFuse>;
  periodMinutes: T extends 'read' ? FieldRead<CapacityPeriodMinutes> : AcceptedField<CapacityPeriodMinutes>;
  followMonthPeak: T extends 'read' ? FieldRead<boolean> : AcceptedField<boolean>;
  capacityTariff: T extends 'read' ? FieldRead<CapacityTariffSelection> : AcceptedField<CapacityTariffSelection>;
};

/** Off until the owner turns it on, in every home; see the module contract. */
const FOLLOW_MONTH_PEAK_OFF: AcceptedField<boolean> = { state: 'accepted', value: false };

/**
 * A meter area has no switches of its own (Main-home MVP): capacity control
 * on and no grid limit, accepted from the start. Only its period is read.
 */
const METER_AREA_CAPACITY_ENABLED: AcceptedField<boolean> = { state: 'accepted', value: true };
const METER_AREA_GRID_IMPORT_LIMIT: AcceptedField<number | null> = { state: 'accepted', value: null };
const METER_AREA_MAIN_FUSE: AcceptedField<MainFuse> = { state: 'accepted', value: { kind: 'off' } };
const METER_AREA_SWITCHES_READ: Pick<CarriedFields<'read'>, 'capacityEnabled' | 'gridImportLimitKw' | 'mainFuse'> = {
  capacityEnabled: { state: 'resolved', value: true },
  gridImportLimitKw: { state: 'resolved', value: null },
  mainFuse: { state: 'resolved', value: { kind: 'off' } },
};

/**
 * The Main-home switches as read, each on its own. A never-written key takes
 * its install default (Capacity limit on, grid import off); a listed one is
 * read as it stands, malformed or not. A new install outside the markets that
 * bill a measured peak has the Capacity limit switch written off once its
 * country is known (`capacityMarketDefault.ts`).
 */
function readMainHomeSwitches(
  settings: SettingsPort,
  keys: readonly string[],
): Pick<CarriedFields<'read'>, 'capacityEnabled' | 'gridImportLimitKw' | 'mainFuse'> {
  return {
    capacityEnabled: resolveCapacityEnabledSetting(
      keys.includes(CAPACITY_ENABLED) ? settings.get(CAPACITY_ENABLED) : true,
    ),
    gridImportLimitKw: resolveGridImportLimitSetting(
      keys.includes(GRID_IMPORT_ENABLED) ? settings.get(GRID_IMPORT_ENABLED) : false,
      settings.get(GRID_IMPORT_LIMIT_KW),
    ),
    mainFuse: resolveMainFuseSetting(
      keys.includes(MAIN_FUSE_SUPPLY) ? settings.get(MAIN_FUSE_SUPPLY) : MAIN_FUSE_OFF,
      settings.get(MAIN_FUSE_AMPS),
    ),
  };
}

/** The month-peak switch as read: a never-written key is off; a listed one must read back a boolean. */
function readFollowMonthPeak(raw: unknown, listed: boolean): FieldRead<boolean> {
  return listed ? resolveCapacityFollowMonthPeakSetting(raw) : { state: 'resolved', value: false };
}

/** A never-written Main-home tariff is ordinary capacity control; a failed read carries the prior policy. */
function readCapacityTariff(
  settings: SettingsPort, keys: readonly string[], isMain: boolean,
): FieldRead<CapacityTariffSelection> {
  if (!isMain || !keys.includes(CAPACITY_TARIFF)) return { state: 'resolved', value: { kind: 'none' } };
  const selection = resolveCapacityTariffSelection(settings.get(CAPACITY_TARIFF));
  return selection ? { state: 'resolved', value: selection } : { state: 'malformed' };
}

/** The period as read: a never-written key takes the compatibility default
 * (`fallbackMinutes`, the caller's running period); a listed one must read
 * back 15 or 60.
 */
function readPeriodMinutes(
  periodMinutes: unknown,
  listed: boolean,
  fallbackMinutes: CapacityPeriodMinutes,
): FieldRead<CapacityPeriodMinutes> {
  if (listed && !isCapacityPeriodMinutes(periodMinutes)) return { state: 'malformed' };
  return { state: 'resolved', value: resolveCapacityPeriodMinutes(periodMinutes, fallbackMinutes) };
}

/** A resolved field, or the accepted value it carries; none when nothing was ever accepted. */
function carryField<T>(read: FieldRead<T>, accepted: AcceptedField<T>): AcceptedField<T> {
  return read.state === 'resolved' ? { state: 'accepted', value: read.value } : accepted;
}

function resolveCarriedFields(read: CarriedFields<'read'>, accepted: CarriedFields<'accepted'>) {
  const capacityEnabled = carryField(read.capacityEnabled, accepted.capacityEnabled);
  const gridImportLimitKw = carryField(read.gridImportLimitKw, accepted.gridImportLimitKw);
  const mainFuse = carryField(read.mainFuse, accepted.mainFuse);
  const periodMinutes = carryField(read.periodMinutes, accepted.periodMinutes);
  const followMonthPeak = carryField(read.followMonthPeak, accepted.followMonthPeak);
  const capacityTariff = carryField(read.capacityTariff, accepted.capacityTariff);
  // A malformed field with nothing accepted to carry (boot): keep the
  // caller's safe boot posture, and accept nothing from this read either.
  if (
    capacityEnabled.state === 'none' || gridImportLimitKw.state === 'none'
    || mainFuse.state === 'none' || periodMinutes.state === 'none'
    || followMonthPeak.state === 'none' || capacityTariff.state === 'none'
  ) {
    return null;
  }
  return { capacityEnabled, gridImportLimitKw, mainFuse, periodMinutes, followMonthPeak, capacityTariff };
}

/**
 * Read access to the capacity scalars for the home the store was constructed
 * for. See the module contract above for per-field fallback policy.
 *
 * The last-good provider is bound at construction, next to the homeId, so the
 * home↔fallback pairing is fixed at the wiring site — a caller can never hand
 * one home's values to another home's store at read time. The provider is a
 * wiring-owned closure over already-validated state (the guarded snapshot for
 * the main home; a sub-home's own defaults for sub-homes — never another
 * home's live values) and must therefore always yield finite scalars.
 */
export type CapacitySettingsStore = {
  read(): CapacityScalarSettingsRead;
  /**
   * An explicit settings write of `baseKey` landed. A write of the period or a
   * Main-home control key opens a fresh retry window for a malformed read of
   * it, and answers true; any other key is ignored. Called through the
   * reloader (`CapacitySettingsReloader.noteWritten` / `reloadAfterWrite`),
   * which also re-reads the block.
   */
  noteWrite(baseKey: string): boolean;
  readHardCapConfiguration(): SettingsUiHardCapConfigurationRead;
  /** The main fuse this store last accepted; off before any read. */
  mainFuse(): MainFuse;
  /** The whole-home grid ceiling from the same accepted settings as the installed scalars. */
  gridImportCeiling(): GridImportCeiling;
  tariffSchedule(scalars: CapacityScalarSettings): TariffCapacitySchedule | undefined;
  tariffStatus(scalars: CapacityScalarSettings, atMs: number): CapacityTariffStatus;
  readTariffOptions(companyOrgNo?: string): Promise<CapacityTariffCatalogueRead>;
  startTariffRefresh(timers: TimerRegistry, onChanged: (change: 'market' | 'calendar') => void): void;
  stopTariffRefresh(): void;
};

const CAPACITY_SCALAR_KEYS: ReadonlySet<string> = new Set([
  CAPACITY_ENABLED,
  GRID_IMPORT_ENABLED,
  GRID_IMPORT_LIMIT_KW,
  MAIN_FUSE_SUPPLY,
  MAIN_FUSE_AMPS,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CAPACITY_DRY_RUN,
  CAPACITY_PERIOD_MINUTES,
  CAPACITY_FOLLOW_MONTH_PEAK,
  CAPACITY_TARIFF,
]);

/** Selection remains stored when its location is unresolved or out of market;
 * the running scalar block exposes the effective Swedish policy only. */
function resolveSelectedTariff(selection: CapacityTariffSelection, owner: PeakHoursTariffOwner | null) {
  const configured = selection.kind === 'peakHours' ? selection : undefined;
  if (configured) owner?.updateSelection(configured);
  else owner?.clearSelection();
  return owner?.appliesToMarket() ? configured : undefined;
}

/** Settings-backed capacity reader; setup supplies the SDK-free port and owns no interpretation. */
export function createCapacitySettingsStore(
  settings: SettingsPort,
  homeId: HomeId,
  lastGood: () => CapacityScalarSettings,
  tariff: PeakHoursTariffOwner | null,
): CapacitySettingsStore {
  // What this store last handed out for each carried field; none at boot for a
  // Main-home field, which is what keeps a malformed boot read `unavailable`.
  const isMain = homeId === MAIN_HOME_ID;
  if (isMain !== (tariff !== null)) throw new Error('Tariff owner must belong to Main');
  let accepted: CarriedFields<'accepted'> = {
    capacityEnabled: isMain ? NOTHING_ACCEPTED : METER_AREA_CAPACITY_ENABLED,
    gridImportLimitKw: isMain ? NOTHING_ACCEPTED : METER_AREA_GRID_IMPORT_LIMIT,
    mainFuse: isMain ? NOTHING_ACCEPTED : METER_AREA_MAIN_FUSE,
    periodMinutes: NOTHING_ACCEPTED,
    followMonthPeak: FOLLOW_MONTH_PEAK_OFF,
    capacityTariff: NOTHING_ACCEPTED,
  };
  // When the open malformed-read window started; null while every carried field
  // reads well-formed, or after an explicit write until the next malformed read.
  let malformedSinceMs: number | null = null;
  const gridImportCeiling = (): GridImportCeiling => {
    const { gridImportLimitKw, mainFuse } = accepted;
    if (gridImportLimitKw.state === 'none' || mainFuse.state === 'none') return { kind: 'off' };
    return resolveGridImportCeiling(gridImportLimitKw.value, mainFuse.value);
  };
  return {
    gridImportCeiling,
    tariffSchedule: (scalars) => tariff?.schedule(scalars),
    tariffStatus: (scalars, atMs) => tariff?.status(scalars, atMs) ?? { kind: 'none' },
    readTariffOptions: (companyOrgNo) => tariff?.readOptions(companyOrgNo)
      ?? Promise.resolve({ kind: 'unavailable', reason: 'market' }),
    startTariffRefresh: (timers, onChanged) => tariff?.start(timers, lastGood, onChanged),
    stopTariffRefresh: () => tariff?.stop(),
    mainFuse: () => (accepted.mainFuse.state === 'accepted' ? accepted.mainFuse.value : { kind: 'off' }),
    readHardCapConfiguration(): SettingsUiHardCapConfigurationRead {
      try {
        const keys = settings.getKeys();
        return {
          state: 'resolved',
          configured: keys.includes(homeScopedSettingsKey(CAPACITY_LIMIT_KW, homeId)),
        };
      } catch {
        return { state: 'unavailable' };
      }
    },
    noteWrite(baseKey: string): boolean {
      if (!CARRIED_FIELD_KEYS.has(baseKey)) return false;
      malformedSinceMs = null;
      return true;
    },
    read(): CapacityScalarSettingsRead {
      try {
        const keys = settings.getKeys();
        const limit = settings.get(homeScopedSettingsKey(CAPACITY_LIMIT_KW, homeId));
        const margin = settings.get(homeScopedSettingsKey(CAPACITY_MARGIN_KW, homeId));
        const dryRun = settings.get(homeScopedSettingsKey(CAPACITY_DRY_RUN, homeId));
        const periodKey = homeScopedSettingsKey(CAPACITY_PERIOD_MINUTES, homeId);
        const followKey = homeScopedSettingsKey(CAPACITY_FOLLOW_MONTH_PEAK, homeId);
        const fallback = lastGood();
        const read: CarriedFields<'read'> = {
          ...(isMain
            ? readMainHomeSwitches(settings, keys)
            : METER_AREA_SWITCHES_READ),
          periodMinutes: readPeriodMinutes(settings.get(periodKey), keys.includes(periodKey), fallback.periodMinutes),
          followMonthPeak: readFollowMonthPeak(settings.get(followKey), keys.includes(followKey)),
          capacityTariff: readCapacityTariff(settings, keys, isMain),
        };
        const carried = resolveCarriedFields(read, accepted);
        if (!carried) return { state: 'unavailable' };
        accepted = carried;
        const { capacityEnabled, periodMinutes, followMonthPeak, capacityTariff } = carried;
        const selectedTariff = resolveSelectedTariff(capacityTariff.value, tariff);
        const ceiling = gridImportCeiling();
        const value: CapacityScalarSettings = {
          capacityEnabled: capacityEnabled.value,
          gridImportLimitKw: ceiling.kind === 'on' ? ceiling.limitKw : null,
          limitKw: isFiniteNumber(limit) ? limit : fallback.limitKw,
          marginKw: isFiniteNumber(margin) ? margin : fallback.marginKw,
          dryRun: typeof dryRun === 'boolean' ? dryRun : fallback.dryRun,
          periodMinutes: selectedTariff ? 60 : periodMinutes.value,
          followMonthPeak: !selectedTariff && followMonthPeak.value,
          ...(selectedTariff ? { capacityTariff: selectedTariff } : {}),
        };
        if (Object.values(read).every((field) => field.state === 'resolved')) {
          malformedSinceMs = null;
          return { state: 'resolved', value };
        }
        const nowMs = Date.now();
        if (malformedSinceMs === null) malformedSinceMs = nowMs;
        return { state: 'retained', value, askAgain: nowMs - malformedSinceMs < MALFORMED_READ_RETRY_WINDOW_MS };
      } catch {
        return { state: 'unavailable' };
      }
    },
  };
}

const CAPACITY_SETTINGS_READ_RETRY_MS = 1_000;

/**
 * The retry policy for an unavailable read, or a retained one the store still
 * expects to heal: one pending retry per `timerKey`, a second later, cleared as
 * soon as a read resolves or the store stops asking (`askAgain`). What an
 * unavailable read means in the meantime (keep the last-good scalars, or the
 * safe boot defaults) stays with the caller; this owns only when to ask again.
 */
export function scheduleCapacitySettingsReadRetry(
  read: CapacityScalarSettingsRead,
  timers: TimerRegistry,
  timerKey: string,
  retry: () => void,
): void {
  if (read.state === 'resolved' || (read.state === 'retained' && !read.askAgain)) {
    timers.clear(timerKey);
    return;
  }
  if (timers.has(timerKey)) return;
  const timer = setTimeout(() => {
    timers.clear(timerKey);
    retry();
  }, CAPACITY_SETTINGS_READ_RETRY_MS);
  timers.registerTimeout(timerKey, timer);
  (timer as { unref?: () => void }).unref?.();
}

/**
 * The reloader: owner of WHEN a home re-reads its capacity block and whether a
 * read warrants a plan rebuild. The store above decides what a read means; the
 * reloader decides what happens next, so the wiring only installs a read and
 * runs the rebuild it is told to.
 *
 * - A settings change reads the block now. Whether that read rebuilds is the
 *   home's (`rebuildOnChange`): the Main home's settings handlers rebuild after
 *   their own reload, a meter area's change path has no other rebuild.
 * - An unavailable read, or a retained one the store still expects to heal, is
 *   asked again a second later (`scheduleCapacitySettingsReadRetry`). A retry
 *   rebuilds only on a recovery (`resolved`): a retained read carries the
 *   scalars the home already runs on, and a rebuild per one-second retry would
 *   spend a plan build on nothing.
 * - An explicit write of a carried key (`CapacitySettingsStore.noteWrite`) opens
 *   a fresh retry window. When the settings handler's write dedupe skips that
 *   write's own reload, a block that is not reading back well-formed is asked
 *   again at once, through the retry lane: a correction the store keeps missing
 *   must still be read, and only one path reloads and rebuilds for one write.
 */

/** Why a reload rebuilds: the home's own change path, or a read that recovered. */
export type CapacityReloadRebuildCause = 'change' | 'recovered';

export type CapacitySettingsReloader = {
  /** A settings change landed: read the block now and install it. */
  reload(): void;
  /**
   * An explicit settings write of `baseKey` landed, ahead of the handler's
   * write dedupe: a carried key opens a fresh retry window. The handler's own
   * reload, when it runs, reads with it.
   */
  noteWritten(baseKey: string): void;
  /**
   * The handler's write dedupe skipped `baseKey`, so no reload follows it. A
   * carried key is re-read now, through the retry lane, while the block is not
   * reading back well-formed: a correction the store keeps missing must still
   * be read.
   */
  recoverAfterSkippedWrite(baseKey: string): void;
  /**
   * An explicit settings write of `baseKey` landed on a path with no dedupe:
   * reload it as a change when it is one of the capacity scalars. Any other key
   * is ignored, so a meter area's suffix hook may forward every write it does
   * not own itself.
   */
  reloadAfterWrite(baseKey: string): void;
};

/** The home's collaborators: its store and timers, and the wiring's two seams. */
export type CapacitySettingsReloaderPorts = {
  store: CapacitySettingsStore;
  timers: TimerRegistry;
  timerKey: string;
  /** Whether this home has stopped; a stopped home reads nothing more. */
  isStopped: () => boolean;
  /**
   * Install a read. An unavailable read keeps the scalars the home already runs
   * on (`resolveInstalledCapacityScalars`); the install still runs, because the
   * Main home reloads its other settings with them.
   */
  install: (read: CapacityScalarSettingsRead) => void;
  rebuild: (cause: CapacityReloadRebuildCause) => void;
  rebuildOnChange: boolean;
};

/** The scalars a read installs: the read's own, or the running ones when it is unavailable. */
export const resolveInstalledCapacityScalars = (
  read: CapacityScalarSettingsRead,
  running: CapacityScalarSettings,
): CapacityScalarSettings => (read.state === 'unavailable' ? running : read.value);

export function createCapacitySettingsReloader(ports: CapacitySettingsReloaderPorts): CapacitySettingsReloader {
  // Whether the last read fell short of `resolved`: only then is a write's
  // immediate re-read worth spending, since a resolved block has nothing to heal.
  let awaitingRecovery = false;
  const reloadFrom = (cause: 'change' | 'retry'): void => {
    if (ports.isStopped()) return;
    const read = ports.store.read();
    awaitingRecovery = read.state !== 'resolved';
    scheduleCapacitySettingsReadRetry(read, ports.timers, ports.timerKey, () => reloadFrom('retry'));
    ports.install(read);
    if (read.state === 'unavailable') return;
    if (cause === 'change') {
      if (ports.rebuildOnChange) ports.rebuild('change');
      return;
    }
    if (read.state === 'resolved') ports.rebuild('recovered');
  };
  return {
    reload: () => reloadFrom('change'),
    noteWritten: (baseKey) => { ports.store.noteWrite(baseKey); },
    recoverAfterSkippedWrite: (baseKey) => {
      if (!CARRIED_FIELD_KEYS.has(baseKey) || !awaitingRecovery) return;
      reloadFrom('retry');
    },
    reloadAfterWrite: (baseKey) => {
      if (!CAPACITY_SCALAR_KEYS.has(baseKey)) return;
      ports.store.noteWrite(baseKey);
      reloadFrom('change');
    },
  };
}
