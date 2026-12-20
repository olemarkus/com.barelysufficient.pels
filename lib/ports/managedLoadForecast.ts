import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { EvChargeToStop } from './evChargeEnergy';
import type { TaskAdmissionReservation } from './taskReservations';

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
  /** Instants a span is cut at: each Smart task booking's start and end, and each task's deadline. */
  cutsAtMs: readonly number[];
  /** The fixed demand over `[startMs, endMs)`, in its parts. */
  span(startMs: number, endMs: number): ManagedSpanLoad;
  /**
   * The devices that run only on solar surplus. Each read returns new takers,
   * and each keeps what it has taken: ask them span by span, in time order,
   * each span once.
   */
  surplusTakers: readonly SurplusTaker[];
};

export type ManagedSpanLoad = {
  /** Draw of the devices on their measured draw or their history, kW: it occupies import room. */
  drawKW: number;
  /** Energy of the Smart task bookings, kWh. The room a booking occupies is its admission reservation. */
  bookedKWh: number;
};

/**
 * A device that runs only on solar surplus. Before the later of its Smart
 * task's deadline and the end of the hour containing now its draw is fixed
 * demand; from then on it takes the lesser of its draw and the surplus left at
 * its turn, until its energy budget is spent (`notes/managed-load-forecast.md`).
 */
export type SurplusTaker = {
  deviceId: string;
  /** What it takes of `surplusKW` over `[startMs, endMs)`, kW over the whole span; spent from its budget. */
  take(startMs: number, endMs: number, surplusKW: number): number;
};

export type ManagedLoadForecastRead =
  /** A Smart task has not settled its bookings yet (`TaskReservationsRead`). */
  | { kind: 'waiting' }
  | {
    kind: 'ready';
    forecast: ManagedLoadForecast;
    /** The import room each Smart task booking holds, from the same task read as the bookings. */
    admission: readonly TaskAdmissionReservation[];
  };

export type ManagedLoadForecastSource = {
  /**
   * `devices` are the caller's resolved Main-home members. Reads the Smart
   * task reservations once. Spans before the next hour boundary after `nowMs`
   * are in the hour containing now.
   */
  read(nowMs: number, devices: readonly DeviceSurfaces[]): ManagedLoadForecastRead;
};

/** A device that runs only on solar surplus, as its planner input resolves it. */
export type SurplusOnlyLoad =
  /** Its own history says how much it takes in a day. */
  | { kind: 'daily_history'; drawKW: number }
  /** A charger with a car plugged in: the car stops when charged, else its daily history applies. */
  | { kind: 'car'; drawKW: number; charge: EvChargeToStop };

/**
 * Those of `deviceIds` that run only on solar surplus, with the draw they take
 * while the surplus covers it, kW. Owned by `lib/planInput/surplusOnlyLoads.ts`.
 */
export type SurplusOnlyLoadSource = {
  read(deviceIds: ReadonlySet<string>): ReadonlyMap<string, SurplusOnlyLoad>;
};
