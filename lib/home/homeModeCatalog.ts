/**
 * Settings-backed mode catalog for one meter area.
 *
 * Main keeps the historical unsuffixed catalog in this owner. Each meter area
 * owns a coherent suffixed snapshot after `mode_catalog_initialized:<homeId>`
 * is written. The marker is committed last so a partial migration can never be
 * mistaken for an independent catalog. Until then, the area deliberately keeps
 * the legacy Main snapshot as a compatibility fallback.
 */
import type { SettingsPort } from '../ports/homeyRuntime';
import type { HomeBatteryDevicesRead } from '../ports/homeBatteryDevices';
import type { Logger as PinoLogger } from '../logging/logger';
import type { HomeMembershipPort } from './membership';
import {
  CAPACITY_PRIORITIES,
  MAIN_HOME_ID,
  MODE_ALIASES,
  MODE_CATALOG_INITIALIZED,
  MODE_DEVICE_TARGETS,
  OPERATING_MODE_SETTING,
  homeScopedSettingsKey,
  type HomeId,
} from '../utils/settingsKeys';
import { resolveModeName, getAllModes } from '../utils/capacityHelpers';
import {
  ModePriorityCatalog, readModePriorityCatalog, type ModePriorityOrder,
} from '../../packages/shared-domain/src/settings/modePriorities';
import { sanitizeModeDeviceTargets } from '../../packages/shared-domain/src/settings/modeDeviceTargets';
import { readModeAliases } from '../../packages/shared-domain/src/settings/modeAliases';
import { readHomeModeSetting } from './homeModeSettingsRead';
import { readGoverningModeDeviceTargetC } from './modeDeviceTargetsRead';
import {
  HomeModeDeviceResolver, type DeviceOperatingModeOutcome, type DeviceModeConfigurationRead,
} from './homeModeDeviceRead';
import {
  editDeviceModeTarget,
  listTargetModes,
  type DeviceModeTargetEdit,
  type ModeTargetSelection,
} from './modeDeviceTargetWrite';

import type {
  HomeModeCatalogConfiguration, HomeModeCatalogSnapshot, HomeModePriorityDevices, PersistedHomeModeCatalogRead,
} from './homeModeCatalogTypes';
import { compareTextForDisplay } from '../../packages/shared-domain/src/textOrder';
export type { HomeModeCatalogSnapshot, PersistedHomeModeCatalogRead } from './homeModeCatalogTypes';

/** Read and write surface for a home-owned mode catalog. */
export type HomeModeCatalog = {
  getSnapshot: () => HomeModeCatalogSnapshot;
  getOperatingMode: () => string;
  getModeDeviceTargets: () => Record<string, Record<string, number>>;
  getPrioritiesForDevices: (deviceIds: readonly string[]) => ModePriorityOrder;
  resolveModeName: (name: string) => string;
  getAllModes: () => Set<string>;
  resolveOperatingModeForDevice: (deviceId: string) => DeviceOperatingModeOutcome;
  /** Capture-time governing configuration; a failed area read is unavailable, not its runtime's last-good plan. */
  readDeviceModeConfiguration: (deviceId: string) => DeviceModeConfigurationRead;
  /**
   * The modes a device's target temperature can be set in, from the catalog
   * its mode targets live in, which may be a meter area's. `null` when that
   * catalog cannot be read.
   *
   * Without meter areas every device's modes are Main's, so the answer does not
   * wait for the device: a Flow card asks before its device is picked, and
   * `deviceId` is then empty.
   */
  listDeviceTargetModes: (deviceId: string) => string[] | null;
  /**
   * The target the device's governing mode holds for it, `null` when it holds
   * none. An unavailable read answers the last resolved one; `null` only before
   * any read resolved. See `readGoverningModeDeviceTargetC`.
   */
  readGoverningModeDeviceTargetC: (deviceId: string) => number | null;
  /** A device-list read resolves each home's catalog once, including a failed read. */
  createModeTargetReadForUi: () => (deviceId: string) => number | null;
  /** Saves a device's target in one of those modes. See `editDeviceModeTarget`. */
  setDeviceModeTarget: (deviceId: string, selection: ModeTargetSelection, targetC: number) => DeviceModeTargetEdit;
  setOperatingMode: (mode: string) => { previous: string; resolved: string };
  isInitialized: () => boolean;
  reload: (allowPendingOwnershipGeneration?: boolean) => void;
};

