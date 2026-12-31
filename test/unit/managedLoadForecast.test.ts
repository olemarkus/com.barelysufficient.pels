import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManagedLoadForecaster } from '../../lib/loadForecast/managedLoadForecast';
import type { DeviceHourlyEnergyRead, DeviceHourlyEnergySource, LearnedDayEnergy } from '../../lib/ports/deviceHourlyEnergy';
import type { EvChargeRead, EvChargeToStop } from '../../lib/ports/evChargeEnergy';
import type {
  ManagedLoadForecast, SurplusOnlyLoad, SurplusOnlyLoadSource, SurplusTaker,
} from '../../lib/ports/managedLoadForecast';
import type {
  TaskAdmissionReservation, TaskEnergyReservation, TaskReservationSource,
} from '../../lib/ports/taskReservations';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import { partialDouble } from '../helpers/partialDouble';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';

const HOUR_MS = 3_600_000;
const NOW = Date.parse('2026-10-27T00:20:00Z');
const NEXT_HOUR = Date.parse('2026-10-27T01:00:00Z');
const LATER = Date.parse('2026-10-27T06:00:00Z');

const device = (fields: Partial<DeviceSurfaces> & { measuredPowerKw?: number }): DeviceSurfaces => (
  partialDouble<DeviceSurfaces>({ managed: true, isBatteryOrSolar: false, ...fields })
);

/** The battery plan forecasts the mean, never the highest. */
const HEAVY_DAY = { highestKWhAt: () => 50, measuredHoursAt: () => [] };

/** A car that has charged at 7 kW from 01:00 to 04:00 and drawn nothing at 00:00 and 05:00-07:00; other hours unknown. */
const carHistory: DeviceHourlyEnergyRead = {
  kind: 'learned_hours', meteredDays: [], ...HEAVY_DAY,
  hourAt: (atMs) => {
    const hour = new Date(atMs).getUTCHours();
    if (hour >= 1 && hour < 4) return { meanKWh: 7, observedHours: 14 };
    return hour === 0 || (hour >= 5 && hour < 8) ? { meanKWh: 0, observedHours: 14 } : undefined;
  },
};

const noSurplusOnly: SurplusOnlyLoadSource = { read: () => new Map() };

/** Smart tasks with these deadlines, bookings and admission. */
const tasksOf = (
  deadlines: ReadonlyMap<string, number> = new Map(), energy: readonly TaskEnergyReservation[] = [],
  admission: readonly TaskAdmissionReservation[] = [],
): TaskReservationSource => ({
  read: () => ({ kind: 'ready', taskDeadlineMsByDeviceId: deadlines, energy, admission }),
});

/** UTC days. */
const dayStartAt = (atMs: number) => Math.floor(atMs / (24 * HOUR_MS)) * 24 * HOUR_MS;
const dateKeyAt = (atMs: number) => new Date(atMs).toISOString().slice(0, 10);

const historyOf = (reads: Record<string, DeviceHourlyEnergyRead>): DeviceHourlyEnergySource => ({
  read: (deviceId) => reads[deviceId] ?? { kind: 'insufficient_history' },
  dayStartAt,
  dateKeyAt,
});

/** A span's fixed demand as energy, kWh. */
const energyOf = (forecast: ManagedLoadForecast, startMs: number, endMs: number): number => {
  const { drawKW, bookedKWh } = forecast.span(startMs, endMs);
  return drawKW * ((endMs - startMs) / HOUR_MS) + bookedKWh;
};
const drawOf = (forecast: ManagedLoadForecast, startMs: number, endMs: number): number => (
  forecast.span(startMs, endMs).drawKW
);

const forecastOf = (
  forecaster: ManagedLoadForecaster, devices: readonly DeviceSurfaces[], nowMs = NOW,
): ManagedLoadForecast => {
  const read = forecaster.read(nowMs, devices);
  if (read.kind !== 'ready') throw new Error('Expected a forecast');
  return read.forecast;
};

const ordinaryForecaster = (
  history: DeviceHourlyEnergySource, tasks: TaskReservationSource = tasksOf(),
): ManagedLoadForecaster => new ManagedLoadForecaster(history, tasks, noSurplusOnly);

