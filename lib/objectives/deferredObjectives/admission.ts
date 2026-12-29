import { everydayChargeTarget, taskAddsDemand } from '../../../packages/shared-domain/src/everydayTarget';
import type { HomeOperatingMode } from '../../../packages/contracts/src/homeOperatingMode';
import type {
  ChargeTargetHold, HeldChargeTarget, PlanInputDevice,
} from '../../../packages/planner-types/src/planInputDevice';
import type {
  DeferredDeviceDecision, DeferredHoldCause,
} from '../../../packages/planner-types/src/deferredDecoration';
import type {
  GoalTemperatureIntent, ModePreparationTemperaturePosture,
} from '../../../packages/planner-types/src/temperatureSetpoints';
import { isTaskMet, resolveTaskRemainingWork } from './taskCompletion';
import type { TaskEvaluation } from './taskEvaluation';
import type { DeferredObjectiveHorizonPlan } from './types';
import type { EverydayControlDevice, TaskAddsModeDemand } from '../types';

type AdmissionTemperature = {
  deadlineFloorTargetC?: number;
  goalTemperatureSource?: 'user_goal' | 'mode_preparation';
  modePreparationTemperature?: Extract<ModePreparationTemperaturePosture, { kind: 'claimed' }>;
};

export type DeferredAdmissionDecision = (
  | { kind: 'inactive'; budgetExempt: boolean; releaseIntent?: never }
  | { kind: 'waiting'; budgetExempt: false; releaseIntent?: never }
  | { kind: 'hold_charge_target'; hold: HeldChargeTarget; budgetExempt: false; releaseIntent?: never }
  | {
    kind: 'ordinary';
    temperature?: Extract<ModePreparationTemperaturePosture, { kind: 'unclaimed_at_risk' }>;
    budgetExempt: false;
    releaseIntent?: never;
  }
  | {
    kind: 'mode_preparation';
    temperature: Extract<ModePreparationTemperaturePosture, { kind: 'claimed' }>;
    budgetExempt: false;
    releaseIntent?: never;
  }
  | (AdmissionTemperature & {
      kind: 'planned';
      budgetExempt: boolean;
      engageBoost: boolean;
      // Boost-free startup reservation: the plan layer may hold this device's lowest-active-step
      // power back from lower-priority devices' admission until it starts. Distinct from
      // engageBoost — it reserves power, it does not escalate this device or shed anyone.
      reservesStartupPower: boolean;
      maximumStepId?: string;
      maximumStepPowerW?: number;
      releaseIntent?: 'binary_restore';
    })
  | (AdmissionTemperature & {
      kind: 'idle';
      budgetExempt: boolean;
      holdCause: DeferredHoldCause;
      releaseIntent?: 'binary_release' | 'shed_release';
    })
) & { usesAvailablePower?: true };

// Mode preparation and a higher battery-level task can both leave the
// standing settings in charge without holding or starting the device.
export const ORDINARY_CONTROL = { kind: 'ordinary', budgetExempt: false } as const;

// A release follows the device's control model. A binary charger receives a
// switch command. A stepped charger uses its configured limiting behaviour.
const usesBinaryReleaseControl = (device: PlanInputDevice | undefined): boolean => (
  device?.controlModel === 'binary_power'
);

// Planned and idle decisions retain the floor through satisfaction. Ordinary
// intervals leave the mode in charge, including edits to the mode target.
const resolveTaskTargetFloor = (evaluation: TaskEvaluation): { deadlineFloorTargetC?: number } => (
  evaluation.targetControl.kind === 'temperature'
    ? { deadlineFloorTargetC: evaluation.targetControl.value } : {}
);

const resolveReleaseIntent = (
  releasesViaBinary: boolean,
  device: PlanInputDevice | undefined,
): 'binary_release' | 'shed_release' | undefined => {
  // Its solar-surplus posture pauses and runs it in an hour the task skips.
  if (device !== undefined && followsSurplusWhileWaiting(device)) return undefined;
  if (releasesViaBinary) return 'binary_release';
  return device?.control.commandAuthority === false ? 'shed_release' : undefined;
};

const resolveBatteryPauseRelease = (device: PlanInputDevice): 'binary_release' | 'shed_release' | undefined => {
  if (usesBinaryReleaseControl(device)) return 'binary_release';
  return device.control.commandAuthority ? undefined : 'shed_release';
};