const DEFAULT_MODE = 'Home';

const cloneNestedNumberMap = (
  value: Record<string, Record<string, number>>,
): Record<string, Record<string, number>> => (
  Object.fromEntries(Object.entries(value).map(([mode, entries]) => [mode, { ...entries }]))
);

const defaultSnapshot = (): HomeModeCatalogSnapshot => ({
  operatingMode: DEFAULT_MODE,
  aliases: {},
  priorities: {},
  modePriorityCatalog: new ModePriorityCatalog(),
  targets: {},
});

const filterDeviceEntries = (
  value: Record<string, Record<string, number>>,
  ownsDevice: (deviceId: string) => boolean,
): Record<string, Record<string, number>> => (
  Object.fromEntries(Object.entries(value).map(([mode, entries]) => [
    mode,
    Object.fromEntries(Object.entries(entries).filter(([deviceId]) => ownsDevice(deviceId))),
  ]))
);

const ensureDefaultMode = (
  value: Record<string, Record<string, number>>,
): Record<string, Record<string, number>> => (
  Object.hasOwn(value, DEFAULT_MODE)
    ? value
    : { ...value, [DEFAULT_MODE]: {} }
);

const configuredModes = (snapshot: HomeModeCatalogConfiguration): Set<string> => {
  // A mode is safe to activate only when it has a target record. Priorities
  // alone cannot provide the resume anchor a lowered thermostat needs.
  const modes = new Set(Object.keys(snapshot.targets));
  if (modes.size === 0) modes.add(DEFAULT_MODE);
  return modes;
};

const removeModeShadowingAliases = (
  snapshot: HomeModeCatalogConfiguration,
): HomeModeCatalogConfiguration => {
  const modeByLowerName = new Map(
    [...Object.keys(snapshot.priorities), ...Object.keys(snapshot.targets)]
      .map((mode) => [mode.toLowerCase(), mode]),
  );
  return {
    ...snapshot,
    aliases: Object.fromEntries(
      Object.entries(snapshot.aliases).filter(([alias, target]) => {
        const shadowedMode = modeByLowerName.get(alias.toLowerCase());
        return shadowedMode === undefined
          || shadowedMode.toLowerCase() === target.toLowerCase();
      }),
    ),
  };
};

const resolveActiveMode = (
  raw: unknown,
  fallback: string,
  snapshot: HomeModeCatalogConfiguration,
): string => {
  const modes = configuredModes(snapshot);
  const candidate = typeof raw === 'string' && raw.trim() ? raw : fallback;
  const resolved = resolveModeName(candidate, snapshot.aliases, modes);
  if (modes.has(resolved)) return resolved;
  if (modes.has(DEFAULT_MODE)) return DEFAULT_MODE;
  return [...modes].sort(compareTextForDisplay)[0] ?? DEFAULT_MODE;
};

const readInitializationState = (
  settings: SettingsPort,
  homeId: HomeId,
): 'initialized' | 'legacy' | 'unavailable' => {
  const read = readHomeModeSetting(
    settings,
    homeScopedSettingsKey(MODE_CATALOG_INITIALIZED, homeId),
  );
  if (read.state === 'unavailable') return 'unavailable';
  if (read.value === undefined) return 'legacy';
  return read.value === true ? 'initialized' : 'unavailable';
};

