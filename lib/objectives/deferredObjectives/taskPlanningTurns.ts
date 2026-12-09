import type { ContextualDeferredObjective, OrderedDeferredObjective } from './priorityAllocation';
import type { TaskEvaluationReport, TaskEvaluationSnapshot } from './taskEvaluationCoordinator';
import { resolveObjectiveProgressDirectionRead } from '../types';
import { resolveDeadlineBoundFrozenReadInputs } from './frozenDiagnostic';
import type { TaskEvaluationLane } from './taskEvaluationCoordinator';
import type { FrozenReadInputs } from './frozenHorizonPlan';
import type { TaskEvaluation } from './taskEvaluation';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import { isObjectiveProgressSatisfied, type DeferredObjectiveProgressResolution } from './diagnosticProgress';
import { matchesTaskCapacityContext } from './taskCapacityContext';
import { isPastHourSettleMark, SCHEDULE_SETTLE_OFFSET_MS } from './settleWindow';
import {
  bookedBelowPeak, bookedHeatingPowerKw, isMaterialHeatingPowerChange, resolveTaskHeatingPowerKw,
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

export const isSelectedFreshTurn = (
  lane: TaskEvaluationLane, selected: ReadonlySet<string>, evaluation: TaskEvaluation,
): boolean => lane.kind === 'scheduled' && selected.has(evaluation.deviceId) && isFreshTaskEvaluation(evaluation);

export const allocationContextChanged = (
  held: string | undefined, current: string, hasReservations: boolean,
): boolean => held === undefined ? hasReservations : held !== current;

/**
 * Revisions saved before planning turns list each higher claim as a
 * `[device, topology]` pair. Such a plan was allocated against those claims, so
 * it stays compatible while the roster ahead of it is the one it was planned for.
 */
const isCompatibleLegacyContext = (held: string | undefined, rosterSignature: string): boolean => {
  if (held === undefined) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(held); } catch { return false; }
  if (!Array.isArray(parsed) || parsed.length !== 2 || !Array.isArray(parsed[1])) return false;
  return parsed[0] === rosterSignature
    && parsed[1].every((claim) => Array.isArray(claim) && claim.length === 2);
};

/**
 * What a queue turn records when it could not allocate in `context` and served
 * the saved commitment instead. It never equals the context, so the commitment
 * still counts as planned elsewhere: the queue keeps its ticket and the next
 * fresh allocation replaces it.
 */
export const reviewedContextSignature = (context: string): string => JSON.stringify(['reviewed', context]);

/** A changed context that the task's own turn has already reviewed needs no hold. */
const isReviewedContext = (held: string | undefined, current: string): boolean => (
  held === reviewedContextSignature(current)
);

/**
 * A commitment planned for another context is still served when its roster is
 * the one a pre-queue revision was planned for, or when its own turn reviewed
 * it in this context and could not replan.
 */
export const servesSavedCommitment = (
  held: string | undefined, current: string, rosterSignature: string,
): boolean => isCompatibleLegacyContext(held, rosterSignature) || isReviewedContext(held, current);

/** Whether the saved context differs from the current one, and whether that needs the task's turn. */
export const readAllocationContext = (
  bounded: boolean, held: string | undefined, current: string, rosterSignature: string,
  hasReservations: boolean, requireSignedContext = false,
): { changed: boolean; needsTurn: boolean } => {
  const changed = allocationContextChanged(held, current, hasReservations || requireSignedContext);
  return { changed, needsTurn: changed && !(bounded && servesSavedCommitment(held, current, rosterSignature)) };
};

/** The task's own turn reviewed a changed context without replacing its commitment. */
export const isReviewedTurn = (
  hasTurn: boolean, contextChanged: boolean, diagnostic: DeferredObjectiveDiagnostic, hasCommitment: () => boolean,
): boolean => {
  if (!hasTurn || !contextChanged) return false;
  const { planning } = diagnostic.evaluation;
  if (planning.kind === 'allocated') return planning.plan.frozenRead === true;
  return planning.kind === 'inactive' && diagnostic.objectiveKind === 'temperature'
    && diagnostic.reasonCode === 'objective_missing_capacity' && hasCommitment();
};

/**
 * Frozen and waiting reports cannot certify that a changed context was planned:
 * they keep the saved signature. The exception is the task's own turn that found
 * no fresh allocation possible and retained its commitment. A missing thermal
 * rate keeps task control inactive. Recording the review avoids adding a
 * planning hold while the rate is being learned again.
 */
