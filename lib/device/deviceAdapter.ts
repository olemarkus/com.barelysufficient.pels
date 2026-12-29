import type { CurrentActionReceipt } from '../ports/steppedLoadWrite';
import type { AppActionControlTarget } from '../ports/storageCommand';
import type { HubHomeLocation } from './hubHomeLocation';
import type { ChargingCurrentSetup, ChargingMissingCompanion } from '../../packages/contracts/src/chargingControl';
import type {
  CurrentLadderProfile, DeviceControlAdapterSnapshot, HomeBatteryClaimCapabilityId, HomeBatteryClaimRejection,
  HomeBatteryMeterModes, HomeBatteryObserveOnlyReason, HomeBatterySetpointRange, SteppedLoadProfile, SteppedLoadStep,
  MeasuredPowerObservedProbe, TargetPowerSteppedLoadConfig, TargetPowerSteppedLoadPreset,
} from '../../packages/contracts/src/types';
import type {
  BatteryCommandPacing, BatteryUnobservedCause, HomeBatteryControlMode,
} from '../ports/batteryControlOwner';
import type { TargetPowerConfigWithReachability } from './targetPowerReachability';
import type { HomeyDeviceLike } from '../utils/types';
import type { DeviceReportSettings } from './deviceReportSettings';
import type { DeviceCapabilityMap } from './managerControl';
import type { TransportDeviceSnapshot } from './transportDeviceSnapshot';
import type { ChargingPhaseCommand, ChargingPhaseDevice } from '../ports/chargingPhases';
import type { ChargingPhaseCount, ChargingPhaseReading } from '../../packages/contracts/src/chargingPhases';
import type { MeterMonthlyPeakRead } from '../ports/homeMeterReadings';
import type { InverterZeroExportBinding } from './inverterZeroExportBinding';
import type { ApplianceProgramObservation } from '../ports/appliance';

/**
 * One app action card run on one device, as an integration states it: the
 * card's id within its app (`actionId`), the device it acts on, and its own
 * arguments, without the device argument. Common transport resolves it against
 * the card inventory (`resolveDeviceActionCard`).
 */
export type DeviceActionStep = {
  deviceId: string;
  actionId: string;
  args: Readonly<Record<string, unknown>>;
};

/**
 * What a charger's own app says about how the charger is wired, as an EV
 * control mode.
 *
 * This describes the INSTALLATION, not the charging session: a car that only
 * charges on one phase draws one phase from a three-phase charger. So a report
 * is only ever a starting point, written once when the owner opts the charger
 * in and never kept in sync; the owner's choice and the "Set EV charging
 * phase" Flow card, which exists to follow the car, own the saved mode from
 * then on.
 *
 * Only a report that names the phase count is `reported`. No report, a grid
 * type not yet detected, unsupported IT three-phase, and a two-phase or faulted installation are all
 * `not_reported`, and the owner picks, rather than PELS guessing a phase count
 * that could understate what the charger draws.
 */
export type ChargerPhaseReport =
  | { kind: 'reported'; preset: TargetPowerSteppedLoadPreset }
  | { kind: 'not_reported' };

/** Where a car is. No value is unknown: the car reports neither, or PELS has no home to compare with. */
export type CarPresence = 'home' | 'away';

/** A real app surface: the integration resolves reads, profiles and commands; transport owns I/O. */
export type ChargingPhaseBinding = {
  appUri: string;
  read(device: HomeyDeviceLike): Pick<ChargingPhaseDevice,
    'forceSinglePhase' | 'forceSinglePhaseObservedAtMs' | 'currentLimitA' | 'minimumCurrentA'
    | 'maximumCurrentA' | 'powers' | 'phaseVoltagesV' | 'totalPower'> | undefined;
  missingReadings(device: HomeyDeviceLike): readonly ChargingPhaseReading[];
  profile(device: HomeyDeviceLike, phases: ChargingPhaseCount): CurrentLadderProfile | undefined;
  command(device: HomeyDeviceLike, command: ChargingPhaseCommand): ChargingPhaseDelivery;
};

export type ChargingPhaseDelivery =
  | { kind: 'capabilities'; writes: readonly CapabilityWrite[] }
  | { kind: 'app_action'; step: DeviceActionStep };
