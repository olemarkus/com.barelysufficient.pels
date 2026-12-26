import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import type { RecordedDevicePlan } from '../../lib/objectives/deferredObjectives/deviceCommitment';
import { buildTaskBookings, narrowTaskBookings } from '../../lib/objectives/deferredObjectives/priorityAllocation';
import type { TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';

/** Reservation unit fixtures start after the coordinator has accepted a revision. */
export function reservationTask(
  deviceId: string, objective: DeferredObjectiveSettingsEntry, device: ObjectiveDeviceInput | undefined,
  plan?: RecordedDevicePlan,
) {
  if (!plan?.latest) return { deviceId, objective, device, commitment: { kind: 'absent' as const } };
  const { latest, authority } = plan;
  if (!authority) throw new Error('An accepted reservation fixture needs the plan authority');
  return { deviceId, objective, device, commitment: { kind: 'accepted' as const, latest, authority } };
}

/** A single goal's bookings, narrowed as the tasks below it receive them. */
export const narrowedTaskBookings = (
  evaluation: TaskEvaluation, task: Parameters<typeof buildTaskBookings>[1], nowMs: number,
  learnedHeatingDeliveryKw: number | null,
) => narrowTaskBookings(buildTaskBookings(evaluation, task), evaluation, task, nowMs, learnedHeatingDeliveryKw);
