import type { DeviceAction, DeviceAllocation } from './deviceCommitment';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import type { GroupedDevicePlan } from './groupedDevicePlanning';
import type { JointGoalResult } from './jointDeviceAllocation';
import type { TaskEvaluation } from './taskEvaluation';
import type { DeferredObjectivePriorityReservation } from './types';

// What a task evaluation reports. The coordinator, the device goal planner and
// its projection share these shapes, so they live apart from all three.

/** The action serving now, with the grants it uses resolved from its sponsor. */
export type CurrentDeviceAction = DeviceAction & Required<Pick<DeviceAction, 'target'>> & {
  permissions: TaskEvaluation['permissions'];
  witness?: GoalIdentity;
};

/** One goal's view of its device's evaluation. */
export type GoalReport = {
  objective: StoredObjectiveEntry;
  diagnostic: DeferredObjectiveDiagnostic;
  projection?: JointGoalResult & { historyRunId?: string };
};

/**
 * How a device whose goals were planned together was served. Admission reads
 * its current action and goal views until every device's admission does.
 */
export type JointPlanReport = {
  kind: 'fresh' | 'frozen' | 'waiting';
  reason?: Extract<GroupedDevicePlan, { kind: 'unsupported' }>['reason']
    | 'mixed_goal_kinds' | 'unavailable' | 'awaiting_plan' | 'unidentified_goal';
};

/** What one device's evaluation reports, whichever evaluation produced it. */
export type TaskEvaluationReport = {
  /** The device's own diagnostic: its plan goal's, carrying any allocation to record. */
  diagnostic: DeferredObjectiveDiagnostic;
  /** Every goal on the device in identity order, one for a device with a single goal. */
  goals: readonly GoalReport[];
  /** The actions a jointly planned device holds this cycle: a fresh allocation, or the accepted one it serves. */
  allocation?: DeviceAllocation;
  /**
   * The device's bookings at their booked coverage, before narrowing, each
   * exempt from the budget as its evaluation resolves it. Absent while it holds none.
   */
  bookings?: readonly DeferredObjectivePriorityReservation[];
  /** The action serving now, where the evaluation resolved one. */
  currentAction?: CurrentDeviceAction;
  joint?: JointPlanReport;
  /** Some accepted action is no longer served, so the device needs a new turn. */
  replan?: true;
};

type PassDiagnostic = (
  diagnostic: DeferredObjectiveDiagnostic, objective: StoredObjectiveEntry,
) => DeferredObjectiveDiagnostic;

/**
 * Run one pass over the device's diagnostic, with its plan goal, and over every
 * goal's view, once for each distinct diagnostic: a single goal's view is the
 * device's own diagnostic.
 */
export function mapGoalDiagnostics(
  report: TaskEvaluationReport, planGoal: StoredObjectiveEntry, pass: PassDiagnostic,
): TaskEvaluationReport {
  const passed = new Map<DeferredObjectiveDiagnostic, DeferredObjectiveDiagnostic>();
  const run = (diagnostic: DeferredObjectiveDiagnostic, objective: StoredObjectiveEntry) => {
    const known = passed.get(diagnostic);
    if (known) return known;
    const result = pass(diagnostic, objective);
    passed.set(diagnostic, result);
    return result;
  };
  const diagnostic = run(report.diagnostic, planGoal);
  return {
    ...report, diagnostic,
    goals: report.goals.map((goal) => ({ ...goal, diagnostic: run(goal.diagnostic, goal.objective) })),
  };
}

/** Change the device's own diagnostic, and the goal view that is the same diagnostic. */
export function mapDeviceDiagnostic(
  report: TaskEvaluationReport, change: (diagnostic: DeferredObjectiveDiagnostic) => DeferredObjectiveDiagnostic,
): TaskEvaluationReport {
  const diagnostic = change(report.diagnostic);
  return {
    ...report, diagnostic,
    goals: report.goals.map((goal) => goal.diagnostic === report.diagnostic ? { ...goal, diagnostic } : goal),
  };
}
