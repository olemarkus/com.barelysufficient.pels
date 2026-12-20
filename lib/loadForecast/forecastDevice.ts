import type { DeviceHourlyEnergyRead } from '../ports/deviceHourlyEnergy';
import type { TaskEnergyReservation } from '../ports/taskReservations';

export const HOUR_MS = 60 * 60 * 1000;

/** One device's forecast, counted from `countsFromMs` (a Smart task's deadline, or always). */
export type ForecastDevice = {
  id: string;
  countsFromMs: number;
  measuredKW: number;
  history: DeviceHourlyEnergyRead;
  bookings: readonly TaskEnergyReservation[];
};

/** The share after the user task ends, excluding separate booked work still due. */
export const counted = (device: ForecastDevice, startMs: number, endMs: number): number => {
  const fromMs = Math.max(startMs, device.countsFromMs);
  if (fromMs >= endMs) return 0;
  const bookedMs = device.bookings.reduce((total, booking) => (
    total + Math.max(0, Math.min(booking.endMs, endMs) - Math.max(booking.startMs, fromMs))
  ), 0);
  return Math.max(0, endMs - fromMs - bookedMs) / (endMs - startMs);
};

/** The start of the hour after the one containing `atMs`. */
export const nextHourStart = (atMs: number): number => (Math.floor(atMs / HOUR_MS) + 1) * HOUR_MS;
