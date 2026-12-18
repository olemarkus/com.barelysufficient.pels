import type { DeviceSurfaces } from '../../../packages/contracts/src/deviceSurfaces';
import { resolveCurrentValue } from '../../../packages/shared-domain/src/smartTaskRowFacts';
import type {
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
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import {
  planningGoalKey, publicDevicePlan, type RecordedDevicePlan, type RecordedDevicePlans,
} from './deviceCommitment';
import { buildObjectiveSignatureForEntry } from './activePlanSignature';
import { refreshActivePlanLiveFacts } from './activePlanDiagnosticReason';
import { readCommittedUserRevision } from './committedUserRevision';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';

type UserPlanReport = Readonly<{
  plan: DeferredObjectiveActivePlanV1;
  run?: GoalRun;
  identity?: GoalIdentity;
  credit?: { creditedKWh: number; shortfallKWh: number };
}>;

/** Read the latest observation recorded for this exact user goal revision. */
type UserGoalDiagnosticReader = (
  deviceId: string, entry: StoredObjectiveEntry,
) => DeferredObjectiveDiagnostic | undefined;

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
function groupedUserReport(
  record: RecordedDevicePlan, entry: StoredObjectiveEntry, readUserGoalDiagnostic: UserGoalDiagnosticReader,
): UserPlanReport[] {
  const run = goalRunFor(entry);
  if (!entry.goalIdentity || !run) return [];
  const latest = readCommittedUserRevision(record, planningGoalKey(entry), run.historyRunId);
  if (!latest) return [];
  const creditedKWh = latest.hours.reduce((total, { plannedKWh }) => total + plannedKWh, 0);
  const plan: DeferredObjectiveActivePlanV1 = {
    deviceId: record.deviceId, deviceName: record.deviceName, objectiveKind: entry.kind,
    targetValue: run.targetValue, deadlineAtMs: entry.deadlineAtMs, startedAtMs: entry.goalIdentity.startsAtMs,
    objectiveSignature: buildObjectiveSignatureForEntry(entry, latest.progressDirection ?? 'unknown'),
    liveCompletion: { kind: 'unavailable' }, pending: false, original: latest.revision === 1 ? latest : null, latest,
  };
  const diagnostic = readUserGoalDiagnostic(record.deviceId, entry);
  return [{
    identity: entry.goalIdentity, run,
    credit: { creditedKWh, shortfallKWh: Math.max(0, latest.energyNeededKWh - creditedKWh) },
    plan: diagnostic ? refreshActivePlanLiveFacts(plan, diagnostic) : plan,
  }];
}

/** Join the current user goal to its committed projection before reading progress. */
export function userPlanReports(
  snapshot: RecordedDevicePlans, roster: Extract<DeferredObjectiveRosterRead, { status: 'resolved' }>,
  readPreference: (deviceId: string) => ChargingContinuityPreference,
  readUserGoalDiagnostic: UserGoalDiagnosticReader,
): readonly UserPlanReport[] {
  return Object.entries(roster.settings.objectivesByDeviceId).flatMap(([deviceId, entry]) => {
    if (!entry.enabled || entry.preparation) return [];
    const record = snapshot.plansByDeviceId[deviceId];
    if (!record || record.deviceId !== deviceId) return [];
    if (record.authority && record.authority.goals.length > 1) {
      return groupedUserReport(record, entry, readUserGoalDiagnostic);
    }
    const plan = publicDevicePlan(record);
    if (plan.preparation || plan.objectiveKind !== entry.kind
      || plan.deadlineAtMs !== entry.deadlineAtMs || plan.targetValue !== resolveObjectiveTargetValue(entry)
      || (record.authority && record.authority.goals[0] !== planningGoalKey(entry))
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
  snapshot: { simulation: boolean; devices: readonly DeviceSurfaces[] } = { simulation: false, devices: [] },
): ResolvedDeferredObjectiveActivePlansV2 {
  const devices = new Map(snapshot.devices.map((device) => [device.id, device]));
  const plansByDeviceId = Object.fromEntries(reports.map(({ plan, run, identity, credit }) => {
    const trajectory = history?.getInProgressTrajectory(plan.deviceId, run) ?? null;
    const resolved = toResolvedActivePlan(
      plan, (id, deadline) => readDeliveredEnergy(id, deadline, identity), trajectory,
      hasTemperatureHold(plan.deviceId), snapshot.simulation,
    );
    const reading = resolved.objectiveKind === 'energy'
      ? {} : { observedValue: resolveCurrentValue(devices.get(plan.deviceId), resolved) };
    return [plan.deviceId, { ...resolved, ...reading, ...credit }];
  }));
  return { version: 2, plansByDeviceId };
}
