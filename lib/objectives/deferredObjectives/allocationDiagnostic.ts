import type { ObjectiveDeviceInput } from '../types';
import type { TaskEvaluationSnapshot } from './taskEvaluationCoordinator';
import type { ScheduledDeferredObjective } from './priorityAllocation';
import type { DeferredObjectiveEnergyResolution } from './profileEnergyResolution';
import type { DeferredObjectiveProgressResolution } from './diagnosticProgress';
import { countDeferredObjectivePolicyHorizonBuckets, type DeferredObjectivePolicyHorizonInputs } from './policyHorizon';
import type { DeferredObjectiveDiagnostic, DeferredObjectiveDiagnosticReasonCode } from './diagnosticTypes';
import { buildLearningTaskEvaluation, buildUnallocatedTaskEvaluation } from './taskEvaluationProducer';
import { resolveObjectiveSteps } from './objectiveSteps';
import {
  bookedHeatingPowerKw, isMaterialHeatingPowerChange, isNonSteppedHeatingTask, resolveTaskHeatingPowerKw,
} from './objectiveStepPower';
import { isAheadOfHourMilestone } from './trajectoryMilestone';
import {
  resolveActiveCommittedPlan, resolveDepartureTailForTask, type ResolvedActiveCommittedPlan,
} from './resolveCommittedHours';
import {
  buildDiagnosticBase, buildKnownEnergyFields, buildWaitingForPlanDiagnostic, mergeProgressFields,
  resolveProgressEnergy, withUnavailableTrajectory, ZERO_ENERGY_RESOLUTION,
} from './diagnosticFields';
import { buildTaskAllocationPolicyHorizon, resolveServedFrozenRead, buildFrozenDiagnostic } from './frozenDiagnostic';
import { buildFrozenHorizonPlan, type FrozenReadInputs } from './frozenHorizonPlan';
import {
  resolveHorizonPlanWithRescue, resolveDepartureTailInput, withDepartureTailExecution,
} from './rescueReplan';
import { buildFreshDiagnostic } from './freshDiagnostic';
import { withCheaperAheadStepCeiling } from './cheaperAheadStepCeiling';
import { resolvePlanningSpeedKw } from './planningSpeed';