const readCatalog = (
  settings: SettingsPort,
  homeId: HomeId,
): HomeModeCatalogSnapshot | null => {
  const aliasesRead = readHomeModeSetting(settings, homeScopedSettingsKey(MODE_ALIASES, homeId));
  const prioritiesRead = readHomeModeSetting(settings, homeScopedSettingsKey(CAPACITY_PRIORITIES, homeId));
  const targetsRead = readHomeModeSetting(settings, homeScopedSettingsKey(MODE_DEVICE_TARGETS, homeId));
  const modeRead = readHomeModeSetting(
    settings,
    homeScopedSettingsKey(OPERATING_MODE_SETTING, homeId),
  );
  if (
    aliasesRead.state === 'unavailable'
    || prioritiesRead.state === 'unavailable'
    || targetsRead.state === 'unavailable'
    || modeRead.state === 'unavailable'
  ) {
    return null;
  }
  // The initialized marker commits only after all catalog keys. A later
  // missing key is a damaged/incomplete read, not an empty preference; retain
  // the last good generation instead of silently dropping modes or targets.
  if (aliasesRead.value === undefined || prioritiesRead.value === undefined || targetsRead.value === undefined) {
    return null;
  }
  const aliases = readModeAliases(aliasesRead.value);
  const priorities = readModePriorityCatalog(prioritiesRead.value);
  const targets = sanitizeModeDeviceTargets(targetsRead.value);
  if (aliases === null || priorities === null || targets === null) return null;
  const catalog = {
    aliases,
    priorities: priorities.resolve([], []),
    modePriorityCatalog: priorities,
    // Already sanitized by the owner of this key, so the clone copies rather than repairs.
    targets: cloneNestedNumberMap(targets),
  };
  const operatingMode = resolveActiveMode(modeRead.value, DEFAULT_MODE, catalog);
  return {
    ...catalog,
    operatingMode,
    priorities: priorities.resolveConfiguration({}, targets, operatingMode),
  };
};

/**
 * Main's catalog read: the accepted snapshot, and how its priorities were read
 * (`PrioritiesFreshness`). Only a fresh or never-written read may be written
 * back: a retained one could be the empty boot default.
 */
type MainCatalogRead = { snapshot: HomeModeCatalogSnapshot; priorities: PrioritiesFreshness };

/**
 * How a home's priorities were read: from a stored value (`fresh`), as a key
 * never written (`never_written`, a fresh read of no preferences), or retained
 * from the previous generation because the key could not be read or did not
 * parse (`retained`).
 */
type PrioritiesFreshness = 'fresh' | 'never_written' | 'retained';

const readMainPriorities = (
  read: ReturnType<typeof readHomeModeSetting>,
  previous: ModePriorityCatalog,
): { catalog: ModePriorityCatalog; freshness: MainCatalogRead['priorities'] } => {
  if (read.state !== 'resolved') return { catalog: previous, freshness: 'retained' };
  // A key never written is a fresh read of no preferences, not a failure.
  if (read.value === undefined) return { catalog: new ModePriorityCatalog(), freshness: 'never_written' };
  const parsed = readModePriorityCatalog(read.value);
  return parsed === null ? { catalog: previous, freshness: 'retained' } : { catalog: parsed, freshness: 'fresh' };
};

const readMainCatalog = (settings: SettingsPort, previous: HomeModeCatalogSnapshot): MainCatalogRead => {
  const aliasesRead = readHomeModeSetting(settings, MODE_ALIASES);
  const prioritiesRead = readHomeModeSetting(settings, CAPACITY_PRIORITIES);
  const targetsRead = readHomeModeSetting(settings, MODE_DEVICE_TARGETS);
  const modeRead = readHomeModeSetting(settings, OPERATING_MODE_SETTING);
  const aliases = aliasesRead.state === 'resolved' && aliasesRead.value !== undefined
    ? readModeAliases(aliasesRead.value) ?? previous.aliases
    : previous.aliases;
  const { catalog: priorityCatalog, freshness: prioritiesFreshness } = readMainPriorities(
    prioritiesRead, previous.modePriorityCatalog,
  );
  const targets = targetsRead.state === 'resolved' && targetsRead.value !== undefined
    ? sanitizeModeDeviceTargets(targetsRead.value) ?? previous.targets
    : previous.targets;
  const catalog = {
    aliases,
    priorities: priorityCatalog.resolve([], []),
    modePriorityCatalog: priorityCatalog,
    targets: cloneNestedNumberMap(targets),
  };
  const activeMode = modeRead.state === 'resolved'
    && typeof modeRead.value === 'string' && modeRead.value.trim()
    ? modeRead.value
    : previous.operatingMode;
  const operatingMode = resolveModeName(
    activeMode,
    aliases,
    getAllModes('', priorityCatalog.resolve([], []), targets),
  );
  return {
    snapshot: {
      ...catalog,
      operatingMode,
      priorities: priorityCatalog.resolveConfiguration({}, targets, operatingMode),
    },
    priorities: prioritiesFreshness,
  };
};

