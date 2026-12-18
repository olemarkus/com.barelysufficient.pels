import type {
  DeferredObjectiveActivePlanV1, DeferredObjectiveReportedStatus,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { refreshActivePlanLiveFacts } from './activePlanDiagnosticReason';
import { resolvePublicRevisionWrittenEvent } from './activePlanRevisionBuild';
import { shouldFireNotification } from './activePlanSchedule';
import { matchesCommittedGoalRevision, readCommittedUserRevision } from './committedUserRevision';
import { planningGoalKey, type RecordedDevicePlan } from './deviceCommitment';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import { effectivePlanStatusOf, publishOverlayOnlyStatusChange } from './effectivePlanStatusEvents';
import type { ActivePlanPersistDeps } from './activePlanRevisionBuild';
import { plannedDurationHours } from './plannedDuration';
import type { StoredObjectiveEntry } from './goalIdentity';
import type { DeferredObjectivePlanRevisionEvent } from './planRevisionBus';
import type { GoalRun } from './goalRun';

const isGroupedDevicePlan = (plan: RecordedDevicePlan | undefined) => (
  (plan?.authority?.goals.length ?? 0) > 1
);

export function publishSingletonOverlay(
  deps: ActivePlanPersistDeps, plan: RecordedDevicePlan, before: DeferredObjectiveReportedStatus | null, run?: GoalRun,
): void {
  if (!isGroupedDevicePlan(plan)) publishOverlayOnlyStatusChange(deps, plan, before, run);
}

export function publishSingletonRevision(
  deps: ActivePlanPersistDeps, previous: RecordedDevicePlan | undefined, current: RecordedDevicePlan | undefined,
  event: DeferredObjectivePlanRevisionEvent | null,
): void {
  if (event && !isGroupedDevicePlan(previous) && !isGroupedDevicePlan(current)) deps.onRevisionWritten?.(event);
}

function readUserPlan(
  plan: RecordedDevicePlan | undefined, diagnostic: DeferredObjectiveDiagnostic,
): DeferredObjectiveActivePlanV1 | undefined {
  if (!plan) return undefined;
  if (!isGroupedDevicePlan(plan)) {
    return matchesCommittedGoalRevision(plan, diagnostic) ? plan : undefined;
  }
  const { evaluation: { deadlineAtMs }, goalRevision, run, objectiveKind, targetValue } = diagnostic;
  if (!goalRevision || !run) return undefined;
  const latest = readCommittedUserRevision(plan, goalRevision.key, run.historyRunId);
  if (!latest) return undefined;
  return refreshActivePlanLiveFacts({
    deviceId: plan.deviceId, deviceName: plan.deviceName, objectiveKind, targetValue, deadlineAtMs,
    startedAtMs: goalRevision.startsAtMs, pending: false, objectiveSignature: goalRevision.key,
    liveCompletion: { kind: 'unavailable' }, original: null, latest,
  }, diagnostic);
}

/** Freeze the user's own report transition when the physical commitment is shared. */
function publishGroupedUserPlanTransition(
  deps: ActivePlanPersistDeps, previous: RecordedDevicePlan | undefined, current: RecordedDevicePlan | undefined,
  diagnostic: DeferredObjectiveDiagnostic, previousDiagnostic: DeferredObjectiveDiagnostic | undefined,
): void {
  if (!isGroupedDevicePlan(previous) && !isGroupedDevicePlan(current)) return;
  const before = readUserPlan(previous, previousDiagnostic ?? diagnostic);
  const after = readUserPlan(current, diagnostic);
  if (!after?.latest) return;
  const from = before ? effectivePlanStatusOf(before) : null;
  const to = effectivePlanStatusOf(after);
  if (to === null) {
    publishOverlayOnlyStatusChange(deps, after, from, diagnostic.run);
    return;
  }
  const allocationChanged = before?.latest !== undefined && before.latest !== null && shouldFireNotification(
    plannedDurationHours(before.latest.hours), plannedDurationHours(after.latest.hours), after.latest.planStatus,
  );
  if (!before && !previousDiagnostic) return;
  const event = resolvePublicRevisionWrittenEvent(diagnostic, after, after.latest, allocationChanged, from, to);
  if (event) deps.onRevisionWritten?.(event);
}

export class UserGoalObservations {
  private observations = new Map<string, DeferredObjectiveDiagnostic>();

  readPlan(plan: RecordedDevicePlan): DeferredObjectiveActivePlanV1 | undefined {
    if (!isGroupedDevicePlan(plan)) return plan;
    const observed = this.observations.get(plan.deviceId);
    return observed ? readUserPlan(plan, observed) : undefined;
  }

  read(deviceId: string, goal: StoredObjectiveEntry): DeferredObjectiveDiagnostic | undefined {
    const diagnostic = this.observations.get(deviceId);
    return diagnostic?.goalRevision?.key === planningGoalKey(goal) ? diagnostic : undefined;
  }

  observe(deps: ActivePlanPersistDeps, diagnostics: readonly DeferredObjectiveDiagnostic[]) {
    const previous = this.observations;
    this.observations = new Map(diagnostics.map((diagnostic) => [diagnostic.deviceId, diagnostic]));
    return (deviceId: string, before: RecordedDevicePlan | undefined, after: RecordedDevicePlan | undefined) => {
      const user = this.observations.get(deviceId);
      if (!user) return;
      const observed = previous.get(deviceId);
      const prior = observed?.goalRevision?.key === user.goalRevision?.key ? observed : undefined;
      publishGroupedUserPlanTransition(deps, before, after, user, prior);
    };
  }
}
