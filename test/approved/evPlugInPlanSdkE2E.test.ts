/**
 * SDK-boundary e2e: a charging task that exists before the car is plugged in books
 * the same hours as one created afterwards.
 *
 * The charger has already reached 16 A. A car that has just been plugged in draws
 * almost nothing for the first seconds, which says nothing about what it will take.
 * Only the Homey SDK seam is mocked; assertions read the saved plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { createActivePlanStore } from '../../lib/objectives/deferredObjectives/activePlanStore';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_ENABLED,
  CONTROLLABLE_DEVICES,
  DAILY_BUDGET_ENABLED,
  DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_TARGET_POWER_REACHABILITY,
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
const START = DAY + 10 * HOUR_MS + 5 * 60_000;
const CHARGER = 'plug-in-charger';
const VOLTS = 230;
const CURRENT_PATH = `manager/devices/device/${CHARGER}/capability/target_charger_current`;
const PHASES = ['measure_current.l1', 'measure_current.l2', 'measure_current.l3'];

type App = ReturnType<typeof createApp>;

const bookings = (app: App) => Object.fromEntries(
  (createActivePlanStore(app.getUserdataDatabase()).read()?.plansByDeviceId[CHARGER]?.latest?.hours ?? [])
    .filter((hour) => hour.plannedKWh > 0)
    .map((hour) => [(hour.startsAtMs - DAY) / HOUR_MS, Math.round(hour.plannedKWh * 10) / 10]),
);

const advance = async (minutes: number): Promise<void> => {
  for (let step = 0; step < minutes * 6; step += 1) {
    await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
  }
};

const boot = async (prices: Record<number, number>, percent: number) => {
  const charger = new MockDevice(CHARGER, 'Charger', [
    'onoff', 'measure_battery', 'measure_power', 'target_charger_current',
    'evcharger_charging', 'evcharger_charging_state', ...PHASES,
  ], 'evcharger');
  charger.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
  charger.setCapabilityMetadata('target_charger_current', { units: 'A', min: 0, max: 16, step: 1, setable: true });
  const setSession = async (state: string, amps: number, drawA: number): Promise<void> => {
    await charger.setCapabilityValue('target_charger_current', amps);
    await charger.setCapabilityValue('evcharger_charging', state === 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging_state', state);
    await charger.setCapabilityValue('measure_power', drawA * VOLTS);
    await charger.setCapabilityValue(PHASES[0]!, drawA);
    await charger.setCapabilityValue(PHASES[1]!, 0);
    await charger.setCapabilityValue(PHASES[2]!, 0);
  };
  await charger.setCapabilityValue('onoff', true);
  await charger.setCapabilityValue('measure_battery', percent);
  await setSession('plugged_in_paused', 6, 0);
  setMockDrivers({ ev: new MockDriver('ev', [charger]) });

  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    if (path !== CURRENT_PATH) return;
    const amps = Number((body as { value?: unknown }).value);
    await setSession(amps >= 6 ? 'plugged_in_charging' : 'plugged_in_paused', amps, amps >= 6 ? amps : 0);
  });

  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_ENABLED, false);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(DAILY_BUDGET_ENABLED, false);
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, { [CHARGER]: true });
  settings.set(CONTROLLABLE_DEVICES, { [CHARGER]: true });
  settings.set(NATIVE_EV_WIRING_DEVICES, { [CHARGER]: true });
  settings.set(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
  settings.set(DEVICE_TARGET_POWER_CONFIGS, {
    [CHARGER]: { enabled: true, preset: 'ev_charger_1_phase', max: 16 * VOLTS },
  });
  settings.set(DEVICE_TARGET_POWER_REACHABILITY, {
    [CHARGER]: {
      profileFingerprint: 'ev_charger_1_phase:off=0,6a=1380,8a=1840,10a=2300,12a=2760,14a=3220,16a=3680',
      maxReachedPowerW: 16 * VOLTS,
      probeFailureCount: 0,
    },
  });
  seedHourlyFlowPricesForTests(DAY, Array.from({ length: 24 }, (_, hour) => prices[hour] ?? 30));
  seedStoredPowerTrackerForTests({
    objectiveProfiles: {
      [CHARGER]: {
        updatedAtMs: START,
        lastSample: { observedAtMs: START, value: percent },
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
  const refresh = () => api.ui_refresh_devices({ homey: app.homey });
  const addTask = async (): Promise<void> => {
    const add = mockHomeyInstance.flow._actionCardListeners.set_ev_charge_deadline;
    await expect(add({ device: { id: CHARGER }, target_percent: 80, ready_by: '18:00' })).resolves.toBe(true);
  };
  const reportBattery = async (level: number): Promise<void> => {
    await charger.setCapabilityValue('measure_battery', level);
    await refresh();
  };
  return { app, charger, setSession, refresh, addTask, reportBattery };
};

describe('charging task planned at plug-in', () => {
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

  // 10 percentage points is 3.45 kWh: one hour at 16 A, three at 6 A.
  const RISING_TO_CHEAP = { 11: 8, 12: 6, 13: 4, 14: 2, 15: 9, 16: 9 };

  it('books a task created while the charger is paused at the current it has reached', async () => {
    const { app, addTask } = await boot(RISING_TO_CHEAP, 70);
    await addTask();
    await advance(3);
    expect(bookings(app)).toEqual({ 14: 3.5 });
  }, 60_000);

  it('books the same hour when the car is plugged in after the task was created', async () => {
    const { app, setSession, refresh, addTask, reportBattery } = await boot(RISING_TO_CHEAP, 80);
    await addTask();
    await advance(3);
    expect(bookings(app)).toEqual({});

    await setSession('plugged_out', 6, 0);
    await refresh();
    await advance(5);
    // The charger starts by itself at 6 A; the car has not begun to draw.
    await setSession('plugged_in_charging', 6, 0.24);
    await reportBattery(70);
    await advance(3);
    const atPlugIn = bookings(app);
    await advance(60);
    expect({ atPlugIn, afterHourlyReplan: bookings(app) })
      .toEqual({ atPlugIn: { 14: 3.5 }, afterHourlyReplan: { 14: 3.5 } });
  }, 60_000);

  it('joins an hour added to a saved plan to its charging run', async () => {
    const { app, addTask, reportBattery } = await boot({ 12: 1, 13: 1, 14: 1.2, 15: 1.2, 16: 1.1 }, 60);
    await addTask();
    await advance(3);
    expect(Object.keys(bookings(app))).toEqual(['12', '13']);

    await reportBattery(55);
    await advance(60);
    expect(Object.keys(bookings(app))).toEqual(['12', '13', '14']);
  }, 60_000);
});