export const resolveReportedContext = (
  keepsSaved: boolean, reviewed: boolean, saved: string | undefined, current: string,
): Pick<DeferredObjectiveDiagnostic, 'allocationContextSignature' | 'contextReviewed'> => {
  if (reviewed) return { allocationContextSignature: reviewedContextSignature(current), contextReviewed: true };
  return { allocationContextSignature: keepsSaved ? saved : current };
};

export const shouldWaitForPlanningTurn = (
  allocation: TaskAllocationMode, hasFrozen: boolean,
  snapshot: TaskEvaluationSnapshot, progress: DeferredObjectiveProgressResolution,
): boolean => allocation === 'wait' && hasFrozen
  && snapshot.priceOptimizationEnabled && !isObjectiveProgressSatisfied(progress);

/**
 * A changed tariff can't authorize the previous policy's bookings, even on a
 * price/ladder read gap. The serving lane withholds its reservation until the
 * usual planning turn rather than creating another allocation clock.
 */
export const resolveTaskPlanningFallback = (
  task: OrderedDeferredObjective,
  snapshot: TaskEvaluationSnapshot,
  progress: DeferredObjectiveProgressResolution,
  allocation: TaskAllocationMode,
): FrozenReadInputs | 'waiting_for_plan' | null => {
  const { deviceId, objective } = task;
  const held = snapshot.activePlans.plansByDeviceId[deviceId]?.latest;
  const capacityMatches = matchesTaskCapacityContext(held?.allocationContextSignature, snapshot.powerLimits);
  const frozen = resolveDeadlineBoundFrozenReadInputs(
    deviceId, objective, progress.progressDirection, snapshot.nowMs, snapshot.activePlans, allocation === 'serve_idle',
  );
  if (shouldWaitForPlanningTurn(allocation, frozen !== null, snapshot, progress)
    || (!capacityMatches && frozen !== null && (allocation === 'serve' || allocation === 'serve_idle')
      && !isObjectiveProgressSatisfied(progress))) return 'waiting_for_plan';
  return capacityMatches ? frozen : null;
};

export const hasPlanningCommitment = (
  task: OrderedDeferredObjective,
  snapshot: TaskEvaluationSnapshot,
): boolean => {
  const latest = snapshot.activePlans.plansByDeviceId[task.deviceId]?.latest;
  return matchesTaskCapacityContext(latest?.allocationContextSignature, snapshot.powerLimits)
    && resolveDeadlineBoundFrozenReadInputs(
      task.deviceId, task.objective,
      resolveObjectiveProgressDirectionRead({
        objectiveKind: task.objective.kind, thermalDirection: task.device?.thermalDirection ?? 'unknown',
      }),
      snapshot.nowMs, snapshot.activePlans,
    ) !== null;
};

/** A restart keeps a compatible revision that already settled this generation. */
const hasSettledPlanningContext = (
  task: OrderedDeferredObjective, snapshot: TaskEvaluationSnapshot, context: string, generation: number,
): boolean => {
  const latest = snapshot.activePlans.plansByDeviceId[task.deviceId]?.latest;
  return latest?.allocationContextSignature === context
    && latest.revisedAtMs >= generation * HOUR_MS + SCHEDULE_SETTLE_OFFSET_MS
    && hasPlanningCommitment(task, snapshot);
};

const savedHeatingPowerChanged = (
  task: ContextualDeferredObjective, snapshot: TaskEvaluationSnapshot, heatingPowerKw: number | null,
): boolean => {
  const saved = snapshot.activePlans.plansByDeviceId[task.deviceId]?.latest ?? undefined;
  const savedSpeed = bookedHeatingPowerKw(task.device, task.objective.kind, saved?.planningSpeedKw);
  // A new process has no attempted rate. Compare against persisted delivery, including
  // a constrained booking whose learned samples expired while the scheduler was stopped.
  if (heatingPowerKw === null && (savedSpeed === null || !bookedBelowPeak(saved))) return false;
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
    for (const deviceId of selected) {
      const result = reports.find(({ evaluation }) => evaluation.deviceId === deviceId)?.evaluation;
      const fresh = result !== undefined && isFreshTaskEvaluation(result);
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
    return resolveTaskHeatingPowerKw(task.device, task.objective.kind, snapshot.powerTracker, snapshot.nowMs);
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
    if (!previous && !newPrices && !powerChanged && hasSettledPlanningContext(task, snapshot, context, generation)) {
      this.attempted.set(deviceId, { context, generation, heatingPowerKw, completed: true });
      return;
    }
    if (newPrices || powerChanged || !previous?.completed || previous.generation !== generation
      || previous.context !== context || !hasPlanningCommitment(task, snapshot)) this.waiting.add(deviceId);
  }
}
