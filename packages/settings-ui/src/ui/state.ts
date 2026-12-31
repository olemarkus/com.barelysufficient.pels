import type { SettingsUiAppliance } from '../../../contracts/src/settingsUi/appliances.ts';
import type { ApplianceSettingsMap } from '../../../shared-domain/src/settings/applianceSettings.ts';
import type { EvSmartTaskSettings } from '../../../shared-domain/src/settings/evSmartTaskSettings.ts';
import { ModePriorityCatalog } from '../../../shared-domain/src/settings/modePriorities.ts';
import { uiHomeMembership } from './homeScopeMembership.ts';
import type { EvChargingSessionSmoothingSettings }
  from '../../../shared-domain/src/settings/evChargingSessionSmoothing.ts';
import type { DeviceStartPolicy } from '../../../shared-domain/src/settings/deviceStartPolicy.ts';
import type { DevicePhaseConnection } from '../../../shared-domain/src/settings/devicePhaseConnections.ts';
import type { TemperatureControlModes } from '../../../shared-domain/src/settings/temperatureControl.ts';
import type { DevicePowerControlModes } from '../../../shared-domain/src/settings/devicePowerControlModes.ts';
import {
  isBatteryControlEnabled,
  type BatteryControlDevices,
} from '../../../shared-domain/src/settings/batteryControlDevices.ts';
import { isHomeBatteryClassKey } from '../../../shared-domain/src/batteryOrSolarRole.ts';
import { isBatteryPowerLimitEnabled } from '../../../shared-domain/src/settings/batteryPowerLimit.ts';
import type {
  DecoratedDeviceSnapshot,
  DeviceControlProfiles,
  DeviceExpectedPowerOverrides,
  DeviceTargetPowerConfigs,
  EvBoostConfig,
  EvBoostSettings,
  EvChargeTargetSettings,
  EvCarAssociations,
  EvCarCurrentLimits,
  EvChargerCurrentLimits,
  MeasuredPowerObservedProbe,
  TemperatureBoostConfig,
  TemperatureBoostSettings,
} from '../../../contracts/src/types.ts';
import {
  createEmptyDeferredObjectiveRoster,
  isSmartTaskInProgress,
  isSmartTaskOpen,
} from '../../../shared-domain/src/settings/deferredObjectiveSettings.ts';
import type { DeferredObjectiveRoster } from '../../../contracts/src/deferredObjectiveSettings.ts';
import type {
  DeferredObjectiveLiveUpdate,
  OverviewDeferredObjectiveActivePlans,
  ResolvedDeferredObjectiveActivePlansV2,
} from '../../../contracts/src/deferredObjectiveActivePlans.ts';

import type {
  ChargerPhasePresets,
  SettingsUiBatteryState,
  SettingsUiDeviceSnapshot,
} from '../../../contracts/src/settingsUi/devices.ts';
import { DEFAULT_MODE_NAME } from '../../../shared-domain/src/modeLabels.ts';
import type { ConfiguredShedBehavior } from '../../../shared-domain/src/settings/shedBehaviors.ts';
import { DEFAULT_PRICE_OPTIMIZATION_CONFIG } from './priceOptimizationConfig.ts';
import type { PriceOptimizationConfig } from '../../../contracts/src/priceOptimizationSettings.ts';

export type SmartTaskReport = ResolvedDeferredObjectiveActivePlansV2 & { liveUpdate: DeferredObjectiveLiveUpdate };
const emptySmartTaskRoster = createEmptyDeferredObjectiveRoster();

export type { PriceOptimizationConfig } from '../../../contracts/src/priceOptimizationSettings.ts';

/**
 * Settings-UI device view: the decorated backend snapshot plus the UI's own
 * optimistic mirror of boost config. `temperatureBoost`/`evBoost` are NOT part
 * of the backend snapshot contract — the planner sources boost via the app
 * context (`ctx.get*BoostConfig`), and the UI's authoritative source is
 * `state.{temperature,ev}BoostSettings`. The device-detail handlers write these
 * onto the live device object optimistically after a successful settings write.
 *
 * Probe-widened with `MeasuredPowerObservedProbe`: the `/ui_devices` snapshot
 * physically carries the observed `measuredPowerKw` the base type omits
 * (measured-power-observed slice), which the device-control-profile and
 * target-power-config panes read.
 */
export type SettingsUiDeviceView = DecoratedDeviceSnapshot & MeasuredPowerObservedProbe & SettingsUiBatteryState
  & Pick<SettingsUiDeviceSnapshot, 'activeModeTemperature'> & {
    temperatureBoost?: TemperatureBoostConfig;
    evBoost?: EvBoostConfig;
  };

