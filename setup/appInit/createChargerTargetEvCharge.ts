import { ChargerTargetEvCharge } from '../../lib/objectives/deferredObjectives/chargerTargetEvCharge';
import type { TaskEvaluationSource } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';

/** Construct the objective owner's answer for a surplus charger's car, from the Smart task readers. */
export function createChargerTargetEvCharge(
  taskEvaluationSource: Pick<
    TaskEvaluationSource, 'getPowerTracker' | 'getThermalDirection' | 'evSmartTaskSettings' | 'getChargingPhaseControl'
  >,
): ChargerTargetEvCharge {
  return new ChargerTargetEvCharge(taskEvaluationSource);
}
