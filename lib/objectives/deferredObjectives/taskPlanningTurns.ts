import type { ContextualDeferredObjective } from './priorityAllocation';
import type { TaskEvaluationReport, TaskEvaluationSnapshot } from './taskEvaluationCoordinator';
import { resolveDeadlineBoundFrozenReadInputs } from './frozenDiagnostic';
import type { FrozenReadInputs } from './frozenHorizonPlan';
import type { TaskEvaluation } from './taskEvaluation';
import { isObjectiveProgressSatisfied, type DeferredObjectiveProgressResolution } from './diagnosticProgress';
import { isPastHourSettleMark, SCHEDULE_SETTLE_OFFSET_MS } from './settleWindow';
import {
  bookedHeatingPowerKw, isMaterialHeatingPowerChange, resolveTaskHeatingPowerKw,
} from './objectiveStepPower';

const HOUR_MS = 3_600_000;

export type TaskAllocationMode = 'ordinary' | 'fresh' | 'serve' | 'serve_idle' | 'wait';

export const resolveTaskAllocationMode = (
  bounded: boolean, selected: boolean, contextChanged: boolean, forceFresh: boolean,
): TaskAllocationMode => {
  if (!bounded) return forceFresh ? 'fresh' : 'ordinary';
  if (selected) return 'fresh';
  return contextChanged ? 'wait' : 'serve';
};

export const taskReplanRequested = (
  allocation: TaskAllocationMode, hasFrozen: boolean, nowMs: number,
): boolean => {
  if (allocation === 'fresh') return true;
  return allocation === 'ordinary' && (!hasFrozen || isPastHourSettleMark(nowMs));
};


export const isFreshTaskEvaluation = (evaluation: TaskEvaluation): boolean => (
  evaluation.planning.kind === 'allocated' && evaluation.planning.plan.frozenRead !== true
);

export function resolveTaskPlanningFallback(
  task: ContextualDeferredObjective,
  snapshot: TaskEvaluationSnapshot,
  progress: DeferredObjectiveProgressResolution,
  allocation: TaskAllocationMode,
): FrozenReadInputs | 'waiting_for_plan' | null {
  if (task.commitment.kind === 'waiting' && allocation !== 'fresh' && allocation !== 'ordinary'
    && snapshot.priceOptimizationEnabled && !isObjectiveProgressSatisfied(progress)) return 'waiting_for_plan';
  return resolveDeadlineBoundFrozenReadInputs(task, snapshot.nowMs, allocation === 'serve_idle');
}

const hasPlanningCommitment = (
  task: ContextualDeferredObjective, snapshot: TaskEvaluationSnapshot,
): boolean => task.groupedGoals ? task.commitment.kind === 'accepted'
  : resolveDeadlineBoundFrozenReadInputs(task, snapshot.nowMs) !== null;

function hasSettledPlanningContext(
  task: ContextualDeferredObjective, snapshot: TaskEvaluationSnapshot, generation: number,
): boolean {
  return task.commitment.kind === 'accepted'
    && task.commitment.latest.revisedAtMs >= generation * HOUR_MS + SCHEDULE_SETTLE_OFFSET_MS
    && hasPlanningCommitment(task, snapshot);
}

const savedHeatingPowerChanged = (
  task: ContextualDeferredObjective, snapshot: TaskEvaluationSnapshot, heatingPowerKw: number | null,
): boolean => {
  const saved = snapshot.activePlans.plansByDeviceId[task.deviceId]?.latest ?? undefined;
  const savedSpeed = bookedHeatingPowerKw(task.device, task.objective.kind, saved);
  // A new process has no attempted rate. Compare against persisted delivery, including
  // a constrained booking whose learned samples expired while the scheduler was stopped.
  return isMaterialHeatingPowerChange(task.device, savedSpeed, heatingPowerKw);
};

/**
 * One home's allocation work queue. Initial tickets follow device priority;
 * edits retain their ticket's age and failed attempts retry at the tail.
 * The generation advances at :58 and survives :00 until every task has had a turn.
 */
export class TaskPlanningTurns {
  private readonly waiting = new Set<string>();
  private readonly attempted = new Map<string, {
    context: string; generation: number; heatingPowerKw: number | null; completed: boolean;
  }>();

  complete(selected: ReadonlySet<string>, reports: readonly TaskEvaluationReport[]): void {
    for (const { grouped, diagnostic } of reports) {
      if (grouped?.replan) this.waiting.add(diagnostic.deviceId);
    }
    for (const deviceId of selected) {
      const fresh = reports.some(({ diagnostic }) => (
        diagnostic.deviceId === deviceId && diagnostic.allocation !== undefined
      ));
      const attempt = this.attempted.get(deviceId);
      if (fresh && attempt) this.attempted.set(deviceId, {
        context: attempt.context, generation: attempt.generation,
        heatingPowerKw: attempt.heatingPowerKw, completed: true,
      });
    }
  }

  begin(
    ordered: readonly ContextualDeferredObjective[],
    snapshot: TaskEvaluationSnapshot,
    hasNewPrices: (task: ContextualDeferredObjective) => boolean,
  ): ReadonlySet<string> {
    const generation = Math.floor((snapshot.nowMs - SCHEDULE_SETTLE_OFFSET_MS) / HOUR_MS);
    const eligible = ordered.filter((task) => task.device && task.objective.deadlineAtMs > snapshot.nowMs);
    const liveIds = new Set(eligible.map((task) => task.deviceId));
    for (const deviceId of this.waiting) if (!liveIds.has(deviceId)) this.waiting.delete(deviceId);
    for (const deviceId of this.attempted.keys()) if (!liveIds.has(deviceId)) this.attempted.delete(deviceId);
    if (!snapshot.priceOptimizationEnabled) return new Set();
    for (const task of eligible) {
      this.enqueueIfNeeded(task, snapshot, generation, hasNewPrices(task));
    }
    const nextDeviceId = this.waiting.values().next().value;
    const selected = eligible.find((task) => task.deviceId === nextDeviceId);
    if (selected === undefined) return new Set();
    const { deviceId } = selected;
    this.waiting.delete(deviceId);
    this.attempted.set(deviceId, {
      context: selected.planningContextSignature,
      generation, heatingPowerKw: this.heatingPowerKw(selected, snapshot), completed: false,
    });
    return new Set([deviceId]);
  }

  private heatingPowerKw(task: ContextualDeferredObjective, snapshot: TaskEvaluationSnapshot): number | null {
    return resolveTaskHeatingPowerKw(task.device, task.objective.kind, snapshot.profiles, snapshot.nowMs);
  }

  private enqueueIfNeeded(
    task: ContextualDeferredObjective, snapshot: TaskEvaluationSnapshot, generation: number, newPrices: boolean,
  ): void {
    const { deviceId, planningContextSignature: context } = task;
    const previous = this.attempted.get(deviceId);
    const heatingPowerKw = this.heatingPowerKw(task, snapshot);
    const powerChanged = previous === undefined
      ? savedHeatingPowerChanged(task, snapshot, heatingPowerKw)
      : isMaterialHeatingPowerChange(task.device, previous.heatingPowerKw, heatingPowerKw);
    if (!previous && !newPrices && !powerChanged && hasSettledPlanningContext(task, snapshot, generation)) {
      this.attempted.set(deviceId, { context, generation, heatingPowerKw, completed: true });
      return;
    }
    if (newPrices || powerChanged || !previous?.completed || previous.generation !== generation
      || previous.context !== context || !hasPlanningCommitment(task, snapshot)) this.waiting.add(deviceId);
  }
}
