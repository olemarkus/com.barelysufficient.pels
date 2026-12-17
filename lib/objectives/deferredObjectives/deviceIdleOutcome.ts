import type { TaskDeliveryEvidence } from '../../../packages/contracts/src/taskDelivery';
import type { InProgressRecord } from './planHistoryInProgressState';
import { isUsefulTaskDraw, MAX_CONTIGUOUS_DELIVERY_TICK_MS } from './taskDeliveryState';

/** Terminal idle requires a confirmed stop. Resumption under review is live evidence only. */
export const hasConfirmedDeadlineIdle = (evidence: TaskDeliveryEvidence): boolean => (
  evidence.energyIdle?.kind === 'accepted'
);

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
  if (!hasConfirmedDeadlineIdle(record.deliveryEvidence)) return record;
  const observedToDeadline = record.deadlineAtMs - lastObservedAtMs <= MAX_CONTIGUOUS_DELIVERY_TICK_MS;
  const draw = drawAt(record.deviceId, record.deadlineAtMs);
  return observedToDeadline && draw !== null && !isUsefulTaskDraw(draw)
    ? record
    : { ...record, deliveryEvidence: { ...record.deliveryEvidence, energyIdle: { kind: 'uncertain' } } };
};
