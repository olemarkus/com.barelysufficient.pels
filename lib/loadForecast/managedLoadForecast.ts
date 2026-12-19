import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { getLogger } from '../logging/logger';
import type { DeviceHourlyEnergyRead, DeviceHourlyEnergySource } from '../ports/deviceHourlyEnergy';
import type { EvChargeEnergySource } from '../ports/evChargeEnergy';
import type {
  ManagedLoadForecastRead, ManagedLoadForecastSource, SurplusEnergyBudget, SurplusOnlyLoad,
  SurplusOnlyLoadSource, SurplusTaker,
} from '../ports/managedLoadForecast';
import type { TaskEnergyReservation, TaskReservationSource } from '../ports/taskReservations';
import { reservationEnergy } from './taskBookings';

const HOUR_MS = 60 * 60 * 1000;
const logger = getLogger('load-forecast');

/** One device's forecast, counted from `countsFromMs` (a Smart task's deadline, or always). */
type ForecastDevice = {
  id: string;
  countsFromMs: number;
  measuredKW: number;
  history: DeviceHourlyEnergyRead;
};

/**
 * The managed-load forecast (`notes/managed-load-forecast.md`). Smart task
 * bookings are fixed demand until each task's deadline. Per device that is
 * managed, neither storage nor generation and has a measured reading now:
 * - spans in the hour containing now keep its measured draw;
 * - a span in a later hour takes the device's mean for that local hour when its
 *   history has enough of that hour, and its measured draw otherwise.
 * A device without a measured reading adds nothing: its draw stays in the
 * battery's learned background.
 *
 * A device with a Smart task counts only from the task's deadline: before it,
 * the task's bookings are its draw. Each device-hour has exactly one source.
 *
 * A device that runs only on solar surplus takes no history: after the hour
 * containing now and its task's deadline it is a surplus taker, with an energy
 * budget its draw before then has already spent from.
 */
export class ManagedLoadForecaster implements ManagedLoadForecastSource {
  /** Whether the current run of unreadable history has been logged. */
  private unavailableLogged = false;

  constructor(
    private readonly history: DeviceHourlyEnergySource,
    private readonly tasks: TaskReservationSource,
    private readonly surplusOnlyLoads: SurplusOnlyLoadSource,
    private readonly evChargeEnergy: EvChargeEnergySource,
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
    }));
    this.noteUnavailable(forecast);
    const ordinary = forecast.filter((device) => !surplusOnly.has(device.id));
    // The rest of the hour containing now keeps what is drawing now.
    const nextHourMs = (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS;
    const drawKW = (startMs: number, endMs: number): number => {
      if (startMs < nextHourMs) {
        return forecast.reduce((total, device) => total + device.measuredKW * counted(device, startMs, endMs), 0);
      }
      return ordinary.reduce((total, device) => {
        const learned = device.history.kind === 'learned' ? device.history.hourAt(startMs)?.meanKWh : undefined;
        return total + (learned ?? device.measuredKW) * counted(device, startMs, endMs);
      }, 0);
    };
    return {
      kind: 'ready',
      forecast: {
        drawKW,
        energyKWh: (startMs, endMs) => (
          drawKW(startMs, endMs) * ((endMs - startMs) / HOUR_MS) + reservationEnergy(tasks.energy, startMs, endMs)
        ),
        surplusTakers: forecast.flatMap((device) => {
          const load = surplusOnly.get(device.id);
          if (load === undefined) return [];
          return [resolveSurplusTaker(device, load, nowMs, tasks.energy, this.evChargeEnergy)];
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

/** The share of `[startMs, endMs)` from the device's `countsFromMs` on. */
const counted = (device: ForecastDevice, startMs: number, endMs: number): number => (
  Math.min(1, Math.max(0, endMs - Math.max(startMs, device.countsFromMs)) / (endMs - startMs))
);

/**
 * The surplus taker a device that runs only on solar surplus becomes after the
 * hour containing now and its Smart task's deadline. What it draws before then
 * spends from its energy budget first: the hour containing now at its measured
 * draw, and its Smart task's bookings.
 * - A car charging to a known stop level: one budget, the energy from its level
 *   now to the stop level, less the rest of the hour containing now.
 * - Every other device with a learned day: its mean daily energy per local day,
 *   reset at each local midnight; today's is less what it drew in today's
 *   complete hours and the hour containing now.
 * - A device whose history has no learned day yet: no bound but the surplus.
 */
function resolveSurplusTaker(
  device: ForecastDevice,
  load: SurplusOnlyLoad,
  nowMs: number,
  allBookings: readonly TaskEnergyReservation[],
  evChargeEnergy: EvChargeEnergySource,
): SurplusTaker {
  const hourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  const nextHourMs = hourStartMs + HOUR_MS;
  const takesFromMs = Math.max(device.countsFromMs, nextHourMs);
  const bookings = allBookings.filter(({ deviceId }) => deviceId === device.id);
  const taker = { deviceId: device.id, maxDrawKW: load.drawKW, takesFromMs };
  if (load.fill.kind === 'car_charge') {
    // Its level already counts what it charged so far this hour.
    const restOfHourKWh = device.measuredKW * counted(device, nowMs, nextHourMs) * ((nextHourMs - nowMs) / HOUR_MS);
    const budget: SurplusEnergyBudget = {
      startsAtMs: takesFromMs,
      energyKWh: Math.max(0, evChargeEnergy.energyKWh(device.id, load.fill.charge)
        - restOfHourKWh - bookings.reduce((total, { plannedKWh }) => total + plannedKWh, 0)),
    };
    return { ...taker, budgetAt: () => budget };
  }
  const day = device.history.kind === 'learned' ? device.history.day : undefined;
  if (day === undefined) {
    const unbounded: SurplusEnergyBudget = { startsAtMs: takesFromMs, energyKWh: Infinity };
    return { ...taker, budgetAt: () => unbounded };
  }
  // The hour containing now is its measured draw, here as in the fixed demand.
  const thisHourKWh = device.measuredKW * counted(device, hourStartMs, nextHourMs);
  const thisHourDayStartMs = day.dayStartAt(hourStartMs);
  return {
    ...taker,
    budgetAt: (atMs) => {
      const dayStartMs = day.dayStartAt(atMs);
      const bookedKWh = bookings.reduce((total, booking) => (
        day.dayStartAt(booking.startMs) === dayStartMs ? total + booking.plannedKWh : total
      ), 0);
      const drawnKWh = (dayStartMs === day.todayStartMs ? day.todayKWh : 0)
        + (dayStartMs === thisHourDayStartMs ? thisHourKWh : 0);
      return { startsAtMs: dayStartMs, energyKWh: Math.max(0, day.meanKWh - drawnKWh - bookedKWh) };
    },
  };
}
