import type {
  DeferredObjectiveSettingsKind,
  DeferredObjectiveUnit,
} from '../../contracts/src/deferredObjectiveSettings.js';
import type {
  DeviceDescriptor,
  EvObservedProbe,
  MeasuredPowerObservedProbe,
  ObservedDeviceState,
  ObservedStateOfCharge,
  SteppedLoadDescriptorProbe,
} from '../../contracts/src/types.js';
import { deadlineLabels } from './smartTaskCopy/deadlineLabels.js';
import { isEvObserved } from './evObservedState.js';
import { isEvPlugStateConnected } from './evPlugState.js';
import { hasLiveMeasuredPower } from './measuredPowerObservedState.js';
import { isFiniteNumber } from './numberGuards.js';
import { isSteppedLoadSnapshot } from './steppedLoadObservedState.js';
import { MAX_TARGET_ENERGY_KWH, MIN_TARGET_ENERGY_KWH } from './settings/deferredObjectiveSettings.js';

// Browser-safe resolution of "which kind of smart task can this device carry,
// and what are its goal bounds" — shared by the create-smart-task widget
// payload builder (browser) and the runtime create-validation path (Node) so
// the eligibility rule stays in one place.
//
// The structural input mirrors the relevant slice of `TargetDeviceSnapshot`.
// Default selection keeps existing creation surfaces stable; eligibility is
// independent because a charger supports both battery and energy targets.

export type SmartTaskDeviceLike = {
  temperatureControlDisabled?: true;
  temperature?: {
    currentTemperature: number;
    target: { value: number; min?: number; max?: number; step?: number };
  };
  // The named contract type, not a hand-mirrored slice. As `{ percent?: number }`
  // this accepted any object at all, so a shape change compiled fine and every EV
  // charger silently seeded its goal stepper from `null`. Naming
  // `ObservedStateOfCharge` makes the next such change a build error here, and
  // keeps one spelling across every consumer of a resolved level.
  stateOfCharge?: ObservedStateOfCharge;
// The resolved identity facts, named off the contract and required there, so a
// carrier that lacks one is a build error rather than a device that silently
// reads as "not a charger". The raw class is not here on purpose: planner input
// does not carry it, and reading it there classed every EV charger as
// ineligible. The stepped ladder is read through its cluster
// (`isSteppedLoadSnapshot`), which the snapshot carries physically; callers
// holding the base type pass it unchanged.
} & Pick<DeviceDescriptor, 'isEvCharger' | 'binaryControllable'>
  & Pick<ObservedDeviceState, 'targets'>
  & SteppedLoadDescriptorProbe;

// A pure on/off load: a relay switching a water heater, a plug, a pump. It can
// be on or off and nothing else, so its default goal is an amount of energy.
// Chargers have their own eligibility branch, including stepped chargers.
const isPureBinaryDevice = (device: SmartTaskDeviceLike): boolean => (
  device.binaryControllable
  && !device.isEvCharger
  && device.targets.length === 0
  && !isSteppedLoadSnapshot(device)
);

const supportsTemperatureGoal = (device: SmartTaskDeviceLike): boolean => (
  device.temperature !== undefined
);

// Resolve the default goal kind for a device. EV chargers win over the temperature
// branch so an EV charger that also happens to expose a settable target still
// defaults to an EV-SoC task. This is a picker default, not an exhaustive
// capability check: chargers can also take energy tasks.
export const resolveDefaultSmartTaskKind = (
  device: SmartTaskDeviceLike,
): DeferredObjectiveSettingsKind | null => {
  if (device.isEvCharger) return 'ev_soc';
  // "Keep the new temperature" means PELS writes no setpoint, so no temperature
  // task. Every other policy, "Save as current mode target" included, lets the
  // task hold its setpoint while it claims the device.
  if (device.temperatureControlDisabled === true) return null;
  if (supportsTemperatureGoal(device)) return 'temperature';
  if (isPureBinaryDevice(device)) return 'energy';
  return null;
};

/**
 * Whether a new task of `kind` may be created on `device` right now: the
 * supported goal and, for energy, live power to count progress. Chargers support
 * energy targets with or without a linked car or battery level. Every creation
 * path (Flow card, widget, settings API) asks this same gate.
 */
export const supportsSmartTaskKind = (
  device: SmartTaskDeviceLike & MeasuredPowerObservedProbe,
  kind: DeferredObjectiveSettingsKind,
): boolean => (
  kind === 'energy'
    ? (device.isEvCharger || resolveDefaultSmartTaskKind(device) === 'energy') && hasLiveMeasuredPower(device)
    : resolveDefaultSmartTaskKind(device) === kind
);

/**
 * The goal a creation surface (New smart task widget, Smart tasks page) offers
 * for `device` right now. The default goal, except for a plugged-in charger with
 * no battery level: a battery target cannot be planned without the level, and a
 * car app that never reports one (Kia's cloud skipping the plug-in report) left
 * that task waiting all night. An amount of energy plans from the charger's
 * measured power instead; the charger itself never knows the car's level.
 * Unplugged, the battery target stays: a task made then waits for the car.
 * Flow cards name their goal and do not ask this.
 */
export const resolveSmartTaskCreationKind = (
  device: SmartTaskDeviceLike & MeasuredPowerObservedProbe & EvObservedProbe,
): DeferredObjectiveSettingsKind | null => {
  const kind = resolveDefaultSmartTaskKind(device);
  if (kind !== 'ev_soc' || !isEvObserved(device) || !isEvPlugStateConnected(device.evChargingState)) return kind;
  if (resolveSmartTaskCurrentValue(device, 'ev_soc') !== null) return kind;
  return supportsSmartTaskKind(device, 'energy') ? 'energy' : kind;
};