/**
 * Where an integration exposes its current ceiling: a capability, written
 * directly when the installed app declares it writable, or only the app's
 * action card.
 */
export type ChargingCurrentSurface =
  | { kind: 'capability'; capabilityId: string; writable: boolean }
  | { kind: 'action_only' };

/** A resolved command binding, separate from the charger's binary switch. */
export type ChargingCurrentBinding = {
  deviceId: string;
  current: ChargingCurrentSurface;
  /** Whether PELS supports executing the app action for this current binding. */
  supportsAppAction: boolean;
  /** A successful action response is the setting confirmation for this binding. */
  actionConfirmation?: { kind: 'waiting' } | { kind: 'available'; ceilingA: number };
  actionId: string;
  additionalFlowWrites?: readonly string[];
  /**
   * Per-device capability geometry for a shared-circuit route.
   * The inventory session separately verifies membership and selects the main.
   */
  sharedCircuit?: { kind: 'unavailable' } | { kind: 'available'; maxA: number; wattsPerAmp: number };
  appUri: string;
  /** What one current command reaches: a car, a whole installation, or this charger alone. */
  scope: { kind: 'vehicle' } | { kind: 'installation'; installationId: string } | { kind: 'charger' };
  sharesInstallation(device: HomeyDeviceLike): boolean;
  currentArguments(currentA: number): Readonly<Record<string, unknown>>;
};

export type CapabilityWrite = { capabilityId: string; value: unknown };
export type CapabilityUpdate = CapabilityWrite;
/** A live report's view, and its capability and value as that view reads them (`DeviceAdapter.routeReport`). */
export type CapabilityRoute = { deviceId: string; capabilityId: string; value: unknown };
export type AdapterSnapshot = Pick<TransportDeviceSnapshot,
  'controlAdapter' | 'capabilities' | 'binaryControl' | 'evChargingState' | 'reportedStepId' | 'steppedLoadProfile'
  | 'automaticPowerControl' | 'targetPowerConfig'>;
export type AdapterObservation = Pick<TransportDeviceSnapshot, 'controlAdapter' | 'capabilities'>;
/** A parsed device a session may claim, by its surface or by the identity it has observed. */
export type AdapterControlTarget = AdapterObservation & Pick<TransportDeviceSnapshot, 'id'>;
export type DeviceReadRule = 'boolean' | 'number' | 'string' | ((value: unknown) => boolean);
export type DeviceReadRules = Readonly<Record<string, DeviceReadRule>>;
export type DeviceEvOverlay = { capabilities: string[]; capabilityObj: DeviceCapabilityMap } & (
  | { kind: 'standard' }
  | { kind: 'adapted'; controlAdapter: DeviceControlAdapterSnapshot;
      binaryTarget: BinaryTarget }
);
export type BinaryTarget =
  | { kind: 'canonical' }
  | { kind: 'capability'; writeCapabilityId: string; observationCapabilityId: string };
/** What a switch request sends: a capability write, or no device command at all. */
export type SwitchWrite =
  | { kind: 'write'; write: CapabilityWrite; readBackAsWritten: boolean }
  | { kind: 'none' };

/**
 * Canonical amp observation an integration adds to its overlay and control
 * events when the device echoes the current it accepted as its setting, while
 * its settled reading (`available_installation_current`) still waits for the
 * device's own draw reports. Common transport resolves it to an
 * `acknowledgedStep`; it never confirms a step on its own.
 */
export const ACKNOWLEDGED_CURRENT_CAPABILITY_ID = 'pels_acknowledged_current';

export const AVAILABLE_INSTALLATION_CURRENT_CAPABILITY_ID = 'available_installation_current';

/** A native current control is a real device capability, not a vendor identity. */
export type NativeCurrentControl = {
  capabilityId: string;
  writeCapabilities: readonly string[];
  minimumChargingA: number;
  accepts(device: HomeyDeviceLike, values: DeviceCapabilityMap): boolean;
  /** Physical levels derived from the integration's settings and current limits. */
  automaticProfile(device: HomeyDeviceLike, values: DeviceCapabilityMap): SteppedLoadProfile | undefined;
  stepObservations(profile: SteppedLoadProfile, capabilities: DeviceCapabilityMap): readonly string[];
};