export const buildBatteryDischargePause = (device: PlanInputDevice): DeferredAdmissionDecision => ({
  kind: 'idle',
  budgetExempt: false,
  holdCause: 'battery_discharging',
  releaseIntent: resolveBatteryPauseRelease(device),
});

/**
 * A charging-installation member with no work left (its target, or a limit its
 * car reports below it) is held off and gives up its share of the installation's
 * current. A car at its limit has not met the task, so its hold names that
 * limit, never a task that is done.
 */
const resolveFinishedMemberDecision = (
  { completion, requestedTarget: targetPercent }: TaskEvaluation, device: PlanInputDevice,
): DeferredAdmissionDecision => {
  if (completion.kind === 'device_stopped' && completion.stop.kind === 'reported_limit') {
    const hold = { kind: 'car_limit_reached' as const, limitPercent: completion.stop.limit, targetPercent };
    return { kind: 'hold_charge_target', budgetExempt: false, hold };
  }
  const releaseIntent = resolveReleaseIntent(true, device);
  return { kind: 'idle', budgetExempt: false, holdCause: 'task_done', ...(releaseIntent ? { releaseIntent } : {}) };
};

const resolveDecision = (
  evaluation: TaskEvaluation,
  device: PlanInputDevice | undefined,
  everyday: EverydayControl,
): DeferredAdmissionDecision => {
  if (device?.controlAdapter?.chargingInstallation && resolveTaskRemainingWork(evaluation.completion) === 'none') {
    return resolveFinishedMemberDecision(evaluation, device);
  }
  if (evaluation.planning.kind === 'inactive') return { kind: 'inactive', budgetExempt: false };
  if (evaluation.planning.kind === 'awaiting_plan') {
    return evaluation.planning.device === 'replanning'
      ? { kind: 'waiting', budgetExempt: false } : { kind: 'inactive', budgetExempt: false };
  }
  if (evaluation.planning.kind === 'awaiting_prices' && evaluation.planning.device === 'held') {
    const releaseIntent = resolveReleaseIntent(usesBinaryReleaseControl(device), device);
    return {
      kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours',
      ...resolveTaskTargetFloor(evaluation),
      ...(releaseIntent ? { releaseIntent } : {}),
    };
  }
  if (evaluation.planning.kind === 'learning' || evaluation.planning.kind === 'awaiting_prices') {
    // Runs toward the task's target like an hour booked at 0 kWh: no plan backs a
    // promise, so it claims no exemption, boost or startup reservation and runs
    // only on capacity that is actually free. A task still without prices at its
    // latest start runs the same way.
    return {
      kind: 'planned',
      budgetExempt: false,
      engageBoost: false,
      reservesStartupPower: false,
      ...resolveTaskTargetFloor(evaluation),
      ...(usesBinaryReleaseControl(device) ? { releaseIntent: 'binary_restore' as const } : {}),
    };
  }
  return resolveAllocatedDecision(evaluation, evaluation.planning.plan, device, everyday);
};

/** The charger's own setting, as its standing hold was measured against it; null with none. */
const readStandingChargeTarget = (hold: ChargeTargetHold): number | null => (
  hold.kind === 'below_target' || hold.kind === 'target_reached' || hold.kind === 'car_limit_reached'
    ? hold.targetPercent : null
);

/** The car is where its charger stops: at the charger's setting, or at its own reported limit. */
const isAtChargeStop = (hold: ChargeTargetHold): boolean => (
  hold.kind === 'target_reached' || hold.kind === 'car_limit_reached'
);

export type EverydayControl = (evaluation: TaskEvaluation, device: EverydayControlDevice) => boolean;

/** Read the standing posture before a task can lend authority or set its own target. */
export function createEverydayControl(
  mode: HomeOperatingMode, taskAddsModeDemand: TaskAddsModeDemand,
): EverydayControl {
  return ({ targetControl, requestedTarget }, device) => {
    if (mode !== 'metered' || !device.control.managed || !device.control.commandAuthority
      || device.startPolicyInForce !== 'unrestricted') return false;
    if (targetControl.kind === 'temperature') return taskAddsModeDemand(device, requestedTarget);
    const hold = device.chargeTargetHold;
    if (targetControl.kind !== 'ev_soc') return false;
    const targetPercent = readStandingChargeTarget(hold);
    return targetPercent !== null && taskAddsDemand(everydayChargeTarget({ targetPercent }), requestedTarget);
  };
}

