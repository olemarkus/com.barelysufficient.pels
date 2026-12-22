// The PUBLIC status of an active plan, and the revision-bus events that announce
// a change to it.
//
// Split out of `activePlanRecorder` because it answers a different question. The
// recorder owns what gets COMMITTED; this owns what gets REPORTED — the committed
// verdict with any live per-cycle overlay applied (a confirmed device-side stop,
// or the car stopped at its own charge limit). The two diverge on purpose: freezing the overlay into a
// revision would keep it alive after the cause ended.

import {
  resolveEffectivePlanStatus, resolveSmartTaskAssessment,
} from '../../../packages/shared-domain/src/smartTaskCopy/listStatus';
import {
  isSmartTaskPricePaused, isWaitingForSmartTaskPlan,
} from '../../../packages/shared-domain/src/smartTaskCopy/pendingReasons';
import type {
  DeferredObjectiveReportedStatus,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanV1,
  SmartTaskAssessment,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ActivePlanPersistDeps } from './activePlanStore';
import type { GoalRun } from './goalRun';
import type { ActivePlanObservation } from './diagnosticTypes';
import type { DeferredObjectivePlanRevisionWrittenEvent } from './planRevisionBus';
import { resolveProjectedFinishAtMs } from './activePlanSchedule';

export type FlowTaskAssessment = DeferredObjectiveReportedStatus | 'waiting';

/** Compatibility projection for the public Flow vocabulary. */
export function flowTaskAssessment(
  plan: Pick<DeferredObjectiveActivePlanV1, 'latest' | 'diagnosticReasonCode'>,
  { pause, status }: SmartTaskAssessment,
): FlowTaskAssessment | null {
  if (pause === 'device_in_sub_home' || pause === 'device_unmanaged' || pause === 'temperature_hold') return null;
  if (pause === 'price_feature_disabled' && plan.latest !== null) return null;
  if (isWaitingForSmartTaskPlan(plan)) return 'waiting';
  return status ?? 'waiting';
}

/** Public status; price-paused tasks and tasks awaiting allocation have none. */
export const effectivePlanStatusOf = (
  plan: DeferredObjectiveActivePlanV1,
): DeferredObjectiveReportedStatus | null => {
  if (plan.preparation || plan.latest === null) return null;
  const { pause, status } = resolveSmartTaskAssessment(plan);
  return pause === 'price_feature_disabled' || isWaitingForSmartTaskPlan(plan) ? null : status;
};

// Price pause has no public Flow status. Compare recovery against its captured
// last public status; older records fall back to the retained verdict/overlays.
export const previousEffectivePlanStatusOf = (
  plan: DeferredObjectiveActivePlanV1,
): DeferredObjectiveReportedStatus | null => {
  if (plan.preparation || !isSmartTaskPricePaused(plan) || plan.latest === null) return effectivePlanStatusOf(plan);
  return plan.pricePausePreviousStatus === undefined
    ? resolveEffectivePlanStatus(plan.latest.planStatus, plan)
    : plan.pricePausePreviousStatus;
};

// The event a written revision publishes, or null when neither its allocation
// nor the task's public status moved: an automation then hears nothing.
export const resolvePublicRevisionWrittenEvent = (
  diag: ActivePlanObservation,
  current: DeferredObjectiveActivePlanV1,
  revision: DeferredObjectiveActivePlanRevisionV1,
  allocationChanged: boolean,
  /**
   * The status the task PUBLICLY had before this cycle — the committed verdict
   * with any live overlay already applied. Differs from `latest.planStatus`
   * exactly when an overlay was active, and using the raw value there both
   * misreports the transition's origin and can suppress a real one (a device
   * turned back on during the same cycle that settles looks like no change).
   */
  previousEffectivePlanStatus: DeferredObjectiveReportedStatus | null,
  /** The status it publicly has after this cycle. */
  effectivePlanStatus: DeferredObjectiveReportedStatus | null,
): DeferredObjectivePlanRevisionWrittenEvent | null => {
  if (diag.preparation) return null;
  const publicStatusChanged = effectivePlanStatus !== null && previousEffectivePlanStatus !== effectivePlanStatus;
  if (!allocationChanged && !publicStatusChanged) return null;
  return {
    eventType: 'revision_written',
    historyRunId: diag.run?.historyRunId,
    deviceId: diag.evaluation.deviceId,
    deviceName: diag.deviceName ?? current.deviceName,
    objectiveKind: diag.objectiveKind,
    revision,
    reason: revision.reason,
    progressDirection: diag.progressDirection,
    previousPlanStatus: previousEffectivePlanStatus,
    previousWasPending: previousEffectivePlanStatus === null,
    allocationChanged,
    projectedFinishAtMs: resolveProjectedFinishAtMs(diag),
    effectivePlanStatus,
  };
};

export const resolveFirstPublicRevisionEvent = (
  diag: ActivePlanObservation,
  previous: DeferredObjectiveActivePlanV1 | undefined,
  written: DeferredObjectiveActivePlanV1,
  revision: DeferredObjectiveActivePlanRevisionV1,
): DeferredObjectivePlanRevisionWrittenEvent | null => {
  if (!previous || (!previous.pending && previous.latest !== null)) return null;
  return resolvePublicRevisionWrittenEvent(
    diag, previous, revision, false, null, effectivePlanStatusOf(written),
  );
};

/**
 * Announce a status change caused purely by the LIVE overlay, so the public
 * "Smart task status changed" Flow trigger fires for it.
 *
 * The overlay deliberately writes no revision, and the revision bus is the only
 * thing that trigger listens to — without this the user watches the status flip
 * on every screen while their automation never runs.
 *
 * Call ONLY on a cycle that wrote no revision. A cycle that also settles
 * publishes a single event carrying the same pre-cycle effective status, so
 * Flows never see two transitions for one change — nor the momentary false
 * healthy transition between them.
 */
export const publishOverlayOnlyStatusChange = (
  deps: ActivePlanPersistDeps,
  plan: DeferredObjectiveActivePlanV1,
  previousEffective: DeferredObjectiveReportedStatus | null,
  run?: GoalRun,
): void => {
  const latest = plan.latest;
  if (plan.preparation || latest === null) return;
  const status = flowTaskAssessment(plan, resolveSmartTaskAssessment(plan));
  if (status === null) return;
  const after = status === 'waiting' ? null : status;
  if (after === previousEffective) return;
  const historyRunId = run?.historyRunId;
  if (after === null) {
    deps.onRevisionWritten?.({
      eventType: 'pending_written',
      historyRunId,
      deviceId: plan.deviceId,
      deviceName: plan.deviceName,
      objectiveKind: plan.objectiveKind,
      revision: null,
      reason: 'pending',
      previousPlanStatus: previousEffective,
      previousWasPending: false,
      allocationChanged: false,
      projectedFinishAtMs: null,
    });
    return;
  }
  deps.onRevisionWritten?.({
    eventType: 'revision_written',
    historyRunId,
    deviceId: plan.deviceId,
    deviceName: plan.deviceName,
    objectiveKind: plan.objectiveKind,
    revision: latest,
    reason: latest.reason,
    progressDirection: latest.progressDirection ?? 'increasing',
    previousPlanStatus: previousEffective,
    previousWasPending: previousEffective === null,
    allocationChanged: false,
    projectedFinishAtMs: null,
    effectivePlanStatus: after,
  });
};
