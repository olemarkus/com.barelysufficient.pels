import type {
  DeferredObjectiveActivePlanRevisionV1, DeferredObjectiveActivePlanV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { actionHours, publicDevicePlan, type RecordedDevicePlan } from './deviceCommitment';
import { formatEstimatedDuration } from './activePlanDuration';
import { samePreparationOrigin } from './activePlanSignature';
import type { TaskHistoryObservation } from './diagnosticTypes';

// History reads the booking before live overlays. Grouped events refresh it with the same observation.
export function readObservedPlan(
  plan: RecordedDevicePlan | undefined, observation: TaskHistoryObservation,
): DeferredObjectiveActivePlanV1 | undefined {
  if (!plan) return undefined;
  if (!plan.authority || plan.authority.goals.length <= 1) {
    if (!matchesObservedObligation(plan, observation)) return undefined;
    return readSingletonCommittedPlan(plan, observation.goalRevision?.key, observation.goalRevision?.startsAtMs);
  }
  const { evaluation, goalRevision, run, preparation, objectiveKind } = observation;
  if (preparation || !goalRevision || !run) return undefined;
  const latest = readCommittedUserRevision(plan, goalRevision.key, run.historyRunId);
  if (!latest) return undefined;
  return {
    deviceId: plan.deviceId, deviceName: plan.deviceName, objectiveKind,
    deadlineAtMs: evaluation.deadlineAtMs, targetValue: evaluation.requestedTarget,
    startedAtMs: goalRevision.startsAtMs, pending: false, objectiveSignature: goalRevision.key,
    liveCompletion: { kind: 'unavailable' }, original: null, latest,
  };
}

function matchesObservedObligation(
  plan: RecordedDevicePlan, diagnostic: TaskHistoryObservation,
): boolean {
  return plan.deadlineAtMs === diagnostic.evaluation.deadlineAtMs && plan.objectiveKind === diagnostic.objectiveKind
    && plan.targetValue === diagnostic.evaluation.requestedTarget
    && samePreparationOrigin(plan.preparation, diagnostic.preparation);
}

/** An accepted goal can inherit a device's commitment across a storage cutover. */
export function readSingletonCommittedPlan(
  record: RecordedDevicePlan, goalKey?: string, startsAtMs?: number,
): DeferredObjectiveActivePlanV1 | undefined {
  const { authority } = record;
  if (goalKey !== undefined && authority && authority.goals[0] !== goalKey) return undefined;
  const plan = publicDevicePlan(record);
  if (startsAtMs === undefined || plan.startedAtMs >= startsAtMs) return plan;
  if (!authority || !plan.latest || plan.latest.revisedAtMs < startsAtMs) return undefined;

  // The committed action can continue. Revision history belongs to the run that observed it.
  const history = plan.history?.filter((revision) => revision.revisedAtMs >= startsAtMs);
  const original = plan.original && plan.original.revisedAtMs >= startsAtMs
    ? plan.original : history?.at(-1) ?? plan.latest;
  return { ...plan, startedAtMs: startsAtMs, original, ...(history === undefined ? {} : { history }) };
}

/** A grouped commitment only credits the actions selected for this exact user goal revision. */
export function readCommittedUserRevision(
  plan: RecordedDevicePlan, goalKey: string, historyRunId: string,
): DeferredObjectiveActivePlanRevisionV1 | undefined {
  const { latest, authority } = plan;
  const user = authority?.userProjection;
  if (!latest || !authority || !user || user.historyRunId !== historyRunId
    || authority.goals[user.goalIndex] !== goalKey) {
    return undefined;
  }
  const { planStatus, energyNeededKWh, energyExpectedKWh } = user;
  const actions = Array.from(user.actionIndices, (index) => authority.actions[index]);
  if (!actions.every((action) => action !== undefined)) return undefined;
  return {
    revision: latest.revision, reason: latest.reason, revisedAtMs: latest.revisedAtMs,
    computedFromPricesUpTo: latest.computedFromPricesUpTo, progressDirection: latest.progressDirection,
    planningSpeedKw: latest.planningSpeedKw, rateMean: latest.rateMean,
    estimatedDurationText: formatEstimatedDuration(energyNeededKWh, latest.planningSpeedKw ?? null) ?? undefined,
    energyNeededKWh, energyExpectedKWh, planStatus, hours: actionHours({ ...authority, actions }),
  };
}
