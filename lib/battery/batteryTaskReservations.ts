import type { TaskAdmissionReservation } from '../ports/taskReservations';

export function reservationPowerKW(
  reservations: readonly TaskAdmissionReservation[],
  startMs: number,
  endMs: number,
): number {
  return reservations.reduce((total, reservation) => (
    reservation.startMs < endMs && reservation.endMs > startMs ? total + reservation.admissionPowerKw : total
  ), 0);
}