/**
 * Whether an unfinished task leaves its device to its everyday settings in the
 * periods it does not book. Admission asks it for the current period, and the
 * tasks below for the periods ahead (`DrawsBetweenBookings`).
 */
const leavesUnbookedPeriods = (
  evaluation: TaskEvaluation, { departureHold, partialPriceSchedule }: DeferredObjectiveHorizonPlan,
  device: EverydayControlDevice, everyday: EverydayControl,
): boolean => evaluation.completion.kind === 'unmet' && departureHold === undefined
  && partialPriceSchedule === undefined && everyday(evaluation, device);

/**
 * Whether the device can take grid power between its task's bookings: the task
 * leaves it to its everyday settings, and those settings do not hold it off (its
 * charge target is reached) or keep it to measured surplus.
 */
export type DrawsBetweenBookings = (evaluation: TaskEvaluation) => boolean;

export function createDrawsBetweenBookings(
  everyday: EverydayControl, devices: readonly EverydayControlDevice[],
): DrawsBetweenBookings {
  const byId = new Map(devices.map((device) => [device.id, device]));
  return (evaluation) => {
    const device = byId.get(evaluation.deviceId);
    const { planning } = evaluation;
    return device !== undefined && planning.kind === 'allocated'
      && !isAtChargeStop(device.chargeTargetHold) && !followsSurplusWhileWaiting(device)
      && leavesUnbookedPeriods(evaluation, planning.plan, device, everyday);
  };
}

export function resolveReleasedDecision(
  evaluation: TaskEvaluation, horizonPlan: DeferredObjectiveHorizonPlan, device: PlanInputDevice | undefined,
  everyday: EverydayControl | undefined,
): DeferredAdmissionDecision {
  if (device && everyday && horizonPlan.currentHourClaim === 'released' && horizonPlan.claimReason === 'unbooked'
    && leavesUnbookedPeriods(evaluation, horizonPlan, device, everyday)) return ORDINARY_CONTROL;
  // A released period that still belongs to the task holds the device until
  // its next booking or deadline. A binary release agrees with that hold.
  // Stepped devices with standing authority follow the planner's hold directly.
  const releaseIntent = resolveReleaseIntent(usesBinaryReleaseControl(device), device);
  const waitingCause = horizonPlan.departureHold === 'waiting' ? 'departure_wait' : 'cheaper_hours';
  const holdCause: DeferredHoldCause = isTaskMet(evaluation.completion) ? 'task_done' : waitingCause;
  return {
    kind: 'idle', budgetExempt: false, holdCause, ...resolveTaskTargetFloor(evaluation),
    ...(releaseIntent ? { releaseIntent } : {}),
  };
}

const resolvePlanMaximumStep = (
  { maximumStepId, maximumStepPowerW }: DeferredObjectiveHorizonPlan,
): { maximumStepId?: string; maximumStepPowerW?: number } => ({
  ...(maximumStepId === undefined ? {} : { maximumStepId }),
  ...(maximumStepPowerW === undefined ? {} : { maximumStepPowerW }),
});

const resolveAllocatedDecision = (
  evaluation: TaskEvaluation,
  horizonPlan: DeferredObjectiveHorizonPlan,
  device: PlanInputDevice | undefined,
  everyday: EverydayControl,
): DeferredAdmissionDecision => {
  const releasesViaBinary = usesBinaryReleaseControl(device);
  const floor = resolveTaskTargetFloor(evaluation);
  const maximumStep = resolvePlanMaximumStep(horizonPlan);
  if (horizonPlan.departureHold === 'interim' && !isTaskMet(evaluation.completion)) {
    return {
      kind: 'idle', budgetExempt: false, holdCause: 'departure_interim',
      ...floor,
      ...(releasesViaBinary ? { releaseIntent: 'binary_release' as const } : {}),
    };
  }
  if (horizonPlan.runsOnAvailablePower === true && !isTaskMet(evaluation.completion)) {
    return {
      kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: false,
      usesAvailablePower: true, ...floor, ...maximumStep,
      ...(releasesViaBinary ? { releaseIntent: 'binary_restore' as const } : {}),
    };
  }
  if (horizonPlan.currentHourClaim === 'released') {
    return resolveReleasedDecision(evaluation, horizonPlan, device, everyday);
  }
  // A satisfied task keeps the hours it booked, as top-ups that promise nothing.
  // The evaluator strips rescue permission on acceptance, so nothing below escalates for it.
  //
  // Extra authority backs a promise and applies only where the hour books energy.
  // An hour booked at 0 kWh runs on capacity that turns
  // out to be free; escalating there would let a task take an hour a
  // higher-priority task reserved, because a boost yields only to a higher-priority
  // device that is already limited (`countFairnessLimitedDevices`), never to one
  // that has merely reserved the hour.
  const promisesEnergy = (horizonPlan.currentBucket?.plannedUsefulEnergyKWh ?? 0) > 0;
  return {
    kind: 'planned',
    budgetExempt: evaluation.permissions.budgetExempt && promisesEnergy,
    engageBoost: evaluation.permissions.limitLowerPriority && promisesEnergy,
    reservesStartupPower: evaluation.permissions.pauseLowerPriority && promisesEnergy,
    ...floor, ...maximumStep,
    ...(releasesViaBinary ? { releaseIntent: 'binary_restore' as const } : {}),
  };
};

