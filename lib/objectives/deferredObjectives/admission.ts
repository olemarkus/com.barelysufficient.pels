import type { HeldChargeTarget, PlanInputDevice } from '../../../packages/planner-types/src/planInputDevice';
import type {
  DeferredHoldCause, DeferredReleaseIntent,
} from '../../../packages/planner-types/src/deferredDecoration';
import type {
  GoalTemperatureIntent, ModePreparationTemperaturePosture,
} from '../../../packages/planner-types/src/temperatureSetpoints';
import { isTaskSatisfied } from './taskCompletion';
import type { TaskEvaluation } from './taskEvaluation';
import type { DeferredObjectiveHorizonPlan } from './types';

export type { DeferredReleaseIntent };

export type DeferredAdmissionDecision = (
  | { kind: 'inactive'; budgetExempt: boolean; releaseIntent?: never }
  | { kind: 'waiting'; budgetExempt: false; releaseIntent?: never }
  | { kind: 'hold_charge_target'; hold: HeldChargeTarget; budgetExempt: false; releaseIntent?: never }
  | {
    kind: 'mode_preparation';
    temperature: ModePreparationTemperaturePosture;
    budgetExempt: false;
    releaseIntent?: never;
  }
  | {
      kind: 'planned';
      budgetExempt: boolean;
      engageBoost: boolean;
      // Boost-free startup reservation: the plan layer may hold this device's lowest-active-step
      // power back from lower-priority devices' admission until it starts. Distinct from
      // engageBoost — it reserves power, it does not escalate this device or shed anyone.
      reservesStartupPower: boolean;
      deadlineFloorTargetC?: number;
      maximumStepId?: string;
      maximumStepPowerW?: number;
      goalTemperatureSource?: 'user_goal' | 'mode_preparation';
      modePreparationTemperature?: Extract<ModePreparationTemperaturePosture, { kind: 'claimed' }>;
      releaseIntent?: 'binary_restore';
    }
  | {
      kind: 'idle';
      budgetExempt: boolean;
      holdCause: DeferredHoldCause;
      deadlineFloorTargetC?: number;
      releaseIntent?: 'binary_release' | 'shed_release';
    }
) & { usesAvailablePower?: true };

export const buildDeferredDemandDeviceIds = (
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
): ReadonlySet<string> => new Set(
  [...decisions]
    .filter(([, decision]) => decision.kind === 'planned')
    .map(([deviceId]) => deviceId),
);

// Release routing is keyed on the device's CONTROL MODALITY, not the objective
// kind — a smart task is device-agnostic (the only EV-specific thing, the SoC
// unit, lives in the objective's progress/target math, never here). A
// `binary_power` device (e.g. an EV charger) is released/resumed via its binary
// control (`binary_release` / `binary_restore`); `temperature_target` and
// `stepped_load` devices fire their configured shedBehavior (`shed_release`).
// Mirrors the "branch on control modality, not device kind" rule used elsewhere.
const usesBinaryReleaseControl = (device: PlanInputDevice | undefined): boolean => (
  device?.controlModel === 'binary_power'
);

// During an active task the task's setpoint is the device's floor in every hour,
// also once the task is satisfied: a mode change or the task finishing must not
// write a lower mode target over it (owner ruling 2026-10-17). A released hour
// still holds the device off through its shed posture, which carries its own limit.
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

