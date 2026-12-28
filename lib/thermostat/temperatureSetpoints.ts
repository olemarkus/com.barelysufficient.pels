/**
 * The owner's temperature intent, resolved into setpoints for each temperature
 * device before the planner runs.
 *
 * ## Why this is not the planner's
 *
 * The planner decides outcomes: keep a device, lift it for surplus, limit it.
 * What setpoint each outcome commands is execution, and every piece of it —
 * the mode's target, this hour's price shift, a smart task's deadline floor, the
 * surplus lift, the capability's step — depends on which way the device moves
 * demand. A heater works harder when its setpoint goes up and a cooling unit
 * when it goes down. Resolved inside the planner, that direction leaked into
 * every stage that compared two setpoints, and each comparison was a heating
 * assumption waiting for a cooling unit (`notes/temperature-ownership.md`).
 *
 * So the planner is handed {@link TemperatureSetpoints} and never a direction.
 * This module is the only place a setpoint is computed or two setpoints are
 * ordered (`setpointDemand.ts`).
 *
 * ## When it runs
 *
 * Once per plan build, after the smart-task decoration has stamped any deadline
 * floor onto the admitted devices, through the builder's
 * `resolveTemperatureSetpoints` seam. The inputs are read through
 * {@link TemperatureIntentReads}, which the wiring binds to the owning home.
 */
import type { ThermalDirection } from '../../packages/contracts/src/types';
import type {
  PlanInputDevice,
  TemperaturePlanInputKind,
} from '../../packages/planner-types/src/planInputDevice';
import type { ShedBehavior } from '../../packages/planner-types/src/shedBehavior';
import type {
  AcceptedTemperatureHold, GoalTemperatureIntent, PriceTargetShift,
  ModePreparationOccurrence, PreparedModeTarget,
  ResolveManualTemperatureHold,
  TemperatureHoldsByDevice,
  ResolvedShedBehavior,
  TemperatureSetpoints,
} from '../../packages/planner-types/src/temperatureSetpoints';
import type { PrepareTemperatureSetpoints } from '../../packages/planner-types/src/temperaturePlanningCycle';
import { isTemperatureControlDevice } from '../../packages/shared-domain/src/temperatureDeviceKind';
import { PriceLevel } from '../price/priceLevels';
import type { HomeModeRead } from '../ports/homeModeRead';
import {
  resolvePriceOptimizationConfig,
  type PriceOptimizationSettings,
} from '../price/priceOptimizer';
import {
  demandShortfallC, everydayTemperatureTarget, taskAddsDemand,
} from '../../packages/shared-domain/src/everydayTarget';
import {
  getPrimaryTargetCapability,
  normalizeTargetCapabilityValue,
} from '../../packages/shared-domain/src/targetCapabilities';
import { applyPriceShift } from './priceShift';
import {
  moreDemandingSetpoint,
  quantizeDemandTarget,
  setpointAddsDemand,
  towardDemand,
} from './setpointDemand';

/**
 * Where the owner's intent is read from, bound by the wiring to one home. The
 * same reads the plan builder used to take for itself.
 */
export type TemperatureIntentReads = {
  /** The home's mode catalog: the active mode and each mode's device targets. */
  modes: Pick<HomeModeRead, 'getOperatingMode' | 'getModeDeviceTargets'>;
  getPriceOptimizationEnabled: () => boolean;
  getPriceOptimizationSettings: () => Readonly<Record<string, PriceOptimizationSettings>>;
  /** Expensive on a Homey Pro; asked at most once per build, and only when a device can spend it. */
  getCurrentHourPriceLevel: () => PriceLevel;
  getThermalDirection: (deviceId: string) => ThermalDirection;
  /** Already resolved for the device's direction and policy (`AppHostApi.getShedBehavior`). */
  getShedBehavior: (deviceId: string) => ShedBehavior;
  /** A temperature override while it is in force (`lib/overrides/deviceOverrides.ts`), or `null`. */
  getTemporaryTemperatureC: (deviceId: string) => number | null;
  beginManualTemperaturePlan: (mode: string) => ResolveManualTemperatureHold;
  getPreparedModeTargets: (
    devices: readonly PlanInputDevice[], holds: TemperatureHoldsByDevice,
  ) => ReadonlyMap<string, PreparedModeTarget>;
  reportActivePreparation?: (occurrences: readonly ModePreparationOccurrence[]) => void;
};

