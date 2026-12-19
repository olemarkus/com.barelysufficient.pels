import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';

/**
 * The expected draw of the Main home's ordinary managed loads: managed devices
 * that are neither storage nor generation and have no active Smart task. A
 * Smart task device is forecast by its own bookings (`TaskReservationSource`),
 * and unmetered draw stays in the battery's learned background, so neither is
 * part of this forecast. Owned by `lib/loadForecast/`; see
 * `notes/managed-load-forecast.md`.
 */
export type ManagedLoadForecast = {
  /** Expected energy over `[startMs, endMs)`, kWh. */
  energyKWh(startMs: number, endMs: number): number;
  /** Draw that occupies import room over `[startMs, endMs)`, kW. */
  drawKW(startMs: number, endMs: number): number;
};

export type ManagedLoadForecastSource = {
  /**
   * `devices` are the caller's resolved Main-home members; `taskDeviceIds` are
   * the devices whose draw the caller already forecasts from Smart task bookings.
   * Spans before the next hour boundary after `nowMs` are in the hour containing now.
   */
  read(nowMs: number, devices: readonly DeviceSurfaces[], taskDeviceIds: ReadonlySet<string>): ManagedLoadForecast;
};
