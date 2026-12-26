import { resolveHighestObjectiveAdmissionPowerKw } from './objectiveSteps';
import {
  buildPreparationOrdinaryLoad, narrowTaskBookings, resolveTaskPriorityHold, type CoordinatedDeferredObjective,
} from './priorityAllocation';
import type { TaskEvaluationReaders } from './taskEvaluationInputs';
import type { TaskEvaluationReport } from './taskEvaluationReport';
import type { DeferredObjectivePriorityReservation } from './types';

type ClaimTask = Pick<CoordinatedDeferredObjective,
  'deviceId' | 'device' | 'objective' | 'reservationEligible' | 'commitment'>;

/**
 * What a device's evaluation holds against the tasks below it, whichever
 * evaluation produced it. Each goal answers whether it holds bookings and
 * governs. The device holds its bookings while one goal does, narrowed to
 * their draw. A user goal holds the device outside those bookings while it
 * governs, and its device contributes nothing more once its reservations are
 * withdrawn; either accounts for the device's load. A goal still waiting for
 * its plan accounts for nothing unless it is itself withdrawn, so its device
 * stays at its maximum step for the tasks below. With no user goal holding
 * the device, a preparation that governs with bookings keeps the device's
 * ordinary mode load around them.
 */
export function resolveDeviceClaims(
  report: TaskEvaluationReport, task: ClaimTask,
  readers: Pick<TaskEvaluationReaders, 'isReservationSuppressed'>,
  nowMs: number, reservationEndMs: number, serveLiveRelease: boolean,
): { reservations: DeferredObjectivePriorityReservation[]; loadAccountedFor: boolean } {
  const { goals, diagnostic } = report;
  const { device } = task;
  const holds = goals.map(({ objective, diagnostic: { evaluation } }) => (
    resolveTaskPriorityHold({ ...task, objective }, evaluation, readers, nowMs)
  ));
  const bookings = report.bookings && holds.some(({ holdsBookings }) => holdsBookings)
    ? narrowTaskBookings(
      report.bookings, diagnostic.evaluation, task, nowMs, diagnostic.learnedHeatingDeliveryKw ?? null,
    ) : [];
  const awaitsPlan = goals.some(({ diagnostic: { evaluation } }, index) => (
    evaluation.planning.kind === 'awaiting_plan' && !holds[index]!.suppressed
  ));
  const userHolds = !awaitsPlan && goals.some(({ objective }, index) => (
    !objective.preparation && (holds[index]!.governs || holds[index]!.suppressed)
  ));
  const preparing = !userHolds && holds.some(({ governs }) => governs);
  const ordinaryPowerKw = preparing && bookings.length > 0 && device?.control.commandAuthority
    ? resolveHighestObjectiveAdmissionPowerKw(device) : null;
  const ordinary = ordinaryPowerKw === null ? [] : buildPreparationOrdinaryLoad(
    diagnostic.evaluation, bookings, ordinaryPowerKw, nowMs, reservationEndMs, serveLiveRelease,
  );
  return {
    reservations: [...bookings, ...ordinary],
    loadAccountedFor: ordinaryPowerKw !== null || userHolds,
  };
}
