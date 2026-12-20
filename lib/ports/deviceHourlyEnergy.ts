/** One local hour of the day as a device has drawn in it. */
export type LearnedHourEnergy = {
  /** Mean energy over the observed hours, kWh: also the hour's mean draw in kW. */
  meanKWh: number;
  /** How many hours of this local hour the device was metered in. */
  observedHours: number;
};

/** A device's energy over a local day of the home (`DeviceHourlyEnergySource.dayStartAt`). */
export type LearnedDayEnergy = {
  /** Mean energy over a local day, kWh: the sum of every local hour's mean. */
  meanKWh: number;
  /** Energy over the complete hours of the local day the hour containing now starts in, kWh. */
  todayKWh: number;
};

/**
 * A device's measured energy by local hour of the day, resolved by the power
 * owner from its per-device hourly history (`lib/power/deviceHourlyEnergy.ts`).
 * - `learned_hours`: some local hours have enough history. `hourAt` answers for
 *   the hour an instant falls in, and `undefined` for a local hour that has too
 *   little history of its own.
 * - `learned_day`: every local hour has enough history, so the device also has
 *   a learned day.
 * - `insufficient_history`: no local hour has enough history yet. Genuine absence.
 * - `unavailable`: the stored history has not been read, so what the process
 *   holds is not the device's history.
 */
export type DeviceHourlyEnergyRead =
  | { kind: 'learned_hours'; hourAt(atMs: number): LearnedHourEnergy | undefined }
  | { kind: 'learned_day'; hourAt(atMs: number): LearnedHourEnergy | undefined; day: LearnedDayEnergy }
  | { kind: 'insufficient_history' }
  | { kind: 'unavailable' };

export type DeviceHourlyEnergySource = {
  /** Complete hours before the hour containing `nowMs` only. */
  read(deviceId: string, nowMs: number): DeviceHourlyEnergyRead;
  /** The start of the home's local day an instant falls in, ms: the days a learned day is counted in. */
  dayStartAt(atMs: number): number;
};
