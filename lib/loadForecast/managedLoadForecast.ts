import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { getLogger } from '../logging/logger';
import type { DeviceHourlyEnergySource, LearnedHourEnergy } from '../ports/deviceHourlyEnergy';
import type { ManagedLoadForecast, ManagedLoadForecastSource } from '../ports/managedLoadForecast';

const HOUR_MS = 60 * 60 * 1000;
const logger = getLogger('load-forecast');

type LearnedDevice = { measuredKW: number; hourAt(atMs: number): LearnedHourEnergy | undefined };

/**
 * The ordinary managed-load forecast (`notes/managed-load-forecast.md`). Per
 * device that is managed, neither storage nor generation, has no active Smart
 * task and has a measured reading now:
 * - spans in the hour containing now keep its measured draw;
 * - a span in a later hour takes the device's mean for that local hour when its
 *   history has enough of that hour, and its measured draw otherwise.
 * A device without enough history, or whose history cannot be read, keeps its
 * measured draw throughout. A device without a measured reading adds nothing:
 * its draw stays in the battery's learned background.
 */
export class ManagedLoadForecaster implements ManagedLoadForecastSource {
  /** Whether the current run of unreadable history has been logged. */
  private unavailableLogged = false;

  constructor(private readonly history: DeviceHourlyEnergySource) {}

  read(nowMs: number, devices: readonly DeviceSurfaces[], taskDeviceIds: ReadonlySet<string>): ManagedLoadForecast {
    let standingKW = 0;
    let persistedKW = 0;
    let unavailableDevices = 0;
    let readableDevices = 0;
    const learned: LearnedDevice[] = [];
    for (const device of devices) {
      if (!device.managed || device.isBatteryOrSolar || taskDeviceIds.has(device.id)
        || !hasObservedMeasuredPower(device)) continue;
      const measuredKW = Math.max(0, device.measuredPowerKw);
      standingKW += measuredKW;
      const history = this.history.read(device.id, nowMs);
      if (history.kind !== 'unavailable') readableDevices += 1;
      if (history.kind === 'learned') {
        learned.push({ measuredKW, hourAt: history.hourAt });
        continue;
      }
      persistedKW += measuredKW;
      if (history.kind === 'unavailable') unavailableDevices += 1;
    }
    this.noteUnavailable(unavailableDevices, readableDevices);
    // The rest of the hour containing now keeps what is drawing now.
    const nextHourMs = (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS;
    const drawKW = (startMs: number): number => (startMs < nextHourMs ? standingKW : learned.reduce(
      (total, device) => total + (device.hourAt(startMs)?.meanKWh ?? device.measuredKW), persistedKW,
    ));
    return {
      drawKW,
      energyKWh: (startMs, endMs) => drawKW(startMs) * ((endMs - startMs) / HOUR_MS),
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
