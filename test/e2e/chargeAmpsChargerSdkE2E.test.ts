import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, MANAGED_DEVICES,
} from '../../lib/utils/settingsKeys';
import { connectLiveFeed, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';

const ID = 'charge-amps';
const prefix = `manager/devices/device/${ID}/capability/`;

async function until(condition: () => boolean, expected: string): Promise<void> {
  for (let attempt = 0; attempt < 36 && !condition(); attempt += 1) {
    await vi.advanceTimersByTimeAsync(30_000);
  }
  expect(condition(), expected).toBe(true);
}

async function chargerFor(model: 'halo' | 'aura'): Promise<MockDevice> {
  const values = {
    evcharger_charging: false, evcharger_charging_state: 'plugged_in_paused',
    target_power: 0, target_power_mode: 'device', measure_power: 0, meter_power: 0,
    ...(model === 'halo' ? { onoff: true } : {}),
  };
  const charger = new MockDevice(ID, model, Object.keys(values), 'evcharger');
  charger.setDriverIdentity({ ownerUri: 'homey:app:com.chargeamps.halo',
    driverId: `homey:app:com.chargeamps.halo:${model}` });
  for (const [capabilityId, value] of Object.entries(values)) await charger.setCapabilityValue(capabilityId, value);
  charger.setCapabilityMetadata('target_power', { setable: true, min: 0, units: 'W' });
  charger.setCapabilityMetadata('target_power_mode', { setable: true });
  setMockDrivers({ chargers: new MockDriver('chargers', [charger]) });
  return charger;
}

function simulate(charger: MockDevice) {
  let backgroundW = 1_000;
  let charging = false;
  let targetW = 0;
  let mode = 'device';
  let sample = 0;
  const powerWrites: number[] = [];
  const get = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  const put = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const sdk = vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    const value = (body as { value?: unknown }).value;
    if (path === prefix + 'target_power_mode' && value === 'homey') mode = value;
    if (path === prefix + 'target_power' && typeof value === 'number') {
      if (mode !== 'homey') throw new Error('The charger controls its power target');
      powerWrites.push(value);
      targetW = value;
      if (value === 0) charging = false;
    }
    if (path === prefix + 'evcharger_charging' && typeof value === 'boolean') charging = value;
    const result = await put(path, body);
    if (path.startsWith(prefix)) setTimeout(() => {
      charger.setActualCapabilityValue('target_power', targetW, { emitDeviceUpdate: false });
      charger.setActualCapabilityValue('evcharger_charging', charging, { emitDeviceUpdate: false });
      charger.setActualCapabilityValue('evcharger_charging_state',
        charging ? 'plugged_in_charging' : 'plugged_in_paused', { emitDeviceUpdate: false });
      charger.setActualCapabilityValue('measure_power', charging ? targetW : 0, { emitDeviceUpdate: false });
      emitDeviceUpdate(charger.toHomeyApiDevice());
    }, 7_000);
    return result;
  });
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path) => {
    if (path === 'manager/energy/live') {
      sample += 1;
      const watts = backgroundW + (sample % 2) * 50 + (charging ? targetW : 0);
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: watts } }] };
    }
    return get(path);
  });
  return { sdk, powerWrites, isCharging: () => charging, target: () => targetW, setBackground: (value: number) => {
    backgroundW = value;
  } };
}

describe('Charge Amps at the Homey SDK boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [
      'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate',
    ] });
    vi.setSystemTime(Date.UTC(2026, 11, 20, 10));
    resetMockHomey();
    connectLiveFeed();
    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 16);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [ID]: true });
    mockHomeyInstance.settings.set(MANAGED_DEVICES, { [ID]: true });
    mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'turn_off' } });
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    { model: 'halo', floor: 4600, max: 11040 },
    { model: 'aura', floor: 9200, max: 22080 },
  ] as const)('uses the late $model watt range to start, adjust and pause', async ({ model, floor, max }) => {
    const charger = await chargerFor(model);
    const simulation = simulate(charger);
    const app = createApp();
    const log = vi.spyOn(app, 'log');
    await app.onInit();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(simulation.isCharging()).toBe(false);
    expect(log.mock.calls.flat().join(' ')).not.toContain('binary_command_reachability_backoff_armed');

    charger.setCapabilityMetadata('target_power', { min: 0, max, step: 230, excludeMax: 1380, setable: true });
    charger.setActualCapabilityValue('target_power', 0);
    await until(() => simulation.isCharging(), 'start after the range arrives');
    await until(() => simulation.target() > floor + 460, 'raise the target above the minimum');
    const { devices } = await api.ui_devices({ homey: mockHomeyInstance as never });
    const steps = devices.find((device) => device.id === ID)?.automaticPowerControl?.profile.steps;
    expect(steps?.slice(0, 3).map((step) => step.planningPowerW)).toEqual([0, floor, floor + 230]);
    expect(steps?.at(-1)?.planningPowerW).toBe(max);

    mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'set_step' } });
    const beforeShed = simulation.target();
    simulation.setBackground(16_000 - floor - 230);
    await until(() => simulation.isCharging() && simulation.target() < beforeShed, 'step down under pressure');
    const shedTarget = simulation.target();
    simulation.setBackground(1_000);
    await until(() => simulation.isCharging() && simulation.target() > shedTarget, 'step up when power returns');
    mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'turn_off' } });
    simulation.setBackground(16_000);
    await until(() => !simulation.isCharging(), 'pause when requested by the power limit');

    expect(simulation.sdk).not.toHaveBeenCalledWith(prefix + 'onoff', expect.anything());
    expect(simulation.powerWrites.filter((watts) => watts > 0).every((watts) => watts >= floor)).toBe(true);
    const writes = simulation.sdk.mock.calls.map(([path]) => path);
    expect(writes.indexOf(prefix + 'target_power_mode')).toBeLessThan(writes.indexOf(prefix + 'target_power'));
  });
});
