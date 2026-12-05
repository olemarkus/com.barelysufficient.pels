import type { InProgressRecord } from './planHistoryInProgressState';
import { isUsefulTaskDraw } from './taskDeliveryState';

/** A device drawing again at the deadline has not shown it stopped for good. */
export const reconcileIdleAtDeadline = (
  record: InProgressRecord,
  drawAt: (deviceId: string, atMs: number) => number | null,
): InProgressRecord => {
  if (record.deliveryEvidence.energyIdle?.kind !== 'accepted') return record;
  const draw = drawAt(record.deviceId, record.deadlineAtMs);
  return draw !== null && isUsefulTaskDraw(draw)
    ? { ...record, deliveryEvidence: { ...record.deliveryEvidence, energyIdle: { kind: 'uncertain' } } }
    : record;
};

/**
 * An energy task whose device stopped taking power while permitted, and still
 * had not resumed at the deadline, ends as device idle: a thermostat cut-out
 * means the tank is full (owner ruling). What held the run back earlier, or
 * how much energy it still lacked, does not change that.
 */
export const isDeviceIdleOutcome = (record: InProgressRecord): boolean => (
  record.objectiveKind === 'energy'
    && record.finalProgressValue !== null
    && record.finalProgressValue < record.targetValue
    && record.deliveryEvidence.energyIdle?.kind === 'accepted'
);
