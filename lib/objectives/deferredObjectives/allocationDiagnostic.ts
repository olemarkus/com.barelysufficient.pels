import type { ObjectiveDeviceInput } from '../types';
import type { TaskEvaluationSnapshot } from './taskEvaluationInputs';
import type { CoordinatedDeferredObjective, ScheduledDeferredObjective } from './priorityAllocation';
import type { AssessedTaskProgress } from './taskCompletion';
import { countDeferredObjectivePolicyHorizonBuckets, type DeferredObjectivePolicyHorizonInputs } from './policyHorizon';
import type { DeferredObjectiveDiagnostic, DeferredObjectiveDiagnosticReasonCode } from './diagnosticTypes';
import { buildLearningTaskEvaluation, buildUnallocatedTaskEvaluation } from './taskEvaluationProducer';
import { onBookingLadder, resolveObjectiveSteps } from './objectiveSteps';
import {
  bookedHeatingPowerKw, isMaterialHeatingPowerChange, isNonSteppedHeatingTask, resolveTaskHeatingPowerKw,
} from './objectiveStepPower';
import {
  readMatchingBooking, resolveDepartureTailForTask, type TaskAllocationPreference,
} from './resolveCommittedHours';
import {
  buildDiagnosticBase, buildKnownEnergyFields, buildWaitingForPlanDiagnostic,
  resolveProgressEnergy, withUnavailableTrajectory, ZERO_ENERGY_RESOLUTION,
} from './diagnosticFields';
import {
  EMPTY_POLICY_HORIZON, buildTaskAllocationPolicyHorizon, resolveServedFrozenRead, buildFrozenDiagnostic,
} from './frozenDiagnostic';
import { buildFrozenHorizonPlan, type FrozenReadInputs } from './frozenHorizonPlan';
import {
  resolveHorizonPlanWithRescue, resolveDepartureTailInput, withDepartureTailExecution,
} from './rescueReplan';
import { buildFreshDiagnostic } from './freshDiagnostic';
import { DEADLINE_RESERVE_MS } from './deadline';
import { buildSatisfiedPlan } from './horizonPlanner';
import { resolvePlanningSpeedKw } from './planningSpeed';
import { resolveGoalDepartureMode } from './goalDepartureMode';

const withHeatingDeliveryRevision = (
  diagnostic: DeferredObjectiveDiagnostic,
  commitment: TaskAllocationPreference | undefined,
  task: ScheduledDeferredObjective,
  heatingPowerKw: number | null,
): DeferredObjectiveDiagnostic => {
  const { device, objective } = task;
  const { planningSpeedKw } = diagnostic;
  if (!isNonSteppedHeatingTask(device, objective.kind) || planningSpeedKw === null
    || (diagnostic.energyNeededKWh ?? 0) <= 0) return diagnostic;

  const unconstrainedSpeedKw = heatingPowerKw === null ? null : resolvePlanningSpeedKw(device);
  const learnedHeatingDeliveryKw = unconstrainedSpeedKw !== null && planningSpeedKw < unconstrainedSpeedKw
    ? heatingPowerKw : null;
  const bookedPowerKw = bookedHeatingPowerKw(device, objective.kind, commitment?.latest);
  const rateChanged = commitment !== undefined && (learnedHeatingDeliveryKw !== null || bookedPowerKw !== null)
    && isMaterialHeatingPowerChange(device, bookedPowerKw, learnedHeatingDeliveryKw);
  return {
    ...diagnostic,
    ...(learnedHeatingDeliveryKw !== null ? { learnedHeatingDeliveryKw } : {}),
    ...(rateChanged ? { replaceCommitment: true, heatingDeliveryRateChanged: true } : {}),
  };
};

