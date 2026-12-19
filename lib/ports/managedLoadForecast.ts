import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { CarChargeRange } from './evChargeEnergy';

/**
 * The managed demand the battery plan sees from the Main home's managed loads
 * that are neither storage nor generation. Owned by `lib/loadForecast/`; see
 * `notes/managed-load-forecast.md`.
 *
 * Fixed demand has one source per device-hour: a Smart task's bookings until
 * the task's deadline, the measured draw in the hour containing now, and the
 * device's hourly history after that. A device that runs only on solar surplus
 * is not fixed demand outside those hours: it is a `SurplusTaker`, and the
 * battery horizon shares each hour's solar among the takers. Unmetered draw
 * stays in the battery's learned background, so it is in neither.
 */
export type ManagedLoadForecast = {
  /** Expected energy of the fixed demand over `[startMs, endMs)`, kWh, Smart task bookings included. */
  energyKWh(startMs: number, endMs: number): number;
  /**
   * Draw of the fixed demand that occupies import room over `[startMs, endMs)`,
   * kW. Smart task bookings are not in it: the room a booking occupies is its
   * admission reservation (`TaskReservationsRead.admission`).
   */
  drawKW(startMs: number, endMs: number): number;
  /** The devices that run only on solar surplus. */
  surplusTakers: readonly SurplusTaker[];
};

/**
 * A device that runs only on solar surplus. From `takesFromMs` on it takes the
 * lesser of `maxDrawKW` and the surplus left at its turn, until the budget the
 * instant falls in is spent. Before `takesFromMs` its draw is fixed demand.
 */
export type SurplusTaker = {
  deviceId: string;
  /** The draw it takes while the surplus covers it, kW. */
  maxDrawKW: number;
  /** The later of its Smart task's deadline and the end of the hour containing now. */
  takesFromMs: number;
  /**
   * The energy budget an instant from `takesFromMs` on falls in. Budgets are
   * spent in time order, each once; the next one starts when `startsAtMs` changes.
   */
  budgetAt(atMs: number): SurplusEnergyBudget;
};

/** Energy a surplus taker takes before it stops, kWh; `Infinity` when nothing bounds it but the surplus. */
export type SurplusEnergyBudget = { startsAtMs: number; energyKWh: number };

export type ManagedLoadForecastRead =
  /** A Smart task has not settled its bookings yet (`TaskReservationsRead`). */
  | { kind: 'waiting' }
  | { kind: 'ready'; forecast: ManagedLoadForecast };

export type ManagedLoadForecastSource = {
  /**
   * `devices` are the caller's resolved Main-home members. Spans before the next
   * hour boundary after `nowMs` are in the hour containing now.
   */
  read(nowMs: number, devices: readonly DeviceSurfaces[]): ManagedLoadForecastRead;
};

/** A device that runs only on solar surplus, as its planner input resolves it. */
export type SurplusOnlyLoad = {
  /** The draw it takes while the surplus covers it, kW. */
  drawKW: number;
  /** What ends its run before the panels do. */
  fill: SurplusOnlyFill;
};

export type SurplusOnlyFill =
  /** A car whose charge level and stop level are known: it charges from one to the other. */
  | { kind: 'car_charge'; charge: CarChargeRange }
  /** Every other device: its own history says how much it takes in a day. */
  | { kind: 'daily_history' };

/**
 * Those of `deviceIds` that run only on solar surplus. Owned by
 * `lib/planInput/surplusOnlyLoads.ts`.
 */
export type SurplusOnlyLoadSource = {
  read(deviceIds: ReadonlySet<string>): ReadonlyMap<string, SurplusOnlyLoad>;
};
