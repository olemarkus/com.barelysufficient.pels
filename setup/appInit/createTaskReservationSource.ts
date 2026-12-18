import type { MainTaskEvaluationSource } from './taskEvaluationSource';
import type { InitializedAppContext } from '../../lib/app/appContext';
import { ObjectiveTaskReservationSource } from '../../lib/objectives/deferredObjectives/taskReservationSource';
import type { TaskReservationSource } from '../../lib/ports/taskReservations';
import { toPlanDevice } from './toPlanDevice';

/** Construct the objective owner's reservation read without entering battery projection. */
export function createTaskReservationSource(
  ctx: InitializedAppContext,
  taskEvaluationSource: MainTaskEvaluationSource,
): TaskReservationSource {
  return new ObjectiveTaskReservationSource(
    taskEvaluationSource,
    taskEvaluationSource.state.allocationRoster,
    taskEvaluationSource.readTrustedObjectiveSettings,
    () => ctx.getPlanInputSnapshot('runtime_control'),
    (device) => toPlanDevice(ctx, device),
  );
}