/**
 * A device whose app steps its heating elements through one capability's
 * levels (`max_power_*`). The ladder is the planning power of each level, or
 * none when the device's levels cannot be sized.
 */
export type NativeLevelControl = {
  capabilityId: string;
  ladder(device: HomeyDeviceLike): SteppedLoadProfile | undefined;
};

/**
 * A claim capability a home battery's app offers: the value that hands the
 * battery to Homey (and so to PELS), and what a write the app rejected means
 * (`HomeBatteryControlSurface` claim `rejection`).
 */
export type HomeBatteryClaimBinding = {
  capabilityId: HomeBatteryClaimCapabilityId;
  homeyValue: string;
  rejection: HomeBatteryClaimRejection;
};

/** The `target_power` edges a driver leaves out are read as these, W, in the app's own sign. */
export type TargetPowerDefaults = { minW: number; maxW: number; stepW: number };

/**
 * How PELS drives a home battery, as its integration states it
 * (`notes/battery-vendor-bindings.md`). Common transport resolves the control
 * surface and the storage writes against it and names no app.
 *
 * `capability`: a writable signed `target_power`, taken over through the
 * first claim capability in `claims` that the battery declares setable with
 * its Homey value.
 * - `setpointSign`: `1` when a positive `target_power` charges (Homey's sign),
 *   `-1` when the app reads a positive value as discharge. PELS's own sign
 *   (positive charges) is kept everywhere above the transport; the declared
 *   range is flipped into it at parse and each setpoint back out at write.
 *   `measure_power` is not part of the binding: Homey's sign (positive
 *   charging) is what every battery app reports there.
 * - `rangeDefaults`: the edges read for a driver that declares none. Homey
 *   fills an undeclared edge with its own default, which reads as undeclared.
 * - `zeroSetpointW`: what PELS writes, in its own sign, for a 0 W setpoint:
 *   `0`, unless the app reads an exact 0 as one of its own modes. A hand-back
 *   still writes an exact 0.
 */
export type HomeBatteryCapabilityBinding = {
  kind: 'capability';
  claims: readonly HomeBatteryClaimBinding[];
  setpointSign: 1 | -1;
  rangeDefaults: TargetPowerDefaults;
  zeroSetpointW: number;
  /** The claim mode reported after the exact 0 W of a hand-back. */
  releaseZeroMode?: string;
};

/**
 * How long one command lasts in the battery's app: until the next one
 * (`persistent`), or `lifetimeMs` after it was sent, when the app's own
 * countdown, or its own policy, drops it (`expires`). PELS sends an expiring
 * command again well before it runs out (`lib/executor/batteryExecutor.ts`).
 */
export type HomeBatteryCommandLifetime = { kind: 'persistent' } | { kind: 'expires'; lifetimeMs: number };

/**
 * A battery's app actions, resolved for one battery: the signed range PELS
 * may command, in PELS's sign, and the cards that carry each command out, in
 * order. `command` takes a setpoint already on the range's grid: positive
 * charges, negative discharges, 0 holds the battery idle under PELS. Every step
 * names a card id within the binding's app and the device it runs on; the host checks each against the
 * installed cards before PELS may drive the battery.
 */
export type HomeBatteryActions = {
  /** Only ranges enforced by a device-side timer qualify for autonomous battery scheduling. */
  forcedLeases?: import('../ports/batteryCommandLease').BatteryCommandLeases;
  target: AppActionControlTarget;
  range: HomeBatterySetpointRange;
  command(setpointW: number, leaseMs?: number): readonly DeviceActionStep[];
};

/**
 * The actions an integration resolved for a battery, or why it has none
 * (`reasonCode`: the integration's own words, logged, never matched).
 */
export type HomeBatteryTargetResolution =
  | { kind: 'resolved'; target: AppActionControlTarget }
  | { kind: 'unavailable'; reasonCode: string };

export type HomeBatteryActionsResolution =
  | { kind: 'resolved'; actions: HomeBatteryActions }
  | { kind: 'unavailable'; reasonCode: string };

