import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';

/**
 * The expected draw of the Main home's ordinary managed loads: managed devices
 * that are neither storage nor generation, outside the hours a Smart task
 * governs them. Before its task's deadline a device is forecast by its own
 * bookings (`TaskReservationSource`), and unmetered draw stays in the battery's
 * learned background, so neither is part of this forecast. Owned by
 * `lib/loadForecast/`; see `notes/managed-load-forecast.md`.
 *
 * `solarLessBackgroundKW` is the span's hourly solar forecast less the battery
 * background forecast, kW. A device that runs only on solar surplus takes its
 * draw from what is left of it after the other managed loads.
 */
export type ManagedLoadForecast = {
  /** Expected energy over `[startMs, endMs)`, kWh. */
  energyKWh(startMs: number, endMs: number, solarLessBackgroundKW: number): number;
  /** Draw that occupies import room over `[startMs, endMs)`, kW. */
  drawKW(startMs: number, endMs: number, solarLessBackgroundKW: number): number;
};

export type ManagedLoadForecastSource = {
  /**
   * `devices` are the caller's resolved Main-home members.
   * `taskDeadlineMsByDeviceId` holds, per device, the instant until which the
   * caller forecasts its draw from Smart task bookings
   * (`TaskReservationsRead.taskDeadlineMsByDeviceId`); this forecast covers it only from
   * that instant on. Spans before the next hour boundary after `nowMs` are in the
   * hour containing now. `rankAboveTopBattery` returns those of the given
   * devices ranked above the home's highest-ranked battery, in Modes order.
   */
  read(
    nowMs: number,
    devices: readonly DeviceSurfaces[],
    taskDeadlineMsByDeviceId: ReadonlyMap<string, number>,
    rankAboveTopBattery: (deviceIds: readonly string[]) => readonly string[],
  ): ManagedLoadForecast;
};

/**
 * Those of `deviceIds` that run only on solar surplus, each with the draw it
 * takes while the surplus covers it, kW. Owned by `lib/planInput/surplusOnlyLoads.ts`.
 */
export type SurplusOnlyLoadSource = {
  read(deviceIds: ReadonlySet<string>): ReadonlyMap<string, number>;
};
