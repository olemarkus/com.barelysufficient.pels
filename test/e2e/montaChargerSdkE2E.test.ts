import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, MANAGED_DEVICES,
} from '../../lib/utils/settingsKeys';
import { connectLiveFeed, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';

const ID = 'monta';
const SWITCH_PATH = `manager/devices/device/${ID}/capability/evcharger_charging`;
const DRAW_W = 4_000;

async function buildCharger(initiallyCharging: boolean): Promise<MockDevice> {
  const values = {
    evcharger_charging: initiallyCharging, measure_power: initiallyCharging ? DRAW_W : 0, meter_power: 0,
    connected: true, charger_state: initiallyCharging ? 'busy-charging' : 'available',
    charging_state: initiallyCharging ? 'charging' : 'completed',
  };
  const charger = new MockDevice(ID, 'Monta', Object.keys(values), 'evcharger');
  charger.setDriverIdentity({ ownerUri: 'homey:app:se.oxiecloud.monta',
    driverId: 'homey:app:se.oxiecloud.monta:monta-ev-charger' });
  charger.setCapabilityMetadata('connected', { setable: false });
  for (const [capabilityId, value] of Object.entries(values)) await charger.setCapabilityValue(capabilityId, value);
  setMockDrivers({ chargers: new MockDriver('chargers', [charger]) });
  return charger;
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 30 && !condition(); attempt += 1) {
    await vi.advanceTimersByTimeAsync(30_000);
  }
  expect(condition()).toBe(true);
}

function simulate(charger: MockDevice, initiallyCharging: boolean, delayed: boolean) {
  let backgroundW = initiallyCharging ? 9_000 : 1_000;
  let charging = initiallyCharging;
  const writes: boolean[] = [];
  const report = (value: boolean): void => {
    charging = value;
    charger.setActualCapabilityValue('connected', true, { emitDeviceUpdate: false });
    charger.setActualCapabilityValue('charger_state', value ? 'busy-charging' : 'available', { emitDeviceUpdate: false });
    charger.setActualCapabilityValue('charging_state', value ? 'charging' : 'stopped', { emitDeviceUpdate: false });
    charger.setActualCapabilityValue('evcharger_charging', value, { emitDeviceUpdate: false });
    charger.setActualCapabilityValue('measure_power', value ? DRAW_W : 0, { emitDeviceUpdate: false });
    emitDeviceUpdate(charger.toHomeyApiDevice());
  };
  const get = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  const put = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path) => {
    if (path === 'manager/energy/live') {
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: backgroundW + (charging ? DRAW_W : 0) } }] };
    }
    return get(path);
  });
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    const result = await put(path, body);
    const value = (body as { value?: unknown }).value;
    if (path !== SWITCH_PATH || typeof value !== 'boolean') return result;
    writes.push(value);
    if (delayed) setTimeout(() => report(value), 12_000);
    else report(value);
    return result;
  });
  return {
    writes, report, isCharging: () => charging,
    setBackground: (value: number) => { backgroundW = value; },
  };
}

describe('Monta at the Homey SDK boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [
      'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate',
    ] });
    vi.setSystemTime(Date.UTC(2026, 11, 20, 10));
    resetMockHomey();
    connectLiveFeed();
    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 9);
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

  it.each([false, true])('starts and pauses its own charge (delayed observation: %s)', async (delayed) => {
    const charger = await buildCharger(false);
    const simulation = simulate(charger, false, delayed);
    await createApp().onInit();
    await until(() => simulation.isCharging());
    expect(simulation.writes[0]).toBe(true);
    simulation.setBackground(9_000);
    await until(() => simulation.writes.includes(false) && !simulation.isCharging());
  });

  it('uses the cable and charge point independently of the latest charge record', async () => {
    const charger = await buildCharger(false);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, true);
    await createApp().onInit();
    const status = async () => {
      const { devices } = await api.ui_devices({ homey: mockHomeyInstance as never });
      const device = devices.find((entry) => entry.id === ID);
      expect(device).toBeDefined();
      return device?.controlAdapter?.unavailableStatus?.kind;
    };
    for (const [state, expected] of [
      ['available', undefined], ['busy', 'idle'], ['busy-charging', 'manual'],
      ['busy-scheduled', 'idle'], ['disconnected', 'idle'], ['error', 'idle'],
    ] as const) {
      const charging = state === 'busy-charging';
      charger.setActualCapabilityValue('charger_state', state, { emitCapabilityEvent: false, emitDeviceUpdate: false });
      charger.setActualCapabilityValue('evcharger_charging', charging, {
        emitCapabilityEvent: false, emitDeviceUpdate: false,
      });
      charger.setActualCapabilityValue('measure_power', charging ? DRAW_W : 0, {
        emitCapabilityEvent: false, emitDeviceUpdate: false,
      });
      emitDeviceUpdate(charger.toHomeyApiDevice());
      await vi.advanceTimersByTimeAsync(100);
      expect(await status(), state).toBe(expected);
    }

    charger.setActualCapabilityValue('charger_state', 'available');
    for (const state of ['reserved', 'starting', 'charging', 'stopping', 'paused', 'scheduled', 'stopped', 'completed']) {
      charger.setActualCapabilityValue('charging_state', state);
      await vi.advanceTimersByTimeAsync(100);
      expect(await status()).toBeUndefined();
    }
    charger.setActualCapabilityValue('connected', false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await status()).toBe('idle');
  });

  it('keeps a charge started elsewhere visible and leaves it running under pressure', async () => {
    const charger = await buildCharger(true);
    const simulation = simulate(charger, true, false);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(300_000);
    const { devices } = await api.ui_devices({ homey: mockHomeyInstance as never });
    const device = devices.find((entry) => entry.id === ID);
    expect(device?.measuredPowerKw).toBe(4);
    expect(device?.controlAdapter?.unavailableStatus).toMatchObject({ kind: 'manual' });
    expect(simulation.writes).toEqual([]);

    simulation.setBackground(1_000);
    simulation.report(false);
    await until(() => simulation.writes.includes(true));
  });
});
