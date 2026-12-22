import type { TaskAllocationRevisionContext } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ObjectiveProgressDirection } from '../types';
import { DEADLINE_RESERVE_MS } from './deadline';
import { planningGoalKey, type DeviceAction, type DeviceAllocation } from './deviceCommitment';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import {
  allocateGoalsOnDeviceHorizon, needsIndependentPlan,
  type JointDeviceHold, type StandaloneGoalAllocation,
} from './jointAllocationHorizon';
import type { JointDeviceAllocation, JointDeviceBooking } from './jointDeviceAllocation';
import {
  buildDeferredObjectivePolicyHorizon, resolveDeferredObjectivePowerLimit,
  type DeferredObjectivePolicyHorizonInputs, type DeferredObjectivePolicyHorizonResult,
} from './policyHorizon';
import type { ScheduledDeferredObjective } from './priorityAllocation';
import type { DeferredObjectiveEnergyResolution } from './profileEnergyResolution';
import { horizonRankReserves, resolveHorizonPlanWithRescue } from './rescueReplan';
import { NO_TASK_PERMISSIONS } from './taskEvaluation';
import type { DeferredObjectiveCommittedInterval, DeferredObjectiveStep } from './types';

type IdentifiedGoal = StoredObjectiveEntry & { goalIdentity: GoalIdentity };

export type GroupedPlanningGoal = {
  task: ScheduledDeferredObjective & { objective: IdentifiedGoal };
  profileEnergy: Extract<DeferredObjectiveEnergyResolution, { reasonCode: null }>;
  direction?: ObjectiveProgressDirection;
  historyRunId?: string;
};

export type DeviceGoalPortfolio = {
  context: TaskAllocationRevisionContext;
  goals: readonly GroupedPlanningGoal[];
  horizonInputs: Omit<DeferredObjectivePolicyHorizonInputs, 'deadlineAtMs' | 'exemptFromBudget'>;
  steps: DeferredObjectiveStep[];
  /** A shared preference only. No goal can draw authority from a sibling's floor. */
  commitment?: DeferredObjectiveCommittedInterval[];
};

type Allocated = Extract<JointDeviceAllocation, { kind: 'allocated' }>;
type AllocatedGroup = {
  kind: 'allocated';
  allocation: DeviceAllocation;
  goals: (Allocated['goals'][number] & { historyRunId?: string })[];
};
export type GroupedDevicePlan = Exclude<JointDeviceAllocation, Allocated>
  | { kind: 'unsupported'; reason: 'thermal_direction' }
  | AllocatedGroup;

const goalId = ({ task }: GroupedPlanningGoal) => task.objective.goalIdentity.id;

function independentPlan(
  item: GroupedPlanningGoal, portfolio: DeviceGoalPortfolio,
  ordinary: Extract<DeferredObjectivePolicyHorizonResult, { reasonCode: null }>,
): StandaloneGoalAllocation | undefined {
  const { task, profileEnergy, direction } = item;
  const { objective, priority, rescuePermissions: permissions } = task;
  if (objective.kind === 'ev_soc') return undefined;
  const { goalIdentity: { id, revision, startsAtMs }, deadlineAtMs } = objective;
  const horizon = {
    ...portfolio.horizonInputs, exemptFromBudget: false, deadlineAtMs,
    nowMs: Math.max(portfolio.horizonInputs.nowMs, startsAtMs),
  };
  // The singleton planner clips the same ordinary buckets to its own window.
  // A grant can rebuild them only through that planner's existing rescue path.
  const plan = needsIndependentPlan(permissions)
    ? resolveHorizonPlanWithRescue(task, profileEnergy, portfolio.steps, undefined, ordinary, horizon)
    : undefined;
  // The optimizer uses increasing progress. Restore the actual device target on output.
  const target = objective.kind === 'energy' ? { kind: 'energy' as const }
    : { kind: 'heating' as const, targetC: direction === 'decreasing'
      ? -objective.targetTemperatureC : objective.targetTemperatureC };
  return {
    goal: {
      ...target, goalId: id, revision, priority, startsAtMs, deadlineAtMs,
      reserveStartsAtMs: deadlineAtMs - DEADLINE_RESERVE_MS, remainingKWh: profileEnergy.energyNeededKWh, permissions,
    },
    plan,
    heating: task.continuousHeating,
  };
}