/** The battery Managed map as the UI read it; `unreadable` fails closed, as the runtime does. */
export type BatteryControlUiRead =
  | { status: 'resolved'; devices: BatteryControlDevices }
  | { status: 'unreadable' };

/** Whether a battery's Managed switch can be used: not while the stored map does not parse. */
export const isBatteryControlReadable = (): boolean => state.batteryControl.status === 'resolved';

export type UiState = {
  isBusy: boolean;
  initialLoadComplete: boolean;
  devicesReadState: 'loading' | 'unavailable' | 'resolved';
  // Compatibility view for panels whose only question is whether a good list exists.
  devicesLoaded: boolean;
  devicesLoading: boolean;
  dryRun: boolean;
  // The currently shown panel (top tab or settings sub-section `data-panel`).
  // Updated from `showTab`'s `pels:tab-shown` event (wired in boot); the global
  // simulation banner reads it so it can suppress itself on the Simulation-mode
  // settings page, whose own toggle is the single control there.
  activePanel: string;
  capacityPriorities: Record<string, Record<string, number>>;
  modePriorityCatalog: ModePriorityCatalog;
  // The home whose complete mode catalog currently backs the shared mode maps.
  // `null` while a scope change is loading, so no consumer can mistake stale
  // maps for the newly selected area's catalog.
  loadedModeHomeId: string | null;
  activeMode: string;
  editingMode: string;
  latestDevices: SettingsUiDeviceView[];
  modeTargets: Record<string, Record<string, number>>;
  controllableMap: Record<string, boolean>;
  managedMap: Record<string, boolean>;
  /**
   * Whether the per-device setting maps above and below (`controllableMap`,
   * `respectExternalOffMap`, `deviceStartPolicyMap`, …) hold a read. They start
   * empty, which reads exactly like a home where no device has Power-limit
   * control, so a consumer that states what those settings do asks this first.
   */
  deviceSettingMapsLoaded: boolean;
  /**
   * A home battery's Managed toggle (`battery_control_devices`): `true` = on,
   * absent or `false` = off. `unreadable` when the stored value does not parse: the
   * runtime then treats every battery as unmanaged, and so does the UI.
   */
  batteryControl: BatteryControlUiRead;
  budgetExemptMap: Record<string, boolean>;
  respectExternalOffMap: Record<string, boolean>;
  devicePhaseConnectionMap: Record<string, DevicePhaseConnection>;
  chargingPhaseSettings: import('../../../contracts/src/chargingPhases.ts').ChargingPhaseSettingsMap;
  mainFuseSupply: unknown;
  deviceStartPolicyMap: Record<string, DeviceStartPolicy>;
  temperatureControlModes: TemperatureControlModes;
  temperatureControlDisabledMap: Record<string, boolean>;
  nativeWiringMap: Record<string, boolean>;
  deviceControlProfiles: DeviceControlProfiles;
  deviceTargetPowerConfigs: DeviceTargetPowerConfigs;
  devicePowerControlModes: DevicePowerControlModes;
  devicePowerControlModesLoaded: boolean;
  // Stored expected-power figures, as persisted (kW). The "Power when running"
  // field writes them for a device without on/off control that has a power
  // reading; on a relay without a reading one prefills a last-resort maximum.
  deviceExpectedPowerOverrides: DeviceExpectedPowerOverrides;
  modeAliases: Record<string, string>;
  shedBehaviors: Record<string, ConfiguredShedBehavior>;
  /** Whether `shedBehaviors` holds a read; it starts empty, which reads as "no limit saved". */
  shedBehaviorsLoaded: boolean;
  temperatureBoostSettings: TemperatureBoostSettings;
  evBoostSettings: EvBoostSettings;
  evSmartTaskSettings: Record<string, EvSmartTaskSettings>;
  evChargingSessionSmoothingSettings: EvChargingSessionSmoothingSettings;
  /** Whether `evChargingSessionSmoothingSettings` holds a read; it starts empty, which reads as "every charger off". */
  evChargingSessionSmoothingLoaded: boolean;
  evChargeTargetSettings: EvChargeTargetSettings;
  evChargeTargetSettingsLoaded: boolean;
  evCarAssociations: EvCarAssociations;
  evCarAssociationsLoaded: boolean;
  evCarCurrentLimits: EvCarCurrentLimits;
  evCarCurrentLimitsLoaded: boolean;
  evChargerCurrentLimits: EvChargerCurrentLimits;
  evChargerCurrentLimitsLoaded: boolean;
  smartTaskReport: SmartTaskReport | null | undefined;
  // Retain existing task protections when the runtime reports an unavailable roster.
  smartTaskRosterFallback: DeferredObjectiveRoster | null;
  readonly deferredObjectiveSettings: DeferredObjectiveRoster;
  readonly deferredObjectiveSettingsReadState: 'loading' | 'ready' | 'unavailable';
  readonly deferredObjectiveActivePlans: OverviewDeferredObjectiveActivePlans | null;
  priceOptimizationSettings: Record<string, PriceOptimizationConfig>;
  // Whether `priceOptimizationSettings` holds a read: it starts empty, which
  // reads like no device opted into price or solar surplus.
  priceOptimizationSettingsLoaded: boolean;
  // Home-level: true when an auto-tracked solar/PV device is present (from the
  // `/ui_devices` payload). The per-device "Use solar surplus" control is hidden
  // unless this OR `hasExhibitedExport` is true — the feature is meaningless in a
  // home that does not export.
  hasManagedSolarDevice: boolean;
  /** Homey itself lists no devices (from the `/ui_devices` payload). */
  homeyHasNoDevices: boolean;
  // Home-level: true when the home has exhibited material accumulated grid export
  // (from the `/ui_devices` payload) even without a role-detected solar device —
  // the meter-only PV case. Also unlocks the "Use solar surplus" control.
  hasExhibitedExport: boolean;
  // Home-level: true when the surplus ENGINE can act here — the home has
  // recorded ANY grid export, or its curtailment estimator can contribute (from
  // the `/ui_devices` payload). A strictly WEAKER export bar than
  // `hasExhibitedExport`'s 1 kWh floor; do not collapse the two. Distinct from
  // the two flags above, which
  // also unlock the export-PRICE section and therefore say nothing about the
  // pool. Gates the "Use solar surplus" control on its own, because the runtime
  // declines the posture without it: offering the toggle here would let a user
  // switch on a feature that cannot engage.
  surplusPoolReachable: boolean;
  // The appliances PELS starts once at a cheap time, from a whole-home
  // `/ui_devices` read (`appliances.tsx`); a scoped read clears them. Their
  // settings come from `appliance_settings`.
  appliances: SettingsUiAppliance[];
  applianceSettings: ApplianceSettingsMap;
  // How each charger's own app reports it is wired, from the `/ui_devices`
  // payload; only reporting chargers are keys. Read once, when the owner turns
  // Managed on, to pick a starting control mode (`applyManagedOptInControlMode`).
  chargerPhasePresets: ChargerPhasePresets;
  // One entry per meter area (maintained by capacity.ts's roster+flag
  // refresh). `simulating` is the area's resolved `capacity_dry_run:<homeId>`
  // flag; `null` = no resolved value this session — a transient read miss or a
  // malformed persisted value with nothing last-good to keep (the refresh
  // preserves an area's last resolved value across bad reads, and an unknown
  // joins no aggregate claim). Together with `dryRun` this is the aggregate
  // simulation posture the global banner and the Settings hub chip render.
  // Empty until areas exist.
  meterAreaSimulation: MeterAreaSimulationEntry[];
};

