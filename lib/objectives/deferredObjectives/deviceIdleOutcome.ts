import type { InProgressRecord } from './planHistoryInProgressState';
import { isUsefulTaskDraw, MAX_CONTIGUOUS_DELIVERY_TICK_MS } from './taskDeliveryState';

/**
 * The stop must still hold at the deadline. A run last observed before the
 * deadline, a device with no live reading then, or one drawing again has not
 * shown that.
 */
export const reconcileIdleAtDeadline = (
  record: InProgressRecord,
  lastObservedAtMs: number,
  drawAt: (deviceId: string, atMs: number) => number | null,
): InProgressRecord => {
  if (record.deliveryEvidence.energyIdle?.kind !== 'accepted') return record;
  const observedToDeadline = record.deadlineAtMs - lastObservedAtMs <= MAX_CONTIGUOUS_DELIVERY_TICK_MS;
  const draw = drawAt(record.deviceId, record.deadlineAtMs);
  return observedToDeadline && draw !== null && !isUsefulTaskDraw(draw)
    ? record
    : { ...record, deliveryEvidence: { ...record.deliveryEvidence, energyIdle: { kind: 'uncertain' } } };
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
