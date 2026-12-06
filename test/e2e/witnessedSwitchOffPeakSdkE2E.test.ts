import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, MANAGED_DEVICES,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';

const ID = 'charger';
const CHARGING_W = 11_000;
const BACKGROUND_W = 1_000;

/**
 * A charger that only starts and stops: `evcharger_charging` switches it, and it
 * reports `measure_power` with its draw. The home meter sees the background load
 * plus the charger.
 */
function simulateCharger(charger: MockDevice) {
  let charging = true;
  const starts: number[] = [];
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    const value: unknown = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (path === `manager/devices/device/${ID}/capability/evcharger_charging` && typeof value === 'boolean') {
      charging = value;
      if (value) starts.push(Date.now());
      charger.setActualCapabilityValue('evcharger_charging_state', value ? 'plugged_in_charging' : 'plugged_in_paused');
      charger.setActualCapabilityValue('measure_power', value ? CHARGING_W : 0);
    }
  });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') return {
      items: [{ type: 'cumulative', id: 'meter-main', values: { W: BACKGROUND_W + (charging ? CHARGING_W : 0) } }],
    };
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    return originalGet(path);
  });
  return { charging: () => charging, starts };
}

async function buildCharger(): Promise<MockDevice> {
  const device = new MockDevice(ID, 'Charger', [
    'evcharger_charging', 'evcharger_charging_state', 'measure_power', 'meter_power',
  ], 'evcharger');
  device.setDriverIdentity({ ownerUri: 'homey:app:com.example.charger', driverId: 'homey:app:com.example.charger:home' });
  await device.setCapabilityValue('evcharger_charging', true);
  await device.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
  await device.setCapabilityValue('measure_power', CHARGING_W);
  setMockDrivers({ chargers: new MockDriver('chargers', [device]) });
  return device;
}

describe('a start/stop charger larger than the headroom', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [
      'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate',
      'clearTimeout', 'clearInterval', 'clearImmediate',
    ] });
    vi.setSystemTime(Date.UTC(2026, 11, 6, 8, 2));
    resetMockHomey();
    setMockDrivers({});
    connectLiveFeed();
  });
  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('learns its draw from the first switch-off the home meter confirms, and is not restarted at the old figure', async () => {
    const charger = await buildCharger();
    const simulation = simulateCharger(charger);
    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 5);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [ID]: true });
    mockHomeyInstance.settings.set(MANAGED_DEVICES, { [ID]: true });
    mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: 'turn_off' } });
    const app = createApp();
    await app.onInit();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(simulation.charging()).toBe(false);
    // Well inside the five-minute device poll: no full read comes in between.
    await vi.advanceTimersByTimeAsync(120_000);
    // Planned at 11 kW once the meter confirmed it, the charger is not started again into a 4 kW headroom.
    expect(simulation.starts).toEqual([]);

    const snapshot = app.latestTargetSnapshot as Array<{ id: string; expectedPowerKw?: number; expectedPowerSource?: string }>;
    expect(snapshot.find(({ id }) => id === ID)).toMatchObject({ expectedPowerKw: 11, expectedPowerSource: 'measured-peak' });
  });
});
