import type {
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanV1,
  DeliveredEnergyReader,
  ResolvedDeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { toResolvedActivePlan } from '../../../packages/shared-domain/src/deferredActivePlanResolvedView';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import { resolveEffectivePlanStatus } from '../../../packages/shared-domain/src/smartTaskCopy/listStatus';
import {
  isDeviceExclusionPaused, isSmartTaskPricePaused,
} from '../../../packages/shared-domain/src/smartTaskCopy/pendingReasons';
import type { ChargingContinuityPreference } from './priorityAllocation';
import type { DeferredObjectivePlanHistoryRecorder } from './planHistory';
import type { DeferredObjectiveRosterRead } from './objectiveStore';
import { goalRunFor, type GoalRun } from './goalRun';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import {
  actionHours, planningGoalKey, publicDevicePlan, type RecordedDevicePlan, type RecordedDevicePlans,
} from './deviceCommitment';
import { buildObjectiveSignatureForEntry } from './activePlanSignature';
import { formatEstimatedDuration } from './activePlanDuration';

type UserPlanReport = Readonly<{
  plan: DeferredObjectiveActivePlanV1;
  run?: GoalRun;
  identity?: GoalIdentity;
  credit?: { creditedKWh: number; shortfallKWh: number };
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

/** A user view contains only the referenced work. Never publish another goal's
 * original revision, history, completion or allocation context. */
function groupedUserReport(record: RecordedDevicePlan, entry: StoredObjectiveEntry): UserPlanReport[] {
  const { latest, authority } = record;
  const user = authority?.userProjection;
  const run = goalRunFor(entry);
  if (!latest || !user || !entry.goalIdentity || run?.historyRunId !== user.historyRunId
    || authority.goals[user.goalIndex] !== planningGoalKey(entry)) return [];
  const { planStatus, energyNeededKWh, energyExpectedKWh } = user;
  const actions = user.actionIndices.map((index) => authority.actions[index]!);
  let creditedKWh = 0;
  for (const action of actions) creditedKWh += action.plannedKWh;
  const revision: DeferredObjectiveActivePlanRevisionV1 = {
    revision: latest.revision, reason: latest.reason, revisedAtMs: latest.revisedAtMs,
    computedFromPricesUpTo: latest.computedFromPricesUpTo, progressDirection: latest.progressDirection,
    planningSpeedKw: latest.planningSpeedKw, rateMean: latest.rateMean,
    estimatedDurationText: formatEstimatedDuration(energyNeededKWh, latest.planningSpeedKw ?? null) ?? undefined,
    energyNeededKWh, energyExpectedKWh, planStatus, hours: actionHours({ ...authority, actions }),
  };
  return [{
    identity: entry.goalIdentity, run,
    credit: { creditedKWh, shortfallKWh: Math.max(0, energyNeededKWh - creditedKWh) },
    plan: {
      deviceId: record.deviceId, deviceName: record.deviceName, objectiveKind: entry.kind,
      targetValue: run.targetValue, deadlineAtMs: entry.deadlineAtMs, startedAtMs: entry.goalIdentity.startsAtMs,
      objectiveSignature: buildObjectiveSignatureForEntry(entry, latest.progressDirection ?? 'unknown'),
      liveCompletion: planStatus === 'satisfied' ? { kind: 'satisfied' } : { kind: 'unmet', status: planStatus },
      pending: false, original: latest.revision === 1 ? revision : null, latest: revision,
    },
  }];
}

/** Join the current user goal to its committed projection before reading progress. */
export function userPlanReports(
  snapshot: RecordedDevicePlans, roster: DeferredObjectiveRosterRead,
  readPreference: (deviceId: string) => ChargingContinuityPreference,
): readonly UserPlanReport[] {
  if (roster.status === 'unavailable') return [];
  return Object.entries(roster.settings.objectivesByDeviceId).flatMap(([deviceId, entry]) => {
    if (!entry.enabled || entry.preparation) return [];
    const record = snapshot.plansByDeviceId[deviceId];
    if (!record || record.deviceId !== deviceId) return [];
    if (record.authority && record.authority.goals.length > 1) return groupedUserReport(record, entry);
    const plan = publicDevicePlan(record);
    if (plan.preparation || plan.objectiveKind !== entry.kind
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
  hasTemperatureHold: (deviceId: string) => boolean,
): ResolvedDeferredObjectiveActivePlansV2 {
  const plansByDeviceId = Object.fromEntries(reports.map(({ plan, run, identity, credit }) => {
    const trajectory = history?.getInProgressTrajectory(plan.deviceId, run) ?? null;
    const resolved = toResolvedActivePlan(
      plan, (id, deadline) => readDeliveredEnergy(id, deadline, identity), trajectory,
    );
    const paused = !isDeviceExclusionPaused(plan) && !isSmartTaskPricePaused(plan)
      && hasTemperatureHold(plan.deviceId)
      && (!plan.latest || resolveEffectivePlanStatus(plan.latest.planStatus, plan) !== 'satisfied');
    return [plan.deviceId, paused || credit
      ? { ...resolved, ...credit, ...(paused && { controlPause: 'temperature_hold' as const }) }
      : resolved];
  }));
  return { version: 2, plansByDeviceId };
}
