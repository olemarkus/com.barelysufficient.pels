import { resolveHighestObjectiveAdmissionPowerKw } from './objectiveSteps';
import {
  buildOrdinaryLoad, narrowTaskBookings, resolveTaskPriorityHold, type CoordinatedDeferredObjective,
} from './priorityAllocation';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationInputs';
import type { TaskEvaluationReport } from './taskEvaluationReport';
import type { DeferredObjectivePriorityReservation } from './types';

type ClaimTask = Pick<CoordinatedDeferredObjective,
  'deviceId' | 'device' | 'objective' | 'reservationEligible' | 'commitment'>;

/**
 * What a device's evaluation holds against the tasks below it, whichever
 * evaluation produced it. Each goal answers whether it holds bookings and
 * governs. The device holds its bookings while one goal does, narrowed to
 * their draw. A user goal holds the device outside those bookings while it
 * governs, unless it leaves the device to draw at its everyday settings there
 * (`DrawsBetweenBookings`). Its device contributes nothing more once its
 * reservations are withdrawn. Either accounts for the device's load. A goal still waiting for
 * its plan accounts for nothing unless it is itself withdrawn, so its device
 * keeps its own reserve for the tasks below (`HigherRankedLoad`). With no user goal holding
 * the device, a goal that governs with bookings keeps the device's ordinary
 * load around them, user goal and preparation alike. A user goal's last booking
 * takes the device past its everyday target, so that load ends there.
 */
export function resolveDeviceClaims(
  report: TaskEvaluationReport, task: ClaimTask,
  readers: Pick<TaskEvaluationReaders, 'isReservationSuppressed'>,
  { nowMs, drawsBetweenBookings }: Pick<TaskEvaluationSnapshot, 'nowMs' | 'drawsBetweenBookings'>,
  reservationEndMs: number, serveLiveRelease: boolean,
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
  const userGoverns = goals.some(({ objective }, index) => !objective.preparation && holds[index]!.governs);
  const userHolds = !awaitsPlan && goals.some(({ objective, diagnostic: { evaluation } }, index) => (
    !objective.preparation && (holds[index]!.suppressed
      || (holds[index]!.governs && (report.replan === true || !drawsBetweenBookings(evaluation))))
  ));
  const runsOrdinarily = !userHolds && holds.some(({ governs }) => governs);
  const ordinaryPowerKw = runsOrdinarily && bookings.length > 0 && device?.control.commandAuthority
    ? resolveHighestObjectiveAdmissionPowerKw(device) : null;
  const ordinaryEndMs = goals.some(({ objective }, index) => objective.preparation && holds[index]!.governs)
    ? reservationEndMs
    : Math.max(...bookings.flatMap(({ energySegments }) => energySegments.map(({ endMs }) => endMs)));
  const ordinary = ordinaryPowerKw === null ? [] : buildOrdinaryLoad(
    diagnostic.evaluation, bookings, ordinaryPowerKw, nowMs, ordinaryEndMs,
    // A user goal holds the device in a booking it gives up; a preparation leaves the mode in charge.
    serveLiveRelease && !userGoverns,
  );
  return {
    reservations: [...bookings, ...ordinary],
    loadAccountedFor: ordinaryPowerKw !== null || userHolds,
  };
}
