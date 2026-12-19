import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { getLogger } from '../logging/logger';
import type { DeviceHourlyEnergySource, LearnedHourEnergy } from '../ports/deviceHourlyEnergy';
import type {
  ManagedLoadForecast, ManagedLoadForecastSource, SurplusOnlyLoadSource,
} from '../ports/managedLoadForecast';

const HOUR_MS = 60 * 60 * 1000;
const logger = getLogger('load-forecast');

/** One device's ordinary forecast, counted from `countsFromMs` (a Smart task's deadline, or always). */
type ForecastDevice = {
  id: string;
  countsFromMs: number;
  measuredKW: number;
  hourAt: ((atMs: number) => LearnedHourEnergy | undefined) | undefined;
  /** Set for a device that runs only on solar surplus: the draw it takes while the surplus covers it. */
  surplusOnlyKW: number | undefined;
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
 *
 * A device that runs only on solar surplus takes no history after the hour
 * containing now. Ranked above the top battery, it takes the lesser of its draw
 * and the surplus the devices before it left, in Modes order; ranked below, it
 * gets only what the battery leaves and counts 0.
 */
export class ManagedLoadForecaster implements ManagedLoadForecastSource {
  /** Whether the current run of unreadable history has been logged. */
  private unavailableLogged = false;

  constructor(
    private readonly history: DeviceHourlyEnergySource,
    private readonly surplusOnlyLoads: SurplusOnlyLoadSource,
  ) {}

  read(
    nowMs: number,
    devices: readonly DeviceSurfaces[],
    taskDeadlineMsByDeviceId: ReadonlyMap<string, number>,
    rankAboveTopBattery: (deviceIds: readonly string[]) => readonly string[],
  ): ManagedLoadForecast {
    const members = devices.filter(hasObservedMeasuredPower)
      .filter((device) => device.managed && !device.isBatteryOrSolar);
    const surplusOnlyKW = this.surplusOnlyLoads.read(new Set(members.map(({ id }) => id)));
    let unavailableDevices = 0;
    const forecast: ForecastDevice[] = [];
    for (const device of members) {
      const history = this.history.read(device.id, nowMs);
      if (history.kind === 'unavailable') unavailableDevices += 1;
      forecast.push({
        id: device.id,
        countsFromMs: taskDeadlineMsByDeviceId.get(device.id) ?? -Infinity,
        measuredKW: Math.max(0, device.measuredPowerKw),
        hourAt: history.kind === 'learned' ? history.hourAt : undefined,
        surplusOnlyKW: surplusOnlyKW.get(device.id),
      });
    }
    this.noteUnavailable(unavailableDevices, forecast.length - unavailableDevices);
    const ordinary = forecast.filter((device) => device.surplusOnlyKW === undefined);
    const byId = new Map(forecast.map((device) => [device.id, device]));
    const surplusTakers = rankAboveTopBattery([...surplusOnlyKW.keys()]).flatMap((id) => byId.get(id) ?? []);
    // The rest of the hour containing now keeps what is drawing now.
    const nextHourMs = (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS;
    // A device counts over the part of the span from `countsFromMs` on.
    const counted = (device: ForecastDevice, startMs: number, endMs: number): number => (
      Math.min(1, Math.max(0, endMs - Math.max(startMs, device.countsFromMs)) / (endMs - startMs))
    );
    const drawKW = (startMs: number, endMs: number, solarLessBackgroundKW: number): number => {
      if (startMs < nextHourMs) {
        return forecast.reduce((total, device) => total + device.measuredKW * counted(device, startMs, endMs), 0);
      }
      const ordinaryKW = ordinary.reduce((total, device) => (
        total + (device.hourAt?.(startMs)?.meanKWh ?? device.measuredKW) * counted(device, startMs, endMs)
      ), 0);
      const surplus = surplusTakers.reduce(({ leftKW, takenKW }, device) => {
        const take = Math.max(0, Math.min(device.surplusOnlyKW ?? 0, leftKW)) * counted(device, startMs, endMs);
        return { leftKW: leftKW - take, takenKW: takenKW + take };
      }, { leftKW: solarLessBackgroundKW - ordinaryKW, takenKW: 0 });
      return ordinaryKW + surplus.takenKW;
    };
    return {
      drawKW,
      energyKWh: (startMs, endMs, solarLessBackgroundKW) => (
        drawKW(startMs, endMs, solarLessBackgroundKW) * ((endMs - startMs) / HOUR_MS)
      ),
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
