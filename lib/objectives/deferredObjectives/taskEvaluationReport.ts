import type { DeviceAction, DeviceAllocation } from './deviceCommitment';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import type { GroupedDevicePlan } from './groupedDevicePlanning';
import type { JointGoalResult } from './jointDeviceAllocation';
import type { TaskEvaluation } from './taskEvaluation';

// What a task evaluation reports. The coordinator, the grouped evaluation and
// its projection share these shapes, so they live apart from all three.

/** The action serving now, with the grants it uses resolved from its sponsor. */
export type CurrentDeviceAction = DeviceAction & Required<Pick<DeviceAction, 'target'>> & {
  permissions: TaskEvaluation['permissions'];
  witness?: GoalIdentity;
};

export type GroupedGoalReport = {
  objective: StoredObjectiveEntry;
  diagnostic: DeferredObjectiveDiagnostic;
  projection?: JointGoalResult & { historyRunId?: string };
};

export type GroupedDeviceReport = {
  kind: 'fresh' | 'frozen' | 'waiting';
  allocation?: DeviceAllocation;
  currentAction?: CurrentDeviceAction;
  goals: readonly GroupedGoalReport[];
  reason?: Extract<GroupedDevicePlan, { kind: 'unsupported' }>['reason']
    | 'mixed_goal_kinds' | 'unavailable' | 'awaiting_plan' | 'unidentified_goal';
  replan?: true;
};

export type TaskEvaluationReport = {
  diagnostic: DeferredObjectiveDiagnostic;
  grouped?: GroupedDeviceReport;
};