/** Observed satisfaction needs no price allocation, ladder, continuity or rescue pass. */
export function buildSatisfiedDiagnostic(
  snapshot: TaskEvaluationSnapshot, task: CoordinatedDeferredObjective,
  progress: Extract<AssessedTaskProgress, { reasonCode: null }>,
  prices: DeferredObjectivePolicyHorizonInputs['priceHorizon'],
): DeferredObjectiveDiagnostic {
  const { deviceId, objective, device } = task;
  const { kind, enforcement, deadlineAtMs } = objective;
  const base = buildDiagnosticBase(deviceId, device, objective, snapshot);
  const satisfied = buildSatisfiedPlan({
    nowMs: snapshot.nowMs,
    objective: { id: `${deviceId}:${kind}`, kind, enforcement, deadlineAtMs, deadlineMarginMs: DEADLINE_RESERVE_MS },
  }, 0, task.continuousHeating, Math.min(snapshot.nowMs, objective.goalIdentity?.startsAtMs ?? snapshot.nowMs));
  const plan = resolveGoalDepartureMode(objective) === 'preheat' ? {
    ...satisfied,
    departureTail: resolveDepartureTailForTask(
      deviceId, objective, progress.progressDirection, snapshot.activePlans, snapshot.powerLimits,
    ) ?? { kind: 'fallback' as const },
  } : satisfied;
  return buildFreshDiagnostic(task, base, progress, ZERO_ENERGY_RESOLUTION, EMPTY_POLICY_HORIZON, plan, prices);
}

/**
 * Between replans the saved plan decides for room heating at its target too, so
 * a reading on the target cannot switch a pause on and off. A met target needs
 * none of the saved energy.
 */
export function buildSavedSatisfiedDiagnostic(
  snapshot: TaskEvaluationSnapshot, task: CoordinatedDeferredObjective,
  progress: Extract<AssessedTaskProgress, { reasonCode: null }>, saved: FrozenReadInputs,
): DeferredObjectiveDiagnostic {
  const { deviceId, device, objective } = task;
  const frozenRead: FrozenReadInputs = {
    ...saved, planStatus: 'on_track', floorShortfallCause: 'none', budgetContributedToShortfall: false,
    drawWindows: [], hours: saved.hours.map((hour) => ({ ...hour, plannedKWh: 0, plannedAdmissionPowerKw: 0 })),
  };
  const plan = buildFrozenHorizonPlan(
    snapshot.nowMs, { ...task, chargingContinuity: { kind: 'off' } }, frozenRead, ZERO_ENERGY_RESOLUTION, [],
  );
  return buildFrozenDiagnostic(
    task, buildDiagnosticBase(deviceId, device, objective, snapshot), progress, ZERO_ENERGY_RESOLUTION, frozenRead,
    { ...plan, status: 'satisfied', statusDetail: 'energy_already_met' }, false,
  );
}

