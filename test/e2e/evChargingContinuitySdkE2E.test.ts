import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { createActivePlanStore } from '../../lib/objectives/deferredObjectives/activePlanStore';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  DAILY_BUDGET_ENABLED,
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
const CHARGER = 'continuity-charger';

const savedPlan = (app: ReturnType<typeof createApp>) => (
  createActivePlanStore(app.getUserdataDatabase()).read()?.plansByDeviceId[CHARGER]
);

const chargingStarts = (app: ReturnType<typeof createApp>) => savedPlan(app)?.latest?.hours
  .filter((hour) => hour.plannedKWh > 0 && hour.endsAtMs > START)
  .map((hour) => hour.startsAtMs);

const advanceMinutes = async (minutes: number): Promise<void> => {
  for (let minute = 0; minute < minutes; minute += 1) {
    await vi.advanceTimersByTimeAsync(60_000);
    await drainPending();
  }
};

const bootCharger = async () => {
  const charger = new MockDevice(CHARGER, 'Continuity charger',
    ['measure_battery', 'measure_power', 'evcharger_charging', 'evcharger_charging_state'], 'evcharger');
  await charger.setCapabilityValue('measure_battery', 40);
  await charger.setCapabilityValue('measure_power', 0);
  await charger.setCapabilityValue('evcharger_charging', false);
  await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_paused');
  setMockDrivers({ ev: new MockDriver('ev', [charger]) });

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
  settings.set(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
  seedHourlyFlowPricesForTests(DAY, Array.from({ length: 24 }, (_, hour) => {
    if ([11, 12, 14, 15].includes(hour)) return 1;
    return hour === 13 ? 1.2 : 30;
  }));
  // Four hours at the 1.38 kW floor charges 16 percentage points.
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
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/energy/live'
      ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 500 } }] }
      : originalGet(path)
  ));
  const app = createApp();
  await app.onInit();
  return { app, charger };
};

describe('EV charging continuity through Add charging task', () => {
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

  it('books one run and keeps its start when the :58 replan needs one hour less', async () => {
    const { app, charger } = await bootCharger();
    const addTask = mockHomeyInstance.flow._actionCardListeners.set_ev_charge_deadline;
    await expect(addTask({ device: { id: CHARGER }, target_percent: 56, ready_by: '18:00' })).resolves.toBe(true);
    await advanceMinutes(6);

    expect(savedPlan(app)).toMatchObject({ pending: false, latest: { revision: 1 } });
    expect(chargingStarts(app)).toEqual([11, 12, 13, 14].map((hour) => DAY + hour * HOUR_MS));
    expect(savedPlan(app)?.original?.chargingContinuity).toMatchObject({ breaksAvoided: 1 });

    // Charge already received makes one less hour necessary. The preceding
    // out-of-run slot and the dear bridge slot must keep their original roles.
    await charger.setCapabilityValue('measure_battery', 44);
    await api.ui_refresh_devices({ homey: app.homey });
    await advanceMinutes(3);

    expect(chargingStarts(app)).toEqual([11, 12, 13].map((hour) => DAY + hour * HOUR_MS));
    expect(savedPlan(app)?.latest?.hours.filter((hour) => hour.plannedKWh > 0)
      .every((hour) => hour.keepCharging)).toBe(true);
    expect(mockHomeyInstance.flow._triggerCardTriggers.deadline_plan_changed?.at(-1)).toMatchObject({
      tokens: { planned_hours: 3, projected_finish_local_time: '14:00' },
      state: { deviceId: CHARGER },
    });
  });
});