describe('managed load forecast', () => {
  let capture: LoggerCapture;
  beforeEach(() => { capture = captureLogger('info'); });
  afterEach(() => { capture.restore(); });

  it('takes a learned local hour for a later hour and the measured draw for the rest of the hour containing now', () => {
    const forecast = forecastOf(ordinaryForecaster(historyOf({ car: carHistory })), [
      device({ id: 'car', measuredPowerKw: 7 }),
      device({ id: 'heater', measuredPowerKw: 1.5 }),
    ]);
    expect(drawOf(forecast, NOW, NEXT_HOUR)).toBe(8.5);
    expect(energyOf(forecast, NOW, NEXT_HOUR)).toBeCloseTo(8.5 * 40 / 60, 12);
    // A span cut later in the same hour still keeps what is drawing now.
    expect(drawOf(forecast, NEXT_HOUR - HOUR_MS / 4, NEXT_HOUR)).toBe(8.5);
    expect(drawOf(forecast, NEXT_HOUR, NEXT_HOUR + HOUR_MS)).toBe(8.5);
    expect(drawOf(forecast, LATER, LATER + HOUR_MS)).toBe(1.5);
    expect(energyOf(forecast, LATER, LATER + HOUR_MS / 4)).toBe(0.375);
    // A local hour without enough history of its own keeps the measured draw.
    expect(drawOf(forecast, LATER + 3 * HOUR_MS, LATER + 4 * HOUR_MS)).toBe(8.5);
    expect(forecast.surplusTakers).toEqual([]);
  });

  it('keeps the measured draw for every span while a device has too little history', () => {
    const forecast = forecastOf(ordinaryForecaster(historyOf({})), [device({ id: 'car', measuredPowerKw: 7 })]);
    expect(drawOf(forecast, LATER, LATER + HOUR_MS)).toBe(7);
    expect(energyOf(forecast, LATER, LATER + HOUR_MS)).toBe(7);
    expect(capture.findEvent('managed_load_history_unavailable')).toBeUndefined();
  });

  it('keeps the measured draw while the history cannot be read, and logs that once per outage', () => {
    let reads: Record<string, DeviceHourlyEnergyRead> = { car: { kind: 'unavailable' }, heater: { kind: 'unavailable' } };
    const forecaster = ordinaryForecaster({ read: (deviceId) => reads[deviceId] ?? { kind: 'unavailable' }, dayStartAt, dateKeyAt });
    const devices = [device({ id: 'car', measuredPowerKw: 7 }), device({ id: 'heater', measuredPowerKw: 1 })];
    expect(drawOf(forecastOf(forecaster, devices), LATER, LATER + HOUR_MS)).toBe(8);
    forecastOf(forecaster, devices);
    expect(capture.findEvents('managed_load_history_unavailable')).toEqual([
      expect.objectContaining({ devices: 2 }),
    ]);
    reads = { car: carHistory, heater: { kind: 'insufficient_history' } };
    expect(drawOf(forecastOf(forecaster, devices), LATER, LATER + HOUR_MS)).toBe(1);
    reads = { car: { kind: 'unavailable' } };
    forecastOf(forecaster, devices);
    expect(capture.findEvents('managed_load_history_unavailable')).toHaveLength(2);
  });

  it('leaves out storage, generation, unmanaged loads and unmetered loads', () => {
    const learned: DeviceHourlyEnergyRead = { kind: 'learned_hours', meteredDays: [], ...HEAVY_DAY, hourAt: () => ({ meanKWh: 5, observedHours: 14 }) };
    const forecast = forecastOf(ordinaryForecaster(historyOf({
      battery: learned, unmanaged: learned, unmetered: learned,
    })), [
      device({ id: 'battery', isBatteryOrSolar: true, measuredPowerKw: 3 }),
      device({ id: 'unmanaged', managed: false, measuredPowerKw: 2 }),
      device({ id: 'unmetered' }),
      device({ id: 'heater', measuredPowerKw: 1 }),
    ]);
    expect(drawOf(forecast, NOW, NEXT_HOUR)).toBe(1);
    expect(drawOf(forecast, LATER, LATER + HOUR_MS)).toBe(1);
  });

  it('waits while a Smart task has not settled its bookings, and reads tasks for the managed members', () => {
    const asked: ReadonlySet<string>[] = [];
    const forecaster = new ManagedLoadForecaster(historyOf({}), {
      read: (_nowMs, ids) => { asked.push(ids); return { kind: 'waiting' }; },
    }, noSurplusOnly);
    expect(forecaster.read(NOW, [
      device({ id: 'battery', isBatteryOrSolar: true }), device({ id: 'unmanaged', managed: false }), device({ id: 'ev' }),
    ])).toEqual({ kind: 'waiting' });
    expect(asked).toEqual([new Set(['battery', 'ev'])]);
  });

  describe('a Smart task device', () => {
    // The car's task is due 03:00: its bookings are its draw until then.
    const DEADLINE = Date.parse('2026-10-27T03:00:00Z');
    const bookings: TaskEnergyReservation[] = [
      { deviceId: 'car', startMs: NEXT_HOUR, endMs: NEXT_HOUR + HOUR_MS, plannedKWh: 4 },
    ];
    const devices = [device({ id: 'car', measuredPowerKw: 7 }), device({ id: 'heater', measuredPowerKw: 1.5 })];
    const forecast = () => forecastOf(
      ordinaryForecaster(historyOf({ car: carHistory }), tasksOf(new Map([['car', DEADLINE]]), bookings)), devices,
    );

    it('takes its bookings before its deadline: as booked energy, never as draw occupying import room', () => {
      expect(forecast().span(NEXT_HOUR, NEXT_HOUR + HOUR_MS)).toEqual({ drawKW: 1.5, bookedKWh: 4 });
      expect(drawOf(forecast(), NOW, NEXT_HOUR)).toBe(1.5);
      expect(energyOf(forecast(), NOW, NEXT_HOUR)).toBeCloseTo(1.5 * 40 / 60, 12);
      // The car's history charges at 7 kW from 01:00; before the deadline only its 4 kWh booking counts.
      expect(drawOf(forecast(), NEXT_HOUR, NEXT_HOUR + HOUR_MS)).toBe(1.5);
      expect(energyOf(forecast(), NEXT_HOUR, NEXT_HOUR + HOUR_MS)).toBe(5.5);
      expect(energyOf(forecast(), NEXT_HOUR, NEXT_HOUR + HOUR_MS / 4)).toBe(1.375);
      expect(drawOf(forecast(), DEADLINE - HOUR_MS / 4, DEADLINE)).toBe(1.5);
    });

    it('takes its learned mean from its deadline on, and its measured draw where no hour is learned', () => {
      expect(drawOf(forecast(), DEADLINE, DEADLINE + HOUR_MS)).toBe(8.5);
      expect(energyOf(forecast(), DEADLINE, DEADLINE + HOUR_MS)).toBe(8.5);
      expect(drawOf(forecast(), LATER, LATER + HOUR_MS)).toBe(1.5);
      expect(drawOf(forecast(), LATER + 3 * HOUR_MS, LATER + 4 * HOUR_MS)).toBe(8.5);
    });

    it('counts only the part of a span after its deadline', () => {
      const deadline = DEADLINE + HOUR_MS / 4;
      const split = forecastOf(
        ordinaryForecaster(historyOf({ car: carHistory }), tasksOf(new Map([['car', deadline]]))), devices,
      );
      // 03:00-04:00 is a learned 7 kWh hour; only 45 minutes of it are after 03:15.
      expect(energyOf(split, DEADLINE, DEADLINE + HOUR_MS)).toBeCloseTo(1.5 + 7 * 0.75, 12);
      expect(drawOf(split, DEADLINE, DEADLINE + HOUR_MS)).toBeCloseTo(1.5 + 7 * 0.75, 12);
      expect(energyOf(split, DEADLINE, deadline)).toBe(0.375);
    });

    it('replaces ordinary demand only while later preparation is booked', () => {
      const startMs = DEADLINE + HOUR_MS / 4;
      const endMs = DEADLINE + HOUR_MS / 2;
      const read = forecastOf(ordinaryForecaster(historyOf({ car: carHistory }), tasksOf(
        new Map([['car', DEADLINE]]),
        [{ deviceId: 'car', startMs, endMs, plannedKWh: 1 }],
      )), devices);

      expect(read.span(DEADLINE, startMs)).toEqual({ drawKW: 8.5, bookedKWh: 0 });
      expect(read.span(startMs, endMs)).toEqual({ drawKW: 1.5, bookedKWh: 1 });
      expect(read.span(endMs, DEADLINE + HOUR_MS)).toEqual({ drawKW: 8.5, bookedKWh: 0 });
      expect(read.span(DEADLINE, DEADLINE + HOUR_MS)).toEqual({ drawKW: 6.75, bookedKWh: 1 });
    });

    it('names the instants a span is cut at, and hands the admission of the same task read with the forecast', () => {
      const admission = [{ startMs: NEXT_HOUR, endMs: NEXT_HOUR + HOUR_MS / 2, admissionPowerKw: 7 }];
      const read = ordinaryForecaster(historyOf({}), tasksOf(new Map([['car', DEADLINE]]), bookings, admission))
        .read(NOW, devices);
      if (read.kind !== 'ready') throw new Error('Expected a forecast');
      expect(read.admission).toBe(admission);
      expect([...read.forecast.cutsAtMs].sort()).toEqual([NEXT_HOUR, NEXT_HOUR + HOUR_MS, DEADLINE]);
    });

    it('leaves the devices without a task as they were', () => {
      const heaterHistory: DeviceHourlyEnergyRead = {
        kind: 'learned_hours', meteredDays: [], ...HEAVY_DAY, hourAt: () => ({ meanKWh: 2, observedHours: 14 }),
      };
      const history = historyOf({ car: carHistory, heater: heaterHistory });
      const alone = forecastOf(ordinaryForecaster(history), [devices[1]]);
      const beside = forecastOf(ordinaryForecaster(history, tasksOf(new Map([['car', LATER + 6 * HOUR_MS]]))), devices);
      for (const startMs of [NOW, NEXT_HOUR, DEADLINE, LATER]) {
        expect(drawOf(beside, startMs, startMs + HOUR_MS / 2)).toBe(drawOf(alone, startMs, startMs + HOUR_MS / 2));
      }
    });
  });

  describe('a device that runs only on solar surplus', () => {
    const heater = device({ id: 'heater', measuredPowerKw: 1.5 });
    const surplusOnly = (loads: Record<string, SurplusOnlyLoad>): SurplusOnlyLoadSource => ({
      read: (deviceIds) => new Map(Object.entries(loads).filter(([id]) => deviceIds.has(id))),
    });
    const dailyHistory = (drawKW: number): SurplusOnlyLoad => ({ kind: 'daily_history', drawKW });
    /** A tank that draws 6 kWh a day, 0.5 kWh of it in the complete hours of today. */
    const tankDay: LearnedDayEnergy = { expectedKWh: () => 6, todayKWh: 0.5 };
    const tankHistory: DeviceHourlyEnergyRead = {
      kind: 'learned_day', meteredDays: [], ...HEAVY_DAY, hourAt: () => ({ meanKWh: 0.25, observedHours: 14 }), day: tankDay,
    };
    const takersOf = (
      history: DeviceHourlyEnergySource, loads: Record<string, SurplusOnlyLoad>, devices: readonly DeviceSurfaces[],
      tasks: TaskReservationSource = tasksOf(),
    ): readonly SurplusTaker[] => forecastOf(new ManagedLoadForecaster(history, tasks, surplusOnly(loads)), devices)
      .surplusTakers;
    /** What a taker takes of `surplusKW` hour by hour from `fromMs`. */
    const hourly = (taker: SurplusTaker | undefined, fromMs: number, hours: number, surplusKW = 10): number[] => (
      Array.from({ length: hours }, (_, index) => {
        const startMs = fromMs + index * HOUR_MS;
        return Number((taker?.take(startMs, startMs + HOUR_MS, surplusKW) ?? NaN).toFixed(9));
      })
    );

    it('is no fixed demand after the hour containing now: it takes surplus from the next hour on', () => {
      const forecast = forecastOf(new ManagedLoadForecaster(
        historyOf({ tank: tankHistory }), tasksOf(), surplusOnly({ tank: dailyHistory(2) }),
      ), [heater, device({ id: 'tank', measuredPowerKw: 0.3 })]);
      expect(drawOf(forecast, NOW, NEXT_HOUR)).toBe(1.8);
      expect(drawOf(forecast, LATER, LATER + HOUR_MS)).toBe(1.5);
      const [tank] = forecast.surplusTakers;
      expect(tank?.deviceId).toBe('tank');
      expect(tank?.take(NOW, NEXT_HOUR, 10)).toBe(0);
      // Never more than the surplus offered, nor than its draw.
      expect(tank?.take(NEXT_HOUR, NEXT_HOUR + HOUR_MS, 0.5)).toBe(0.5);
      expect(tank?.take(NEXT_HOUR + HOUR_MS, NEXT_HOUR + 2 * HOUR_MS, 10)).toBe(2);
    });

    it('spends its daily history per local day, today less what it has drawn already', () => {
      const [tank] = takersOf(historyOf({ tank: tankHistory }), { tank: dailyHistory(2) }, [
        device({ id: 'tank', measuredPowerKw: 0.3 }),
      ]);
      // Today: 6 kWh less 0.5 drawn and the hour containing now at its measured 0.3 kW: 5.2 kWh.
      expect(hourly(tank, LATER, 4)).toEqual([2, 2, 1.2, 0]);
      // A new budget at midnight.
      expect(hourly(tank, Date.parse('2026-10-28T00:00:00Z'), 4)).toEqual([2, 2, 2, 0]);
    });

    it('takes surplus without a bound while its history has no learned day', () => {
      const [tank] = takersOf(historyOf({ tank: carHistory }), { tank: dailyHistory(2) }, [
        device({ id: 'tank', measuredPowerKw: 0 }),
      ]);
      expect(hourly(tank, LATER, 30)).toEqual(Array.from({ length: 30 }, () => 2));
    });

    describe('a car on a surplus charger', () => {
      const DEADLINE = Date.parse('2026-10-27T03:00:00Z');
      const chargeOf = (read: EvChargeRead) => {
        const reads: EvChargeRead[] = [];
        const charge: EvChargeToStop = { read: () => { reads.push(read); return read; } };
        return { reads, load: { kind: 'car', drawKW: 7, charge } satisfies SurplusOnlyLoad };
      };

      it('charges to its stop once, less its bookings from now on: the level holds what it has taken', () => {
        const { reads, load } = chargeOf({ kind: 'toward_stop', energyKWh: 30 });
        // A booking in progress since 00:00 (2 of its 3 kWh still ahead) and one of 2 kWh after it.
        const [ev] = takersOf(historyOf({ ev: tankHistory }), { ev: load }, [device({ id: 'ev', measuredPowerKw: 7 })],
          tasksOf(new Map([['ev', DEADLINE]]), [
            { deviceId: 'ev', startMs: NEXT_HOUR - HOUR_MS, endMs: NEXT_HOUR, plannedKWh: 3 },
            { deviceId: 'ev', startMs: NEXT_HOUR, endMs: DEADLINE, plannedKWh: 2 },
          ]));
        // Nothing before its deadline, and nothing sized while it cannot take.
        expect(ev?.take(NEXT_HOUR, DEADLINE, 10)).toBe(0);
        expect(ev?.take(DEADLINE, DEADLINE + HOUR_MS, 0)).toBe(0);
        expect(reads).toEqual([]);
        // 30 kWh less 2 and 2 booked: 26 kWh, over all days.
        expect(hourly(ev, DEADLINE, 6)).toEqual([7, 7, 7, 5, 0, 0]);
        expect(hourly(ev, DEADLINE + 24 * HOUR_MS, 1)).toEqual([0]);
        expect(reads).toHaveLength(1);
      });

      it('takes less what it still draws this hour without a task', () => {
        const { load } = chargeOf({ kind: 'toward_stop', energyKWh: 10 });
        const [ev] = takersOf(historyOf({}), { ev: load }, [device({ id: 'ev', measuredPowerKw: 6 })]);
        // 40 minutes left at 6 kW: 4 kWh of the 10.
        expect(hourly(ev, NEXT_HOUR, 2)).toEqual([6, 0]);
      });

      it('falls back to its daily history without a known stop', () => {
        const { load } = chargeOf({ kind: 'no_stop' });
        const [ev] = takersOf(historyOf({ ev: tankHistory }), { ev: load }, [device({ id: 'ev', measuredPowerKw: 0 })]);
        // The tank-like day: 6 kWh less 0.5 drawn today.
        expect(hourly(ev, LATER, 3)).toEqual([5.5, 0, 0]);
      });
    });
  });
});