const writeInitialCatalog = (
  settings: SettingsPort,
  managedDevices: Readonly<Record<string, boolean>>,
  membership: HomeMembershipPort | undefined,
  main: HomeModeCatalogSnapshot,
  homeId: HomeId,
  allowPendingOwnershipGeneration: boolean,
): HomeModeCatalogSnapshot | null => {
  if (
    membership
    && (
      !membership.isOwnershipReady()
      || (!allowPendingOwnershipGeneration && membership.hasPendingOwnershipGeneration())
    )
  ) return null;
  const ownsDevice = (deviceId: string): boolean => (
    membership ? membership.getHomeIdForDevice(deviceId) === homeId : true
  );
  const priorities = new ModePriorityCatalog(filterDeviceEntries(main.priorities, ownsDevice)).resolveHomeConfiguration(
    managedDevices, main.targets, DEFAULT_MODE, homeId, membership,
  );
  const targets = ensureDefaultMode(filterDeviceEntries(main.targets, ownsDevice));
  const catalog = removeModeShadowingAliases({
    aliases: main.aliases,
    priorities,
    modePriorityCatalog: new ModePriorityCatalog(priorities),
    targets,
  });
  const existingMode = readHomeModeSetting(
    settings,
    homeScopedSettingsKey(OPERATING_MODE_SETTING, homeId),
  );
  if (existingMode.state === 'unavailable') return null;
  // A new meter area starts in its own Home mode. Preserve an explicit
  // pre-migration area selection, but never inherit Main's current mode:
  // independently controlled areas must not unexpectedly begin in Away,
  // Sleep, or another load-changing Main state.
  const operatingMode = resolveActiveMode(existingMode.value, DEFAULT_MODE, catalog);
  settings.set(homeScopedSettingsKey(MODE_ALIASES, homeId), catalog.aliases);
  settings.set(homeScopedSettingsKey(CAPACITY_PRIORITIES, homeId), catalog.priorities);
  settings.set(homeScopedSettingsKey(MODE_DEVICE_TARGETS, homeId), catalog.targets);
  settings.set(homeScopedSettingsKey(OPERATING_MODE_SETTING, homeId), operatingMode);
  settings.set(homeScopedSettingsKey(MODE_CATALOG_INITIALIZED, homeId), true);
  return { ...catalog, operatingMode };
};

/** The battery predicate the priority order ranks with; none is a battery while they are unknown. */
const homeBatteryPredicate = (read: HomeBatteryDevicesRead) => (deviceId: string): boolean => (
  read.status === 'resolved' && read.deviceIds.has(deviceId)
);

/** The live mode catalog for one home. It owns the accepted snapshot and its unavailable policy. */
export class HomeModeCatalogOwner implements HomeModeCatalog {
  private lastGood: HomeModeCatalogSnapshot;
  private lastLoggedMode: string;
  private initializing = false;
  private initialized = false;
  private unavailable = false;
  private readonly deviceModeResolver: HomeModeDeviceResolver;
  // The last resolved governing-mode target per device, which an unavailable
  // read answers with: one failed read must not move a limit derived from it.
  private readonly lastGoverningTargetCByDevice = new Map<string, number | null>();