// The posture snapshot entry for one meter area. Keyed by `homeId` so
// a refresh can match an area across renames when it keeps last-good values.
export type MeterAreaSimulationEntry = {
  homeId: string;
  name: string;
  simulating: boolean | null;
};

export const defaultPriceOptimizationConfig: PriceOptimizationConfig = {
  ...DEFAULT_PRICE_OPTIMIZATION_CONFIG,
};


export const state: UiState = {
  isBusy: false,
  initialLoadComplete: false,
  devicesReadState: 'loading',
  get devicesLoaded() { return this.devicesReadState === 'resolved'; },
  set devicesLoaded(value) { this.devicesReadState = value ? 'resolved' : 'loading'; },
  devicesLoading: false,
  dryRun: false,
  activePanel: 'overview',
  modePriorityCatalog: new ModePriorityCatalog(),
  get capacityPriorities() {
    return this.modePriorityCatalog.resolveHomeConfiguration(
      this.managedMap, this.modeTargets, this.activeMode, this.loadedModeHomeId ?? 'main', uiHomeMembership,
    );
  },
  set capacityPriorities(value) { this.modePriorityCatalog = new ModePriorityCatalog(value); },
  loadedModeHomeId: null,
  activeMode: DEFAULT_MODE_NAME,
  editingMode: DEFAULT_MODE_NAME,
  latestDevices: [],
  modeTargets: {},
  controllableMap: {},
  managedMap: {},
  deviceSettingMapsLoaded: false,
  batteryControl: { status: 'resolved', devices: {} },
  budgetExemptMap: {},
  respectExternalOffMap: {},
  devicePhaseConnectionMap: {},
  chargingPhaseSettings: {},
  mainFuseSupply: null,
  deviceStartPolicyMap: {},
  temperatureControlModes: {},
  temperatureControlDisabledMap: {},
  nativeWiringMap: {},
  deviceControlProfiles: {},
  deviceTargetPowerConfigs: {},
  devicePowerControlModes: {},
  devicePowerControlModesLoaded: false,
  deviceExpectedPowerOverrides: {},
  modeAliases: {},
  shedBehaviors: {},
  shedBehaviorsLoaded: false,
  temperatureBoostSettings: {},
  evBoostSettings: {},
  evSmartTaskSettings: {},
  evChargingSessionSmoothingSettings: {},
  evChargingSessionSmoothingLoaded: false,
  evChargeTargetSettings: {},
  evChargeTargetSettingsLoaded: false,
  evCarAssociations: {},
  evCarAssociationsLoaded: false,
  evCarCurrentLimits: {},
  evCarCurrentLimitsLoaded: false,
  evChargerCurrentLimits: {},
  evChargerCurrentLimitsLoaded: false,
  smartTaskReport: undefined,
  smartTaskRosterFallback: null,
  get deferredObjectiveSettings() {
    return currentSmartTaskRoster() ?? state.smartTaskRosterFallback ?? emptySmartTaskRoster;
  },
  get deferredObjectiveSettingsReadState() {
    if (state.smartTaskReport === undefined) return 'loading';
    return currentSmartTaskRoster() ? 'ready' : 'unavailable';
  },
  get deferredObjectiveActivePlans() {
    return state.smartTaskReport ?? null;
  },
  priceOptimizationSettings: {},
  priceOptimizationSettingsLoaded: false,
  hasManagedSolarDevice: false,
  homeyHasNoDevices: false,
  hasExhibitedExport: false,
  surplusPoolReachable: false,
  appliances: [],
  applianceSettings: {},
  chargerPhasePresets: {},
  meterAreaSimulation: [],
};

