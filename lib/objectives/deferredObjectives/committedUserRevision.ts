import type {
  DeferredObjectiveActivePlanRevisionV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { actionHours, type RecordedDevicePlan } from './deviceCommitment';
import { formatEstimatedDuration } from './activePlanDuration';
import { samePreparationOrigin } from './activePlanSignature';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';

/** Compatibility check for singleton and legacy commitments. */
export function matchesCommittedGoalRevision(
  plan: RecordedDevicePlan, diagnostic: DeferredObjectiveDiagnostic,
): boolean {
  const { goalRevision } = diagnostic;
  if (plan.deadlineAtMs !== diagnostic.evaluation.deadlineAtMs || plan.objectiveKind !== diagnostic.objectiveKind
    || plan.targetValue !== diagnostic.targetValue
    || !samePreparationOrigin(plan.preparation, diagnostic.preparation)) {
    return false;
  }
  if (!goalRevision) return true;
  return plan.authority ? plan.authority.goals[0] === goalRevision.key : plan.startedAtMs >= goalRevision.startsAtMs;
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