  constructor(
    private readonly homeId: HomeId,
    private readonly settings: SettingsPort,
    private readonly getMainSnapshot: () => HomeModeCatalogSnapshot,
    private readonly getManagedDevices: () => Readonly<Record<string, boolean>>,
    private readonly getMembership: () => HomeMembershipPort | undefined,
    private readonly getLogger: () => PinoLogger,
    /**
     * The home batteries, whose unplaced rank is after every other unplaced
     * device. `unavailable` before the device layer has told them apart.
     */
    private readonly priorityDevices: HomeModePriorityDevices,
  ) {
    this.lastGood = homeId === MAIN_HOME_ID ? defaultSnapshot() : getMainSnapshot();
    this.lastLoggedMode = this.lastGood.operatingMode;
    this.deviceModeResolver = new HomeModeDeviceResolver(
      settings, this, getManagedDevices, getMembership, readPersistedHomeModeCatalog,
      this.readPriorityGroup,
    );
  }

  private readPriorityGroup = (deviceId: string): string | undefined =>
    this.priorityDevices.readDeviceControlAdapter(deviceId)?.chargingInstallation?.mainId;

  getSnapshot = (): HomeModeCatalogSnapshot => ({
    ...this.lastGood,
    priorities: this.lastGood.modePriorityCatalog.resolveHomeConfiguration(
      this.getManagedDevices(),
      this.lastGood.targets,
      this.lastGood.operatingMode,
      this.homeId,
      this.getMembership(),
      this.readPriorityGroup,
    ),
  });

  getOperatingMode = (): string => this.lastGood.operatingMode;

  getModeDeviceTargets = (): Record<string, Record<string, number>> => this.lastGood.targets;

  getPrioritiesForDevices = (deviceIds: readonly string[], isLastResort?: (id: string) => boolean) => (
    // Before the batteries are known no device ranks as one: an order is only
    // inferred then, and the persisted ranks wait (`persistMissingRanks`).
    this.lastGood.modePriorityCatalog.getOrder(
      this.lastGood.operatingMode, deviceIds, homeBatteryPredicate(this.priorityDevices.readHomeBatteryDevices()),
      isLastResort, this.readPriorityGroup,
    )
  );

  resolveModeName = (name: string): string => (
    resolveModeName(name, this.lastGood.aliases, this.getAllModes())
  );

  /**
   * The mode names of the accepted catalog. It already names every mode, so
   * this does not rank the home's devices as `getSnapshot` does: schedules and
   * mode preparations resolve names many times in one plan build.
   */
  getAllModes = (): Set<string> => (
    getAllModes(this.lastGood.operatingMode, this.lastGood.priorities, this.lastGood.targets)
  );

  resolveOperatingModeForDevice = (deviceId: string) => this.deviceModeResolver.resolve(deviceId);

  readDeviceModeConfiguration = (deviceId: string): DeviceModeConfigurationRead =>
    this.deviceModeResolver.readConfiguration(deviceId);

  listDeviceTargetModes = (deviceId: string): string[] | null => {
    const membership = this.getMembership();
    if (
      this.homeId === MAIN_HOME_ID
      && membership?.isOwnershipReady()
      && !membership.hasPendingOwnershipGeneration()
      && !membership.hasSubHomes()
    ) {
      return listTargetModes(this.getSnapshot());
    }
    if (deviceId === '') return null;
    const catalog = this.deviceModeResolver.resolveCatalog(deviceId);
    return catalog.state === 'resolved' ? listTargetModes(catalog.catalog) : null;
  };

  readGoverningModeDeviceTargetC = (deviceId: string): number | null => {
    const read = readGoverningModeDeviceTargetC(this.settings, this.resolveOperatingModeForDevice(deviceId), deviceId);
    if (read.state === 'unavailable') return this.lastGoverningTargetCByDevice.get(deviceId) ?? null;
    this.lastGoverningTargetCByDevice.set(deviceId, read.targetC);
    return read.targetC;
  };

  createModeTargetReadForUi = () => this.deviceModeResolver.createUiTargetRead(this.lastGoverningTargetCByDevice);

  setDeviceModeTarget = (
    deviceId: string,
    selection: ModeTargetSelection,
    targetC: number,
  ): DeviceModeTargetEdit => editDeviceModeTarget(
    this.settings, this.deviceModeResolver.resolveCatalog(deviceId), deviceId, selection, targetC,
  );

