import type { DeviceHourlyEnergyRead } from '../ports/deviceHourlyEnergy';

export const HOUR_MS = 60 * 60 * 1000;

/** One device's forecast, counted from `countsFromMs` (a Smart task's deadline, or always). */
export type ForecastDevice = {
  id: string;
  countsFromMs: number;
  measuredKW: number;
  history: DeviceHourlyEnergyRead;
};

/** The share of `[startMs, endMs)` from the device's `countsFromMs` on. */
export const counted = (device: ForecastDevice, startMs: number, endMs: number): number => (
  Math.min(1, Math.max(0, endMs - Math.max(startMs, device.countsFromMs)) / (endMs - startMs))
);

/** The start of the hour after the one containing `atMs`. */
export const nextHourStart = (atMs: number): number => (Math.floor(atMs / HOUR_MS) + 1) * HOUR_MS;
