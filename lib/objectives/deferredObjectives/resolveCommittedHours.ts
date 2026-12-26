import type {
  DeferredObjectiveDepartureTail,
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { buildObjectiveSignatureForEntry, compareObjectiveSignatures } from './activePlanSignature';
import type { DeferredObjectiveSettingsEntry } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { ObjectiveProgressDirectionRead } from '../../objectives/types';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { matchesTaskCapacityContext } from './taskCapacityContext';
import { resolveGoalDepartureMode } from './goalDepartureMode';

export type TaskAllocationPreference = {
  /** An empty list is still a commitment. Only an absent plan is uncommitted. */
  commitmentHours: DeferredObjectivePlanInterval[];
  latest: DeferredObjectiveActivePlanRevisionV1;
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
  powerLimits: ScheduledPowerLimits,
): DeferredObjectiveDepartureTail | undefined => {
  const plan = activePlans.plansByDeviceId[deviceId];
  if (resolveGoalDepartureMode(objective) !== 'preheat' || !plan?.departureTail) return undefined;
  if (!matchesTaskCapacityContext(plan.latest?.allocationContext, powerLimits)) {
    return undefined;
  }
  const diff = compareObjectiveSignatures(plan.objectiveSignature,
    buildObjectiveSignatureForEntry(objective, progressDirection));
  return !diff.changed || diff.rescueOnly ? plan.departureTail : undefined;
};

/** A matching booking can guide a fresh solve or preserve missing-device grace.
 * Only resolveDeviceCommitment validates capacity and grants control authority. */
export const readMatchingBooking = (
  deviceId: string,
  objective: DeferredObjectiveSettingsEntry,
  progressDirection: ObjectiveProgressDirectionRead,
  activePlans: DeferredObjectiveActivePlansV2,
): TaskAllocationPreference | undefined => {
  const plan = activePlans.plansByDeviceId[deviceId];
  if (!plan || plan.pending || !plan.commitment || plan.latest == null) return undefined;
  if (plan.deadlineAtMs !== objective.deadlineAtMs) return undefined;
  if (plan.objectiveKind !== objective.kind) return undefined;
  if (compareObjectiveSignatures(
    plan.objectiveSignature,
    buildObjectiveSignatureForEntry(objective, progressDirection),
  ).changed) return undefined;
  return {
    commitmentHours: plan.commitment.hours,
    latest: plan.latest,
  };
};