const withHeatingDeliveryRevision = (
  diagnostic: DeferredObjectiveDiagnostic,
  commitment: ResolvedActiveCommittedPlan | undefined,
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

/** Resolve the diagnostic from fresh allocation or a previously settled horizon. */
export const buildDiagnosticWithPolicyHorizon = (
  snapshot: TaskEvaluationSnapshot,
  task: ScheduledDeferredObjective & { device: ObjectiveDeviceInput },
  progress: DeferredObjectiveProgressResolution,
  horizonInputs: DeferredObjectivePolicyHorizonInputs,
  frozenFallback: FrozenReadInputs | null,
  replan: boolean,
): DeferredObjectiveDiagnostic => {
  const { nowMs, powerTracker } = snapshot;
  const { deviceId, objective, device } = task;
  const heatingPowerKw = resolveTaskHeatingPowerKw(device, objective.kind, powerTracker, nowMs);
  const base = buildDiagnosticBase(deviceId, device, objective, snapshot, heatingPowerKw);
  const unknownWithProgress = (
    reasonCode: DeferredObjectiveDiagnosticReasonCode,
    extra?: ReturnType<typeof buildKnownEnergyFields>,
  ) => {
    const evaluation = buildUnallocatedTaskEvaluation(deviceId, objective, progress);
    return withUnavailableTrajectory({
      ...mergeProgressFields(base, progress.currentValue),
      evaluation,
      completion: evaluation.completion,
      ...(extra ?? {}),
      horizonBucketCount: countDeferredObjectivePolicyHorizonBuckets(horizonInputs),
    }, reasonCode);
  };
  if (progress.reasonCode) return unknownWithProgress(progress.reasonCode);

  const profileEnergy: DeferredObjectiveEnergyResolution = progress.remainingUnits > 0
    ? resolveProgressEnergy(powerTracker, device, objective, progress.remainingUnits, progress)
    : ZERO_ENERGY_RESOLUTION;
  if (profileEnergy.reasonCode) {
    const unknown = unknownWithProgress(profileEnergy.reasonCode);
    // A committed task whose rate samples aged out keeps its settled bookings'
    // authority: a learning run would heat through an interval the task released.
    if (frozenFallback) return unknown;
    // Nothing to allocate yet, but a temperature task still heats toward its
    // target so its device produces the readings its rate is learned from.
    const evaluation = buildLearningTaskEvaluation(deviceId, objective, progress);
    return { ...unknown, evaluation, completion: evaluation.completion };
  }

  const steps = profileEnergy.energyNeededKWh > 0 ? resolveObjectiveSteps(device, heatingPowerKw) : [];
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

  const activeCommittedPlan = resolveActiveCommittedPlan(
    deviceId, objective, progress.progressDirection, snapshot.activePlans, snapshot.powerLimits,
  );
  const milestoneHours = effectiveFrozenRead ? effectiveFrozenRead.hours : (activeCommittedPlan?.latest.hours ?? []);
  // Trajectory gate for mid-execution price deferral. Resolved here (not in the
  // planner) because it compares the buffered energy still needed
  // (`profileEnergy.energyNeededKWh`, derived from the RAW measured value) against
  // the committed plan's future hours — the planner sees neither the measured
  // value nor the committed/frozen hours. Use the SAME latest-hour source that
  // drives `buildFrozenHorizonPlan`; same-schedule settle revisions can refine
  // milestones in `latest` while leaving the allocator's commitment envelope
  // intact. No hours ⇒ never ahead.
  //
  // PRECONDITION: this point is only reached on `progress.reasonCode === null`
  // (every stale/missing/invalid read short-circuits to `withUnavailableTrajectory` above) and
  // `energyNeededKWh` is the buffered floor for the current remaining units. A
  // stale read returns `remainingUnits: 0 ⇒ energyNeededKWh: 0`, which would
  // falsely read "ahead" — so the gate must never be relocated past that guard.
  const aheadOfHourMilestone = isAheadOfHourMilestone(
    profileEnergy.energyNeededKWh,
    progress.progressDirection,
    milestoneHours,
    nowMs,
    // Live measured progress in the objective's own unit — drives the preferred
    // unit-milestone comparison (rate-free); `energyNeededKWh` is the legacy
    // fallback for commitments without persisted `plannedUnitMilestone`.
    progress.currentValue,
  );
  // Mid-hour frozen read: assemble from the persisted commitment + the live measured
  // value (folded into `aheadOfHourMilestone`), skipping the allocator. The caller
  // sets `frozenRead` exactly when it has decided to serve frozen rather than
  // re-plan (plus the step-gap degradation above), so this is a pure gate — no
  // cold-start determination here (the device delivers up to the committed hour's
  // milestone; whether the current hour was booked at all is the allocator's `:58`
  // decision, read off the commitment).
  if (effectiveFrozenRead) {
    const frozenPlan = buildFrozenHorizonPlan(
      nowMs, task, effectiveFrozenRead, profileEnergy, aheadOfHourMilestone, steps,
    );
    return buildFrozenDiagnostic(
      task, base, progress, profileEnergy, effectiveFrozenRead,
      withCheaperAheadStepCeiling(
        withDepartureTailExecution(frozenPlan, device, progress, profileEnergy, steps), device, steps,
      ),
      liveStepsUnavailable,
    );
  }
  if (!replan) return buildWaitingForPlanDiagnostic(base, objective, progress, 'unchanged');
  // Only allocation needs policy buckets. Frozen serving (including a live step
  // gap on a planning turn) and unknown diagnostics need no reservation mapping.
  const policyHorizon = buildTaskAllocationPolicyHorizon(progress, horizonInputs);
  const tail = resolveDepartureTailForTask(
    deviceId, objective, progress.progressDirection, snapshot.activePlans, snapshot.powerLimits,
  );
  const horizonPlan = resolveHorizonPlanWithRescue(
    { ...task, departure: resolveDepartureTailInput(objective, device, progress, powerTracker, steps, tail) },
    profileEnergy, steps, activeCommittedPlan, aheadOfHourMilestone, policyHorizon, horizonInputs,
  );
  const diagnostic = buildFreshDiagnostic(
    task, base, progress, profileEnergy, policyHorizon,
    withCheaperAheadStepCeiling(
      withDepartureTailExecution(horizonPlan, device, progress, profileEnergy, steps), device, steps,
    ),
    horizonInputs.priceHorizon,
  );
  return withHeatingDeliveryRevision(diagnostic, activeCommittedPlan, task, heatingPowerKw);
};
