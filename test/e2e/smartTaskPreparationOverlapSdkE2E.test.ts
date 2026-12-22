import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES, MANAGED_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp, seedStoredPowerTrackerForTests } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const DEVICE = 'living-room-thermostat';
const NOW = Date.UTC(2026, 10, 14, 15, 10);

async function bootScheduledThermostat(withLearnedRate = true, modeAt = '17:00') {
  const { settings } = mockHomeyInstance;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Night');
  settings.set(CAPACITY_LIMIT_KW, 10);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set('daily_budget_enabled', false);
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, { [DEVICE]: true });
  settings.set(CONTROLLABLE_DEVICES, { [DEVICE]: true });
  settings.set('mode_device_targets', { Night: { [DEVICE]: 10 }, Home: { [DEVICE]: 24 } });
  settings.set('schedule.afternoon', {
    id: 'afternoon', name: 'Afternoon', enabled: true, at: modeAt,
    repeat: { type: 'once', date: '2026-11-14' }, condition: { type: 'include', modes: ['Night'] },
    action: { type: 'mode', mode: 'Home', prepare: true },
  });
  seedHourlyFlowPricesForTests(Date.UTC(2026, 10, 14), Array.from({ length: 24 }, () => 70));
  if (withLearnedRate) {
    seedStoredPowerTrackerForTests({
      objectiveProfiles: {
        [DEVICE]: {
          updatedAtMs: NOW, lastSample: { observedAtMs: NOW, value: 20 },
          kwhPerUnit: {
            sampleCount: 50, mean: 0.5, m2: 0, min: 0.5, max: 0.5, confidence: 'high', lastUpdatedMs: NOW,
          },
          acceptedSamples: 50, rejectedSamples: 0,
        },
      },
    });
  }
  const thermostat = new MockDevice(DEVICE, 'Thermostat',
    ['onoff', 'measure_power', 'measure_temperature', 'target_temperature'], 'thermostat');
  thermostat.setCapabilityMetadata('target_temperature', { min: 4, max: 40, step: 0.5 });
  thermostat.setSettings({ load: 2000 });
  await thermostat.setCapabilityValue('onoff', true);
  await thermostat.setCapabilityValue('measure_power', 0);
  await thermostat.setCapabilityValue('measure_temperature', 20);
  await thermostat.setCapabilityValue('target_temperature', 10);
  setMockDrivers({ thermostats: new MockDriver('thermostats', [thermostat]) });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/energy/live'
      ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 500 } }] }
      : originalGet(path)
  ));
  const app = createApp();
  await app.onInit();
  return Object.assign(app, { thermostat });
}

async function tick() {
  await vi.advanceTimersByTimeAsync(60_000);
  await drainPending();
}