// The tolerance for "the target is short of what the owner wants" — as before.
const TARGET_DEFICIT_TOLERANCE_C = 0.5;
// The step assumed for a capability that declares none, by temperature range.
const LOW_TEMPERATURE_STEP_C = 0.5;
const HIGH_TEMPERATURE_STEP_C = 1.0;
const HIGH_TEMPERATURE_FROM_C = 30;

type TemperatureInputDevice = PlanInputDevice & TemperaturePlanInputKind;

const isTemperatureInputDevice = (device: PlanInputDevice): device is TemperatureInputDevice => (
  isTemperatureControlDevice(device)
);

/** The build's shared inputs: one mode, one settings map, one price level. */
type BuildIntent = {
  modeTargets: Readonly<Record<string, number>>;
  settings: Readonly<Record<string, PriceOptimizationSettings>>;
  priceShiftActive: boolean;
  priceLevel: PriceLevel;
};

/**
 * Compares a Smart task's target with the active mode's. Admission and the
 * allocation of lower tasks both ask it, in every evaluation lane.
 */
export function createModeDemandRead(
  { modes, getThermalDirection }: Pick<TemperatureIntentReads, 'modes' | 'getThermalDirection'>,
): (device: Pick<PlanInputDevice, 'id' | 'targets'>, targetC: number) => boolean {
  return ({ id, targets }, targetC) => taskAddsDemand(everydayTemperatureTarget(
    modes.getModeDeviceTargets()[modes.getOperatingMode()]?.[id],
    getThermalDirection(id), getPrimaryTargetCapability(targets),
  ), targetC);
}

export function createTemperatureSetpointResolver(reads: TemperatureIntentReads): PrepareTemperatureSetpoints {
  return (devices) => {
    const temperatureDevices = devices.filter(isTemperatureInputDevice);
    if (temperatureDevices.length === 0) {
      return {
        holds: new Map(),
        resolveSetpoints: () => {
          reads.reportActivePreparation?.([]);
          return new Map();
        },
      };
    }
    const mode = reads.modes.getOperatingMode();
    const intent = resolveBuildIntent(reads, mode, temperatureDevices);
    const resolveManualHold = reads.beginManualTemperaturePlan(mode);
    const holds = new Map(temperatureDevices.flatMap((device) => {
      const hold = resolveTemperatureHold(reads, intent, device, resolveManualHold);
      return hold ? [[device.id, hold] as const] : [];
    }));
    return {
      holds,
      resolveSetpoints: (admittedDevices) => resolveTemperatureSetpoints(reads, intent, admittedDevices, holds),
    };
  };
}

function resolveTemperatureSetpoints(
  reads: TemperatureIntentReads,
  intent: BuildIntent,
  admittedDevices: readonly PlanInputDevice[],
  holds: TemperatureHoldsByDevice,
) {
  const devices = admittedDevices.filter(isTemperatureInputDevice);
  const prepared = reads.getPreparedModeTargets(devices, holds);
  const setpoints = new Map(devices.map((device) => [
    device.id, resolveDeviceSetpoints(reads, intent, device, holds.get(device.id), prepared.get(device.id)),
  ]));
  reads.reportActivePreparation?.(devices.flatMap(({ id, modePreparationTemperature }) => {
    const active = setpoints.get(id)?.modePreparation;
    return active && modePreparationTemperature?.kind !== 'unclaimed_at_risk' ? [active] : [];
  }));
  return setpoints;
}

/**
 * The price level is resolved only when a device here can spend it: the global
 * switch defaults ON while the device map is still empty on a fresh install, and
 * each resolution rebuilds the whole price series (~25 ms on a Homey Pro).
 */
function resolveBuildIntent(
  reads: TemperatureIntentReads, mode: string, devices: readonly TemperatureInputDevice[],
): BuildIntent {
  const modeTargets = reads.modes.getModeDeviceTargets()[mode] ?? {};
  const settings = reads.getPriceOptimizationSettings();
  const priceShiftActive = reads.getPriceOptimizationEnabled()
    && devices.some((device) => resolvePriceOptimizationConfig(settings, device.id).enabled);
  return {
    modeTargets,
    settings,
    priceShiftActive,
    priceLevel: priceShiftActive ? reads.getCurrentHourPriceLevel() : PriceLevel.UNKNOWN,
  };
}

function resolveTargetStepC(step: number | undefined, intendedC: number): number {
  if (typeof step === 'number' && Number.isFinite(step) && step > 0) return step;
  return intendedC < HIGH_TEMPERATURE_FROM_C ? LOW_TEMPERATURE_STEP_C : HIGH_TEMPERATURE_STEP_C;
}

/**
 * How the price shift moves the kept setpoint: compared with where the same
 * floor and capability would put it unshifted, so a shift the floor overrides,
 * or one the capability rounds away, is no shift at all.
 */