/**
 * `app_actions`: a battery whose app offers control only through its own Flow
 * action cards. PELS runs them with the owner's Homey API key
 * (`HomeyActionAccess`), so the battery is drivable only while that key may
 * run Flow actions. The app reports no claim PELS could observe: PELS's own
 * claim record is the claim, and a takeover in the battery's app cannot be
 * seen.
 * - `appUri`: the battery's Homey app (`homey:app:<id>`), whose app-level
 *   cards are `<appUri>:<actionId>`.
 * - `commandLifetime`: how long the command for `setpointW` (PELS's sign, on
 *   the range's grid) lasts. An app may keep some commands and drop others.
 * - `resolve`: the actions for `device`, from the host's last full device
 *   inventory (`devices`, every device Homey lists, for an app whose control
 *   sits on a sibling device), or why there are none.
 * - `readControlMode`: who the app reports running the battery's `target`
 *   (`HomeBatteryControlMode`), for an app that reports it; without one the
 *   mode reads `unreported`.
 */
export type HomeBatteryActionBinding = {
  kind: 'app_actions';
  appUri: string;
  /**
   * What it means when its app lists the battery's readings and fills none:
   * `local_api_off` for an app that reads the battery over its local API,
   * which reports nothing until that API is on; `no_readings` otherwise.
   */
  noReadingsCause: Exclude<BatteryUnobservedCause, 'unknown'>;
  commandLifetime(setpointW: number): HomeBatteryCommandLifetime;
  /** How soon the battery's app takes a new command; `unpaced` unless it asks for few control writes. */
  commandPacing: BatteryCommandPacing;
  resolve(device: HomeyDeviceLike, devices: readonly HomeyDeviceLike[]): HomeBatteryActionsResolution;
  /** Hand-back is independent of the command range and admission gates. */
  resolveTarget(device: HomeyDeviceLike, devices: readonly HomeyDeviceLike[]): HomeBatteryTargetResolution;
  /** Its own mode can take over unrestricted meter balancing. */
  ownModeBalancesMeter: boolean;
  readControlMode?(target: AppActionControlTarget, devices: readonly HomeyDeviceLike[]): HomeBatteryControlMode;
  /** Optional read action that refreshes the app’s reported mode after a mode command. */
  modeObservation?(target: AppActionControlTarget): DeviceActionStep;
  /**
   * The cards that return the recorded `target` to its own mode. `devices` is
   * the same inventory as `resolve`'s, for an app whose card depends on which
   * driver the target device runs.
   */
  handBack(target: AppActionControlTarget, devices: readonly HomeyDeviceLike[]): readonly DeviceActionStep[];
};

/**
 * `meter_modes`: a battery with no power setpoint that follows the whole-home
 * meter in a mode PELS writes to its claim capability (`HomeBatteryResponse`
 * `follows_meter`). PELS records the mode it held before the first write and
 * restores it on hand-back, as for any claim capability.
 * - `modes`: the claim capability's value for each kind of command.
 * - `resolvePowers`: the most the battery discharges and charges, W, from its
 *   own reads; the charge power is also its one grid-charge power. `undefined`
 *   while the device reports neither, when PELS only watches it.
 */
export type HomeBatteryModeBinding = {
  kind: 'meter_modes';
  claimCapabilityId: HomeBatteryClaimCapabilityId;
  rejection: HomeBatteryClaimRejection;
  modes: Omit<HomeBatteryMeterModes, 'gridChargeW' | 'gridChargingModes'>;
  /**
   * Its own modes, beyond `modes.chargeGrid`, that may charge from the grid
   * (`HomeBatteryMeterModes.gridChargingModes`).
   */
  ownGridChargingModes: readonly string[];
  resolvePowers(capabilityObj: DeviceCapabilityMap): { maxDischargeW: number; maxChargeW: number } | undefined;
};

/**
 * `watch_only`: a driver that PELS observes. A `device_only` view can overlap
 * another battery reading, so it is shown individually and excluded from home totals.
 */
export type HomeBatteryWatchOnlyBinding = {
  kind: 'watch_only';
  reason: Extract<HomeBatteryObserveOnlyReason, 'controlled_through_local_device' | 'device_only'>;
};

