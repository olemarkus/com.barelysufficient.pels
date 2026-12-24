// A home without a whole-home meter, and a water heater on a plain relay that
// measures nothing. Its owner set "Energy used when on" in Homey, which is all
// an energy task needs: PELS runs the relay in the cheapest hours before the
// ready-by time and switches it off again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const HOUR_MS = 60 * 60_000;
const DAY_MS = Date.UTC(2026, 0, 1);
const START_MS = DAY_MS + 8 * HOUR_MS;
const DEADLINE_MS = DAY_MS + 16 * HOUR_MS;
const RELAY_ID = 'relay';
const CHEAP_HOURS = [11, 13];

describe('cheapest hours for a relay without a meter (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(START_MS);
    resetMockHomey();
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('runs the relay in the cheapest hours before the ready-by time', async () => {
    const relay = new MockDevice(RELAY_ID, 'Water heater', ['onoff'], 'socket');
    relay.removeCapability('measure_power');
    relay.setSettings({ energy_value_on: 2000, energy_value_off: 0 });
    await relay.setCapabilityValue('onoff', false);
    setMockDrivers({ relays: new MockDriver('relays', [relay]) });
    const { settings } = mockHomeyInstance;
    settings.set('main_power_control_mode', { mode: 'price_only', generation: 1 });
    settings.set('capacity_dry_run', false);
    settings.set('managed_devices', { [RELAY_ID]: true });
    settings.set('price_optimization_enabled', true);
    seedHourlyFlowPricesForTests(DAY_MS, Array.from({ length: 24 }, (_, hour) => (CHEAP_HOURS.includes(hour) ? 20 : 90)));
    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(60_000);
    await drainPending();

    // Two hours of the 2 kW heater.
    expect(app.createDeferredObjective(RELAY_ID, {
      kind: 'energy', enforcement: 'soft', targetEnergyKWh: 4, deadlineAtMs: DEADLINE_MS,
    })).toEqual({ ok: true });

    const minutesOnByHour: Record<number, number> = {};
    while (Date.now() < DEADLINE_MS) {
      await vi.advanceTimersByTimeAsync(60_000);
      await drainPending();
      if (relay.getActualCapabilityValue('onoff') !== true) continue;
      const hour = new Date().getUTCHours();
      minutesOnByHour[hour] = (minutesOnByHour[hour] ?? 0) + 1;
    }

    for (const hour of CHEAP_HOURS) expect(minutesOnByHour[hour]).toBeGreaterThanOrEqual(55);
    const total = Object.values(minutesOnByHour).reduce((sum, minutes) => sum + minutes, 0);
    expect(total).toBeLessThanOrEqual(130);
    expect(relay.getActualCapabilityValue('onoff')).toBe(false);
  });
});
