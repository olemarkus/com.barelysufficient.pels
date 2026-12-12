import type { DeferredObjectiveSettingsKind } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { InProgressRecord } from './planHistoryInProgressState';

/**
 * How far short of its target a finished run may end and still count as met
 * (owner ruling 2026-12-12): one unit of the task's own reading. A car that
 * reports whole percent and stops at 79 % of 80 %, or a tank that took 6.96 of
 * 7 kWh, did what the owner asked.
 *
 * This judges a finished run only. While the run is open the task still works
 * to its exact target, so a car at 79 % keeps charging.
 */
export const MET_TOLERANCE: Record<DeferredObjectiveSettingsKind, number> = {
  ev_soc: 1,
  energy: 0.1,
  temperature: 0.5,
};

// Readings arrive as floats; 7 - 6.9 is not exactly 0.1.
const FLOAT_SLACK = 1e-9;

/** The run ended within {@link MET_TOLERANCE} of its target, on the side short of it. */
export const endedNearTarget = (
  record: Pick<InProgressRecord, 'objectiveKind' | 'targetValue' | 'finalProgressValue' | 'finalProgressDirection'>,
): boolean => {
  if (record.finalProgressValue === null) return false;
  const tolerance = MET_TOLERANCE[record.objectiveKind] + FLOAT_SLACK;
  if (record.finalProgressDirection === 'increasing') {
    return record.targetValue - record.finalProgressValue <= tolerance;
  }
  if (record.finalProgressDirection === 'decreasing') {
    return record.finalProgressValue - record.targetValue <= tolerance;
  }
  return false;
};
