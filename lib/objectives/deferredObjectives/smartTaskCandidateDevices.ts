import type {
  CreateSmartTaskCandidateDevice, CreateSmartTaskHostApi,
} from '../../../packages/contracts/src/widgetHostApi';
import type {
  SmartTaskCandidateDevice, SmartTaskCandidateGoal, SettingsUiSmartTaskDevicesResponse,
} from '../../../packages/contracts/src/smartTaskEdit';
import {
  resolveSmartTaskCarChargeLimitPercent,
  resolveSmartTaskCurrentValue,
  resolveSmartTaskDefaultGoal,
  resolveSmartTaskCreationKind,
  resolveSmartTaskGoalBounds,
  supportsSmartTaskKind,
  type SmartTaskGoalBounds,
} from '../../../packages/shared-domain/src/smartTaskDeviceKind';
import { resolveSmartTaskQuickTargets } from './smartTaskQuickTargetValues';
import { resolveDeparturePreheatStep } from '../../../packages/shared-domain/src/departurePreheat';
import { deviceSupportsLimitLowerPriority } from './limitGrantGate';
import {
  compareSmartTaskPickerRows,
  resolveSmartTaskDeviceGroup,
} from '../../../packages/shared-domain/src/smartTaskDevicePickerOrder';

const TASK_KINDS = ['temperature', 'ev_soc', 'energy'] as const;
const candidateGoal = (
  kind: SmartTaskCandidateGoal['kind'],
  bounds: SmartTaskGoalBounds,
): SmartTaskCandidateGoal => ({
  kind, unitSymbol: bounds.unit, goalMin: bounds.min, goalMax: bounds.max, goalStep: bounds.step,
});

const buildCandidateDevice = (
  // The host's candidate type, which carries the observed SoC bag
  // `resolveSmartTaskCurrentValue` reads (without it this parameter has no such
  // property, so a shape change there compiles silently, which is how the goal
  // stepper came to seed EV chargers from `null`) and the resolved identity the
  // kind gate reads.
  device: CreateSmartTaskCandidateDevice,
): SmartTaskCandidateDevice | null => {
  const kind = resolveSmartTaskCreationKind(device);
  // The creation gate every path asks: an energy task also needs a live power
  // reading to count its progress from.
  if (kind === null || !supportsSmartTaskKind(device, kind)) return null;
  const bounds = resolveSmartTaskGoalBounds(device, kind);
  const currentValue = resolveSmartTaskCurrentValue(device, kind);
  const quickTargets = resolveSmartTaskQuickTargets(device, kind);
  const carChargeLimitPercent = resolveSmartTaskCarChargeLimitPercent(device);
  const name = device.name?.trim();
  return {
    deviceId: device.id,
    deviceName: name && name.length > 0 ? name : device.id,
    ...candidateGoal(kind, bounds),
    otherGoals: TASK_KINDS
      .filter((other) => other !== kind && supportsSmartTaskKind(device, other))
      .map((other) => candidateGoal(other, resolveSmartTaskGoalBounds(device, other))),
    group: resolveSmartTaskDeviceGroup(device),
    // A temperature device seeds from its first quick target: the common-case
    // 60 °C is a water heater's, and clamped into a room's range it seeded 40 °C.
    defaultGoal: (kind === 'temperature' ? quickTargets[0] : undefined)
      ?? resolveSmartTaskDefaultGoal({ kind, bounds, currentValue }),
    currentValue,
    ...(carChargeLimitPercent === undefined ? {} : { carChargeLimitPercent }),
    offersQuickTargets: quickTargets.length > 0,
    // Gate-on-effect: the limit-lower-priority permission is inert on a binary
    // device (no higher step to promote to), so the compose toggle is offered
    // only where the write's own gate keeps the grant (preview ≡ persist).
    // Deliberately NOT gated on `priority === 1`: limiting lower-priority
    // devices helps at any priority, and swap selection already refuses
    // anything not strictly lower.
    supportsLimitLowerPriority: deviceSupportsLimitLowerPriority(device),
    ...(resolveDeparturePreheatStep(device) ? { supportsDeparturePreheat: true as const } : {}),
    // A settable temperature target PELS may write: the device a temperature override applies to.
    ...(device.targets.length > 0 && device.temperatureControlDisabled !== true
      ? { overridable: true as const } : {}),
    rescue: device.rescue,
  };
};

/**
 * The devices a smart task can be created on, as both creation surfaces list
 * them: the New smart task widget and the settings UI's Smart tasks page. One
 * row per device a task can be created on now, grouped by device family (heating
 * devices, then EV chargers) and by name within each group, so the list reads
 * as deliberately organised rather than an arbitrary alphabetical mix.
 */
export const buildSmartTaskCandidateDevices = (
  devices: readonly CreateSmartTaskCandidateDevice[],
): SmartTaskCandidateDevice[] => devices
  .map(buildCandidateDevice)
  .filter((device): device is SmartTaskCandidateDevice => device !== null)
  .sort((a, b) => compareSmartTaskPickerRows(
    { group: a.group, deviceName: a.deviceName },
    { group: b.group, deviceName: b.deviceName },
  ));

/** Resolve the create picker's startup/read state before projecting its rows. */
export const readSmartTaskCandidateDevices = (
  host: Pick<CreateSmartTaskHostApi, 'getCreateSmartTaskCandidateDevices'> | null,
): SettingsUiSmartTaskDevicesResponse => {
  if (!host) return { state: 'unavailable' };
  const read = host.getCreateSmartTaskCandidateDevices();
  return read.state === 'ready'
    ? { state: 'ready', devices: buildSmartTaskCandidateDevices(read.devices) }
    : { state: 'unavailable' };
};
