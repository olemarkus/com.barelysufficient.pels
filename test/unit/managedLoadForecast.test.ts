import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManagedLoadForecaster } from '../../lib/loadForecast/managedLoadForecast';
import type { DeviceHourlyEnergyRead, DeviceHourlyEnergySource, LearnedDayEnergy } from '../../lib/ports/deviceHourlyEnergy';
import type { EvChargeEnergySource } from '../../lib/ports/evChargeEnergy';
import type {
  ManagedLoadForecast, SurplusOnlyLoad, SurplusOnlyLoadSource,
} from '../../lib/ports/managedLoadForecast';
import type { TaskEnergyReservation, TaskReservationSource } from '../../lib/ports/taskReservations';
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

/** A car that has charged at 7 kW from 01:00 to 04:00 and drawn nothing at 00:00 and 05:00-07:00; other hours unknown. */
const carHistory: DeviceHourlyEnergyRead = {
  kind: 'learned',
  hourAt: (atMs) => {
    const hour = new Date(atMs).getUTCHours();
    if (hour >= 1 && hour < 4) return { meanKWh: 7, observedHours: 14 };
    return hour === 0 || (hour >= 5 && hour < 8) ? { meanKWh: 0, observedHours: 14 } : undefined;
  },
  day: undefined,
};

const noSurplusOnly: SurplusOnlyLoadSource = { read: () => new Map() };
const noEvCharge: EvChargeEnergySource = { energyKWh: () => { throw new Error('No car charges here'); } };

/** Smart tasks with these deadlines and bookings. */
const tasksOf = (
  deadlines: ReadonlyMap<string, number> = new Map(), energy: readonly TaskEnergyReservation[] = [],
): TaskReservationSource => ({
  read: () => ({ kind: 'ready', taskDeadlineMsByDeviceId: deadlines, energy, admission: [] }),
});

const historyOf = (reads: Record<string, DeviceHourlyEnergyRead>): DeviceHourlyEnergySource => ({
  read: (deviceId) => reads[deviceId] ?? { kind: 'insufficient_history' },
});

const forecastOf = (
  forecaster: ManagedLoadForecaster, devices: readonly DeviceSurfaces[], nowMs = NOW,
): ManagedLoadForecast => {
  const read = forecaster.read(nowMs, devices);
  if (read.kind !== 'ready') throw new Error('Expected a forecast');
  return read.forecast;
};

const ordinaryForecaster = (
  history: DeviceHourlyEnergySource, tasks: TaskReservationSource = tasksOf(),
): ManagedLoadForecaster => new ManagedLoadForecaster(history, tasks, noSurplusOnly, noEvCharge);

