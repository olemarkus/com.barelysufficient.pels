import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { getLogger } from '../logging/logger';
import type { DeviceHourlyEnergySource, LearnedHourEnergy } from '../ports/deviceHourlyEnergy';
import type { ManagedLoadForecast, ManagedLoadForecastSource } from '../ports/managedLoadForecast';

const HOUR_MS = 60 * 60 * 1000;
const logger = getLogger('load-forecast');

type LearnedDevice = { measuredKW: number; hourAt(atMs: number): LearnedHourEnergy | undefined };
type TaskDevice = {
  deadlineMs: number;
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
 * A device without enough history, or whose history cannot be read, keeps its
 * measured draw throughout. A device without a measured reading adds nothing:
 * its draw stays in the battery's learned background.
 *
 * A device with a Smart task adds nothing before the task's deadline, where its
 * bookings are its draw, and the same forecast from the deadline on; a span
 * across the deadline counts only its part after it. Each device-hour therefore
 * has exactly one source.
 */
export class ManagedLoadForecaster implements ManagedLoadForecastSource {
  /** Whether the current run of unreadable history has been logged. */
  private unavailableLogged = false;

  constructor(private readonly history: DeviceHourlyEnergySource) {}

  read(
    nowMs: number, devices: readonly DeviceSurfaces[], taskDeadlineMsByDeviceId: ReadonlyMap<string, number>,
  ): ManagedLoadForecast {
    let standingKW = 0;
    let persistedKW = 0;
    let unavailableDevices = 0;
    let readableDevices = 0;
    const learned: LearnedDevice[] = [];
    const tasked: TaskDevice[] = [];
    for (const device of devices) {
      if (!device.managed || device.isBatteryOrSolar || !hasObservedMeasuredPower(device)) continue;
      const measuredKW = Math.max(0, device.measuredPowerKw);
      const history = this.history.read(device.id, nowMs);
      if (history.kind !== 'unavailable') readableDevices += 1;
      else unavailableDevices += 1;
      const deadlineMs = taskDeadlineMsByDeviceId.get(device.id);
      if (deadlineMs !== undefined) {
        tasked.push({ deadlineMs, measuredKW, hourAt: history.kind === 'learned' ? history.hourAt : undefined });
        continue;
      }
      standingKW += measuredKW;
      if (history.kind === 'learned') {
        learned.push({ measuredKW, hourAt: history.hourAt });
        continue;
      }
      persistedKW += measuredKW;
    }
    this.noteUnavailable(unavailableDevices, readableDevices);
    // The rest of the hour containing now keeps what is drawing now.
    const nextHourMs = (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS;
    const ordinaryKW = (startMs: number): number => (startMs < nextHourMs ? standingKW : learned.reduce(
      (total, device) => total + (device.hourAt(startMs)?.meanKWh ?? device.measuredKW), persistedKW,
    ));
    const taskDeviceKW = (device: TaskDevice, startMs: number): number => (
      startMs < nextHourMs ? device.measuredKW : device.hourAt?.(startMs)?.meanKWh ?? device.measuredKW
    );
    // A task device counts only over the part of the span from its deadline on.
    const drawKW = (startMs: number, endMs: number): number => tasked.reduce((total, device) => {
      const afterDeadlineMs = endMs - Math.max(startMs, device.deadlineMs);
      return afterDeadlineMs <= 0 ? total
        : total + taskDeviceKW(device, startMs) * (afterDeadlineMs / (endMs - startMs));
    }, ordinaryKW(startMs));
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