/**
 * The listed device with this id, read from `state.latestDevices` when called.
 * A handler that runs after a refresh replaced the list calls it then, so it
 * sees the device as the refresh left it.
 */
export const findLatestDevice = (deviceId: string): SettingsUiDeviceView | null => (
  state.latestDevices.find((device) => device.id === deviceId) ?? null
);

/** Whether this listed device is a home battery, whose Managed toggle is its own setting. */
export const isHomeBatteryDeviceId = (deviceId: string): boolean => (
  isHomeBatteryClassKey(state.latestDevices.find((device) => device.id === deviceId)?.deviceClass)
);

export const resolveManagedState = (deviceId: string): boolean => {
  if (isHomeBatteryDeviceId(deviceId)) {
    const read = state.batteryControl;
    return read.status === 'resolved' && isBatteryControlEnabled(read.devices, deviceId);
  }
  return state.managedMap[deviceId] === true;
};

/**
 * A home battery's Power-limit control switch, on its device page and in the
 * device list: read through the battery's own gate (absent = on), never as a
 * load's `controllable_devices[id] === true`. It reads off while the battery
 * is not managed: PELS then leaves the battery alone, so nothing is limited.
 */
export const resolveBatteryPowerLimitOn = (deviceId: string): boolean => (
  resolveManagedState(deviceId) && isBatteryPowerLimitEnabled(state.controllableMap, deviceId)
);

export const currentSmartTaskRoster = (): DeferredObjectiveRoster | null => (
  state.smartTaskReport?.liveUpdate.roster ?? null
);

// One resolver for "does this device carry a standing smart task right now" —
// previously five hand-copies (Overview card chip, hero, and three Setup-row
// gates) held equal only by comments.
export const hasActiveDeadlineObjective = (deviceId: string, nowMs: number = Date.now()): boolean => {
  const entry = state.deferredObjectiveSettings.objectivesByDeviceId[deviceId];
  return entry !== undefined && isSmartTaskInProgress(entry, nowMs);
};