const resolveDecision = (
  evaluation: TaskEvaluation,
  device: PlanInputDevice | undefined,
): DeferredAdmissionDecision => {
  if (device?.controlAdapter?.chargingInstallation && isTaskSatisfied(evaluation.completion)) {
    const releaseIntent = resolveReleaseIntent(true, device);
    return { kind: 'idle', budgetExempt: false, holdCause: 'task_done', ...(releaseIntent ? { releaseIntent } : {}) };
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
  return resolveAllocatedDecision(evaluation, evaluation.planning.plan, device);
};

export function resolveReleasedDecision(
  evaluation: TaskEvaluation, horizonPlan: DeferredObjectiveHorizonPlan, device: PlanInputDevice | undefined,
): DeferredAdmissionDecision {
  // Released bucket: hold the device in its configured release posture. Besides
  // genuine idle hours (nothing booked here and nothing left to deliver), a booked
  // hour is released when what is left fits the cheaper booked hours
  // (`withCurrentPeriodNeed`). This is a live per-cycle control decision on the
  // admission path; the clock-driven recorder is insulated, so no revision is
  // written (the device's idling re-books the cheaper hours at the next :58 settle).
  //
  // A satisfied task holds its device the same way: an hour it did not book runs
  // nothing until the deadline (owner ruling 2026-10-17).
  //
  // Binary-controlled devices (cap-on or cap-off): always release the binary control.
  // A device with authority of its own is ALSO held off through the planner
  // (`resolveDeferredHold`), so the plan's shed and this release agree: the smart task's
  // whole point is not to run outside planned hours.
  //
  // Non-binary cap-off: emit shed_release once so the configured shedBehavior fires. Cap-on
  // non-binary gets no release intent — emitting shed_release there would race the
  // planner's own decisions — and is held off through the planner instead
  // (`resolveDeferredHold`, `deferredHold`).
  const releaseIntent = resolveReleaseIntent(usesBinaryReleaseControl(device), device);
  const waitingCause = horizonPlan.departureHold === 'waiting' ? 'departure_wait' : 'cheaper_hours';
  const holdCause: DeferredHoldCause = isTaskSatisfied(evaluation.completion) ? 'task_done' : waitingCause;
  return {
    kind: 'idle', budgetExempt: false, holdCause, ...resolveTaskTargetFloor(evaluation),
    ...(releaseIntent ? { releaseIntent } : {}),
  };
}

const resolveAllocatedDecision = (
  evaluation: TaskEvaluation,
  horizonPlan: DeferredObjectiveHorizonPlan,
  device: PlanInputDevice | undefined,
): DeferredAdmissionDecision => {
  const releasesViaBinary = usesBinaryReleaseControl(device);
  const floor = resolveTaskTargetFloor(evaluation);
  const maximumStep = horizonPlan.maximumStepId === undefined ? {} : { maximumStepId: horizonPlan.maximumStepId };
  if (horizonPlan.departureHold === 'interim' && !isTaskSatisfied(evaluation.completion)) {
    return {
      kind: 'idle', budgetExempt: false, holdCause: 'departure_interim',
      ...floor,
      ...(releasesViaBinary ? { releaseIntent: 'binary_release' as const } : {}),
    };
  }
  if (horizonPlan.runsOnAvailablePower === true && !isTaskSatisfied(evaluation.completion)) {
    return {
      kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: false,
      usesAvailablePower: true, ...floor, ...maximumStep,
      ...(releasesViaBinary ? { releaseIntent: 'binary_restore' as const } : {}),
    };
  }
  // The producer resolved the claim this hour carries (`resolveCurrentHourClaim`);
  // admission maps it 1:1 and adds only the release ROUTING, which is a
  // device-modality question the producer cannot answer.
  if (horizonPlan.currentHourClaim === 'released') return resolveReleasedDecision(evaluation, horizonPlan, device);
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

const resolveDecisionWithAvailablePower = (
  evaluation: TaskEvaluation, device: PlanInputDevice | undefined,
): DeferredAdmissionDecision => {
  const decision: DeferredAdmissionDecision = evaluation.targetControl.kind === 'battery_hold'
    ? { kind: 'hold_charge_target', hold: evaluation.targetControl.hold, budgetExempt: false }
    : resolveDecision(evaluation, device);
  return evaluation.usesAvailablePower === true ? { ...decision, usesAvailablePower: true } : decision;
};

/** Admission consumes live evaluations; the objective controller excludes expired tasks before this seam. */
export const applyDeferredObjectiveAdmission = (
  evaluations: readonly TaskEvaluation[],
  devices: readonly PlanInputDevice[] = [],
): Map<string, DeferredAdmissionDecision> => {
  const deviceById = new Map(devices.map((device) => [device.id, device]));
  const decisions = new Map<string, DeferredAdmissionDecision>();
  for (const evaluation of evaluations) {
    const device = deviceById.get(evaluation.deviceId);
    if (device?.lastResort) continue;
    decisions.set(evaluation.deviceId, resolveDecisionWithAvailablePower(evaluation, device));
  }
  return decisions;
};

/**
 * "Leave off until turned on again" against a smart task: the task wins (owner
 * ruling, 2026-10-06). An hour the task books LIFTS the hold for this cycle: the
 * device drops the flag here, and the executor's own hold gate reads the lift
 * (`externalOffHoldLiftedDeviceIds` → `PlanEngineState.isExternalOffHeld`).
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
 * During an active smart task the task decides whether the device runs, also with
 * power limiting on (owner ruling, 2026-09-25): the task may aim higher than the
 * mode would, so running as normal in an hour it skipped spends energy it has
 * scheduled for a cheaper one. This used to be left to "the planner's normal
 * lane", which had nothing to hold a stepped device with, so it ran on spare
 * capacity, and released a binary one by command while the plan kept it on.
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

export type DeferredAdmissionInput = {
  devices: PlanInputDevice[];
  forceShedSet: Set<string>;
  /** Devices this cycle's task lends PELS authority over (`contributesCommandAuthority`). */
  lentAuthorityDeviceIds: Set<string>;
  /** Devices whose "Leave off" hold this cycle's booked hour lifts (`liftsExternalOffHold`). */
  externalOffHoldLiftedDeviceIds: Set<string>;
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
      && (device.chargeTargetHold.kind === 'target_reached' || device.chargeTargetHold.kind === 'awaiting_level'),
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
  ...(device.currentState === 'on' && device.chargeTargetHold.kind === 'target_reached'
    ? { chargeTargetHoldLifted: true as const } : {}),
  ...(device.startPolicyInForce === 'pels_only' && device.currentState === 'on'
    ? { startPolicyHoldLifted: true as const } : {}),
});

