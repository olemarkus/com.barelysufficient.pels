import type { InProgressRecord } from './planHistoryInProgressState';
import { isUsefulTaskDraw, MAX_CONTIGUOUS_DELIVERY_TICK_MS } from './taskDeliveryState';

/**
 * Terminal idle requires a stop that holds: the device stopped short of the
 * target by its own report, or the energy delivery overlay confirmed a stop.
 * Resumption under review is live evidence only.
 */
export const hasConfirmedDeadlineIdle = (
  record: Pick<InProgressRecord, 'deliveryEvidence' | 'deviceStopped'>,
): boolean => record.deviceStopped || record.deliveryEvidence.energyIdle?.kind === 'accepted';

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
  if (!hasConfirmedDeadlineIdle(record)) return record;
  const observedToDeadline = record.deadlineAtMs - lastObservedAtMs <= MAX_CONTIGUOUS_DELIVERY_TICK_MS;
  const draw = drawAt(record.deviceId, record.deadlineAtMs);
  if (observedToDeadline && draw !== null && !isUsefulTaskDraw(draw)) return record;
  const { deliveryEvidence } = record;
  return {
    ...record,
    deviceStopped: false,
    deliveryEvidence: deliveryEvidence.energyIdle?.kind === 'accepted'
      ? { ...deliveryEvidence, energyIdle: { kind: 'uncertain' } } : deliveryEvidence,
  };
};
