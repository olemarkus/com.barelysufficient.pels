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
  PriceTargetShift,
  ModePreparationOccurrence, PreparedModeTarget,
  ResolveManualTemperatureHold,
  ResolveTemperatureSetpoints,
  ResolvedShedBehavior,
  TemperatureSetpoints,
} from '../../packages/planner-types/src/temperatureSetpoints';
import { isTemperatureControlDevice } from '../../packages/shared-domain/src/temperatureDeviceKind';
import { PriceLevel } from '../price/priceLevels';
import {
  resolvePriceOptimizationConfig,
  type PriceOptimizationSettings,
} from '../price/priceOptimizer';
import {
  getPrimaryTargetCapability,
  normalizeTargetCapabilityValue,
} from '../../packages/shared-domain/src/targetCapabilities';
import { applyPriceShift } from './priceShift';
import {
  demandShortfallC,
  moreDemandingSetpoint,
  setpointAddsDemand,
  towardDemand,
} from './setpointDemand';

/**
 * Where the owner's intent is read from, bound by the wiring to one home. The
 * same reads the plan builder used to take for itself.
 */
export type TemperatureIntentReads = {
  getOperatingMode: () => string;
  getModeDeviceTargets: () => Readonly<Record<string, Readonly<Record<string, number>>>>;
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
  getPreparedModeTargets: (devices: readonly PlanInputDevice[]) => ReadonlyMap<string, PreparedModeTarget>;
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
  resolveManualTemperatureHold: ResolveManualTemperatureHold;
  modeTargets: Readonly<Record<string, number>>;
  settings: Readonly<Record<string, PriceOptimizationSettings>>;
  priceShiftActive: boolean;
  priceLevel: PriceLevel;
};

export function createTemperatureSetpointResolver(reads: TemperatureIntentReads): ResolveTemperatureSetpoints {
  return (devices) => {
    const temperatureDevices = devices.filter(isTemperatureInputDevice);
    if (temperatureDevices.length === 0) {
      reads.reportActivePreparation?.([]);
      return new Map();
    }
    const intent = resolveBuildIntent(reads, temperatureDevices);
    // Expire holds before mode preparation checks which devices it can take.
    const preferences = temperatureDevices.map((device) => resolveTemperaturePreference(reads, intent, device));
    const preparedTargets = reads.getPreparedModeTargets(temperatureDevices);
    const setpoints = new Map(preferences.map((preference) => {
      const { id } = preference.device;
      return [id, resolveDeviceSetpoints(reads, intent, preference, preparedTargets.get(id))];
    }));
    reads.reportActivePreparation?.(temperatureDevices.flatMap(({ id, modePreparationTemperature }) => {
      const active = setpoints.get(id)?.modePreparation;
      return active && modePreparationTemperature?.kind !== 'unclaimed_at_risk' ? [active] : [];
    }));
    return setpoints;
  };
}

/**
 * The price level is resolved only when a device here can spend it: the global
 * switch defaults ON while the device map is still empty on a fresh install, and
 * each resolution rebuilds the whole price series (~25 ms on a Homey Pro).
 */
function resolveBuildIntent(reads: TemperatureIntentReads, devices: readonly TemperatureInputDevice[]): BuildIntent {
  const mode = reads.getOperatingMode();
  const modeTargets = reads.getModeDeviceTargets()[mode] ?? {};
  const settings = reads.getPriceOptimizationSettings();
  const priceShiftActive = reads.getPriceOptimizationEnabled()
    && devices.some((device) => resolvePriceOptimizationConfig(settings, device.id).enabled);
  return {
    resolveManualTemperatureHold: reads.beginManualTemperaturePlan(mode),
    modeTargets,
    settings,
    priceShiftActive,
    priceLevel: priceShiftActive ? reads.getCurrentHourPriceLevel() : PriceLevel.UNKNOWN,
  };
}