const decorateChargeTargetHold = (
  device: PlanInputDevice, hold: HeldChargeTarget, override: boolean,
): PlanInputDevice => (
  device.control.commandAuthority || override
    ? { ...device, ...overrideCommandAuthority(device, override), chargeTargetHold: hold }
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
    source: decision.kind === 'planned' ? decision.goalTemperatureSource ?? 'user_goal' : 'user_goal',
    authority: usesBorrowedTemperatureAuthority(override, claims) ? 'borrowed' : 'standing',
    targetC,
  };
}

function finishAdmissionDecoration(
  decision: Exclude<DeferredAdmissionDecision, { kind: 'mode_preparation' | 'waiting' | 'hold_charge_target' }>,
  device: PlanInputDevice,
  override: boolean,
  deferredHold: PlanInputDevice['deferredHold'],
): PlanInputDevice {
  const claims = resolveHourClaims(decision, device);
  const temperature = resolveGoalTemperatureIntent(decision, override, claims);
  const { maximumStepId, maximumStepPowerW, modePreparationTemperature } = decision.kind === 'planned' ? decision : {};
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

// Translate an active deferred objective into a temporary capacity-control-on signal for the
// shedding/restore pipeline. The shedding and restore modules stay agnostic of objectives:
// they only see a managed device and (for idle hours) a seeded shed-set entry. The task's
// thermostat floor travels on every planned and idle decision, beside the task's other claims.
export const applyDeferredAdmissionToInput = (
  devices: PlanInputDevice[],
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
): DeferredAdmissionInput => {
  if (decisions.size === 0) {
    return {
      devices, forceShedSet: new Set(), lentAuthorityDeviceIds: new Set(), externalOffHoldLiftedDeviceIds: new Set(),
    };
  }
  const forceShedSet = new Set<string>();
  const lentAuthorityDeviceIds = new Set<string>();
  const externalOffHoldLiftedDeviceIds = new Set<string>();
  const transformed = devices.map((heldOrFree) => {
    const decision = decisions.get(heldOrFree.id);
    if (!decision) return heldOrFree;
    if (decision.kind === 'mode_preparation') {
      return decorateModePreparation(heldOrFree, decision.temperature);
    }
    const liftsHold = liftsExternalOffHold(decision, heldOrFree);
    if (liftsHold) externalOffHoldLiftedDeviceIds.add(heldOrFree.id);
    const device = liftsHold ? withoutExternalOffHold(heldOrFree) : heldOrFree;
    const override = contributesCommandAuthority(decision, device);
    if (override) lentAuthorityDeviceIds.add(device.id);
    if (decision.kind === 'waiting') return decoratePlanningWait(device, override);
    if (decision.kind === 'hold_charge_target') {
      return decorateChargeTargetHold(device, decision.hold, override);
    }
    const deferredHold = resolveDeferredHold(decision, device);
    if (deferredHold) forceShedSet.add(device.id);
    return finishAdmissionDecoration(decision, device, override, deferredHold);
  });
  return {
    devices: transformed, forceShedSet, lentAuthorityDeviceIds, externalOffHoldLiftedDeviceIds,
  };
};

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export const buildDeferredReleaseIntents = (
  decisions: ReadonlyMap<string, DeferredAdmissionDecision>,
): Record<string, DeferredReleaseIntent> => {
  const intents: Record<string, DeferredReleaseIntent> = {};
  for (const [deviceId, decision] of decisions) {
    if (!decision.releaseIntent) continue;
    intents[deviceId] = decision.releaseIntent;
  }
  return intents;
};
/* eslint-enable functional/immutable-data */