describe('a smart task and a scheduled preparation on the same thermostat', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(NOW);
    resetMockHomey();
    setMockDrivers({});
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('gives an unprofiled thermostat one learning target while both goals are open', async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 14, 14, 55));
    const writes = vi.spyOn(mockHomeyInstance.api, 'put');
    const targetPath = `manager/devices/device/${DEVICE}/capability/target_temperature`;
    const { homey } = await bootScheduledThermostat(false);
    expect(await api.ui_smart_task_create({
      homey, body: {
        deviceId: DEVICE, kind: 'temperature', target: 22,
        readyByLocalTime: '16:30', deadlineAtMs: Date.UTC(2026, 10, 14, 16, 30),
      },
    })).toEqual({ ok: true });
    for (let minute = 0; minute < 8; minute += 1) await tick();
    expect(writes).toHaveBeenCalledWith(targetPath, pelsCapabilityWrite(22));
    expect(writes).not.toHaveBeenCalledWith(targetPath, pelsCapabilityWrite(24));
    const preparing = () => mockHomeyInstance.flow._conditionCardListeners
      .is_preparing_operating_mode({ mode: 'Home' });
    await expect(preparing()).resolves.toBe(false);

    expect(await api.ui_smart_task_cancel({ homey, body: { deviceId: DEVICE } })).toEqual({ ok: true });
    await tick();
    expect(writes).toHaveBeenCalledWith(targetPath, pelsCapabilityWrite(24));
    await expect(preparing()).resolves.toBe(true);
    expect(await api.ui_deferred_objective_settings({ homey })).toEqual({ objectivesByDeviceId: {} });
  });

  it('cancels just the user goal and completes the original mode change', async () => {
    const app = await bootScheduledThermostat();
    const { homey } = app;
    const { flow, settings } = mockHomeyInstance;
    const preparing = () => flow._conditionCardListeners.is_preparing_operating_mode({ mode: 'Home' });
    const plan = () => app.deferredObjectiveActivePlanRecorder?.getPlanningSnapshot().plansByDeviceId[DEVICE];
    await tick();
    expect('readRoster' in app.readUserObjectiveStore()).toBe(true);
    const occurrence = plan()?.authority?.goals;
    expect(occurrence).toHaveLength(1);
    await expect(preparing()).resolves.toBe(true);
    expect(await api.ui_smart_task_create({
      homey, body: {
        deviceId: DEVICE, kind: 'temperature', target: 24,
        readyByLocalTime: '16:30', deadlineAtMs: Date.UTC(2026, 10, 14, 16, 30),
      },
    })).toEqual({ ok: true });
    await tick();
    expect(await api.ui_deferred_objective_settings({ homey })).toMatchObject({
      objectivesByDeviceId: { [DEVICE]: { targetTemperatureC: 24 } },
    });
    expect(plan()?.authority?.goals).toHaveLength(2);
    expect(plan()?.authority?.goals).toContain(occurrence?.[0]);
    const action = plan()?.authority?.actions.find(({ startMs, endMs }) => startMs <= Date.now() && Date.now() < endMs);
    expect(action?.target).toEqual({ kind: 'temperature', targetC: 24 });
    await expect(preparing()).resolves.toBe(true);
    expect(await api.ui_smart_task_cancel({ homey, body: { deviceId: DEVICE } })).toEqual({ ok: true });
    await tick();
    expect(await api.ui_deferred_objective_settings({ homey })).toEqual({ objectivesByDeviceId: {} });
    await expect(preparing()).resolves.toBe(true);
    expect(plan()?.authority?.goals).toEqual(occurrence);
    expect(settings.get(OPERATING_MODE_SETTING)).toBe('Night');
    expect(settings.get(`deferred_objective.${DEVICE}`)).toBeFalsy();

    vi.setSystemTime(Date.UTC(2026, 10, 14, 16, 59, 55));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settings.get(OPERATING_MODE_SETTING)).toBe('Home');
    await expect(preparing()).resolves.toBe(false);
    const event = { tokens: { mode: 'Home' }, state: {} };
    expect(flow._triggerCardTriggers.mode_preparation_started).toEqual([event]);
    expect(flow._triggerCardTriggers.mode_preparation_finished).toEqual([event]);
  });

  // The preparation wants 24 °C by 17:30 (prices are flat); the user task wants 23 °C by 16:30.
  it.each(['preparation', 'preparation and user task'])(
    'keeps the target until the mode change once heating has started: %s', async (goals) => {
      let app = await bootScheduledThermostat(true, '17:30');
      const { homey, thermostat } = app;
      if (goals !== 'preparation') {
        expect(await api.ui_smart_task_create({
          homey, body: {
            deviceId: DEVICE, kind: 'temperature', target: 23,
            readyByLocalTime: '16:30', deadlineAtMs: Date.UTC(2026, 10, 14, 16, 30),
          },
        })).toEqual({ ok: true });
      }
      const targetPath = `manager/devices/device/${DEVICE}/capability/target_temperature`;
      const put = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
      const writes = vi.spyOn(mockHomeyInstance.api, 'put');
      for (let minute = 0; minute < 10; minute += 1) await tick();
      expect(writes).toHaveBeenCalledWith(targetPath, pelsCapabilityWrite(24));

      // The room arrives early and idles at its target, through hourly replans and a restart.
      await thermostat.setCapabilityValue('measure_temperature', 24.2);
      writes.mockClear();
      const written: string[] = [];
      writes.mockImplementation(async (path, body) => {
        if (String(path).startsWith(`manager/devices/device/${DEVICE}/`)) {
          written.push(`${new Date().toISOString().slice(11, 16)} ${path.split('/').at(-1)} ${(body as { value: unknown }).value}`);
        }
        return put(path, body);
      });
      for (let minute = 0; minute < 70; minute += 1) await tick();
      expect(written).toEqual([]);
      await app.onUninit();
      app = Object.assign(createApp(), { thermostat });
      await app.onInit();
      // The first lifecycle tick after boot brings the preparation goals back.
      await tick();
      written.length = 0;
      while (Date.now() < Date.UTC(2026, 10, 14, 17, 28)) await tick();
      expect(written.filter((write) => write.slice(6) !== 'target_temperature 24')).toEqual([]);
      expect(await thermostat.getCapabilityValue('target_temperature')).toBe(24);
      expect(await thermostat.getCapabilityValue('onoff')).toBe(true);
    }, 120_000,
  );
});