describe('managed load forecast', () => {
  let capture: LoggerCapture;
  beforeEach(() => { capture = captureLogger('info'); });
  afterEach(() => { capture.restore(); });

  it('takes a learned local hour for a later hour and the measured draw for the rest of the hour containing now', () => {
    const forecast = forecastOf(ordinaryForecaster(historyOf({ car: carHistory })), [
      device({ id: 'car', measuredPowerKw: 7 }),
      device({ id: 'heater', measuredPowerKw: 1.5 }),
    ]);
    expect(forecast.drawKW(NOW, NEXT_HOUR)).toBe(8.5);
    expect(forecast.energyKWh(NOW, NEXT_HOUR)).toBeCloseTo(8.5 * 40 / 60, 12);
    // A span cut later in the same hour still keeps what is drawing now.
    expect(forecast.drawKW(NEXT_HOUR - HOUR_MS / 4, NEXT_HOUR)).toBe(8.5);
    expect(forecast.drawKW(NEXT_HOUR, NEXT_HOUR + HOUR_MS)).toBe(8.5);
    expect(forecast.drawKW(LATER, LATER + HOUR_MS)).toBe(1.5);
    expect(forecast.energyKWh(LATER, LATER + HOUR_MS / 4)).toBe(0.375);
    // A local hour without enough history of its own keeps the measured draw.
    expect(forecast.drawKW(LATER + 3 * HOUR_MS, LATER + 4 * HOUR_MS)).toBe(8.5);
    expect(forecast.surplusTakers).toEqual([]);
  });

  it('keeps the measured draw for every span while a device has too little history', () => {
    const forecast = forecastOf(ordinaryForecaster(historyOf({})), [device({ id: 'car', measuredPowerKw: 7 })]);
    expect(forecast.drawKW(LATER, LATER + HOUR_MS)).toBe(7);
    expect(forecast.energyKWh(LATER, LATER + HOUR_MS)).toBe(7);
    expect(capture.findEvent('managed_load_history_unavailable')).toBeUndefined();
  });

  it('keeps the measured draw while the history cannot be read, and logs that once per outage', () => {
    let reads: Record<string, DeviceHourlyEnergyRead> = { car: { kind: 'unavailable' }, heater: { kind: 'unavailable' } };
    const forecaster = ordinaryForecaster({ read: (deviceId) => reads[deviceId] ?? { kind: 'unavailable' } });
    const devices = [device({ id: 'car', measuredPowerKw: 7 }), device({ id: 'heater', measuredPowerKw: 1 })];
    expect(forecastOf(forecaster, devices).drawKW(LATER, LATER + HOUR_MS)).toBe(8);
    forecastOf(forecaster, devices);
    expect(capture.findEvents('managed_load_history_unavailable')).toEqual([
      expect.objectContaining({ devices: 2 }),
    ]);
    reads = { car: carHistory, heater: { kind: 'insufficient_history' } };
    expect(forecastOf(forecaster, devices).drawKW(LATER, LATER + HOUR_MS)).toBe(1);
    reads = { car: { kind: 'unavailable' } };
    forecastOf(forecaster, devices);
    expect(capture.findEvents('managed_load_history_unavailable')).toHaveLength(2);
  });

  it('leaves out storage, generation, unmanaged loads and unmetered loads', () => {
    const learned: DeviceHourlyEnergyRead = {
      kind: 'learned', hourAt: () => ({ meanKWh: 5, observedHours: 14 }), day: undefined,
    };
    const forecast = forecastOf(ordinaryForecaster(historyOf({
      battery: learned, unmanaged: learned, unmetered: learned,
    })), [
      device({ id: 'battery', isBatteryOrSolar: true, measuredPowerKw: 3 }),
      device({ id: 'unmanaged', managed: false, measuredPowerKw: 2 }),
      device({ id: 'unmetered' }),
      device({ id: 'heater', measuredPowerKw: 1 }),
    ]);
    expect(forecast.drawKW(NOW, NEXT_HOUR)).toBe(1);
    expect(forecast.drawKW(LATER, LATER + HOUR_MS)).toBe(1);
  });

  it('waits while a Smart task has not settled its bookings, and reads tasks for the managed members', () => {
    const asked: ReadonlySet<string>[] = [];
    const forecaster = new ManagedLoadForecaster(historyOf({}), {
      read: (_nowMs, ids) => { asked.push(ids); return { kind: 'waiting' }; },
    }, noSurplusOnly, noEvCharge);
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

    it('takes its bookings before its deadline: as energy, never as draw occupying import room', () => {
      expect(forecast().drawKW(NOW, NEXT_HOUR)).toBe(1.5);
      expect(forecast().energyKWh(NOW, NEXT_HOUR)).toBeCloseTo(1.5 * 40 / 60, 12);
      // The car's history charges at 7 kW from 01:00; before the deadline only its 4 kWh booking counts.
      expect(forecast().drawKW(NEXT_HOUR, NEXT_HOUR + HOUR_MS)).toBe(1.5);
      expect(forecast().energyKWh(NEXT_HOUR, NEXT_HOUR + HOUR_MS)).toBe(5.5);
      expect(forecast().energyKWh(NEXT_HOUR, NEXT_HOUR + HOUR_MS / 4)).toBe(1.375);
      expect(forecast().drawKW(DEADLINE - HOUR_MS / 4, DEADLINE)).toBe(1.5);
    });

    it('takes its learned mean from its deadline on, and its measured draw where no hour is learned', () => {
      expect(forecast().drawKW(DEADLINE, DEADLINE + HOUR_MS)).toBe(8.5);
      expect(forecast().energyKWh(DEADLINE, DEADLINE + HOUR_MS)).toBe(8.5);
      expect(forecast().drawKW(LATER, LATER + HOUR_MS)).toBe(1.5);
      expect(forecast().drawKW(LATER + 3 * HOUR_MS, LATER + 4 * HOUR_MS)).toBe(8.5);
    });

    it('counts only the part of a span after its deadline', () => {
      const deadline = DEADLINE + HOUR_MS / 4;
      const split = forecastOf(
        ordinaryForecaster(historyOf({ car: carHistory }), tasksOf(new Map([['car', deadline]]))), devices,
      );
      // 03:00-04:00 is a learned 7 kWh hour; only 45 minutes of it are after 03:15.
      expect(split.energyKWh(DEADLINE, DEADLINE + HOUR_MS)).toBeCloseTo(1.5 + 7 * 0.75, 12);
      expect(split.drawKW(DEADLINE, DEADLINE + HOUR_MS)).toBeCloseTo(1.5 + 7 * 0.75, 12);
      expect(split.energyKWh(DEADLINE, deadline)).toBe(0.375);
    });

    it('leaves the devices without a task as they were', () => {
      const heaterHistory: DeviceHourlyEnergyRead = {
        kind: 'learned', hourAt: () => ({ meanKWh: 2, observedHours: 14 }), day: undefined,
      };
      const history = historyOf({ car: carHistory, heater: heaterHistory });
      const alone = forecastOf(ordinaryForecaster(history), [devices[1]]);
      const beside = forecastOf(ordinaryForecaster(history, tasksOf(new Map([['car', LATER + 6 * HOUR_MS]]))), devices);
      for (const startMs of [NOW, NEXT_HOUR, DEADLINE, LATER]) {
        expect(beside.drawKW(startMs, startMs + HOUR_MS / 2)).toBe(alone.drawKW(startMs, startMs + HOUR_MS / 2));
      }
    });
  });

  describe('a device that runs only on solar surplus', () => {
    const heater = device({ id: 'heater', measuredPowerKw: 1.5 });
    const surplusOnly = (loads: Record<string, SurplusOnlyLoad>): SurplusOnlyLoadSource => ({
      read: (deviceIds) => new Map(Object.entries(loads).filter(([id]) => deviceIds.has(id))),
    });
    const dailyHistory = (drawKW: number): SurplusOnlyLoad => ({ drawKW, fill: { kind: 'daily_history' } });
    /** A tank that draws 6 kWh a day, 0.5 kWh of it in the complete hours of today. */
    const dayStartAt = (atMs: number) => Math.floor(atMs / (24 * HOUR_MS)) * 24 * HOUR_MS;
    const tankDay: LearnedDayEnergy = { meanKWh: 6, todayStartMs: dayStartAt(NOW), todayKWh: 0.5, dayStartAt };
    const tankHistory: DeviceHourlyEnergyRead = {
      kind: 'learned', hourAt: () => ({ meanKWh: 0.25, observedHours: 14 }), day: tankDay,
    };

    it('is no fixed demand after the hour containing now: it takes surplus from the next hour on', () => {
      const forecast = forecastOf(new ManagedLoadForecaster(
        historyOf({ tank: tankHistory }), tasksOf(), surplusOnly({ tank: dailyHistory(2) }), noEvCharge,
      ), [heater, device({ id: 'tank', measuredPowerKw: 0.3 })]);
      expect(forecast.drawKW(NOW, NEXT_HOUR)).toBe(1.8);
      expect(forecast.drawKW(LATER, LATER + HOUR_MS)).toBe(1.5);
      expect(forecast.surplusTakers).toEqual([
        expect.objectContaining({ deviceId: 'tank', maxDrawKW: 2, takesFromMs: NEXT_HOUR }),
      ]);
    });

    it('spends its daily history per local day, today less what it has drawn already', () => {
      const forecast = forecastOf(new ManagedLoadForecaster(
        historyOf({ tank: tankHistory }), tasksOf(), surplusOnly({ tank: dailyHistory(2) }), noEvCharge,
      ), [device({ id: 'tank', measuredPowerKw: 0.3 })]);
      const [tank] = forecast.surplusTakers;
      // Today: 6 kWh less 0.5 drawn and the hour containing now at its measured 0.3 kW.
      expect(tank?.budgetAt(LATER)).toEqual({ startsAtMs: Date.parse('2026-10-27T00:00:00Z'), energyKWh: expect.closeTo(5.2, 12) });
      expect(tank?.budgetAt(LATER + 20 * HOUR_MS)).toEqual({ startsAtMs: Date.parse('2026-10-28T00:00:00Z'), energyKWh: 6 });
    });

    it('takes surplus without a bound while its history has no learned day', () => {
      const forecast = forecastOf(new ManagedLoadForecaster(
        historyOf({ tank: carHistory }), tasksOf(), surplusOnly({ tank: dailyHistory(2) }), noEvCharge,
      ), [device({ id: 'tank', measuredPowerKw: 0 })]);
      expect(forecast.surplusTakers[0]?.budgetAt(LATER)).toEqual({ startsAtMs: NEXT_HOUR, energyKWh: Infinity });
    });

    it('charges a car to its stop level: one budget, less what it draws before it takes surplus', () => {
      const charge = { carId: 'car-1', associatedCarId: 'car-1', levelPercent: 40, stopPercent: 80 };
      const sized: Parameters<EvChargeEnergySource['energyKWh']>[] = [];
      const evCharge: EvChargeEnergySource = { energyKWh: (...args) => { sized.push(args); return 30; } };
      // A Smart task books 4 kWh for it before its 03:00 deadline.
      const deadline = Date.parse('2026-10-27T03:00:00Z');
      const forecast = forecastOf(new ManagedLoadForecaster(
        historyOf({}),
        tasksOf(new Map([['ev', deadline]]), [{ deviceId: 'ev', startMs: NEXT_HOUR, endMs: deadline, plannedKWh: 4 }]),
        surplusOnly({ ev: { drawKW: 7, fill: { kind: 'car_charge', charge } } }),
        evCharge,
      ), [device({ id: 'ev', measuredPowerKw: 7 })]);
      const [ev] = forecast.surplusTakers;
      expect(sized).toEqual([['ev', charge]]);
      expect(ev?.takesFromMs).toBe(deadline);
      expect(ev?.budgetAt(deadline)).toEqual({ startsAtMs: deadline, energyKWh: 26 });
      expect(ev?.budgetAt(deadline + 30 * HOUR_MS)).toEqual({ startsAtMs: deadline, energyKWh: 26 });
    });
  });
});
