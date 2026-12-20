import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { getLogger } from '../logging/logger';
import type { DeviceHourlyEnergyRead, DeviceHourlyEnergySource } from '../ports/deviceHourlyEnergy';
import type {
  ManagedLoadForecastRead, ManagedLoadForecastSource, SurplusOnlyLoadSource,
} from '../ports/managedLoadForecast';
import type { TaskReservationSource } from '../ports/taskReservations';
import { counted, nextHourStart, type ForecastDevice } from './forecastDevice';
import { ForecastSurplusTaker } from './surplusTaker';
import { reservationEnergy } from './taskBookings';

const logger = getLogger('load-forecast');

/** A learned mean for the local hour an instant falls in, when the history has one. */
const learnedHourKWh = (history: DeviceHourlyEnergyRead, atMs: number): number | undefined => (
  history.kind === 'learned_hours' || history.kind === 'learned_day' ? history.hourAt(atMs)?.meanKWh : undefined
);

/**
 * The managed-load forecast (`notes/managed-load-forecast.md`). It reads the
 * Smart task reservations once per read: bookings are fixed demand until each
 * task's deadline, and their admission goes to the reader with the forecast.
 * Per device that is managed, neither storage nor generation and has a
 * measured reading now:
 * - spans in the hour containing now keep its measured draw;
 * - a span in a later hour takes the device's mean for that local hour when its
 *   history has enough of that hour, and its measured draw otherwise.
 * A device without a measured reading adds nothing: its draw stays in the
 * battery's learned background.
 *
 * A device with a Smart task counts only from the task's deadline: before it,
 * the task's bookings are its draw. Later preparation bookings also replace
 * ordinary draw while that committed action runs.
 *
 * A device that runs only on solar surplus takes no history: after the hour
 * containing now and its task's deadline it is a surplus taker
 * (`ForecastSurplusTaker`).
 */
export class ManagedLoadForecaster implements ManagedLoadForecastSource {
  /** Whether the current run of unreadable history has been logged. */
  private unavailableLogged = false;

  constructor(
    private readonly history: DeviceHourlyEnergySource,
    private readonly tasks: TaskReservationSource,
    private readonly surplusOnlyLoads: SurplusOnlyLoadSource,
  ) {}

  read(nowMs: number, devices: readonly DeviceSurfaces[]): ManagedLoadForecastRead {
    const tasks = this.tasks.read(nowMs, new Set(devices.filter((device) => device.managed).map(({ id }) => id)));
    if (tasks.kind === 'waiting') return { kind: 'waiting' };
    const members = devices.filter(hasObservedMeasuredPower)
      .filter((device) => device.managed && !device.isBatteryOrSolar);
    const surplusOnly = this.surplusOnlyLoads.read(new Set(members.map(({ id }) => id)));
    const forecast = members.map((device): ForecastDevice => ({
      id: device.id,
      countsFromMs: tasks.taskDeadlineMsByDeviceId.get(device.id) ?? -Infinity,
      measuredKW: Math.max(0, device.measuredPowerKw),
      history: this.history.read(device.id, nowMs),
      bookings: tasks.energy.filter(({ deviceId }) => deviceId === device.id),
    }));
    this.noteUnavailable(forecast);
    const ordinary = forecast.filter((device) => !surplusOnly.has(device.id));
    // The rest of the hour containing now keeps what is drawing now.
    const nextHourMs = nextHourStart(nowMs);
    const drawKW = (startMs: number, endMs: number): number => {
      if (startMs < nextHourMs) {
        return forecast.reduce((total, device) => total + device.measuredKW * counted(device, startMs, endMs), 0);
      }
      return ordinary.reduce((total, device) => (
        total + (learnedHourKWh(device.history, startMs) ?? device.measuredKW) * counted(device, startMs, endMs)
      ), 0);
    };
    return {
      kind: 'ready',
      admission: tasks.admission,
      forecast: {
        cutsAtMs: [
          ...tasks.energy.flatMap(({ startMs, endMs }) => [startMs, endMs]),
          ...tasks.taskDeadlineMsByDeviceId.values(),
        ],
        span: (startMs, endMs) => ({
          drawKW: drawKW(startMs, endMs),
          bookedKWh: reservationEnergy(tasks.energy, startMs, endMs),
        }),
        surplusTakers: forecast.flatMap((device) => {
          const load = surplusOnly.get(device.id);
          if (load === undefined) return [];
          return [new ForecastSurplusTaker(device, load, nowMs, this.history)];
        }),
      },
    };
  }

  /** Logs once per outage; an outage ends when a device's history reads again. */
  private noteUnavailable(forecast: readonly ForecastDevice[]): void {
    const devices = forecast.filter(({ history }) => history.kind === 'unavailable').length;
    if (devices === 0) {
      if (forecast.length > 0) this.unavailableLogged = false;
      return;
    }
    if (this.unavailableLogged) return;
    this.unavailableLogged = true;
    logger.warn({ event: 'managed_load_history_unavailable', devices });
  }
}
