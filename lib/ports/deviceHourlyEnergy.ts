/** One local hour of the day as a device has drawn in it. */
export type LearnedHourEnergy = {
  /** Mean energy over the observed hours, kWh: also the hour's mean draw in kW. */
  meanKWh: number;
  /** How many hours of this local hour the device was metered in. */
  observedHours: number;
};

/** A device's energy over a local day of the home. */
export type LearnedDayEnergy = {
  /** Mean energy over a local day, kWh: the sum of every local hour's mean. */
  meanKWh: number;
  /** The start of the local day containing now, ms. */
  todayStartMs: number;
  /** Energy over the complete hours of that day, kWh. */
  todayKWh: number;
  /** The start of the local day an instant falls in, ms. */
  dayStartAt(atMs: number): number;
};

/**
 * A device's measured energy by local hour of the day, resolved by the power
 * owner from its per-device hourly history (`lib/power/deviceHourlyEnergy.ts`).
 * - `learned`: at least one local hour has enough history. `hourAt` answers for
 *   the hour an instant falls in, and `undefined` for a local hour that has too
 *   little history of its own. `day` is set once every local hour has enough.
 * - `insufficient_history`: no local hour has enough history yet. Genuine absence.
 * - `unavailable`: the stored history has not been read, so what the process
 *   holds is not the device's history.
 */
export type DeviceHourlyEnergyRead =
  | { kind: 'learned'; hourAt(atMs: number): LearnedHourEnergy | undefined; day: LearnedDayEnergy | undefined }
  | { kind: 'insufficient_history' }
  | { kind: 'unavailable' };

export type DeviceHourlyEnergySource = {
  /** Complete hours before the hour containing `nowMs` only. */
  read(deviceId: string, nowMs: number): DeviceHourlyEnergyRead;
};
