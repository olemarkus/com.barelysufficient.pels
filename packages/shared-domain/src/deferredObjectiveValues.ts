import type { DeferredObjectiveGoal } from '../../contracts/src/deferredObjectiveSettings';
/**
 * A configured task's target in the task's own unit (°C, % or kWh) — the one
 * place a settings entry's kind picks its target column. Every consumer that
 * needs "the target" as a number, not as a labelled field, reads it here:
 * signatures, previews, history seeds and the settings UI alike.
 */
export const resolveObjectiveTargetValue = (goal: DeferredObjectiveGoal): number => {
  switch (goal.kind) {
    case 'ev_soc': return goal.targetPercent;
    case 'temperature': return goal.targetTemperatureC;
    case 'energy': return goal.targetEnergyKWh;
    default: {
      const exhaustive: never = goal;
      return exhaustive;
    }
  }
};
