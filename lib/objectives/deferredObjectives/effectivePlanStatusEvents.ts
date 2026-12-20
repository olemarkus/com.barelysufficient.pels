// The PUBLIC status of an active plan, and the revision-bus event that announces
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
  DeferredObjectiveActivePlanV1,
  SmartTaskAssessment,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ActivePlanPersistDeps } from './activePlanRevisionBuild';
import type { GoalRun } from './goalRun';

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
