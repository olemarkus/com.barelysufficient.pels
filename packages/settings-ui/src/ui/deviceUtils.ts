import type {
  DeviceDescriptor,
  AssociatedCarDecoration,
  EvBoostConfig,
  MeasuredPowerObservedProbe,
  ObservedDeviceState,
  ObservedStateOfChargeProbe,
  SteppedLoadDescriptorProbe,
  TemperatureBoostConfig,
} from '../../../contracts/src/types.ts';
import type { ControlContestDecoration } from '../../../contracts/src/controlContest.ts';
import type {
  SettingsUiBatteryState,
  SettingsUiDeviceSnapshot,
  SettingsUiPhaseFootprintRead,
} from '../../../contracts/src/settingsUi/devices.ts';
import { state } from './state.ts';

/**
 * Whether the device list greys a device out as unavailable. The list reaches
 * the WebView over the Homey API bridge from whichever PELS version serves it
 * (the standalone web app talks to several), and an older one can still send a
 * `currentState` of `'unknown'` on the row, so the word is normalized and read
 * here rather than trusted; the runtime never emits it.
 */
export const isGrayStateDevice = (
  device: { available?: boolean; currentState?: string } | null | undefined,
): boolean => {
  if (!device) return false;
  if (device.available === false) return true;
  return (device.currentState ?? '').trim().toLowerCase() === 'unknown';
};

// The device fields the settings-UI device LIST surface reads — the decomposed
// snapshot halves (observed truth + the descriptor config the list shows), NOT
// the raw producer `TargetDeviceSnapshot` / `DecoratedDeviceSnapshot`. The full
// snapshot stays structurally assignable (every descriptor field is optional),
// so callers (e.g. `state.latestDevices`) pass unchanged. First surface of the
// settings-UI snapshot-consumer decoupling (notes/state-management/).
export type SettingsUiDeviceListItem = ObservedDeviceState
  // `/ui_devices` serves state of charge ALREADY RESOLVED to the level
  // (`withResolvedStateOfCharge`), so this carries the consumer-side probe, not
  // the transport's working bag. While this said `StateOfChargeObservedProbe` the
  // UI could reach `report.percent` — the observation layer's raw carry-forward,
  // which outlives the level it was resolved into — and a reader that took it for
  // the device's charge compiled fine. The guard proves PRESENCE only; whether
  // the charger has a level is `stateOfCharge.level.kind`, which consumers read
  // for themselves.
  & ObservedStateOfChargeProbe
  & MeasuredPowerObservedProbe
  & Pick<DeviceDescriptor,
    | 'deviceClass' | 'deviceType' | 'budgetExempt' | 'flowBacked'
    | 'powerCapable' | 'expectedPowerKw' | 'expectedPowerSource'
    | 'capabilities'
    | 'controlAdapter' | 'binaryControllable' | 'isEvCharger' | 'isBatteryOrSolar' | 'managed'
  >
  // Whether PELS can drive a home battery and whether the owner took it over,
  // resolved by the runtime for every listed device (`not_battery` / false
  // for the rest).
  & SettingsUiBatteryState
  & ControlContestDecoration
  // The zone's name; the descriptor's `zone` is Homey's zone id, never shown.
  & Pick<SettingsUiDeviceSnapshot, 'zoneName'>;

