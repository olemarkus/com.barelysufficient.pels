import type { TaskEnergyReservation } from '../ports/taskReservations';

/** Booked energy over `[startMs, endMs)`, kWh: each booking spread evenly over its coverage. */
export function reservationEnergy(
  reservations: readonly TaskEnergyReservation[],
  startMs: number,
  endMs: number,
): number {
  return reservations.reduce((energy, segment) => {
    const overlapMs = Math.max(0, Math.min(segment.endMs, endMs) - Math.max(segment.startMs, startMs));
    return energy + overlapMs * segment.plannedKWh / (segment.endMs - segment.startMs);
  }, 0);
}