/** Resolve the diagnostic from fresh allocation or a previously settled horizon. */
export const buildDiagnosticWithPolicyHorizon = (
  snapshot: TaskEvaluationSnapshot,
  task: ScheduledDeferredObjective & { device: ObjectiveDeviceInput },
  progress: AssessedTaskProgress,
  horizonInputs: DeferredObjectivePolicyHorizonInputs,
  frozenFallback: FrozenReadInputs | null,
  replan: boolean,
): DeferredObjectiveDiagnostic => {
  const { nowMs, profiles } = snapshot;
  const { deviceId, objective, device } = task;
  const heatingPowerKw = resolveTaskHeatingPowerKw(device, objective.kind, profiles, nowMs);
  const base = buildDiagnosticBase(deviceId, device, objective, snapshot, heatingPowerKw);
  const unknownWithProgress = (
    reasonCode: DeferredObjectiveDiagnosticReasonCode,
    extra?: ReturnType<typeof buildKnownEnergyFields>,
  ) => {
    const evaluation = buildUnallocatedTaskEvaluation(deviceId, objective, progress);
    return withUnavailableTrajectory({
      ...base,
      currentValue: progress.currentValue,
      evaluation,
      ...(extra ?? {}),
      horizonBucketCount: countDeferredObjectivePolicyHorizonBuckets(horizonInputs),
    }, reasonCode);
  };
  if (progress.reasonCode) return unknownWithProgress(progress.reasonCode);

  const profileEnergy = resolveProgressEnergy(profiles, device, objective, progress.remainingUnits, progress);
  if (profileEnergy.reasonCode) {
    const unknown = unknownWithProgress(profileEnergy.reasonCode);
    // A committed task whose rate samples aged out keeps its settled bookings'
    // authority: a learning run would heat through an interval the task released.
    if (frozenFallback || task.commitment.kind === 'waiting') return unknown;
    // Nothing to allocate yet, but the task still runs toward its target so
    // its device produces the readings its rate is learned from.
    const evaluation = buildLearningTaskEvaluation(deviceId, objective, progress);
    return { ...unknown, evaluation };
  }

  const steps = profileEnergy.energyNeededKWh > 0 ? resolveObjectiveSteps(onBookingLadder(device), heatingPowerKw) : [];
  // Live step-ladder gap. The ladder is a live transport input — a flow-registered
  // stepped profile does not survive an app restart until the Flow re-fires, and
  // SDK reads transiently fail — so a COMMITTED task must not be dropped to
  // `unknown` for want of it: the commitment already encodes what to deliver each
  // hour (prod 2026-08-01: a restart's step gap stripped the water heater's budget
  // exemption for 9.5 h while its committed plan sat untouched in settings). Serve
  // the frozen committed plan through the gap — even on a settle cycle, because
  // re-planning without steps is impossible (same "replan only when due AND
  // possible" rule as the missing-price-horizon case above). `expectedStepId`
  // degrades to null; the executor drives the device via its remaining controls.
  // Only a task with no commitment to serve (bootstrap/new objective) still
  // resolves `unknown`.
  const liveStepsUnavailable = profileEnergy.energyNeededKWh > 0 && steps.length === 0;
  const effectiveFrozenRead = resolveServedFrozenRead(liveStepsUnavailable, frozenFallback, replan, device, steps);
  if (liveStepsUnavailable && !effectiveFrozenRead) {
    return unknownWithProgress('objective_missing_charge_rate', buildKnownEnergyFields({ objective, profileEnergy }));
  }

  // Between settles the saved commitment is served without running the allocator.
  if (effectiveFrozenRead) {
    const frozenPlan = buildFrozenHorizonPlan(
      nowMs, task, effectiveFrozenRead, profileEnergy, steps,
    );
    return buildFrozenDiagnostic(
      task, base, progress, profileEnergy, effectiveFrozenRead,
      withDepartureTailExecution(frozenPlan, device, progress, profileEnergy, steps),
      liveStepsUnavailable,
    );
  }
  if (!replan) return buildWaitingForPlanDiagnostic(base, objective, progress, 'unchanged');
  // Only allocation needs policy buckets. Frozen serving (including a live step
  // gap on a planning turn) and unknown diagnostics need no reservation mapping.
  const activeCommittedPlan = resolveAllocationPreference(task, progress.progressDirection, snapshot);
  const policyHorizon = buildTaskAllocationPolicyHorizon(horizonInputs);
  const tail = resolveDepartureTailForTask(
    deviceId, objective, progress.progressDirection, snapshot.activePlans, snapshot.powerLimits,
  );
  const horizonPlan = resolveHorizonPlanWithRescue(
    { ...task, departure: resolveDepartureTailInput(objective, device, progress, profiles, steps, tail) },
    profileEnergy, steps, activeCommittedPlan, policyHorizon, horizonInputs,
  );
  const diagnostic = buildFreshDiagnostic(
    task, base, progress, profileEnergy, policyHorizon,
    withDepartureTailExecution(horizonPlan, device, progress, profileEnergy, steps),
    horizonInputs.priceHorizon,
  );
  return withHeatingDeliveryRevision(diagnostic, activeCommittedPlan, task, heatingPowerKw);
};

/** Legacy positive floors may guide a fresh solve. They cannot confer authority or fallback policy. */
function resolveAllocationPreference(
  task: ScheduledDeferredObjective,
  direction: DeferredObjectiveDiagnostic['progressDirection'],
  snapshot: TaskEvaluationSnapshot,
): TaskAllocationPreference | undefined {
  const { deviceId, objective, commitment } = task;
  if (commitment.kind === 'accepted') return { latest: commitment.latest, commitmentHours: commitment.latest.hours };
  const saved = snapshot.activePlans.plansByDeviceId[deviceId];
  if (!saved || 'authority' in saved && saved.authority) return undefined;
  const legacy = readMatchingBooking(deviceId, objective, direction, snapshot.activePlans);
  if (!legacy) return undefined;
  return {
    commitmentHours: legacy.commitmentHours.filter((hour) => hour.plannedKWh > 0),
    latest: { ...legacy.latest, partialPriceSchedule: undefined },
  };
}
