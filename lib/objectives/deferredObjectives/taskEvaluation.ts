import type { HeldChargeTarget } from '../../../packages/planner-types/src/planInputDevice';
import type { DeferredObjectiveHorizonPlan } from './types';
import type { LiveTaskCompletion, TaskProgress } from './taskCompletion';

/** Operational result. Reporting metadata cannot change these decisions. */
export type TaskEvaluation = {
  deviceId: string;
  deadlineAtMs: number;
  requestedTarget: number;
  progress: TaskProgress;
  completion: LiveTaskCompletion;
  /** This interval can use available power without making a task promise. */
  usesAvailablePower?: true;
  /**
   * `learning`: a task whose device has no energy rate per unit yet (an energy
   * task's rate is exact, and a battery task falls back to a configured or
   * bootstrap rate). Nothing can be allocated, so the task runs toward its
   * target on free capacity, which is also what produces the readings the rate
   * is learned from.
   * Once the rate is known the task is allocated as usual.
   *
   * `awaiting_plan`: queued allocation work. A new task leaves normal control
   * intact. An incompatible commitment suspends task requests while its replacement is queued.
   *
   * `awaiting_prices`: prices do not yet reach the deadline, so nothing can be
   * allocated. The task holds its device until the latest start that still
   * meets the deadline, then runs it on free capacity (`withAwaitingPricesPlanning`).
   */
  planning:
    | { kind: 'inactive'; completedPlan?: DeferredObjectiveHorizonPlan }
    | { kind: 'learning' }
    | { kind: 'awaiting_plan'; device: 'replanning' | 'unchanged' }
    | { kind: 'awaiting_prices'; device: 'held' | 'running' }
    | { kind: 'allocated'; plan: DeferredObjectiveHorizonPlan };
  permissions: { budgetExempt: boolean; limitLowerPriority: boolean; pauseLowerPriority: boolean };
  targetControl:
    | { kind: 'none' }
    | { kind: 'temperature'; value: number }
    | { kind: 'ev_soc' }
    | { kind: 'battery_hold'; hold: HeldChargeTarget };
};

/** A task holds no rescue permission: unset, or its obligation is met. */
export const NO_TASK_PERMISSIONS: TaskEvaluation['permissions'] = {
  budgetExempt: false, limitLowerPriority: false, pauseLowerPriority: false,
};

export const inactiveTaskEvaluation = (
  deviceId: string, deadlineAtMs: number, requestedTarget: number,
): TaskEvaluation => ({
  deviceId, deadlineAtMs, requestedTarget,
  progress: { kind: 'unobserved' }, completion: { kind: 'inactive' }, planning: { kind: 'inactive' },
  permissions: NO_TASK_PERMISSIONS,
  targetControl: { kind: 'none' },
});

/** A met task can retain its reporting plan after control is disabled. */
export function plannedTaskPlan({ planning }: TaskEvaluation): DeferredObjectiveHorizonPlan | undefined {
  if (planning.kind === 'allocated') return planning.plan;
  return planning.kind === 'inactive' ? planning.completedPlan : undefined;
}

/** The budget grant applies while a claim can spend reserved power. */
export const budgetExemptActive = ({ permissions, planning }: TaskEvaluation): boolean => (
  permissions.budgetExempt && planning.kind === 'allocated' && planning.plan.currentHourClaim === 'claimed'
  && planning.plan.runsOnAvailablePower !== true
);

/** Commitment writers call this only for an allocated evaluation. */
export const allocatedTaskPlan = (evaluation: TaskEvaluation): DeferredObjectiveHorizonPlan => {
  if (evaluation.planning.kind !== 'allocated') throw new Error('Task has no allocation to commit');
  return evaluation.planning.plan;
};