// Inclusive goal bounds + step for a kind. Temperature pulls min/max/step from
// the device's settable target when present, falling back to a sane thermostat
// range; EV-SoC is always a 1..100 % battery target. Mirrors the validation
// ranges the deadline Flow cards enforce.
export type SmartTaskGoalBounds = {
  unit: DeferredObjectiveUnit;
  min: number;
  max: number;
  step: number;
};

const ENERGY_TARGET_STEP_KWH = 0.1;
const TEMPERATURE_FALLBACK_MIN = 5;
const TEMPERATURE_FALLBACK_MAX = 95;
const TEMPERATURE_FALLBACK_STEP = 0.5;

export const resolveSmartTaskGoalBounds = (
  device: SmartTaskDeviceLike,
  kind: DeferredObjectiveSettingsKind,
): SmartTaskGoalBounds => {
  const unit = deadlineLabels(kind).targetUnit;
  if (kind === 'ev_soc') {
    return { unit, min: 1, max: 100, step: 1 };
  }
  if (kind === 'energy') {
    return { unit, min: MIN_TARGET_ENERGY_KWH, max: MAX_TARGET_ENERGY_KWH, step: ENERGY_TARGET_STEP_KWH };
  }
  return resolveSmartTaskTemperatureBounds(device.temperature?.target);
};

export function resolveSmartTaskTemperatureBounds(
  target: Pick<NonNullable<SmartTaskDeviceLike['temperature']>['target'], 'min' | 'max' | 'step'> | undefined,
): SmartTaskGoalBounds {
  const min = isFiniteNumber(target?.min) ? target.min : TEMPERATURE_FALLBACK_MIN;
  const max = isFiniteNumber(target?.max) ? target.max : TEMPERATURE_FALLBACK_MAX;
  const step = isFiniteNumber(target?.step) && target.step > 0 ? target.step : TEMPERATURE_FALLBACK_STEP;
  return { unit: deadlineLabels('temperature').targetUnit, min, max, step };
}

// Current observed goal value for the device, used to seed the goal stepper and
// render a "now → target" line. Null when the device hasn't reported a reading.
export const resolveSmartTaskCurrentValue = (
  device: SmartTaskDeviceLike,
  kind: DeferredObjectiveSettingsKind,
): number | null => {
  if (kind === 'temperature') {
    return device.temperature?.currentTemperature ?? null;
  }
  // An energy task counts from the moment it starts: before then there is
  // nothing fed to show.
  if (kind === 'energy') return null;
  // `level`, never the raw report: a charger whose car has gone reports no level,
  // and seeding the stepper from the percentage that car left behind would show a
  // departed car's charge as this one's. Same answer `resolveObjectiveObservedQuantity`
  // gives for the same state.
  const level = device.stateOfCharge?.level;
  return level?.kind === 'known' ? level.percent : null;
};

// The charge limit the connected car's own Homey app reports, read off the same
// level the goal stepper seeds from; undefined when the car reports none or no
// car level is known. A limit inferred from where the car stopped charging is
// never on the level, so a smart task is never planned from a guess.
export const resolveSmartTaskCarChargeLimitPercent = (device: SmartTaskDeviceLike): number | undefined => {
  const level = device.stateOfCharge?.level;
  return level?.kind === 'known' ? level.carChargeLimitPercent : undefined;
};

// Sensible "common case" goals to seed the stepper with — an EV charges to 80%
// (the typical battery-health daily target) and a thermal device heats to a
// comfortable 60 °C (water-heater scald-safe). These are starting points the
// user adjusts; they matter because seeding at the *current* reading would make
// the goal a no-op (heat to where you already are / charge to current SoC).
const DEFAULT_EV_TARGET_PERCENT = 80;
const DEFAULT_TEMPERATURE_TARGET_C = 60;
// Roughly a night's heating of a 200 l water heater.
const DEFAULT_ENERGY_TARGET_KWH = 10;

const COMMON_CASE_GOAL: Record<DeferredObjectiveSettingsKind, number> = {
  ev_soc: DEFAULT_EV_TARGET_PERCENT,
  temperature: DEFAULT_TEMPERATURE_TARGET_C,
  energy: DEFAULT_ENERGY_TARGET_KWH,
};

// Seed the goal stepper with a goal-oriented default snapped to the step grid:
// the larger of the common-case target and the current reading (so the default
// is never below where the device already is), clamped into bounds. A
// creation surface seeds a temperature device from its first quick target
// instead (`lib/objectives/deferredObjectives/smartTaskCandidateDevices.ts`):
// the 60 °C common case is a water heater's, and clamped into a room
// thermostat's range it seeded 40 °C.
export const resolveSmartTaskDefaultGoal = (
  kind: DeferredObjectiveSettingsKind,
  bounds: SmartTaskGoalBounds,
  currentValue: number | null,
): number => {
  const commonCase = COMMON_CASE_GOAL[kind];
  const target = currentValue !== null ? Math.max(commonCase, currentValue) : commonCase;
  const clamped = Math.min(bounds.max, Math.max(bounds.min, target));
  const snapped = bounds.min + Math.round((clamped - bounds.min) / bounds.step) * bounds.step;
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(snapped * 100) / 100));
};
