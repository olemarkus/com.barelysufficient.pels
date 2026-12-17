/**
 * SDK-boundary e2e for a temperature smart task on a thermostat PELS has never
 * seen heat. Every mode holds the room below its current temperature, so the
 * heater never runs and no energy per degree is ever learned. Without a rate
 * nothing can be allocated; the task heats toward its own target instead, which
 * is also what produces the readings the rate is learned from.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  MANAGED_DEVICES,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = Date.UTC(2026, 10, 14);
const NOW_MS = DAY_MS + 13 * HOUR_MS + 50 * 60 * 1000;
const THERMOSTAT_ID = 'living-room-thermostat';
const MODE_TARGET_C = 10;
const TASK_TARGET_C = 21;
const TARGET_PATH = `manager/devices/device/${THERMOSTAT_ID}/capability/target_temperature`;

const seedSettings = (): void => {
  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_LIMIT_KW, 10);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set('daily_budget_enabled', false);
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, { [THERMOSTAT_ID]: true });
  settings.set(CONTROLLABLE_DEVICES, { [THERMOSTAT_ID]: true });
  settings.set('mode_device_targets', { Home: { [THERMOSTAT_ID]: MODE_TARGET_C } });
  seedHourlyFlowPricesForTests(DAY_MS, Array.from({ length: 24 }, () => 70));
  settings.set(`deferred_objective.${THERMOSTAT_ID}`, {
    enabled: true,
    kind: 'temperature',
    enforcement: 'soft',
    targetTemperatureC: TASK_TARGET_C,
    deadlineAtMs: DAY_MS + 17 * HOUR_MS,
  });
};

describe('smart task on a thermostat with no learned rate (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(NOW_MS);
    resetMockHomey();
    setMockDrivers({});
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['user task', 'mode preparation'])('heats toward the target during %s', async (source) => {
    seedSettings();
    const { settings, flow } = mockHomeyInstance;
    if (source === 'mode preparation') {
      vi.setSystemTime(DAY_MS + 15 * HOUR_MS - 5 * 60_000);
      settings.unset(`deferred_objective.${THERMOSTAT_ID}`);
      settings.set(OPERATING_MODE_SETTING, 'Night');
      settings.set('temperature_control_modes', { [THERMOSTAT_ID]: 'update_mode' });
      settings.set('mode_device_targets', {
        Night: { [THERMOSTAT_ID]: MODE_TARGET_C }, Home: { [THERMOSTAT_ID]: TASK_TARGET_C },
      });
      settings.set('schedule.afternoon', {
        id: 'afternoon', name: 'Afternoon', enabled: true, at: '17:00',
        repeat: { type: 'once', date: '2026-11-14' }, condition: { type: 'include', modes: ['Night'] },
        action: { type: 'mode', mode: 'Home', prepare: true },
      });
    }
    const thermostat = new MockDevice(THERMOSTAT_ID, 'Thermostat living room',
      ['onoff', 'measure_power', 'measure_temperature', 'target_temperature'], 'thermostat');
    thermostat.setCapabilityMetadata('target_temperature', { min: 4, max: 40, step: 0.5 });
    await thermostat.setCapabilityValue('onoff', true);
    await thermostat.setCapabilityValue('measure_power', 0);
    await thermostat.setCapabilityValue('measure_temperature', 13.3);
    await thermostat.setCapabilityValue('target_temperature', MODE_TARGET_C);
    setMockDrivers({ thermostats: new MockDriver('thermostats', [thermostat]) });
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
      path === 'manager/energy/live'
        ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 500 } }] }
        : originalGet(path)
    ));
    const writes = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();
    for (let minute = 0; minute < 3; minute += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      await drainPending();
    }

    if (source === 'mode preparation') {
      const condition = flow._conditionCardListeners.is_preparing_operating_mode;
      const started = () => flow._triggerCardTriggers.mode_preparation_started ?? [];
      const finished = () => flow._triggerCardTriggers.mode_preparation_finished ?? [];
      const event = { tokens: { mode: 'Home' }, state: {} };
      await expect(condition({ mode: 'Home' })).resolves.toBe(false);
      expect(started()).toEqual([]);
      const homey = mockHomeyInstance as never;
      const userGoals = () => api.ui_deferred_objective_settings({ homey });
      expect((await userGoals()).objectivesByDeviceId[THERMOSTAT_ID]).toBeUndefined();
      expect(writes).not.toHaveBeenCalledWith(TARGET_PATH, pelsCapabilityWrite(TASK_TARGET_C));
      for (let minute = 0; minute < 5; minute += 1) {
        await vi.advanceTimersByTimeAsync(60_000);
        await drainPending();
      }
      const preview = await api.ui_devices({ homey, query: { modePreparation: 'next' } });
      expect(preview.schedules).toMatchObject({
        ok: true, data: { preparationPlan: {
          scheduleId: 'afternoon', destinationMode: 'Home',
          devices: [{ deviceId: THERMOSTAT_ID, targetC: TASK_TARGET_C }],
        } },
      });
      expect((await userGoals()).objectivesByDeviceId[THERMOSTAT_ID]).toBeUndefined();
      expect(settings.get(OPERATING_MODE_SETTING)).toBe('Night');
      expect(settings.get('mode_device_targets')).toEqual({
        Night: { [THERMOSTAT_ID]: MODE_TARGET_C }, Home: { [THERMOSTAT_ID]: TASK_TARGET_C },
      });
      expect(writes).toHaveBeenCalledWith(TARGET_PATH, pelsCapabilityWrite(TASK_TARGET_C));
      await expect(condition({ mode: 'Home' })).resolves.toBe(true);
      expect(started()).toEqual([event]);
      expect(finished()).toEqual([]);
      vi.setSystemTime(DAY_MS + 17 * HOUR_MS - 5_000);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(settings.get(OPERATING_MODE_SETTING)).toBe('Home');
      await expect(condition({ mode: 'Home' })).resolves.toBe(false);
      expect(started()).toEqual([event]);
      expect(finished()).toEqual([event]);
    }
    expect(writes).toHaveBeenCalledWith(TARGET_PATH, pelsCapabilityWrite(TASK_TARGET_C));
  });
});
