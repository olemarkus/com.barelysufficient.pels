import type { DeviceHourlyEnergySource, LearnedDayEnergy } from '../ports/deviceHourlyEnergy';
import type { SurplusOnlyLoad, SurplusTaker } from '../ports/managedLoadForecast';
import type { TaskEnergyReservation } from '../ports/taskReservations';
import { counted, HOUR_MS, nextHourStart, type ForecastDevice } from './forecastDevice';
import { reservationEnergy } from './taskBookings';

/** A taker's energy budgets: the budget an instant falls in, named by when it starts, and its energy. */
type EnergyBudgets = { keyAt(atMs: number): number; energyKWh(key: number): number };

const UNBOUNDED: EnergyBudgets = { keyAt: () => 0, energyKWh: () => Infinity };

/** Past the next local midnight from a day's start, also on a day of 23 hours. */
const NEXT_DAY_PROBE_MS = 25 * HOUR_MS;

/**
 * A device that runs only on solar surplus, for one forecast read
 * (`notes/managed-load-forecast.md`). From the later of its Smart task's
 * deadline and the end of the hour containing now it takes the lesser of its
 * draw and the surplus offered, until the budget the instant falls in is spent.
 * What it draws before then spends from that budget first.
 * - A car charging toward a known stop: one budget, the energy to the stop, less
 *   what it still draws this hour and its bookings from now on.
 * - Every other device with a learned day, and a car without a known stop: its
 *   mean daily energy per local day. Today's is less today's complete hours,
 *   the hour containing now at its measured draw, and its bookings from that hour on.
 * - A device whose history has no learned day yet: no bound but the surplus.
 * The budget is resolved the first time the device can take, so a device that
 * never can (ranked below the battery, or without surplus) is never sized.
 */
export class ForecastSurplusTaker implements SurplusTaker {
  readonly deviceId: string;
  private readonly takesFromMs: number;
  private budgets: EnergyBudgets | undefined;
  private readonly spentKWh = new Map<number, number>();

  constructor(
    private readonly device: ForecastDevice,
    private readonly load: SurplusOnlyLoad,
    private readonly nowMs: number,
    /** The device's own Smart task bookings. */
    private readonly bookings: readonly TaskEnergyReservation[],
    private readonly calendar: Pick<DeviceHourlyEnergySource, 'dayStartAt'>,
  ) {
    this.deviceId = device.id;
    this.takesFromMs = Math.max(device.countsFromMs, nextHourStart(nowMs));
  }

  take(startMs: number, endMs: number, surplusKW: number): number {
    const fromMs = Math.max(startMs, this.takesFromMs);
    if (fromMs >= endMs || surplusKW <= 0) return 0;
    this.budgets ??= this.resolveBudgets();
    const key = this.budgets.keyAt(fromMs);
    const spent = this.spentKWh.get(key) ?? 0;
    const fraction = (endMs - startMs) / HOUR_MS;
    const share = (endMs - fromMs) / (endMs - startMs);
    const leftKWh = this.budgets.energyKWh(key) - spent;
    const takeKW = Math.min(Math.min(this.load.drawKW, surplusKW) * share, leftKWh / fraction);
    if (takeKW <= 0) return 0;
    this.spentKWh.set(key, spent + takeKW * fraction);
    return takeKW;
  }

  private resolveBudgets(): EnergyBudgets {
    if (this.load.kind === 'car') {
      const charge = this.load.charge.read();
      if (charge.kind === 'toward_stop') return this.carBudget(charge.energyKWh);
    }
    const { history } = this.device;
    return history.kind === 'learned_day' ? this.dailyBudgets(history.day) : UNBOUNDED;
  }

  /** The car's level holds what it has taken, so only draw from now on spends from it. */
  private carBudget(chargeKWh: number): EnergyBudgets {
    const { device, nowMs } = this;
    const nextHourMs = nextHourStart(nowMs);
    const restOfHourKWh = device.measuredKW * counted(device, nowMs, nextHourMs) * ((nextHourMs - nowMs) / HOUR_MS);
    const energyKWh = Math.max(0, chargeKWh - restOfHourKWh - reservationEnergy(this.bookings, nowMs, Infinity));
    return { keyAt: () => 0, energyKWh: () => energyKWh };
  }

  /** Today's complete hours are in `day.todayKWh`; the hour containing now and later are not. */
  private dailyBudgets(day: LearnedDayEnergy): EnergyBudgets {
    const { calendar, device } = this;
    const hourStartMs = Math.floor(this.nowMs / HOUR_MS) * HOUR_MS;
    const todayStartMs = calendar.dayStartAt(hourStartMs);
    const thisHourKWh = device.measuredKW * counted(device, hourStartMs, hourStartMs + HOUR_MS);
    return {
      keyAt: (atMs) => calendar.dayStartAt(atMs),
      energyKWh: (dayStartMs) => {
        const nextDayStartMs = calendar.dayStartAt(dayStartMs + NEXT_DAY_PROBE_MS);
        const bookedKWh = reservationEnergy(this.bookings, Math.max(dayStartMs, hourStartMs), nextDayStartMs);
        const drawnKWh = dayStartMs === todayStartMs ? day.todayKWh + thisHourKWh : 0;
        return Math.max(0, day.meanKWh - drawnKWh - bookedKWh);
      },
    };
  }
}
