import { taskSourceDefaults } from './taskEvaluationDefaults';
import type { PlanInputDevice } from '../../packages/planner-types/src/planInputDevice';
import type { TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import {
  createEverydayControl, resolveTaskAdmission, type DeferredAdmissionDecision,
} from '../../lib/objectives/deferredObjectives/admission';

export const everydayWithoutMode = createEverydayControl('metered', taskSourceDefaults.taskAddsModeDemand);

export const applyDeferredObjectiveAdmission = (
  evaluations: readonly TaskEvaluation[],
  devices: readonly PlanInputDevice[],
): Map<string, DeferredAdmissionDecision> => {
  const deviceById = new Map(devices.map((device) => [device.id, device]));
  const decisions = new Map<string, DeferredAdmissionDecision>();
  for (const evaluation of evaluations) {
    const device = deviceById.get(evaluation.deviceId);
    const decision = resolveTaskAdmission(evaluation, device, everydayWithoutMode);
    if (decision) decisions.set(evaluation.deviceId, decision);
  }
  return decisions;
};
