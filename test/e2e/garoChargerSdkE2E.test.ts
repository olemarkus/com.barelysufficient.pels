import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, DEVICE_TARGET_POWER_CONFIGS,
  MANAGED_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';

const ID = 'garo';
const APP = 'homey:app:com.softblockrefinery.garo-charger-meter';
const pathFor = (capability: string) => `manager/devices/device/${ID}/capability/${capability}`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: [
    'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate',
    'clearTimeout', 'clearInterval', 'clearImmediate',
  ] });
  vi.setSystemTime(Date.UTC(2026, 11, 20, 8, 2));
  resetMockHomey();
  connectLiveFeed();
});

afterEach(async () => {
  await cleanupApps();
  vi.clearAllTimers();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setupCharger(initialMode = 'ALWAYS_ON') {
  const device = new MockDevice(ID, 'Garo GLB', ['mode', 'connector', 'current_limit', 'measure_power', 'meter_power'], 'other');
  device.setDriverIdentity({ ownerUri: APP, driverId: `${APP}:glbdc` });
  device.setCapabilityMetadata('connector', { setable: false });
  device.setCapabilityMetadata('current_limit', { setable: true, min: 6, max: 32, step: 1 });
  device.setCapabilityMetadata('mode', { setable: true });
  let currentA = 32;
  let mode = initialMode;
  let backgroundW = 1_000;
  const powerW = () => mode === 'ALWAYS_OFF' ? 0 : currentA * 230;
  await device.setCapabilityValue('current_limit', currentA);
  await device.setCapabilityValue('mode', mode);
  await device.setCapabilityValue('connector', mode === 'ALWAYS_OFF' ? 'CONNECTED' : 'CHARGING');
  await device.setCapabilityValue('measure_power', powerW());
  setMockDrivers({ chargers: new MockDriver('chargers', [device]) });

  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(CAPACITY_LIMIT_KW, 5.3);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CONTROLLABLE_DEVICES, { [ID]: true });
  settings.set(MANAGED_DEVICES, { [ID]: true });
  settings.set('overshoot_behaviors', { [ID]: { action: 'set_step' } });
  settings.set(DEVICE_TARGET_POWER_CONFIGS, { [ID]: { enabled: true, preset: 'ev_charger_1_phase' } });
  settings.set('charging_current_control', { [ID]: { method: 'built_in', confirmation: 'none' } });

  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') return {
      items: [{ type: 'cumulative', id: 'meter-main', values: { W: backgroundW + powerW() } }],
    };
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    return originalGet(path);
  });

  const currentWrites: number[] = [];
  const modeWrites: string[] = [];
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    const response = await originalPut(path, body);
    const value = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (path === pathFor('current_limit') && typeof value === 'number') {
      currentWrites.push(value);
      currentA = value;
    }
    if (path === pathFor('mode') && typeof value === 'string') {
      modeWrites.push(value);
      mode = value;
    }
    return response;
  });

  const publish = () => {
    device.setActualCapabilityValue('mode', mode);
    device.setActualCapabilityValue('current_limit', currentA);
    device.setActualCapabilityValue('connector', mode === 'ALWAYS_OFF' ? 'DISABLED' : 'CHARGING');
    device.setActualCapabilityValue('measure_power', powerW());
  };
  return { device, currentWrites, modeWrites, publish, setBackground: (value: number) => { backgroundW = value; } };
}

it('steps through the reported whole-amp current limit', async () => {
  const charger = await setupCharger();
  setInterval(charger.publish, 10_000);
  await createApp().onInit();
  await vi.advanceTimersByTimeAsync(250_000);
  expect(charger.currentWrites.length).toBeGreaterThan(0);
  expect(charger.currentWrites.every((amps) => Number.isInteger(amps) && amps >= 6 && amps <= 18)).toBe(true);
  expect(charger.modeWrites).toEqual([]);
});

it('pauses through the mode switch and resumes without an intervening plug-in', async () => {
  const charger = await setupCharger();
  mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'turn_off' } });
  charger.setBackground(6_000);
  setInterval(charger.publish, 10_000);
  await createApp().onInit();
  await vi.advanceTimersByTimeAsync(250_000);
  expect(charger.modeWrites).toContain('ALWAYS_OFF');
  charger.setBackground(1_000);
  await vi.advanceTimersByTimeAsync(900_000);
  expect(charger.modeWrites.at(-1)).toBe('ALWAYS_ON');
});

it('leaves scheduled charging alone and distinguishes a deactivated connector from unplugging', async () => {
  const charger = await setupCharger('SCHEMA');
  mockHomeyInstance.settings.unset(DEVICE_TARGET_POWER_CONFIGS);
  const app = createApp();
  await app.onInit();
  const snapshot = () => app.getPlanInputSnapshot('runtime_control').find((device) => device.id === ID);
  await vi.advanceTimersByTimeAsync(125_000);
  expect(snapshot()?.controlAdapter?.unavailableStatus?.kind).toBe('manual');
  expect(charger.modeWrites).toEqual([]);
  expect(charger.currentWrites).toEqual([]);

  for (const [connector, expected] of [
    ['CONNECTED', 'plugged_in'],
    ['CHARGING', 'plugged_in_charging'],
    ['DISABLED', 'plugged_in_charging'],
    ['CHARGING_FINISHED', 'plugged_in_finished'],
    ['NOT_CONNECTED', 'plugged_out'],
  ] as const) {
    await vi.advanceTimersByTimeAsync(100);
    charger.device.setActualCapabilityValue('connector', connector);
    await vi.advanceTimersByTimeAsync(100);
    expect(snapshot()?.evChargingState).toBe(expected);
  }
  expect(charger.modeWrites).toEqual([]);
  expect(charger.currentWrites).toEqual([]);
});
