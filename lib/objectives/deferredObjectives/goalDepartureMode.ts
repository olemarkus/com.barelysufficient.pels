import type {
  DeferredObjectiveSettingsEntry, EvDepartureMode,
} from '../../../packages/contracts/src/deferredObjectiveSettings';

/**
 * The departure mode a goal asks for, or absent when it asks for none. Only a
 * battery goal stores one; planning, rescue and serving ask this answer rather
 * than the goal's kind.
 */
export const resolveGoalDepartureMode = (
  objective: DeferredObjectiveSettingsEntry,
): EvDepartureMode | undefined => (objective.kind === 'ev_soc' ? objective.departureMode : undefined);