/** Admit one live user task against the device's standing posture. */
export const resolveTaskAdmission = (
  evaluation: TaskEvaluation, device: PlanInputDevice | undefined, everyday: EverydayControl,
): DeferredAdmissionDecision | undefined => {
  if (device?.lastResort) return undefined;
  const decision: DeferredAdmissionDecision = evaluation.targetControl.kind === 'battery_hold'
    ? { kind: 'hold_charge_target', hold: evaluation.targetControl.hold, budgetExempt: false }
    : resolveDecision(evaluation, device, everyday);
  return evaluation.usesAvailablePower === true ? { ...decision, usesAvailablePower: true } : decision;
};

/**
 * "Leave off until turned on again" against a smart task: the task wins (owner
 * ruling, 2026-10-06). An hour the task books LIFTS the hold for this cycle: the
 * device drops the flag here, and the executor's own hold gate reads the lift
 * (`liftsExternalOffHold` → `PlanEngineState.isExternalOffHeld`).
 *
 * Lifted, never cleared. The stored hold ends the ordinary way, when the device
 * is observed on (the release sweep in `setup/homeRuntime/planDevicePrePass.ts`).
 * A booked hour PELS cannot start the device in (shed all hour, a dry run)
 * therefore leaves the hold in place for when the task is gone.
 *
 * An hour the task does not book leaves the hold alone: both want the device
 * off, and the owner's off action stays the reason shown for it.
 */
const liftsExternalOffHold = (
  decision: DeferredAdmissionDecision,
  device: PlanInputDevice,
): boolean => decision.kind === 'planned' && device.externalOffHoldActive === true;

const withoutExternalOffHold = (device: PlanInputDevice): PlanInputDevice => {
  const { externalOffHoldActive: _lifted, ...rest } = device;
  void _lifted;
  return rest;
};

/**
 * Does this task need to CONTRIBUTE authority for the device this cycle?
 *
 * Only when PELS has no standing authority over the device. With authority,
 * normal behaviour runs — the deferred plan must not bypass
 * restore admission, cooldowns, or daily-budget logic.
 *
 * This used to write `controllable: true` onto the device, i.e. runtime code
 * overwriting an owner setting mid-cycle, which forced every downstream reader
 * to know whether it ran before or after admission
 * (`lib/device/deviceActionProjection.ts` documents ordering around exactly
 * that). It now contributes a term to the derived `commandAuthority` instead, so
 * the settings stay the owner's and the ordering constraint is gone.
 */
const contributesCommandAuthority = (
  decision: DeferredAdmissionDecision,
  device: PlanInputDevice,
): boolean => (
  decision.kind !== 'inactive'
  && device.control.commandAuthority === false
  // A held device in an hour the task does not book is already off by its
  // owner's hand; there is nothing for the task to release.
  && device.externalOffHoldActive !== true
);

/**
 * Whether a device keeps following its solar-surplus setting in an hour its
 * smart task skips (owner ruling 2026-11-17). The task waits for a cheaper
 * hour to buy energy; surplus the home would export costs nothing, so a device
 * the owner put on "Run on solar surplus" or "Charge on solar surplus" still
 * takes it, and what it takes counts toward the task like any other draw. The
 * posture spends measured export only, so the device still never runs on grid
 * import in a skipped hour. In a booked hour the task decides, as before.
 */
