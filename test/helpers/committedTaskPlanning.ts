import {
  captureTaskInputs, observeTaskEvaluationSnapshot,
} from '../../lib/objectives/deferredObjectives/taskEvaluationSnapshot';
import type { DeferredDecorationInput } from '../../packages/planner-types/src/deferredDecoration';
import type { DeferredObjectiveRoster } from '../../packages/contracts/src/deferredObjectiveSettings';
import { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import {
  buildDeferredObjectiveTaskResults, type TaskEvaluationSource,
} from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import { TaskPlanningTurns } from '../../lib/objectives/deferredObjectives/taskPlanningTurns';

/**
 * Admission fixtures establish their committed-schedule precondition through the
 * real lifecycle evaluator and recorder. Each preparation advances enough queue
 * turns for the supplied roster and preparation goals, using one fixed observation. Production still
 * runs one turn per lifecycle tick; the following decoration only serves it.
 */
export const createCommittedTaskPlanning = (original: TaskEvaluationSource) => {
  const recorder = new DeferredObjectiveActivePlanRecorder({
    load: () => original.getDeferredObjectiveActivePlans(), save: () => undefined,
  });
  const turns = new TaskPlanningTurns();
  const source: TaskEvaluationSource = {
    ...original, getDeferredObjectiveActivePlans: () => recorder.getPlanningSnapshot(),
  };
  return {
    source,
    settle(
      input: Pick<DeferredDecorationInput, 'devices' | 'dailyBudgetSnapshot' | 'nowTs'>, settings: DeferredObjectiveRoster,
    ): void {
      const lane = { kind: 'scheduled' as const, turns, needChecks: source.state.currentPeriodNeedChecks };
      const deviceIds = new Set([
        ...Object.keys(settings.objectivesByDeviceId), ...(source.readPreparationGoals(input.nowTs)?.keys() ?? []),
      ]);
      for (let turn = 0; turn < deviceIds.size; turn += 1) {
        const captured = captureTaskInputs(source, input.nowTs, input.devices, settings, input.dailyBudgetSnapshot);
        const snapshot = observeTaskEvaluationSnapshot(source, captured);
        const reports = buildDeferredObjectiveTaskResults(snapshot, source, lane);
        recorder.observe(reports.map(({ diagnostic }) => diagnostic), input.nowTs);
      }
    },
  };
};
