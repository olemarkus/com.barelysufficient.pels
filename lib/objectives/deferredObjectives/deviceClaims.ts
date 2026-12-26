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
 * their draw. A preparation that governs with bookings, while no user goal
 * governs, keeps the device's ordinary mode load around them. A user goal
 * that governs, or whose reservations are withdrawn, accounts for the
 * device's load.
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
  const governing = goals.filter((_goal, index) => holds[index]!.governs);
  // A user goal that governs holds the device itself, so only a preparation governing alone keeps the mode load.
  const preparing = governing.length > 0 && governing.every(({ objective }) => objective.preparation);
  const ordinaryPowerKw = preparing && bookings.length > 0 && device?.control.commandAuthority
    ? resolveHighestObjectiveAdmissionPowerKw(device) : null;
  const ordinary = ordinaryPowerKw === null ? [] : buildPreparationOrdinaryLoad(
    diagnostic.evaluation, bookings, ordinaryPowerKw, nowMs, reservationEndMs, serveLiveRelease,
  );
  return {
    reservations: [...bookings, ...ordinary],
    loadAccountedFor: ordinaryPowerKw !== null || goals.some(({ objective }, index) => (
      !objective.preparation && (holds[index]!.suppressed || holds[index]!.governs)
    )),
  };
}
