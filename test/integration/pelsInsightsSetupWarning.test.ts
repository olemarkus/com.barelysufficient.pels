import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InsightsSetup } from '../../lib/app/insightsConfiguration';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import type { PelsStatus } from '../../lib/plan/pelsStatus';
import { MAIN_HOME_ID, MANAGED_DEVICES } from '../../lib/utils/settingsKeys';
import { partialDouble } from '../helpers/partialDouble';
import { loadPelsInsightsDeviceClass } from '../helpers/pelsInsightsDeviceHarness';

async function start(initial: InsightsSetup) {
  const Device = await loadPelsInsightsDeviceClass();
  const device = new Device();
  const planStatuses = createPlanStatusRegistry();
  const readInsightsSetup = vi.fn<() => InsightsSetup>().mockReturnValue(initial);
  device.homey.app = { planStatuses, readInsightsSetup, readInsightsConfiguration: vi.fn() };
  const setWarning = vi.spyOn(device, 'setWarning');
  const unsetWarning = vi.spyOn(device, 'unsetWarning');
  await device.onInit();
  return { device, planStatuses, readInsightsSetup, setWarning, unsetWarning };
}

describe('Insights setup warning', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['no_meter_reading', 'first power reading'],
    ['no_devices', 'Choose devices'],
    ['no_price_source', 'Choose a price source'],
  ] as const)('shows %s without a plan and clears when setup completes', async (step, text) => {
    const { device, readInsightsSetup, setWarning, unsetWarning } = await start(step);
    expect(device.warning).toContain(text);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(setWarning).toHaveBeenCalledTimes(1);
    readInsightsSetup.mockReturnValue('unknown');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(device.warning).toContain(text);
    readInsightsSetup.mockReturnValue('ready');
    device.homey.settings.set(MANAGED_DEVICES, { load: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(device.warning).toBeNull();
    expect(unsetWarning).toHaveBeenCalledTimes(1);
    await device.onUninit();
    readInsightsSetup.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readInsightsSetup).not.toHaveBeenCalled();
  });

  it('rechecks after startup and skips absent readings on the first plan publication', async () => {
    const { device, readInsightsSetup, planStatuses, unsetWarning } = await start('unknown');
    expect(unsetWarning).not.toHaveBeenCalled();
    readInsightsSetup.mockReturnValue('no_meter_reading');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(device.warning).toContain('first power reading');
    device.missingCapabilities.add('pels_controlled_power');
    device.missingCapabilities.add('pels_headroom');
    readInsightsSetup.mockReturnValue('ready');
    planStatuses.publish(MAIN_HOME_ID, partialDouble<PelsStatus>({
      controlledKw: 1.8, powerLimitKw: null, devicesOn: 2,
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(device.capabilityValues.has('pels_controlled_power')).toBe(false);
    expect(device.capabilityValues.has('pels_headroom')).toBe(false);
    expect(device.capabilityValues.get('pels_devices_on')).toBe(2);
    expect(device.warning).toBeNull();
    await device.onUninit();
  });
});