function physicalAction(
  booking: JointDeviceBooking, indices: ReadonlyMap<string, number>, cooling: boolean,
): DeviceAction {
  const { sourceBucketId, physicalSpanStartMs, startMs, endMs, target, step, authority } = booking;
  return {
    sourceBucketId, physicalSpanStartMs, startMs, endMs, plannedKWh: booking.usefulKWh,
    plannedAdmissionPowerKw: step.admissionPowerKw, stepId: step.id,
    target: target.kind === 'energy' ? target
      : { kind: 'temperature', targetC: cooling ? -target.targetC : target.targetC },
    ...(authority.kind === 'ordinary' ? { permissions: NO_TASK_PERMISSIONS }
      : { sponsor: indices.get(authority.goal.goalId)!, permissions: authority.permissions }),
  };
}

/** The device's one ledger. Each room-heating goal also counts the holds up to its own deadline. */
function withHolds(plan: AllocatedGroup, holds: readonly JointDeviceHold[], goals: readonly GroupedPlanningGoal[]) {
  if (holds.length === 0) return plan;
  const actions = holds.map(({ targetC, ...span }): DeviceAction => ({
    ...span, plannedKWh: 0, plannedAdmissionPowerKw: 0,
    target: { kind: 'temperature', targetC }, permissions: NO_TASK_PERMISSIONS,
  })).concat(plan.allocation.actions).sort((a, b) => a.startMs - b.startMs);
  return {
    ...plan, allocation: { ...plan.allocation, actions },
    goals: plan.goals.map((goal) => {
      const { deadlineAtMs } = goals.find((item) => goalId(item) === goal.goalId)!.task.objective;
      return { ...goal, actionIndices: actions.flatMap(({ endMs }, index) => endMs <= deadlineAtMs ? [index] : []) };
    }),
  };
}

/** Fresh multi-goal allocation only. Singletons retain their existing full planning path. */
export function planGroupedDeviceGoals(portfolio: DeviceGoalPortfolio): GroupedDevicePlan {
  const { horizonInputs, steps, context, commitment } = portfolio;
  const goals = portfolio.goals.slice().sort((a, b) => goalId(a) < goalId(b) ? -1 : Number(goalId(a) > goalId(b)));
  const first = goals[0];
  const indices = new Map(goals.map((goal, index) => [goalId(goal), index]));
  if (!first || goals.length < 2 || indices.size !== goals.length
    || goals.some(({ task }) => task.deviceId !== first.task.deviceId)) return { kind: 'unavailable' };
  if (goals.some(({ task }) => task.objective.kind !== first.task.objective.kind)) {
    return { kind: 'unsupported', reason: 'mixed_goal_kinds' };
  }
  if (first.task.objective.kind === 'temperature'
    && (!first.direction || goals.some(({ direction }) => direction !== first.direction))) {
    return { kind: 'unsupported', reason: 'thermal_direction' };
  }
  const deadlineAtMs = Math.max(...goals.map(({ task }) => task.objective.deadlineAtMs));
  const ordinary = buildDeferredObjectivePolicyHorizon({ ...horizonInputs, deadlineAtMs, exemptFromBudget: false });
  if (ordinary.reasonCode !== null) return { kind: 'unavailable' };
  const witnesses = goals.map((goal) => independentPlan(goal, portfolio, ordinary));
  if (!witnesses.every((item) => item !== undefined)) return { kind: 'unsupported', reason: 'mixed_goal_kinds' };
  const { result, holds } = allocateGoalsOnDeviceHorizon({
    nowMs: horizonInputs.nowMs, steps, buckets: ordinary.buckets,
    objective: { deadlineAtMs, ...horizonRankReserves(first.task, false) },
    powerLimit: resolveDeferredObjectivePowerLimit(horizonInputs.powerLimits, horizonInputs.hasSolarProduction),
    commitment: commitment ? { kind: 'committed', hours: commitment } : { kind: 'uncommitted' },
  }, witnesses);
  if (result.kind !== 'allocated') return result;
  return withHolds({
    kind: 'allocated',
    allocation: {
      context, goals: goals.map(({ task }) => planningGoalKey(task.objective)), optimality: result.optimality,
      actions: result.bookings.map((booking) => physicalAction(booking, indices, first.direction === 'decreasing')),
    },
    goals: result.goals.map((resultGoal) => {
      const { historyRunId } = goals[indices.get(resultGoal.goalId)!]!;
      return historyRunId ? { ...resultGoal, historyRunId } : resultGoal;
    }),
  }, holds, goals);
}
