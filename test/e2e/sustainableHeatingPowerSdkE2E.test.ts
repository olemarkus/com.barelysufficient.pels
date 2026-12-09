import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';
import { captureLogger } from '../utils/loggerCapture';

const DAY_MS = Date.UTC(2026, 0, 1);
const START_MS = DAY_MS + 10 * 60 * 60_000;
const DEVICE_ID = 'cycling-thermostat';

async function advanceMinutes(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    await vi.advanceTimersByTimeAsync(60_000);
    await drainPending();
  }
}

describe('sustainable heating power from thermostat cycling through the SDK', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(START_MS);
    resetMockHomey();
    setMockDrivers({});
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['metered', 'price_only'] as const)('learns from measured on and off intervals in %s mode', async (mode) => {
    const thermostat = new MockDevice(DEVICE_ID, 'Cycling thermostat',
      ['onoff', 'measure_power', 'measure_temperature', 'target_temperature'], 'thermostat');
    thermostat.setCapabilityMetadata('target_temperature', { min: 4, max: 40, step: 0.5 });
    await thermostat.setCapabilityValue('onoff', true);
    await thermostat.setCapabilityValue('measure_power', 1000);
    await thermostat.setCapabilityValue('measure_temperature', 18);
    await thermostat.setCapabilityValue('target_temperature', 22);
    setMockDrivers({ thermostats: new MockDriver('thermostats', [thermostat]) });
    const settings = mockHomeyInstance.settings;
    settings.set('main_power_control_mode', { mode, generation: 1 });
    settings.set('power_source', 'homey_energy');
    settings.set('homey_energy_meter_device_id', 'meter-main');
    settings.set('capacity_limit_kw', 10);
    settings.set('capacity_margin_kw', 0);
    settings.set('capacity_dry_run', false);
    settings.set('daily_budget_enabled', false);
    settings.set('operating_mode', 'Home');
    settings.set('managed_devices', { [DEVICE_ID]: true });
    settings.set('controllable_devices', { [DEVICE_ID]: true });
    settings.set('mode_device_targets', { Home: { [DEVICE_ID]: 22 } });
    settings.set('price_optimization_enabled', true);
    settings.set('price_optimization_settings', {
      [DEVICE_ID]: { enabled: true, cheapDelta: 0, expensiveDelta: 0 },
    });
    seedHourlyFlowPricesForTests(DAY_MS, Array.from({ length: 24 }, () => 70));
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
      path === 'manager/energy/live'
        ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 1500 } }] }
        : originalGet(path)
    ));
    if (mode === 'price_only') connectLiveFeed();
    const app = createApp();
    await app.onInit();
    await advanceMinutes(5);
    const capture = captureLogger('debug', ['objective_profiles']);
    try {
      // In price-only mode, both edges occur between lifecycle ticks. Using
      // only the current reading at the tick would miss the internal off-cycle.
      if (mode === 'price_only') {
        for (let interval = 0; interval < 300; interval += 1) {
          thermostat.setActualCapabilityValue('measure_power', 1000, { emitDeviceUpdate: false });
          await vi.advanceTimersByTimeAsync(10_000);
          await drainPending();
          thermostat.setActualCapabilityValue('measure_power', 0, { emitDeviceUpdate: false });
          await vi.advanceTimersByTimeAsync(20_000);
          await drainPending();
        }
      } else {
        for (let interval = 0; interval < 30; interval += 1) {
          await thermostat.setCapabilityValue('measure_power', interval % 2 === 0 ? 1000 : 0);
          await advanceMinutes(5);
        }
      }
      const samples = capture.findEvents('sustainable_heating_power_sample_recorded')
        .filter((entry) => entry.deviceId === DEVICE_ID);
      expect(samples.length).toBeGreaterThanOrEqual(4);
      const expectedPowerKw = mode === 'price_only' ? 1 / 3 : 0.5;
      expect(samples.at(-1)).toMatchObject({ averagePowerKw: expect.closeTo(expectedPowerKw, 1) });
    } finally {
      capture.restore();
    }
  });
});