export const followsSurplusWhileWaiting = (
  device: Pick<PlanInputDevice, 'surplusOnly' | 'surplusTracking'>,
): boolean => device.surplusOnly === true || device.surplusTracking;

/**
 * A deferred hour holds a device that has command authority of its OWN (Power-limit
 * control on, or "Only PELS starts this device" in force) off, through the planner.
 *
 * Only an idle decision asks for this hold. An unbooked period under
 * ordinary control leaves the device with its existing settings.
 *
 * A device the task lends authority to keeps its configured release posture.
 * Both holds are task scheduling, not capacity pressure.
 *
 * A device on a solar-surplus posture is not held by the task in an hour it
 * skips (`followsSurplusWhileWaiting`): its own posture holds it off and runs
 * it on measured export.
 */
const resolveDeferredHold = (
  decision: DeferredAdmissionDecision,
  device: PlanInputDevice,
): PlanInputDevice['deferredHold'] => {
  if (decision.kind !== 'idle') return undefined;
  if (decision.holdCause === 'departure_interim') {
    return device.control.commandAuthority || contributesCommandAuthority(decision, device) ? 'off' : undefined;
  }
  if (decision.holdCause === 'battery_discharging') {
    const canPause = device.control.commandAuthority || contributesCommandAuthority(decision, device);
    return canPause ? 'battery_pause' : undefined;
  }
  if (followsSurplusWhileWaiting(device)) return undefined;
  if (device.control.commandAuthority) return 'off';
  return contributesCommandAuthority(decision, device) ? 'configured' : undefined;
};

// A planned limit-lower-priority task forces the device's boost on. `resolveBoostActive`
// (`lib/plan/planBoost.ts`) honours the request wherever the producer resolved a drivable
// boost (`boostSupported`), so the existing escalation/shedding machinery claims
// capacity from lower-priority devices — whatever kind of device it is.
const resolveBoostFields = (engageBoost: boolean): { forceBoostActive?: true } => (
  engageBoost ? { forceBoostActive: true } : {}
);

const overrideCommandAuthority = (device: PlanInputDevice, override: boolean): Partial<PlanInputDevice> => (
  override ? { control: { ...device.control, commandAuthority: true } } : {}
);

// The per-device decoration spread. Hoisted out of the map callback so that callback's
// cyclomatic complexity stays within budget; each flag is only ever added when set.

const buildAdmissionDecoration = (
  device: PlanInputDevice,
  override: boolean,
  claims: DeferredHourClaims,
  goalTemperatureIntent: GoalTemperatureIntent | undefined,
): Partial<PlanInputDevice> => ({
  // OR'd onto the device's current posture, never assigned: the owner's two
  // settings are untouched and only the derived per-cycle authority moves.
  ...overrideCommandAuthority(device, override),
  ...(claims.budgetExempt ? { budgetExempt: true } : {}),
  ...resolveBoostFields(claims.engageBoost),
  ...(claims.reservesStartupPower ? { reservesStartupPower: true } : {}),
  ...(claims.usesAvailablePower ? { usesAvailablePower: true } : {}),
  ...(claims.liftsStartPolicyHold ? { startPolicyHoldLifted: true } : {}),
  ...(claims.liftsChargeTargetHold ? { chargeTargetHoldLifted: true } : {}),
  ...(goalTemperatureIntent ? { goalTemperatureIntent } : {}),
});

/**
 * What this decision claims ON BEHALF of the device for this hour. Grouped
 * rather than inlined so the map callback stays within its complexity budget.
 */
type DeferredHourClaims = {
  budgetExempt: boolean;
  engageBoost: boolean;
  reservesStartupPower: boolean;
  usesAvailablePower: boolean;
  liftsStartPolicyHold: boolean;
  liftsChargeTargetHold: boolean;
};

