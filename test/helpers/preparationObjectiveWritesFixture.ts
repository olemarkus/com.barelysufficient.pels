import type { PreparationObjectiveWrites } from '../../lib/objectives/deferredObjectives/objectiveWrite';

/** The fixture has no mode preparation that could displace a user task. */
export const noPreparationObjectiveWrites: PreparationObjectiveWrites = {
  preparePreparationTakeover: () => undefined,
  clearPreparationDisplacedUser: () => 'none',
};
