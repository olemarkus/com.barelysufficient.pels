import type {
  DeferredObjectiveActivePlanRevisionV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { CoordinatedDeferredObjective, ContextualDeferredObjective } from './priorityAllocation';
import type { FrozenReadInputs } from './frozenHorizonPlan';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationInputs';
import { taskReplanRequested, type TaskAllocationMode } from './taskPlanningTurns';
import type { DeferredObjectivePriorityReservation } from './types';
import {
  resolveDeadlineAwarePolicyHorizonReason, resolveKnownPriceCoverageEnd,
  type DeferredObjectivePolicyHorizonInputs,
  type PriceHorizonEntry,
} from './policyHorizon';

export const buildTaskPolicyHorizonInputs = (
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  task: CoordinatedDeferredObjective,
  higherPriorityReservations: readonly DeferredObjectivePriorityReservation[],
  allocation: TaskAllocationMode,
  frozenRead: FrozenReadInputs | null,
): DeferredObjectivePolicyHorizonInputs => {
  const { nowMs } = snapshot;
  const { deadlineAtMs } = task.objective;
  const serving = allocation === 'serve' || allocation === 'serve_idle';
  return buildPolicyHorizonInputs(
    snapshot, task, higherPriorityReservations, deadlineAtMs,
    serving && frozenRead ? [] : readers.buildPriceHorizon(nowMs, deadlineAtMs, snapshot.priceBasis),
  );
};

export const buildPolicyHorizonInputs = (
  snapshot: TaskEvaluationSnapshot,
  task: CoordinatedDeferredObjective,
  higherPriorityReservations: readonly DeferredObjectivePriorityReservation[],
  deadlineAtMs: number,
  priceHorizon: PriceHorizonEntry[],
): DeferredObjectivePolicyHorizonInputs => ({
  nowMs: snapshot.nowMs,
  deadlineAtMs,
  priceOptimizationEnabled: snapshot.priceOptimizationEnabled,
  priceHorizon,
  budgetOverlays: snapshot.budgetOverlays,
  tariffBackground: snapshot.tariffBackground,
  powerLimits: snapshot.powerLimits,
  hasSolarProduction: snapshot.hasSolarProduction,
  exemptFromBudget: false,
  higherPriorityReservations,
  higherPriorityUnbookedPowerKw: task.higherPriorityUnbookedPowerKw,
});

const hasExpandedCoverage = (
  latest: DeferredObjectiveActivePlanRevisionV1 | null | undefined,
  pricedUntilMs: number | null,
): boolean => latest?.partialPriceSchedule !== undefined
  && latest.computedFromPricesUpTo !== null
  && pricedUntilMs !== null && pricedUntilMs > latest.computedFromPricesUpTo;

export const hasNewTaskPrices = (
  task: ContextualDeferredObjective,
  snapshot: TaskEvaluationSnapshot,
  readPrices: TaskEvaluationReaders['buildPriceHorizon'],
): boolean => {
  const latest = task.commitment.kind === 'accepted' ? task.commitment.latest : undefined;
  if (latest?.partialPriceSchedule === undefined) return false;
  const { nowMs } = snapshot;
  const { deadlineAtMs } = task.objective;
  const priceHorizon = readPrices(nowMs, deadlineAtMs, snapshot.priceBasis);
  return hasExpandedCoverage(latest, resolveKnownPriceCoverageEnd({ nowMs, deadlineAtMs, priceHorizon }));
};

export const resolveTaskPricePlanning = (
  horizon: DeferredObjectivePolicyHorizonInputs,
  allocation: TaskAllocationMode,
  frozenRead: FrozenReadInputs | null,
  latest: DeferredObjectiveActivePlanRevisionV1 | null | undefined,
) => {
  const horizonReason = resolveDeadlineAwarePolicyHorizonReason(horizon);
  if (horizonReason !== null) return { horizonReason, replan: false };
  const pricedUntilMs = resolveKnownPriceCoverageEnd(horizon);
  // A shorter read may replace projections but cannot lose a priced floor
  // that is still in effect. The floor expires with its original interval.
  const losesPricedCommitment = pricedUntilMs !== null && pricedUntilMs < horizon.deadlineAtMs
    && frozenRead?.hours.some((hour) => hour.plannedKWh > 0 && hour.endsAtMs > pricedUntilMs);
  const expanded = frozenRead !== null && allocation === 'ordinary' && hasExpandedCoverage(latest, pricedUntilMs);
  const replan = !losesPricedCommitment
    && (taskReplanRequested(allocation, frozenRead !== null, horizon.nowMs) || expanded);
  return { horizonReason, replan };
};