function resolveTargetStepC(device: TemperatureInputDevice, intendedC: number): number {
  const step = getPrimaryTargetCapability(device.targets)?.step;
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

function resolveTemperaturePreference(
  reads: TemperatureIntentReads, intent: BuildIntent, device: TemperatureInputDevice,
) {
  const storedTemporaryC = reads.getTemporaryTemperatureC(device.id);
  const config = resolvePriceOptimizationConfig(intent.settings, device.id);
  const hasPriceControl = intent.priceShiftActive && config.enabled;
  const manualTemperatureHold = intent.resolveManualTemperatureHold(
    device.id, hasPriceControl ? intent.priceLevel : 'not_applied', storedTemporaryC !== null,
  );
  return { device, config, hasPriceControl, storedTemporaryC, manualTemperatureHold };
}

function resolvePreparationSetpoints(
  posture: TemperatureInputDevice['modePreparationTemperature'],
  fixedTarget: PreparedModeTarget | undefined,
  overrideC: number | undefined,
) {
  const available = overrideC === undefined;
  const smart = available ? posture : undefined;
  const fixed = available && !smart ? fixedTarget : undefined;
  return {
    fixedTargetC: fixed?.targetC,
    modePreparation: smart?.target ?? fixed,
    preparationFloorC: smart?.kind === 'claimed' ? smart.target.targetC : undefined,
  };
}

function resolveOwnerTemperatureIntent(
  preference: ReturnType<typeof resolveTemperaturePreference>,
  intent: BuildIntent,
  preparedTarget: PreparedModeTarget | undefined,
  direction: ThermalDirection,
  target: ReturnType<typeof getPrimaryTargetCapability>,
) {
  const { device, config, hasPriceControl, storedTemporaryC, manualTemperatureHold } = preference;
  // A temperature override stands in for the mode target, literally: no
  // price shift and no surplus lift. The shed limit below still applies to it. A
  // Smart task stamps no deadline floor while it is in force: the task's
  // decoration leaves the device alone (`lib/overrides/deviceOverrides.ts`).
  // Brought into the device's range and onto its step first: the settings UI, a
  // schedule or a script may have stored a value the device cannot hold, and
  // everything below measures the device against what it is asked for.
  const temporaryC = storedTemporaryC === null
    ? null : normalizeTargetCapabilityValue({ target, value: storedTemporaryC });
  const storedIntendedC = intent.modeTargets[device.id];
  const modeIntendedC = typeof storedIntendedC === 'number' ? storedIntendedC : device.currentTarget;
  const overrideC = temporaryC ?? manualTemperatureHold?.targetC;
  const { fixedTargetC, modePreparation, preparationFloorC } = resolvePreparationSetpoints(
    device.modePreparationTemperature, preparedTarget, overrideC,
  );
  const intendedC = overrideC ?? fixedTargetC ?? modeIntendedC;
  const desiredC = overrideC === undefined && hasPriceControl
    ? applyPriceShift(intendedC, config, intent.priceLevel, direction)
    : intendedC;
  return {
    intendedC,
    desiredC,
    surplusLiftC: overrideC === undefined ? config.surplusLiftC : 0,
    modePreparation,
    preparationFloorC,
    manualTemperatureHold,
    temporaryTemperatureActive: temporaryC !== null,
  };
}

function resolveDeviceSetpoints(
  reads: TemperatureIntentReads,
  intent: BuildIntent,
  preference: ReturnType<typeof resolveTemperaturePreference>,
  preparedTarget: PreparedModeTarget | undefined,
): TemperatureSetpoints {
  const { device } = preference;
  const direction = reads.getThermalDirection(device.id);
  const target = getPrimaryTargetCapability(device.targets);
  const {
    intendedC, desiredC, surplusLiftC, modePreparation, preparationFloorC,
    manualTemperatureHold, temporaryTemperatureActive,
  } = resolveOwnerTemperatureIntent(preference, intent, preparedTarget, direction, target);
  // An active smart task holds the device's setpoint at least at the task's target.
  const floorC = preparationFloorC ?? device.deadlineFloorTargetC;
  const withFloor = (setpointC: number): number => (
    typeof floorC === 'number' ? moreDemandingSetpoint(direction, setpointC, floorC) : setpointC
  );
  const keepC = normalizeTargetCapabilityValue({ target, value: withFloor(desiredC) });
  const keepPriceShift = resolveKeepPriceShift(
    keepC, normalizeTargetCapabilityValue({ target, value: withFloor(intendedC) }), intent.priceLevel,
  );
  const surplusC = normalizeTargetCapabilityValue({
    target,
    value: withFloor(resolveSurplusRawC(direction, surplusLiftC, intendedC, desiredC)),
  });
  const activeIntendedC = preparationFloorC === undefined ? intendedC : withFloor(intendedC);
  const targetStepC = resolveTargetStepC(device, activeIntendedC);
  // Half a step: keeps float quantization from reading an equal command as short.
  const toleranceC = targetStepC / 2;
  const asksLessThanIntended = (setpointC: number): boolean => (
    demandShortfallC(direction, setpointC, activeIntendedC) > toleranceC
  );
  const configured = reads.getShedBehavior(device.id);
  const resolveSetpointShed = (limitC: number): ResolvedShedBehavior => ({
    action: 'set_temperature',
    limitC,
    releasesDemand: setpointAddsDemand(direction, limitC, device.currentTarget),
    asksLessThanIntended: asksLessThanIntended(limitC),
  });
  const shed: ResolvedShedBehavior = configured.action === 'set_temperature'
    ? resolveSetpointShed(normalizeTargetCapabilityValue({ target, value: configured.temperature }))
    : configured;
  return {
    intendedC: activeIntendedC,
    ...(modePreparation ? { modePreparation } : {}),
    ...(manualTemperatureHold ? { manualTemperatureHold } : {}),
    desiredC,
    keepC,
    keepPriceShift,
    temporaryTemperatureActive,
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
      direction, device.currentTarget, normalizeTargetCapabilityValue({ target, value: desiredC }),
    ) >= TARGET_DEFICIT_TOLERANCE_C,
    roomShortOfIntended: demandShortfallC(direction, device.currentTemperature, intendedC) > toleranceC,
  };
}