function resolveKeepPriceShift(keepC: number, unshiftedKeepC: number, priceLevel: PriceLevel): PriceTargetShift {
  if (keepC === unshiftedKeepC) return { kind: 'none' };
  if (priceLevel !== PriceLevel.CHEAP && priceLevel !== PriceLevel.EXPENSIVE) return { kind: 'none' };
  return {
    kind: 'shifted',
    direction: keepC > unshiftedKeepC ? 'raised' : 'lowered',
    priceLevel: priceLevel === PriceLevel.CHEAP ? 'cheap' : 'expensive',
  };
}

/** The setpoint the owner's surplus lift commands, or `desiredC` when the device has none. */
function resolveSurplusRawC(
  direction: ThermalDirection,
  lift: number,
  intendedC: number,
  desiredC: number,
): number {
  // The lift comes off the bare mode target and wins over an expensive-hour
  // shift: surplus is free even on an expensive grid hour.
  return lift > 0 ? moreDemandingSetpoint(direction, desiredC, towardDemand(direction, intendedC, lift)) : desiredC;
}

function resolveTemperatureHold(
  reads: TemperatureIntentReads, intent: BuildIntent, device: TemperatureInputDevice,
  resolveManualHold: ResolveManualTemperatureHold,
): AcceptedTemperatureHold | undefined {
  const storedTemporaryC = reads.getTemporaryTemperatureC(device.id);
  const { enabled } = resolvePriceOptimizationConfig(intent.settings, device.id);
  const hasPriceControl = intent.priceShiftActive && enabled;
  const manual = resolveManualHold(
    device.id, hasPriceControl ? intent.priceLevel : 'not_applied', storedTemporaryC !== null,
  );
  if (storedTemporaryC !== null) return { kind: 'override', targetC: storedTemporaryC };
  return manual && { manual, kind: 'manual_temperature_hold' };
}

function resolveHeldTarget(
  target: ReturnType<typeof getPrimaryTargetCapability>, hold?: AcceptedTemperatureHold,
): number | undefined {
  if (hold?.kind === 'override') return normalizeTargetCapabilityValue({ target, value: hold.targetC });
  return hold?.manual.targetC;
}

function resolveTemperaturePreference(
  intent: BuildIntent,
  device: TemperatureInputDevice,
  direction: ThermalDirection,
  target: ReturnType<typeof getPrimaryTargetCapability>,
  hold?: AcceptedTemperatureHold,
) {
  const config = resolvePriceOptimizationConfig(intent.settings, device.id);
  const holdC = resolveHeldTarget(target, hold);
  const intendedC = holdC ?? intent.modeTargets[device.id] ?? device.currentTarget;
  const desiredC = !hold && intent.priceShiftActive && config.enabled
    ? applyPriceShift(intendedC, config, intent.priceLevel, direction) : intendedC;
  return {
    intendedC, desiredC,
    surplusC: resolveSurplusRawC(direction, hold ? 0 : config.surplusLiftC, intendedC, desiredC),
  };
}

function resolvePreparationTemperature(
  direction: ThermalDirection,
  device: TemperatureInputDevice,
  hold: AcceptedTemperatureHold | undefined,
  prepared: PreparedModeTarget | undefined,
): { goal?: GoalTemperatureIntent; modePreparation?: PreparedModeTarget } {
  if (hold) return {};
  const { goalTemperatureIntent: goal, modePreparationTemperature: posture } = device;
  if (posture) return { goal, modePreparation: posture.target };
  if (!prepared || goal?.authority === 'borrowed') return { goal };
  if (goal && !setpointAddsDemand(direction, goal.targetC, prepared.targetC)) {
    return { goal, modePreparation: prepared };
  }
  return {
    goal: { source: 'mode_preparation', authority: 'standing', targetC: prepared.targetC },
    modePreparation: { ...prepared, standing: true },
  };
}

/**
 * The setpoint this owner writes for a goal's temperature: a standing goal's
 * minimum, rounded on the device's grid toward more demand, or a borrowed goal's
 * bound, rounded toward less. The Smart task's temperature claim records exactly
 * this value, so the write fence admits what is written.
 */
export function resolveGoalSetpointC(
  direction: ThermalDirection,
  target: ReturnType<typeof getPrimaryTargetCapability>,
  goal: GoalTemperatureIntent,
): number {
  return quantizeDemandTarget(direction, target, goal.targetC, goal.authority === 'borrowed' ? 'release' : 'demand');
}

