import type {
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { buildObjectiveSignatureForEntry, compareObjectiveSignatures } from './activePlanSignature';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { ObjectiveProgressDirectionRead } from '../../objectives/types';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { matchesTaskCapacityContext } from './taskCapacityContext';

export type ResolvedActiveCommittedPlan = {
  commitmentHours: DeferredObjectivePlanInterval[];
  latest: DeferredObjectiveActivePlanRevisionV1;
  departureTail?: import('../../../packages/contracts/src/deferredObjectiveActivePlans').DeferredObjectiveDepartureTail;
};

/**
 * A rescue permission change may invalidate ordinary energy bookings. It does
 * not invalidate the expressly reserved battery range or departure window.
 */
export const resolveDepartureTailForTask = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progressDirection: ObjectiveProgressDirectionRead,
  activePlans: DeferredObjectiveActivePlansV2,
  powerLimits?: ScheduledPowerLimits,
): ResolvedActiveCommittedPlan['departureTail'] => {
  const plan = activePlans.plansByDeviceId[deviceId];
  if (objective.kind !== 'ev_soc' || objective.departureMode !== 'preheat'
    || !plan?.departureTail) return undefined;
  if (powerLimits && !matchesTaskCapacityContext(plan.latest?.allocationContextSignature, powerLimits)) {
    return undefined;
  }
  const diff = compareObjectiveSignatures(plan.objectiveSignature,
    buildObjectiveSignatureForEntry(objective, progressDirection));
  return !diff.changed || diff.rescueOnly ? plan.departureTail : undefined;
};

// Returns the coherent active-plan view runtime consumers are allowed to use for
// committed smart-task control. Raw persisted plans are deliberately loose for
// legacy/pending compatibility; this accessor keeps that defensive handling in
// one place so callers never mix `commitment` and `latest` independently.
export const resolveActiveCommittedPlan = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progressDirection: ObjectiveProgressDirectionRead,
  activePlans: DeferredObjectiveActivePlansV2,
  powerLimits?: ScheduledPowerLimits,
): ResolvedActiveCommittedPlan | undefined => {
  const plan = activePlans.plansByDeviceId[deviceId];
  if (!plan || plan.pending || !plan.commitment || plan.latest == null) return undefined;
  if (powerLimits && !matchesTaskCapacityContext(plan.latest.allocationContextSignature, powerLimits)) {
    return undefined;
  }
  if (plan.deadlineAtMs !== objective.deadlineAtMs) return undefined;
  if (plan.objectiveKind !== objective.kind) return undefined;
  if (compareObjectiveSignatures(
    plan.objectiveSignature,
    buildObjectiveSignatureForEntry(objective, progressDirection),
  ).changed) return undefined;
  return {
    commitmentHours: plan.commitment.hours,
    latest: plan.latest,
    ...(plan.departureTail ? { departureTail: plan.departureTail } : {}),
  };
};

// Returns `undefined` when there is no active commitment for this objective
// (no persisted plan, plan still pending, missing latest revision, signature
// mismatch, etc.) and the caller should let the horizon planner run the fresh
// optimizer. Returns `plan.commitment.hours` — which may be an empty array, e.g.
// when the first revision was a `cannot_meet` plan that allocated zero hours —
// when there is an active commitment. The caller distinguishes "no commitment"
// from "commitment with no hours" via the `undefined` vs `[]` boundary;
// downstream consumers must not collapse the two cases.
export const resolveCommittedHours = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progressDirection: ObjectiveProgressDirectionRead,
  activePlans: DeferredObjectiveActivePlansV2,
): DeferredObjectivePlanInterval[] | undefined => (
  resolveActiveCommittedPlan(deviceId, objective, progressDirection, activePlans)?.commitmentHours
);
