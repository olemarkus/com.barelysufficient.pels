import type {
  DeferredObjectiveActivePlansV2,
  DeferredObjectiveActivePlanV1,
  DeliveredEnergyReader,
  ResolvedDeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { toResolvedActivePlan } from '../../../packages/shared-domain/src/deferredActivePlanResolvedView';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import type { ChargingContinuityPreference } from './priorityAllocation';
import type { DeferredObjectivePlanHistoryRecorder } from './planHistory';
import type { DeferredObjectiveRosterRead } from './objectiveStore';
import { goalRunFor, type GoalRun } from './goalRun';
import type { GoalIdentity } from './goalIdentity';

type UserPlanReport = Readonly<{
  plan: DeferredObjectiveActivePlanV1;
  run?: GoalRun;
  identity?: GoalIdentity;
}>;

function currentLabels(plan: DeferredObjectiveActivePlanV1, preference: ChargingContinuityPreference) {
  const { latest } = plan;
  if (!latest || preference !== false || (!latest.chargingContinuity && !latest.hours.some((h) => h.keepCharging))) {
    return plan;
  }
  return { ...plan, latest: {
    ...latest,
    chargingContinuity: undefined,
    hours: latest.hours.map(({ keepCharging: _marker, ...hour }) => hour),
  } };
}

/** Join the current user goal to its matching singleton plan before reading progress. */
export function userPlanReports(
  snapshot: DeferredObjectiveActivePlansV2, roster: DeferredObjectiveRosterRead,
  readPreference: (deviceId: string) => ChargingContinuityPreference,
): readonly UserPlanReport[] {
  if (roster.status === 'unavailable') return [];
  return Object.entries(roster.settings.objectivesByDeviceId).flatMap(([deviceId, entry]) => {
    if (!entry.enabled || entry.preparation) return [];
    const plan = snapshot.plansByDeviceId[deviceId];
    if (!plan || plan.preparation || plan.deviceId !== deviceId || plan.objectiveKind !== entry.kind
      || plan.deadlineAtMs !== entry.deadlineAtMs || plan.targetValue !== resolveObjectiveTargetValue(entry)
      || (entry.goalIdentity && plan.startedAtMs < entry.goalIdentity.startsAtMs)) return [];
    const current = currentLabels(plan, readPreference(deviceId));
    return [{ plan: current, identity: entry.goalIdentity, run: goalRunFor(entry) }];
  });
}

export function assembleActivePlansUiView(
  reports: readonly UserPlanReport[],
  history: Pick<DeferredObjectivePlanHistoryRecorder, 'getInProgressTrajectory'> | undefined,
  readDeliveredEnergy: DeliveredEnergyReader,
): ResolvedDeferredObjectiveActivePlansV2 {
  const plansByDeviceId = Object.fromEntries(reports.map(({ plan, run, identity }) => {
    const trajectory = history?.getInProgressTrajectory(plan.deviceId, run) ?? null;
    const resolved = toResolvedActivePlan(
      plan, (id, deadline) => readDeliveredEnergy(id, deadline, identity), trajectory,
    );
    return [plan.deviceId, resolved];
  }));
  return { version: 2, plansByDeviceId };
}
