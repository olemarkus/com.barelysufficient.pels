/**
 * SDK-boundary e2e: a stepped charger keeps its energy for the cheaper booked
 * hours ahead.
 *
 * A charging task planned at the charger's 6 A floor books dearer hours now and
 * cheap hours later. The room allows 16 A. In a dear booked hour the charger may
 * climb until what is left fits the cheaper booked hours at the highest current it
 * has reached; then PELS holds it at its lowest step (6 A) instead of stopping it.
 * In the cheapest hour it climbs again.
 * "Avoid charging breaks" joins the bookings into one run; the same rule applies.
 *
 * Nothing internal is mocked: the charger, the battery level, the prices and the
 * home total arrive through the Homey SDK seam; the assertions read the
 * capabilities PELS writes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { createActivePlanStore } from '../../lib/objectives/deferredObjectives/activePlanStore';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  DAILY_BUDGET_ENABLED,
  DEVICE_TARGET_POWER_CONFIGS,
  EV_CHARGING_SESSION_SMOOTHING,
  MANAGED_DEVICES,
  NATIVE_EV_WIRING_DEVICES,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp, seedStoredPowerTrackerForTests } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const DAY = Date.UTC(2026, 0, 2);
const HOUR_MS = 3_600_000;
const START = DAY + 10 * HOUR_MS + 50 * 60_000;
const CHARGER = 'stepped-charger';
const VOLTS = 230;
const KWH_PER_PERCENT = 0.345;
const DEVICE_PATH = `manager/devices/device/${CHARGER}/capability/`;

const savedPlan = (app: ReturnType<typeof createApp>) => (
  createActivePlanStore(app.getUserdataDatabase()).read()?.plansByDeviceId[CHARGER]
);

const bookedHourStarts = (app: ReturnType<typeof createApp>) => (savedPlan(app)?.latest?.hours ?? [])
  .filter((hour) => hour.plannedKWh > 0)
  .map((hour) => (hour.startsAtMs - DAY) / HOUR_MS);

const advanceMinutes = async (minutes: number): Promise<void> => {
  for (let minute = 0; minute < minutes; minute += 1) {
    await vi.advanceTimersByTimeAsync(60_000);
    await drainPending();
  }
};

const DEFAULT_PRICES: Record<number, number> = { 11: 1.9, 12: 2, 13: 2.1, 14: 1, 15: 1.95 };

const bootCharger = async (avoidBreaks: boolean, prices = DEFAULT_PRICES) => {
  const charger = new MockDevice(CHARGER, 'Stepped charger', [
    'onoff', 'measure_battery', 'measure_power', 'target_charger_current',
    'evcharger_charging', 'evcharger_charging_state',
  ], 'evcharger');
  charger.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
  charger.setCapabilityMetadata('target_charger_current', { units: 'A', min: 0, max: 16, step: 1, setable: true });
  await charger.setCapabilityValue('onoff', true);
  await charger.setCapabilityValue('measure_battery', 40);
  await charger.setCapabilityValue('measure_power', 0);
  await charger.setCapabilityValue('target_charger_current', 6);
  await charger.setCapabilityValue('evcharger_charging', false);
  await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_paused');
  setMockDrivers({ ev: new MockDriver('ev', [charger]) });

  // Like the Easee cloud: below 6 A pauses the session, 6 A or more charges at that current.
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    if (path !== `${DEVICE_PATH}target_charger_current`) return;
    const amps = Number((body as { value?: unknown }).value);
    const charging = amps >= 6;
    await charger.setCapabilityValue('evcharger_charging', charging);
    await charger.setCapabilityValue('evcharger_charging_state', charging ? 'plugged_in_charging' : 'plugged_in_paused');
    await charger.setCapabilityValue('measure_power', charging ? amps * VOLTS : 0);
  });

  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_LIMIT_KW, 20);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(DAILY_BUDGET_ENABLED, false);
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, { [CHARGER]: true });
  settings.set(CONTROLLABLE_DEVICES, { [CHARGER]: true });
  settings.set(NATIVE_EV_WIRING_DEVICES, { [CHARGER]: true });
  settings.set(DEVICE_TARGET_POWER_CONFIGS, {
    [CHARGER]: { enabled: true, preset: 'ev_charger_1_phase', max: 16 * VOLTS },
  });
  if (avoidBreaks) settings.set(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
  // The four cheapest hours are 11, 12, 14 and 15, with a slightly dearer gap at 13.
  // Bridging that gap costs less by dropping 15 than by dropping 11, so the joined
  // run is 11-14. 14:00 costs about half of 11:00.
  seedHourlyFlowPricesForTests(DAY, Array.from({ length: 24 }, (_, hour) => prices[hour] ?? 30));
  // Four hours at the 1.38 kW floor (6 A) charges 16 percentage points.
  seedStoredPowerTrackerForTests({
    objectiveProfiles: {
      [CHARGER]: {
        updatedAtMs: START,
        lastSample: { observedAtMs: START, value: 40 },
        kwhPerUnit: {
          sampleCount: 8, mean: 0.345, m2: 0, min: 0.345, max: 0.345, confidence: 'high', lastUpdatedMs: START,
        },
        acceptedSamples: 8,
        rejectedSamples: 0,
      },
    },
  });

  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path !== 'manager/energy/live') return originalGet(path);
    const chargerW = Number(await charger.getCapabilityValue('measure_power') ?? 0);
    return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 500 + chargerW } }] };
  });
  const app = createApp();
  await app.onInit();
  const addTask = mockHomeyInstance.flow._actionCardListeners.set_ev_charge_deadline;
  await expect(addTask({ device: { id: CHARGER }, target_percent: 56, ready_by: '18:00' })).resolves.toBe(true);
  return { app, charger };
};

const readCharger = async (charger: MockDevice) => ({
  charging: await charger.getCapabilityValue('evcharger_charging'),
  amps: Number(await charger.getCapabilityValue('target_charger_current')),
});

const reportBattery = async (app: ReturnType<typeof createApp>, charger: MockDevice, percent: number) => {
  await charger.setCapabilityValue('measure_battery', percent);
  await api.ui_refresh_devices({ homey: app.homey });
};

// The car's level follows the energy the charger delivers, so the learned kWh per percent stays true.
class Car {
  constructor(public percent: number) {}

  chargeOneMinute(amps: number): void { this.percent += (amps * VOLTS) / 60_000 / KWH_PER_PERCENT; }
}

const chargeMinutes = async (
  app: ReturnType<typeof createApp>, charger: MockDevice, car: Car, minutes: number,
): Promise<void> => {
  for (let minute = 0; minute < minutes; minute += 1) {
    const { charging, amps } = await readCharger(charger);
    if (charging) car.chargeOneMinute(amps);
    const level = Math.floor(car.percent);
    const changed = level !== await charger.getCapabilityValue('measure_battery');
    await Promise.all([changed ? reportBattery(app, charger, level) : undefined, advanceMinutes(1)]);
  }
};

describe('stepped charger keeps energy for cheaper booked hours ahead', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'Date', 'setTimeout', 'setInterval', 'setImmediate',
        'clearTimeout', 'clearInterval', 'clearImmediate', 'performance',
      ],
    });
    vi.setSystemTime(START);
    resetMockHomey();
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    { avoidBreaks: false, booked: [11, 12, 14, 15] },
    { avoidBreaks: true, booked: [11, 12, 13, 14] },
  ])('holds a dear hour at the lowest step once cheaper hours cover the rest (avoid breaks: $avoidBreaks)', async ({
    avoidBreaks, booked,
  }) => {
    const { app, charger } = await bootCharger(avoidBreaks);
    const car = new Car(40);
    await chargeMinutes(app, charger, car, 25);

    expect(bookedHourStarts(app)).toEqual(booked);
    // 11:15: 14:00 alone cannot hold what is left, so the charger may climb above its booked 6 A.
    const behind = await readCharger(charger);
    expect(behind.charging).toBe(true);
    expect(behind.amps).toBeGreaterThan(6);

    // 12:05: the rest fits 14:00, much cheaper: the charger drops to its lowest step, without a break.
    await chargeMinutes(app, charger, car, 50);
    expect(await readCharger(charger)).toEqual({ charging: true, amps: 6 });

    // 14:08, the cheapest hour. Nothing cheaper lies ahead, so a charger with work left
    // climbs; the unbroken run has finished the task at its lowest step by then.
    await chargeMinutes(app, charger, car, 123);
    const cheapest = await readCharger(charger);
    if (avoidBreaks) expect(car.percent).toBeGreaterThanOrEqual(56);
    else expect(cheapest.amps).toBeGreaterThan(6);
  }, 60_000);

  it('keeps the work for the cheap hours once the charger has reached a higher maximum', async () => {
    // Booked at the 6 A the charger has reached: two dear hours and two cheap ones.
    const { app, charger } = await bootCharger(false, { 11: 2, 12: 2, 14: 1, 15: 1 });
    const car = new Car(40);
    await chargeMinutes(app, charger, car, 15);
    expect(bookedHourStarts(app)).toEqual([11, 12, 14, 15]);

    // By 12:05 the charger has reached far more than 6 A, and what is left fits 14:00
    // and 15:00. The 12:00 booking, made for a slower charger, is no longer needed.
    await chargeMinutes(app, charger, car, 60);
    expect(await readCharger(charger)).toEqual({ charging: true, amps: 6 });

    await chargeMinutes(app, charger, car, 50);
    expect(await readCharger(charger)).toEqual({ charging: true, amps: 6 });

    // The :58 replan has enough booked energy in the cheap hours, so it leaves 13:00 unbooked.
    await chargeMinutes(app, charger, car, 20);
    expect(await readCharger(charger)).toEqual({ charging: false, amps: 0 });

    await chargeMinutes(app, charger, car, 60);
    const cheap = await readCharger(charger);
    expect(cheap.charging).toBe(true);
    expect(cheap.amps).toBeGreaterThan(6);

    await chargeMinutes(app, charger, car, 40);
    expect(car.percent).toBeGreaterThanOrEqual(56);
  }, 60_000);
});
