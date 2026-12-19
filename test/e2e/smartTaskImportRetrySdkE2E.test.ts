import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { buildSettingsUiBootstrap } from '../../setup/settingsUiApi';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, DEBUG_LOGGING_TOPICS,
  MANAGED_DEVICES, OPERATING_MODE_SETTING, PER_DEVICE_OBJECTIVE_KEY_PREFIX,
} from '../../lib/utils/settingsKeys';

const HOUR_MS = 3_600_000;
const DAY_MS = Date.UTC(2026, 10, 6);
const RELAY = 'water-heater-relay';
const TASK_KEY = `${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${RELAY}`;
const homey = () => mockHomeyInstance as never;
const task = {
  enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 4, deadlineAtMs: DAY_MS + 8 * HOUR_MS,
} as const;

type LoggedEvent = { event?: string; deviceId?: string; reason?: string };

// Settings, Homey inventory, Flow-source prices and the clock drive the real
// app. The stored task's settings read fails at boot, so the user goal import
// cannot finish and Smart tasks start paused.
const bootWithUnreadableTask = async () => {
  const { settings } = mockHomeyInstance;
  settings.set(DEBUG_LOGGING_TOPICS, ['deferred_objectives']);
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_LIMIT_KW, 5);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set('daily_budget_enabled', false);
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, { [RELAY]: true });
  settings.set(CONTROLLABLE_DEVICES, { [RELAY]: true });
  settings.set('capacity_priorities', { Home: { [RELAY]: 1 }, Away: { [RELAY]: 1 } });
  settings.set(TASK_KEY, task);
  settings.set('schedule.evening', {
    id: 'evening', name: 'Evening', enabled: true, at: '20:00',
    repeat: { type: 'once', date: '2026-11-06' }, condition: { type: 'any' },
    action: { type: 'mode', mode: 'Away', prepare: true },
  });
  seedHourlyFlowPricesForTests(DAY_MS, Array.from({ length: 24 }, (_, hour) => (hour === 3 ? 1 : 100)));
  const relay = new MockDevice(RELAY, RELAY, ['onoff', 'measure_power'], 'heater');
  relay.setSettings({ load: 2000 });
  await relay.setCapabilityValue('onoff', true);
  await relay.setCapabilityValue('measure_power', 0);
  setMockDrivers({ relays: new MockDriver('relays', [relay]) });
  const originalApiGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/energy/live'
      ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 0 } }] }
      : originalApiGet(path)
  ));
  const read = settings.get.bind(settings);
  let taskReadable = false;
  vi.spyOn(settings, 'get').mockImplementation((key: string) => {
    if (key === TASK_KEY && !taskReadable) throw new Error('Temporary settings failure');
    return read(key);
  });
  const app = createApp();
  const logged: LoggedEvent[] = [];
  const originalLog = app.log.bind(app);
  app.log = (...args: unknown[]) => {
    for (const value of args) {
      if (typeof value === 'string' && value.startsWith('{')) logged.push(JSON.parse(value) as LoggedEvent);
    }
    return originalLog(...args);
  };
  await app.onInit();
  await api.ui_refresh_devices({ homey: homey() });
  await drainPending();
  return { app, logged, restoreTaskRead: () => { taskReadable = true; } };
};

const readPreparationPlan = async () => {
  const { schedules } = await api.ui_devices({ homey: homey(), query: { modePreparation: 'next' } });
  if (!schedules?.ok) throw new Error('Expected schedules');
  return schedules.data.preparationPlan;
};

const hasActiveDeadline = () => mockHomeyInstance.flow._conditionCardListeners.has_active_deadline({
  device: { id: RELAY },
});

describe('user goal import retried while the app runs (SDK boundary)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate',
        'clearTimeout', 'clearInterval', 'clearImmediate'],
    });
    resetMockHomey();
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
    vi.setSystemTime(DAY_MS + 10 * 60_000);
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('imports the stored task on a later tick, then Flow, the settings UI and planning use it', async () => {
    const { app, logged, restoreTaskRead } = await bootWithUnreadableTask();
    await expect(hasActiveDeadline()).rejects.toThrow('Current Smart tasks are unavailable');
    expect((await buildSettingsUiBootstrap({ homey: homey() })).deferredObjectives).toBeNull();
    expect(await readPreparationPlan()).toEqual({
      state: 'unavailable', reason: 'Mode preparation waits until PELS can check its Smart tasks.',
    });

    restoreTaskRead();
    await vi.advanceTimersByTimeAsync(60_000);
    await drainPending();

    await expect(hasActiveDeadline()).resolves.toBe(true);
    expect((await buildSettingsUiBootstrap({ homey: homey() })).deferredObjectives?.objectivesByDeviceId[RELAY])
      .toMatchObject({ kind: 'energy', targetEnergyKWh: 4 });
    expect(await readPreparationPlan()).toMatchObject({
      state: 'ready', scheduleId: 'evening', currentMode: 'Home', destinationMode: 'Away',
    });
    expect(logged.filter(({ event }) => event === 'user_goal_import_completed')).toHaveLength(1);
    expect(logged.some(({ event, deviceId }) => (
      event === 'deferred_objective_horizon_planned' && deviceId === RELAY
    ))).toBe(true);
    // Writes go to the imported store; the old settings key stays as it was.
    expect(app.createDeferredObjective(RELAY, { ...task, targetEnergyKWh: 3 })).toEqual({ ok: true });
    expect((await buildSettingsUiBootstrap({ homey: homey() })).deferredObjectives?.objectivesByDeviceId[RELAY])
      .toMatchObject({ targetEnergyKWh: 3 });
    expect(mockHomeyInstance.settings.get(TASK_KEY)).toEqual(task);
  });

  it('stays paused with the stored task untouched while it remains unreadable, logging that once', async () => {
    const { logged } = await bootWithUnreadableTask();
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    await drainPending();

    await expect(hasActiveDeadline()).rejects.toThrow('Current Smart tasks are unavailable');
    expect(logged.filter(({ event }) => event === 'user_goal_import_pending'))
      .toEqual([expect.objectContaining({ reason: 'source_unavailable' })]);
    expect(logged.some(({ event }) => event === 'user_goal_import_completed')).toBe(false);
    expect(logged.some(({ event }) => event === 'deferred_objective_horizon_planned')).toBe(false);
    vi.mocked(mockHomeyInstance.settings.get).mockRestore();
    expect(mockHomeyInstance.settings.get(TASK_KEY)).toEqual(task);
  });
});
