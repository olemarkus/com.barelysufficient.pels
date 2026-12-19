import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { getLogger } from '../logging/logger';
import type { DeviceHourlyEnergySource, LearnedHourEnergy } from '../ports/deviceHourlyEnergy';
import type { ManagedLoadForecast, ManagedLoadForecastSource } from '../ports/managedLoadForecast';

const HOUR_MS = 60 * 60 * 1000;
const logger = getLogger('load-forecast');

/** One device's ordinary forecast, counted from `countsFromMs` (a Smart task's deadline, or always). */
type ForecastDevice = {
  countsFromMs: number;
  measuredKW: number;
  hourAt: ((atMs: number) => LearnedHourEnergy | undefined) | undefined;
};

/**
 * The ordinary managed-load forecast (`notes/managed-load-forecast.md`). Per
 * device that is managed, neither storage nor generation and has a measured
 * reading now:
 * - spans in the hour containing now keep its measured draw;
 * - a span in a later hour takes the device's mean for that local hour when its
 *   history has enough of that hour, and its measured draw otherwise.
 * A device without a measured reading adds nothing: its draw stays in the
 * battery's learned background.
 *
 * A device with a Smart task counts only from the task's deadline: before it,
 * the task's bookings are its draw. Each device-hour has exactly one source.
 */
export class ManagedLoadForecaster implements ManagedLoadForecastSource {
  /** Whether the current run of unreadable history has been logged. */
  private unavailableLogged = false;

  constructor(private readonly history: DeviceHourlyEnergySource) {}

  read(
    nowMs: number, devices: readonly DeviceSurfaces[], taskDeadlineMsByDeviceId: ReadonlyMap<string, number>,
  ): ManagedLoadForecast {
    let unavailableDevices = 0;
    const forecast: ForecastDevice[] = [];
    for (const device of devices) {
      if (!device.managed || device.isBatteryOrSolar || !hasObservedMeasuredPower(device)) continue;
      const history = this.history.read(device.id, nowMs);
      if (history.kind === 'unavailable') unavailableDevices += 1;
      forecast.push({
        countsFromMs: taskDeadlineMsByDeviceId.get(device.id) ?? -Infinity,
        measuredKW: Math.max(0, device.measuredPowerKw),
        hourAt: history.kind === 'learned' ? history.hourAt : undefined,
      });
    }
    this.noteUnavailable(unavailableDevices, forecast.length - unavailableDevices);
    // The rest of the hour containing now keeps what is drawing now.
    const nextHourMs = (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS;
    const deviceKW = (device: ForecastDevice, startMs: number): number => (
      startMs < nextHourMs ? device.measuredKW : device.hourAt?.(startMs)?.meanKWh ?? device.measuredKW
    );
    // A device counts over the part of the span from `countsFromMs` on.
    const drawKW = (startMs: number, endMs: number): number => forecast.reduce((total, device) => {
      const countedMs = endMs - Math.max(startMs, device.countsFromMs);
      return countedMs <= 0 ? total : total + deviceKW(device, startMs) * Math.min(1, countedMs / (endMs - startMs));
    }, 0);
    return {
      drawKW,
      energyKWh: (startMs, endMs) => drawKW(startMs, endMs) * ((endMs - startMs) / HOUR_MS),
    };
  }

  /** Logs once per outage; an outage ends when a device's history reads again. */
  private noteUnavailable(devices: number, readableDevices: number): void {
    if (devices === 0) {
      if (readableDevices > 0) this.unavailableLogged = false;
      return;
    }
    if (this.unavailableLogged) return;
    this.unavailableLogged = true;
    logger.warn({ event: 'managed_load_history_unavailable', devices });
  }
}