  setOperatingMode = (mode: string): { previous: string; resolved: string } => {
    const previous = this.lastGood.operatingMode;
    const resolved = this.resolveModeName(mode);
    this.settings.set(homeScopedSettingsKey(OPERATING_MODE_SETTING, this.homeId), resolved);
    this.reload();
    return { previous, resolved };
  };

  isInitialized = (): boolean => this.initialized;

  reload = (allowPendingOwnershipGeneration = false): void => {
    if (this.initializing) return;
    try {
      if (this.homeId === MAIN_HOME_ID) {
        const read = readMainCatalog(this.settings, this.lastGood);
        this.lastGood = read.snapshot;
        this.initialized = true;
        if (read.priorities !== 'retained') this.persistMissingRanks(read.priorities);
      } else if (!this.reloadSubHome(allowPendingOwnershipGeneration)) {
        return;
      }
      this.unavailable = false;
      this.logModeChange();
    } catch (error) {
      this.logFailure(error);
    }
  };

  private reloadSubHome(allowPendingOwnershipGeneration: boolean): boolean {
    const initializationState = readInitializationState(this.settings, this.homeId);
    if (initializationState === 'unavailable') {
      this.logFailure();
      return false;
    }
    this.initialized = initializationState === 'initialized';
    if (this.initialized) {
      const next = readCatalog(this.settings, this.homeId);
      if (next === null) {
        this.logFailure();
        return false;
      }
      this.lastGood = next;
      this.persistMissingRanks('fresh');
      return true;
    }

    this.initializing = true;
    try {
      const initializedCatalog = writeInitialCatalog(
        this.settings,
        this.getManagedDevices(),
        this.getMembership(),
        this.getMainSnapshot(),
        this.homeId,
        allowPendingOwnershipGeneration,
      );
      this.initialized = initializedCatalog !== null;
      if (initializedCatalog === null) {
        this.lastGood = this.getMainSnapshot();
        return false;
      }
      this.lastGood = initializedCatalog;
      // This home's first mode is its baseline, not a transition from the
      // Main home's mode used to seed the initial catalog.
      this.lastLoggedMode = initializedCatalog.operatingMode;
      return true;
    } finally {
      this.initializing = false;
    }
  }

  /**
   * Give every managed device of this home a persisted rank in each stored
   * mode, once, instead of inferring its place on every read. Runs only after a
   * fresh read of this home's priorities, never from a retained generation,
   * and writes nothing when every device is already ranked, so the reload its
   * own write triggers ends here.
   *
   * Only modes already stored in the priorities are filled. A mode present
   * only in the targets is either mid-delete or mid-rename (the settings UI
   * writes the priorities first) or not configured at all, and writing it
   * would bring it back. A home whose priorities were never written is seeded
   * from its configured (target) modes.
   *
   * A home battery is not in the managed-devices map (its Managed state is the
   * battery-control setting), so it stays unranked, and inferred last, until
   * the owner places it; once it is ranked at the bottom, new devices are
   * inserted above it (`withMissingRanks`).
   *
   * The home batteries must be known too: while they are not, a battery at
   * the bottom reads as any other device and a new device's rank would be
   * saved below it. The write waits as it does for ownership.
   *
   * Device ownership must be settled first, Main included: a rank written into
   * the wrong home's catalog would outlive the boot window. Main first loads
   * before membership exists and is reloaded once membership is published
   * (`AppServiceWiring.initHomeMembership`); if ownership is not settled yet,
   * the write waits for the next capacity settings change, and the inferred
   * order applies until then.
   */
  private persistMissingRanks(freshness: Exclude<PrioritiesFreshness, 'retained'>): void {
    const membership = this.getMembership();
    if (!membership?.isOwnershipReady() || membership.hasPendingOwnershipGeneration()) return;
    const batteries = this.priorityDevices.readHomeBatteryDevices();
    if (batteries.status !== 'resolved') return;
    const ownsDevice = (deviceId: string): boolean => membership.getHomeIdForDevice(deviceId) === this.homeId;
    const managedDevices = this.getManagedDevices();
    const deviceIds = Object.keys(managedDevices).filter((deviceId) => (
      managedDevices[deviceId] === true && ownsDevice(deviceId)
    ));
    const { operatingMode, targets } = this.lastGood;
    const seedModes = freshness === 'never_written' ? Object.keys(targets) : [];
    const next = this.lastGood.modePriorityCatalog.withMissingRanks(
      deviceIds, seedModes, homeBatteryPredicate(batteries),
    );
    if (next === null) return;
    try {
      this.settings.set(homeScopedSettingsKey(CAPACITY_PRIORITIES, this.homeId), next);
    } catch (error) {
      this.getLogger().warn({ event: 'mode_priority_ranks_persist_failed', homeId: this.homeId, err: error });
      return;
    }
    const modePriorityCatalog = new ModePriorityCatalog(next);
    this.lastGood = {
      ...this.lastGood,
      modePriorityCatalog,
      priorities: modePriorityCatalog.resolveConfiguration({}, targets, operatingMode),
    };
    this.getLogger().info({ event: 'mode_priority_ranks_persisted', homeId: this.homeId, modes: Object.keys(next) });
  }