// Open, not just in progress: a paused task whose ready-by is still ahead
// counts, because a device carries one task at a time (`isSmartTaskOpen`).
export const hasOpenSmartTask = (deviceId: string, nowMs: number = Date.now()): boolean => {
  const entry = state.deferredObjectiveSettings.objectivesByDeviceId[deviceId];
  return entry !== undefined && isSmartTaskOpen(entry, nowMs);
};

// "This home has solar surfaces at all" — a role-detected solar/PV device OR a
// meter-only PV home that has exhibited material grid export. Neither is gated
// on the power source: both sources report signed net, so a flow home exports on
// the same evidence as a Homey Energy one.
//
// Used to show solar-specific setup and forecast guidance.
export const resolveHomeExhibitsSolar = (): boolean => (
  state.hasManagedSolarDevice || state.hasExhibitedExport
);

const resolveHomeHasManagedDrivableBattery = (): boolean => (
  state.latestDevices.some((device) => (
    isHomeBatteryClassKey(device.deviceClass) && device.batteryControl === 'drivable'
    && resolveManagedState(device.id)
  ))
);

// The per-device "Use solar surplus" control, which needs a pool the engine can
// actually allocate from — a strictly narrower question than having solar.
// Kept separate rather than folded into the flag above because the two diverge
// on a real home: a flow install whose Flow predates signed watts has a solar
// device and can price its export, yet its net never goes negative, so no
// surplus can ever arrive.
//
// The two modalities behind this one control fail differently, and only one is
// dangerous. A BINARY dump load stamped `surplusOnly` on an unreachable pool is
// held OFF forever, so the runtime declines that stamp outright. A TEMPERATURE
// device's lift is not gated in the runtime at all — it simply never engages,
// because engaging needs surplus. So this flag is a correctness gate for the
// first and an honesty gate for the second: do not offer a switch that cannot
// do anything. Both keep an opted-in escape hatch so a setting stored before
// the gate existed stays visible and clearable.
//
// A solar home with a home battery PELS manages and can drive needs no export
// history first. The battery's own zero-export mode soaks the surplus, so the
// meter shows no export until PELS drives the battery; from then its charge is
// in the surplus pool for the devices ranked above it (`composeSurplusPool`),
// and its first exported sample arms the runtime latch.
export const resolveSurplusControlAvailable = (): boolean => (
  state.surplusPoolReachable || (resolveHomeExhibitsSolar() && resolveHomeHasManagedDrivableBattery())
);

// Whether setup treats the home as one with solar: any evidence of it. The flag
// above joins the presence test because its export latch is durable, while the
// 1 kWh export total behind `hasExhibitedExport` restarts with usage history; a
// meter-only solar home must not lose its solar while its controls are on offer.
export const resolveHomeHasSolar = (): boolean => (
  resolveHomeExhibitsSolar() || resolveSurplusControlAvailable()
);

// Whether PELS can see when the panels stop: a solar device in Homey reports
// production. A home that shows solar only through its meter's export cannot
// tell, so "Charge from the grid when the panels stop" would never act there.
export const resolveSolarProductionReadable = (): boolean => state.hasManagedSolarDevice;

// A home with solar that has not shown its first surplus: solar control is on
// its way, not broken. An evening or winter install simply has not had one yet.
export const resolveSolarSurplusPending = (): boolean => (
  state.devicesLoaded && resolveHomeHasSolar() && !resolveSurplusControlAvailable()
);

// Worded like the solar suggestion, so it holds for a home that curtails instead
// of exporting. Setup and the device page both say it.
export const SOLAR_SURPLUS_PENDING = 'Solar control is available once PELS sees your solar produce more than '
  + 'the home is using.';

// Flow meters must preserve the export sign for the first surplus to be seen.
export const resolveSolarSurplusPendingNote = (usesFlowMeter: boolean): string => (
  usesFlowMeter
    ? `${SOLAR_SURPLUS_PENDING} Your Flow must send net import, negative when exporting.`
    : SOLAR_SURPLUS_PENDING
);

export const resolveMissingSolarSurplusNote = (withoutMeter: boolean, usesFlowMeter: boolean): string => {
  if (withoutMeter) {
    return 'To use solar surplus without a whole-home meter, add your solar panels or inverter to Homey.';
  }
  if (resolveHomeHasSolar()) return resolveSolarSurplusPendingNote(usesFlowMeter);
  const note = 'If you have solar, use a whole-home meter that reports grid export. '
    + 'Solar control is available once PELS sees export.';
  return usesFlowMeter ? `${note} Your Flow must send net import, negative when exporting.` : note;
};
