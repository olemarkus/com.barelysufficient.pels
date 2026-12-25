/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertsTimelineEntry } from '../../packages/contracts/src/alertsTimeline';
import { ALERTS_TIMELINE } from '../../lib/utils/settingsKeys';
import {
  mockHomeyInstance, MockDevice, MockDriver, resetMockHomey, setAutoEnableMockDevices, setMockDrivers,
} from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';

describe('Alerts list in the running app', () => {
  beforeEach(() => {
    resetMockHomey();
    setAutoEnableMockDevices(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.setSystemTime(new Date(Date.UTC(2025, 0, 15, 12, 0, 0)));
  });

  afterEach(async () => {
    await cleanupApps();
    setAutoEnableMockDevices(false);
    vi.useRealTimers();
  });

  // The row follows the immediate alert lane, which has no Simulation gate of its own.
  it.each([false, true])('records the peak demand alert once per incident (Simulation %s)', async (dryRun) => {
    // A heater on a relay with no power meter: PELS cannot price a shed of
    // it, so no managed load is left to relieve the breach.
    const heater = new MockDevice('dev-1', 'Heater A', ['onoff']);
    heater.removeCapability('measure_power');
    await heater.setCapabilityValue('onoff', true);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('capacity_limit_kw', 5);
    mockHomeyInstance.settings.set('capacity_margin_kw', 0);
    mockHomeyInstance.settings.set('capacity_dry_run', dryRun);

    const app = createApp();
    await app.onInit();
    await app['powerSamplePipeline'].recordPowerSample(600000);
    await app['powerSamplePipeline'].recordPowerSample(610000);
    await vi.advanceTimersByTimeAsync(15_000);

    const rows = mockHomeyInstance.settings.get(ALERTS_TIMELINE) as AlertsTimelineEntry[];
    expect(rows).toEqual([expect.objectContaining({
      kind: 'peak_demand_breach', homeId: 'main', homeName: 'Main home', namesHome: false,
    })]);
  });
});