export type HomeBatteryBinding =
  | HomeBatteryCapabilityBinding | HomeBatteryActionBinding | HomeBatteryModeBinding | HomeBatteryWatchOnlyBinding;

/** The host owns I/O; an integration owns the meaning of its reads and writes. */
/** The app action card that wakes a car, for an app that offers one. */
export type CarWakeAction = { kind: 'none' } | { kind: 'app_action'; appUri: string; step: DeviceActionStep };

/**
 * A household appliance whose app starts (and maybe pauses and resumes) its
 * selected program through Flow action cards (`applianceAppActions.ts`). The
 * integration reads its program and names its cards; the host owns I/O. PELS
 * never stops a program and never writes the appliance's `onoff`.
 */
export type ApplianceBinding =
  | { kind: 'none' }
  | {
    kind: 'appliance';
    appUri: string;
    readProgram(device: HomeyDeviceLike): ApplianceProgramObservation;
    /** Its app shows an owner's stop apart from a program in progress. */
    showsOwnerStop: boolean;
    start: DeviceActionStep;
    pauseResume: { kind: 'none' } | { kind: 'cards'; pause: DeviceActionStep; resume: DeviceActionStep };
  };

export type DeviceAdapter = {
  matches(device: HomeyDeviceLike): boolean;
  matchesCapabilities(capabilities: readonly string[]): boolean;
  identity(device: HomeyDeviceLike): HomeyDeviceLike;
  overlay(device: HomeyDeviceLike, capabilities: string[], values: DeviceCapabilityMap): DeviceEvOverlay;
  /** Resolve owner configuration against the physical target-power control. */
  configureTargetPower(
    device: HomeyDeviceLike, config: TargetPowerConfigWithReachability,
  ): TargetPowerConfigWithReachability;
  /** Convert vendor target watts into the configured planning units. */
  targetPowerReading(device: HomeyDeviceLike, config: TargetPowerSteppedLoadConfig, value: number): number;
  stepCommand(device: HomeyDeviceLike, step: SteppedLoadStep, command: CapabilityWrite): CapabilityWrite;
  stepActivationOrder: 'current_before_start' | 'start_before_current';
  /**
   * One live report as PELS reads it, for every device the adapter matches. `device` is the
   * device's last accepted read with this report already applied.
   */
  normalize(
    snapshot: AdapterSnapshot, capabilityId: string, value: unknown, device: HomeyDeviceLike,
  ): CapabilityUpdate[];
  observation(device: HomeyDeviceLike): DeviceCapabilityMap;
  finalizeObservation(
    control: DeviceControlAdapterSnapshot,
    capabilities: readonly string[],
    values: DeviceCapabilityMap,
  ): DeviceCapabilityMap;
  readRules(device: HomeyDeviceLike): DeviceReadRules;
  /**
   * Capabilities the app empties to say the value does not apply now, such as
   * the target of a thermostat that is off. An empty one is no reading: the last
   * accepted value stays, as `resolveDeviceRead` and `isWithheldCapabilityReport` hold it.
   */
  clearedReadings: readonly string[];
  retainsPlugObservation(device: HomeyDeviceLike): boolean;
  phaseReport(device: HomeyDeviceLike): ChargerPhaseReport;
  currentBindings(device: HomeyDeviceLike): ChargingCurrentBinding[];
  /**
   * The level a shared charging installation is held at, in watts on the
   * device's own watt ladder, read from `device` as the main of a charging
   * installation (`ChargingInstallationMembership`). `undefined` when the
   * integration has no installation level or cannot read it now.
   */
  installationLevelW(device: HomeyDeviceLike): number | undefined;
  /** Conversion supplied by an installation that reports its current as a watt target. */
  installationWattsPerAmp(device: HomeyDeviceLike): number | undefined;
  phaseBindings(device: HomeyDeviceLike): readonly ChargingPhaseBinding[];
  nativeCurrentControls: readonly NativeCurrentControl[];
  nativeLevelControls: readonly NativeLevelControl[];
  /** How PELS drives this device when it is a home battery; read only for a battery. */
  homeBatteryBinding(device: HomeyDeviceLike): HomeBatteryBinding;
  /** How the inverter's own app holds export at zero (`inverterAppActions.ts`). */
  inverterZeroExportBinding(device: HomeyDeviceLike): InverterZeroExportBinding;
  /** The vehicle limit write that lets a matched charger set the actual rate. */
  vehicleCurrentHandoff(device: HomeyDeviceLike): CapabilityWrite | undefined;
  /** How this device is woken when it is a car (`carWakeHost.ts`). */
  carWakeAction(device: HomeyDeviceLike): CarWakeAction;
  /** How PELS starts this device's program when it is an appliance (`applianceAppActions.ts`). */
  applianceBinding(device: HomeyDeviceLike): ApplianceBinding;
  /**
   * The month peak a whole-home meter reports itself, read only for a home's
   * meter (`MeterMonthlyPeakRead`). An app that publishes one names it its own
   * way, so the integration recognises and validates it; `none` otherwise.
   */
  meterMonthlyPeak(device: HomeyDeviceLike): MeterMonthlyPeakRead;
  /** Known firmware components from Homey's device read, for diagnostics. */
  firmwareVersions(device: HomeyDeviceLike): Readonly<Record<string, string>>;
  /** Allowlisted installed settings with validated values and known units, for diagnostics. */
  reportSettings(device: HomeyDeviceLike): DeviceReportSettings;
  readBackAfterWrite: boolean;
  /** Whether standard production-cap writes are suitable for repeated live control. */
  supportsProductionLimits: boolean;
  /**
   * A whole-device read as PELS accepts it: the devices PELS reads from one
   * Homey device. An integration whose app keeps a standard quantity under its
   * own capability name reads it under the standard one, and one whose app
   * keeps two loads on one device reads each as its own device. The first view
   * keeps the Homey device's id; every other view has an id of the
   * integration's own that no Homey device can have. Applied once per read
   * (`resolveDeviceViews`), before validation, so everything past it (merges,
   * the accepted read, parsing) sees only views and standard names.
   */
  projectRead(device: HomeyDeviceLike): readonly HomeyDeviceLike[];
  /**
   * Where a live report for the Homey device belongs: which view, and the
   * capability and value as that view reads them. `device` is the accepted read
   * of the first view, the one that keeps the Homey id.
   */
  routeReport(device: HomeyDeviceLike, capabilityId: string, value: unknown): CapabilityRoute;
  /**
   * Capability values the integration keeps on the Homey device while PELS
   * manages it, outside planning: a whole-device read or a live report of
   * another value sends the kept value again (`transport/keptCapabilityValues.ts`).
   * `device` is the Homey device as read, before `projectRead`. Empty for an
   * integration that keeps none.
   */
  keptCapabilityValues(device: HomeyDeviceLike): readonly CapabilityWrite[];
  /**
   * The device's own capability for a write PELS requests on a view by its
   * standard name, for every write that is not the binary switch: the inverse
   * of `projectRead`.
   */
  capabilityWrite(view: HomeyDeviceLike, request: CapabilityWrite): CapabilityWrite;
  /** The Homey device a view is read from and written to. */
  sourceDeviceId(view: HomeyDeviceLike): string;
  switchWrite(snapshot: TransportDeviceSnapshot, request: CapabilityWrite): SwitchWrite;
  recoverSwitchWrite(snapshot: TransportDeviceSnapshot, raw: HomeyDeviceLike, request: CapabilityWrite): SwitchWrite;
  createSession(home: HubHomeLocation): DeviceAdapterSession;
};