// The device fields the settings-UI device DETAIL surface reads — a superset of
// the LIST carrier (detail calls the shared list predicates, so its device must
// stay assignable to `SettingsUiDeviceListItem`) plus the extra descriptor
// config the detail panes show and the optimistic boost-config augmentation that
// `state.latestDevices` (`SettingsUiDeviceView`) carries. Still NOT the raw
// producer `TargetDeviceSnapshot` / `DecoratedDeviceSnapshot`; the full snapshot
// stays structurally assignable, so callers pass unchanged.
export type SettingsUiDeviceDetailItem = SettingsUiDeviceListItem
  & Pick<SettingsUiDeviceSnapshot, 'batteryMode'>
  & Pick<DeviceDescriptor,
    'flowConflict' | 'automaticPowerControl' | 'pendingSteppedLoad'
  >
  & { phaseFootprintRead?: SettingsUiPhaseFootprintRead }
  & { chargingPhaseControl?: import('../../../contracts/src/chargingPhases.ts').ChargingPhaseRead }
  // Present while PELS's level changes draw no level report back (`SettingsUiDeviceSnapshot`).
  & { levelUnconfirmed?: true }
  // Present while PELS sees the device draw well above the figure it plans it with (`SettingsUiDeviceSnapshot`).
  & Pick<SettingsUiDeviceSnapshot, 'powerFigureCheck'>
  // Present while a plugged-in charger waits to identify its car (`SettingsUiDeviceSnapshot`).
  & Pick<SettingsUiDeviceSnapshot, 'carIdentificationState'>
  // `steppedLoadProfile` / `targetPowerConfig` moved off `DeviceDescriptor` onto
  // the stepped-descriptor cluster; the `/ui_devices` snapshot physically carries
  // them, which the control-mode / target-power / stepped-load-draft detail panes
  // read (and optimistically mutate). Probe-widen rather than re-Pick the base.
  & SteppedLoadDescriptorProbe
  // The car the charger matched this session, decorated onto `/ui_devices` by
  // the backend composer (resolved per read, never stored on the snapshot).
  & AssociatedCarDecoration
  & {
    temperatureBoost?: TemperatureBoostConfig;
    evBoost?: EvBoostConfig;
  };

// `expectedPowerKw` is deliberately NOT a rung here. The producer resolves one
// for every device it parses, so testing its presence answers "did this snapshot
// come from the producer", not "can PELS manage this device's power" — it would
// make this predicate true for everything. `powerCapable` is the producer's own
// answer and is what normally decides; the tail below is for a snapshot that
// predates it.
export const supportsPowerDevice = (device?: SettingsUiDeviceListItem | null): boolean => {
  if (!device) return false;
  if (device.powerCapable !== undefined) return device.powerCapable;
  return typeof device.measuredPowerKw === 'number';
};

export const supportsTemperatureDevice = (device?: SettingsUiDeviceListItem | null): boolean => {
  if (!device) return false;
  if (device.deviceType) return device.deviceType === 'temperature';
  return (device.targets?.length ?? 0) > 0;
};

/** A temperature device with no on/off: PELS can limit it only through its target. */
export const isTemperatureDeviceWithoutOnOff = (device?: SettingsUiDeviceDetailItem | null): boolean => (
  Boolean(
    device
    && supportsTemperatureDevice(device)
    && !device.capabilities?.includes('onoff'),
  )
);

/** Temperature capability PELS is currently allowed to command. */
export const supportsTemperatureControlDevice = (
  device?: SettingsUiDeviceListItem | null,
): boolean => (
  supportsTemperatureDevice(device)
  && device !== undefined
  && device !== null
  && state.temperatureControlDisabledMap[device.id] !== true
);

export const requiresNativeWiringForActivation = (device?: SettingsUiDeviceListItem | null): boolean => (
  device?.controlAdapter?.kind === 'capability_adapter'
  && device.controlAdapter.activationRequired === true
  && device.controlAdapter.activationEnabled !== true
  // A charger with its own on/off axis is exempt; one whose only control is
  // the adapter still needs it switched on. (No producer sets
  // `activationRequired: true` today, so this predicate is unreachable.)
  && !(device.isEvCharger && device.binaryControllable)
);

/**
 * The owner's built-in device control choice: an explicit entry or the
 * auto-enable decision the snapshot reports as active. The runtime holds an
 * explicit choice back while a Flow writes the same setting, so the snapshot
 * alone would read that choice as off. It drives the device page's switch, so
 * it never counts built-in charging-current control, which that switch does
 * not set.
 */
export const isBuiltInControlChosen = (
  device: SettingsUiDeviceListItem,
  ownerChoices: Readonly<Record<string, boolean>>,
): boolean => ownerChoices[device.id] === true || device.controlAdapter?.activationEnabled === true;

/**
 * A type predicate, not a plain boolean: the body already proves the device is
 * present (it reads `controlAdapter.kind` off it), so callers should not have to
 * re-check for null afterwards. Generic over the carrier so a
 * `SettingsUiDeviceDetailItem` narrows to itself rather than widening to the
 * list item.
 */
export const supportsNativeWiringActivation = <T extends SettingsUiDeviceListItem>(
  device?: T | null,
): device is T => (
  device?.controlAdapter?.kind === 'capability_adapter'
  && (
    device.controlAdapter.activationRequired === true
    || device.controlAdapter.activationAvailable === true
  )
);