function composeTemperatureTargets(
  direction: ThermalDirection,
  target: ReturnType<typeof getPrimaryTargetCapability>,
  preference: ReturnType<typeof resolveTemperaturePreference>,
  currentTarget: number,
  goal?: GoalTemperatureIntent,
) {
  const normalize = (value: number) => normalizeTargetCapabilityValue({ target, value });
  if (goal?.authority === 'borrowed') {
    const boundC = resolveGoalSetpointC(direction, target, goal);
    // Capability changes can leave no permitted step. Keep the observed target
    // to produce no command, including a configured setpoint limit.
    const unavailable = setpointAddsDemand(direction, goal.targetC, boundC);
    const targetC = unavailable ? currentTarget : boundC;
    return {
      unavailable, intendedC: targetC, desiredC: targetC, keepC: targetC, surplusC: targetC, unshiftedKeepC: targetC,
      resolveLimit: (limitC: number) => {
        if (unavailable) return currentTarget;
        const limit = normalize(limitC);
        return setpointAddsDemand(direction, targetC, limit) ? targetC : limit;
      },
    };
  }
  const floorC = goal && resolveGoalSetpointC(direction, target, goal);
  const withFloor = (value: number) => (
    floorC === undefined ? value : moreDemandingSetpoint(direction, value, floorC)
  );
  const commanded = (value: number) => withFloor(normalize(value));
  return {
    unavailable: false,
    intendedC: withFloor(preference.intendedC),
    desiredC: withFloor(preference.desiredC),
    keepC: commanded(preference.desiredC),
    surplusC: commanded(preference.surplusC),
    unshiftedKeepC: commanded(preference.intendedC),
    resolveLimit: normalize,
  };
}

function resolveDeviceSetpoints(
  reads: TemperatureIntentReads,
  intent: BuildIntent,
  device: TemperatureInputDevice,
  hold: AcceptedTemperatureHold | undefined,
  preparedTarget: PreparedModeTarget | undefined,
): TemperatureSetpoints {
  const direction = reads.getThermalDirection(device.id);
  const target = getPrimaryTargetCapability(device.targets);
  const { goal, modePreparation } = resolvePreparationTemperature(direction, device, hold, preparedTarget);
  const preference = resolveTemperaturePreference(intent, device, direction, target, hold);
  const { unavailable, intendedC, desiredC, keepC, surplusC, unshiftedKeepC, resolveLimit } = composeTemperatureTargets(
    direction, target, preference, device.currentTarget, goal,
  );
  const keepPriceShift = resolveKeepPriceShift(keepC, unshiftedKeepC, intent.priceLevel);
  const targetStepC = resolveTargetStepC(target?.step, intendedC);
  // Half a step: keeps float quantization from reading an equal command as short.
  const toleranceC = targetStepC / 2;
  const asksLessThanIntended = (setpointC: number): boolean => (
    demandShortfallC(direction, setpointC, intendedC) > toleranceC
  );
  const configured = reads.getShedBehavior(device.id);
  const resolveSetpointShed = (limitC: number): ResolvedShedBehavior => ({
    action: 'set_temperature',
    limitC,
    releasesDemand: setpointAddsDemand(direction, limitC, device.currentTarget),
    asksLessThanIntended: asksLessThanIntended(limitC),
  });
  const shed: ResolvedShedBehavior = configured.action === 'set_temperature'
    ? resolveSetpointShed(resolveLimit(configured.temperature))
    : configured;
  return {
    intendedC,
    ...(unavailable ? { targetCommandUnavailable: true } : {}),
    ...(modePreparation ? { modePreparation } : {}),
    ...(hold?.kind === 'manual_temperature_hold' ? { manualTemperatureHold: hold.manual } : {}),
    desiredC,
    keepC,
    keepPriceShift,
    temporaryTemperatureActive: hold?.kind === 'override',
    surplusC,
    targetStepC,
    shed,
    keepAddsDemand: setpointAddsDemand(direction, device.currentTarget, keepC),
    surplusAddsDemand: setpointAddsDemand(direction, device.currentTarget, surplusC),
    keepAsksLessThanIntended: asksLessThanIntended(keepC),
    surplusAsksLessThanIntended: asksLessThanIntended(surplusC),
    // Against what the capability can hold: a desired setpoint past its range is
    // one the device can never report, so it is never short of it for that part.
    targetShortOfDesired: demandShortfallC(
      direction, device.currentTarget, keepC,
    ) >= TARGET_DEFICIT_TOLERANCE_C,
    roomShortOfIntended: demandShortfallC(direction, device.currentTemperature, intendedC) > toleranceC,
  };
}