/** Whether a full device list proves that a device it lacks is absent (`DeviceAdapterSession.retainDevices`). */
export type InventoryCompleteness = 'complete' | 'partial';

/**
 * The chargers that share one available current, as the integration reads its
 * app's installation from the last full inventory (`retainDevices`), and the
 * one it sends amp or watt commands through. Membership only: whether PELS
 * controls the installation as one load is `ChargingCurrentControl`'s call.
 */
export type ChargingInstallationMembership = {
  id: string;
  mainId: string;
  /** Every member's device id, the main included. */
  memberIds: readonly string[];
};

/** Authority to set current on an installation member. Undefined keeps the legacy routes. */
export type InstallationCurrentAccess = 'main' | 'secondary' | 'per_charger' | 'blocked' | undefined;

/** Session details remain behind resolved eligibility. */
export type DeviceAdapterSession = {
  /**
   * The shared charging installation `device` is on, when the integration has
   * one and more than one charger is on it; `undefined` otherwise.
   */
  chargingInstallationOf(device: HomeyDeviceLike): ChargingInstallationMembership | undefined;
  /** Physical sharing can be known even when the integration cannot identify a main. */
  sharedChargingMemberIds?(device: HomeyDeviceLike): readonly string[] | undefined;
  /** `readAtMs`: when the read that produced `device` started. */
  observeDevice(device: HomeyDeviceLike, readAtMs: number): void;
  observeCapability(deviceId: string, capabilityId: string, value: unknown, pelsEcho: boolean): void;
  /** A full inventory: every device Homey lists, as last accepted. */
  /**
   * `inventory`: `complete` when the list proves a device it lacks is absent: read under the
   * current trust epoch, with no payload dropped at the parse.
   */
  retainDevices(devices: readonly HomeyDeviceLike[], inventory: InventoryCompleteness, readAtMs: number): void;
  /**
   * The capabilities a read of `device` is parsed without, as if it did not
   * declare them: a control it cannot hold alone, as the last full inventory
   * (`retainDevices`) shows it.
   */
  withheldCapabilities(device: HomeyDeviceLike): readonly string[];
  setTrustEpoch(epoch: string): void;
  observedIds(): string[];
  observes(deviceId: string): boolean;
  controls(snapshot: AdapterControlTarget): boolean;
  /** A companion device the owner could pair to make control of `deviceId` more reliable. */
  missingCompanion(deviceId: string): ChargingMissingCompanion;
  /**
   * Where the car `carDeviceId` is, as a companion device the integration
   * retains reports it; `undefined` when it has none or cannot tell.
   */
  carPresence(carDeviceId: string): CarPresence | undefined;
  /** Recompute control gates and adapter presentation, including on an already-projected snapshot. */
  project(snapshot: TransportDeviceSnapshot, readSetup: () => ChargingCurrentSetup): TransportDeviceSnapshot;
  assertAllowed(device: HomeyDeviceLike, readSetup: () => ChargingCurrentSetup, connected: boolean): void;
  controlEvents(deviceId: string, capabilityId: string, value: unknown): CapabilityUpdate[];
  /**
   * The device's app answered a write PELS sent with a refusal: an HTTP error
   * from the app, not a timeout, which is no answer at all. `message` is the
   * app's own words. Returns whether that changed how the session projects the
   * device, so the host projects it again.
   */
  observeRefusedWrite(deviceId: string, write: CapabilityWrite, message: string, atMs: number): boolean;
  /** Record accepted app-action current in the integration's own control session. */
  recordCurrentAction(deviceId: string, receipt: CurrentActionReceipt): boolean;
  /** Read whether this accepted action still holds, without changing session state. */
  readCurrentAction(
    deviceId: string, receipt: CurrentActionReceipt, power: MeasuredPowerObservedProbe | undefined,
  ): boolean;
  /** Reconcile the same evidence and permanently revoke a contradicted action. */
  reconcileCurrentAction(
    deviceId: string, receipt: CurrentActionReceipt, power: MeasuredPowerObservedProbe | undefined,
  ): boolean;
  /** The device's app accepted a write PELS sent. Returns what `observeRefusedWrite` returns. */
  observeAcceptedWrite(deviceId: string, write: CapabilityWrite, startedAtMs: number): boolean;
};

/**
 * A charger's live reports are rewritten only while its built-in control is
 * on; otherwise each report stands as the device sent it.
 */
export const whileBuiltInControlEnabled = (
  normalize: DeviceAdapter['normalize'],
): DeviceAdapter['normalize'] => (snapshot, capabilityId, value, device) => (
  snapshot.controlAdapter?.activationEnabled === true
    ? normalize(snapshot, capabilityId, value, device) : [{ capabilityId, value }]
);

export function isNativeSteppedLoadControlEnabled(snapshot: Pick<TransportDeviceSnapshot, 'controlAdapter'>): boolean {
  return snapshot.controlAdapter?.activationAvailable !== undefined
    && snapshot.controlAdapter.activationEnabled === true;
}