const resolveHourClaims = (
  decision: DeferredAdmissionDecision,
  device: PlanInputDevice,
): DeferredHourClaims => {
  const planned = decision.kind === 'planned';
  return {
    // The rescue budget exemption applies cap-agnostically, but only during the
    // planned current bucket. It should not turn idle/background cycles into the
    // device's standing budget-exemption setting.
    budgetExempt: decision.budgetExempt,
    // Engage the device's boost while a limit-lower-priority task is in its planned hours.
    // This reuses the existing boost machinery (EV chargers via evBoost, stepped thermal
    // devices via temperatureBoost) to escalate past the shed-invariant and claim capacity
    // from lower-priority devices — the deferred target override already commands the task's
    // target. Physical capacity stays enforced by the capacity guard.
    engageBoost: planned && decision.engageBoost,
    // Boost-free startup reservation: entitle the device to hold its lowest-active-step power
    // back from lower-priority admission until it starts. Only during planned hours (same gate
    // as engageBoost); it never sets forceBoostActive and never sheds anyone.
    reservesStartupPower: planned && decision.reservesStartupPower,
    usesAvailablePower: decision.usesAvailablePower === true,
    // "Only PELS starts this device" means a smart task and nothing else, so a
    // task that books this hour is the one thing that lifts the baseline of off,
    // also when it booked it at 0 kWh (wanted on price, but the forecast left no
    // room). Lifting only hands the device to the live planner, which still admits
    // it on real capacity, so it runs only when the house has room.
    // `idle` / `released` stay held: the task decided it can finish without the
    // hour, typically waiting for a cheaper one, and lifting there would let the
    // ordinary restore lane start a device its own task chose to leave alone.
    // The policy IN FORCE, not the stored one: with Power-limit control on there
    // is no hold to lift (`resolveStartPolicyInForce`).
    // The literal, not a shared predicate: see the note on
    // `isStartPolicyHeldDevice` (`lib/plan/shedding/startPolicyHold.ts`) — the
    // boundary that separates these two readers is why the comparison is
    // duplicated, and shared-domain is not a legal home for it.
    liftsStartPolicyHold: planned && device.startPolicyInForce === 'pels_only',
    // A charger's target battery level gives way the same way: a smart task wins
    // during its booked hours, so a task that books this hour may charge past the
    // target. The separate replan wait preserves a running charger's lift
    // for a reached target only. An `idle` task wants the charger off
    // anyway, and a percentage task waiting for its level supplies its own
    // hold. The producer's answer, read directly, for the boundary reason
    // above (`resolveHeldChargeTarget`, `lib/plan/shedding/chargeTargetHold.ts`).
    liftsChargeTargetHold: planned
      && (isAtChargeStop(device.chargeTargetHold) || device.chargeTargetHold.kind === 'awaiting_level'),
  };
};

const claimsAnything = (claims: DeferredHourClaims): boolean => (
  claims.budgetExempt || claims.engageBoost || claims.reservesStartupPower || claims.liftsStartPolicyHold
  || claims.liftsChargeTargetHold || claims.usesAvailablePower
);

// Keep limiting authority while withdrawing task requests. An already-running
// device keeps its start-policy lift and can continue past the standing
// charge target. A missing level or the task's own battery hold still stops it.
const decoratePlanningWait = (device: PlanInputDevice, override: boolean): PlanInputDevice => ({
  ...device,
  ...overrideCommandAuthority(device, override),
  waitingForTaskPlan: true,
  ...(device.currentState === 'on' && isAtChargeStop(device.chargeTargetHold)
    ? { chargeTargetHoldLifted: true as const } : {}),
  ...(device.startPolicyInForce === 'pels_only' && device.currentState === 'on'
    ? { startPolicyHoldLifted: true as const } : {}),
});

// A car already held at its own limit keeps that hold: at a goal equal to the
// limit both are true, and the card says the same before and after the task ends.
const decorateChargeTargetHold = (
  device: PlanInputDevice, hold: HeldChargeTarget, override: boolean,
): PlanInputDevice => (
  device.control.commandAuthority || override
    ? {
      ...device,
      ...overrideCommandAuthority(device, override),
      chargeTargetHold: device.chargeTargetHold.kind === 'car_limit_reached' ? device.chargeTargetHold : hold,
    }
    : device
);

function usesBorrowedTemperatureAuthority(override: boolean, claims: DeferredHourClaims): boolean {
  return override || claims.budgetExempt || claims.engageBoost || claims.reservesStartupPower
    || claims.liftsStartPolicyHold;
}

function decorateModePreparation(
  device: PlanInputDevice, temperature: ModePreparationTemperaturePosture,
): PlanInputDevice {
  return {
    ...device, modePreparationTemperature: temperature,
    ...(temperature.kind === 'claimed' ? {
      goalTemperatureIntent: { source: 'mode_preparation', authority: 'standing', targetC: temperature.target.targetC },
    } : {}),
  };
}

