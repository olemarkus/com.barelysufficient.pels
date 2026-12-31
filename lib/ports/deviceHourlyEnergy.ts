/** One local hour of the day as a device has drawn in it. */
export type LearnedHourEnergy = {
  /** Mean energy over the observed hours, kWh: also the hour's mean draw in kW. */
  meanKWh: number;
  /** How many hours of this local hour the device was metered in. */
  observedHours: number;
};

/** A device's energy over a local day of the home (`DeviceHourlyEnergySource.dayStartAt`). */
export type LearnedDayEnergy = {
  /** Expected energy over the local day that starts at `dayStartMs`, kWh: the sum of its hours' means. */
  expectedKWh(dayStartMs: number): number;
  /** Energy over the complete hours of the local day the hour containing now starts in, kWh. */
  todayKWh: number;
};

/** A complete local day the device was metered in every hour of. */
export type MeteredDayEnergy = { dateKey: string; kWh: number };

/** What a device used in one hour of a local day. */
export type MeteredHourEnergy = { dateKey: string; kWh: number };

export type LearnedHours = {
  hourAt(atMs: number): LearnedHourEnergy | undefined;
  /** The most the device used in that local hour on one of the days behind the mean, kWh; learned with it. */
  highestKWhAt(atMs: number): number | undefined;
  /** What it was measured to use in that local hour on each of those days; none for an hour not learned. */
  measuredHoursAt(atMs: number): readonly MeteredHourEnergy[];
  /** The complete local days behind the means, in time order. */
  meteredDays: readonly MeteredDayEnergy[];
};

/**
 * A device's measured energy by local hour of the day, resolved by the power
 * owner from its per-device hourly history (`lib/power/deviceHourlyEnergy.ts`).
 * Forecasts read it adjusted for outdoor temperature
 * (`lib/loadForecast/temperatureAdjustedEnergy.ts`).
 * - `learned_hours`: some local hours have enough history. `hourAt` and
 *   `highestKWhAt` answer for the hour an instant falls in, and `undefined` for a
 *   local hour that has too little history of its own.
 * - `learned_day`: every local hour has enough history, so the device also has
 *   a learned day.
 * - `insufficient_history`: no local hour has enough history yet. Genuine absence.
 * - `unavailable`: the stored history has not been read, so what the process
 *   holds is not the device's history.
 */
export type DeviceHourlyEnergyRead =
  | LearnedHours & { kind: 'learned_hours' }
  | LearnedHours & { kind: 'learned_day'; day: LearnedDayEnergy }
  | { kind: 'insufficient_history' }
  | { kind: 'unavailable' };

export type DeviceHourlyEnergySource = {
  /** Complete hours before the hour containing `nowMs` only. */
  read(deviceId: string, nowMs: number): DeviceHourlyEnergyRead;
  /** The start of the home's local day an instant falls in, ms: the days a learned day is counted in. */
  dayStartAt(atMs: number): number;
  /** That local day's `YYYY-MM-DD` key. */
  dateKeyAt(atMs: number): string;
};