  private logFailure(error?: unknown): void {
    if (this.unavailable) return;
    this.unavailable = true;
    this.getLogger().warn({
      event: 'home_mode_catalog_unavailable',
      homeId: this.homeId,
      err: error,
    });
  }

  private logModeChange(): void {
    // Main mode changes use the global settings path; this edge event records
    // transitions between independently controlled per-home catalogs only.
    if (this.homeId === MAIN_HOME_ID || this.lastGood.operatingMode === this.lastLoggedMode) return;
    this.getLogger().info({
      event: 'home_operating_mode_changed',
      homeId: this.homeId,
      mode: this.lastGood.operatingMode,
      previousMode: this.lastLoggedMode,
      source: 'per_home',
    });
    this.lastLoggedMode = this.lastGood.operatingMode;
  }
}

export const createHomeModeCatalog = (
  homeId: HomeId,
  settings: SettingsPort,
  getMainSnapshot: () => HomeModeCatalogSnapshot,
  getManagedDevices: () => Readonly<Record<string, boolean>>,
  getMembership: () => HomeMembershipPort | undefined,
  getLogger: () => PinoLogger,
  priorityDevices: HomeModePriorityDevices,
): HomeModeCatalog => {
  const catalog = new HomeModeCatalogOwner(
    homeId, settings, getMainSnapshot, getManagedDevices, getMembership, getLogger, priorityDevices,
  );
  // Main has no registry insertion barrier. A sub-home is reloaded only after
  // HomeRuntimeRegistry has published its bundle, so marker-last writes cannot
  // synchronously re-enter reconciliation while that bundle is being built.
  if (homeId === MAIN_HOME_ID) catalog.reload();
  return catalog;
};

/**
 * Stateless device-support read. Unlike a bundle it has no last-good snapshot
 * to hold, so any malformed/failed initialized read is explicitly unavailable.
 */
export const readPersistedHomeModeCatalog = (
  settings: SettingsPort,
  homeId: HomeId,
  managedDevices: Readonly<Record<string, boolean>>,
  membership: HomeMembershipPort | undefined,
): PersistedHomeModeCatalogRead => {
  try {
    const initializationState = readInitializationState(settings, homeId);
    if (initializationState === 'unavailable') return { state: 'unavailable' };
    if (initializationState === 'legacy') return { state: 'legacy' };
    const snapshot = readCatalog(settings, homeId);
    return snapshot === null ? { state: 'unavailable' } : {
      state: 'resolved',
      snapshot: {
        ...snapshot,
        priorities: snapshot.modePriorityCatalog.resolveHomeConfiguration(
          managedDevices, snapshot.targets, snapshot.operatingMode, homeId, membership,
        ),
      },
    };
  } catch {
    return { state: 'unavailable' };
  }
};