function resolveGoalTemperatureIntent(
  decision: DeferredAdmissionDecision,
  override: boolean,
  claims: DeferredHourClaims,
): GoalTemperatureIntent | undefined {
  if (decision.kind !== 'planned' && decision.kind !== 'idle') return undefined;
  const targetC = decision.deadlineFloorTargetC;
  if (targetC === undefined) return undefined;
  return {
    source: decision.goalTemperatureSource ?? 'user_goal',
    authority: usesBorrowedTemperatureAuthority(override, claims) ? 'borrowed' : 'standing',
    targetC,
  };
}

function finishAdmissionDecoration(
  decision: Extract<DeferredAdmissionDecision, { kind: 'inactive' | 'idle' | 'planned' }>,
  device: PlanInputDevice,
  override: boolean,
  deferredHold: PlanInputDevice['deferredHold'],
): PlanInputDevice {
  const claims = resolveHourClaims(decision, device);
  const temperature = resolveGoalTemperatureIntent(decision, override, claims);
  const { maximumStepId, maximumStepPowerW } = decision.kind === 'planned' ? decision : {};
  const modePreparationTemperature = decision.kind === 'inactive' ? undefined : decision.modePreparationTemperature;
  if (!override && !deferredHold && !temperature && !claimsAnything(claims)
    && maximumStepId === undefined && maximumStepPowerW === undefined) return device;
  return {
    ...device,
    ...buildAdmissionDecoration(device, override, claims, temperature),
    ...(modePreparationTemperature ? { modePreparationTemperature } : {}),
    ...(deferredHold ? { deferredHold } : {}),
    ...(maximumStepId !== undefined ? { maximumStepId } : {}),
    ...(maximumStepPowerW !== undefined ? { maximumStepPowerW } : {}),
  };
}

// Surplus postures govern released hours except when the device must pause for
// battery discharge or the fixed departure tail. An absent device has no posture.
function projectDecision(
  decision: DeferredAdmissionDecision, device?: PlanInputDevice,
): DeferredDeviceDecision {
  const { kind, releaseIntent } = decision;
  if (kind === 'planned') return { control: 'planned', releaseIntent };
  if (kind === 'hold_charge_target') return { control: 'charge_target' };
  if (kind !== 'idle') return {};
  const { holdCause } = decision;
  const governs = holdCause === 'battery_discharging' || holdCause === 'departure_interim'
    || !device || !followsSurplusWhileWaiting(device);
  return { control: governs ? 'idle' : undefined, holdCause, releaseIntent };
}

// The devices carry control and setpoint overrides; the companion decision
// carries the task intent that planner stages need independently of the device.
export function applyDeferredAdmissionToInput(
  devices: PlanInputDevice[],
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
) {
  const decisionsByDeviceId = new Map<string, DeferredDeviceDecision>();
  if (decisions.size === 0) return { admittedDevices: devices, decisionsByDeviceId };
  const admittedDevices = devices.map((heldOrFree) => {
    const decision = decisions.get(heldOrFree.id);
    if (!decision) return heldOrFree;
    const projected = projectDecision(decision, heldOrFree);
    if (decision.kind === 'ordinary' || decision.kind === 'mode_preparation') {
      decisionsByDeviceId.set(heldOrFree.id, projected);
      return decision.temperature ? decorateModePreparation(heldOrFree, decision.temperature) : heldOrFree;
    }
    const liftsHold = liftsExternalOffHold(decision, heldOrFree);
    const device = liftsHold ? withoutExternalOffHold(heldOrFree) : heldOrFree;
    const override = contributesCommandAuthority(decision, device);
    const deferredHold = resolveDeferredHold(decision, device);
    decisionsByDeviceId.set(device.id, {
      ...projected, forceShed: deferredHold !== undefined, lentAuthority: override, liftsExternalOffHold: liftsHold,
    });
    if (decision.kind === 'waiting') return decoratePlanningWait(device, override);
    if (decision.kind === 'hold_charge_target') return decorateChargeTargetHold(device, decision.hold, override);
    return finishAdmissionDecoration(decision, device, override, deferredHold);
  });
  // An admission can still explain an absent device, but cannot lend it authority,
  // lift a stored hold, or seed a shed without an input device.
  for (const [deviceId, decision] of decisions) {
    if (!decisionsByDeviceId.has(deviceId)) decisionsByDeviceId.set(deviceId, projectDecision(decision));
  }
  return { admittedDevices, decisionsByDeviceId };
}
