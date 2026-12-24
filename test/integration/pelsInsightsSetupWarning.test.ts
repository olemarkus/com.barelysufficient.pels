import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InsightsSetup } from '../../lib/app/insightsConfiguration';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import type { PelsStatus } from '../../lib/plan/pelsStatus';
import { CurrentPriceLevels } from '../../lib/price/currentPriceLevels';
import { PriceLevel } from '../../lib/price/priceLevels';
import { MAIN_HOME_ID, POWER_SOURCE, PRICE_SCHEME } from '../../lib/utils/settingsKeys';
import { partialDouble } from '../helpers/partialDouble';
import { loadPelsInsightsDeviceClass } from '../helpers/pelsInsightsDeviceHarness';

async function create(initial: InsightsSetup) {
  const Device = await loadPelsInsightsDeviceClass();
  const device = new Device();
  // Only a home that chose where its readings come from waits for one.
  device.homey.settings.set(POWER_SOURCE, 'flow');
  const planStatuses = createPlanStatusRegistry();
  const readInsightsSetup = vi.fn<() => InsightsSetup>().mockReturnValue(initial);
  device.homey.app = { planStatuses, readInsightsSetup, readInsightsConfiguration: vi.fn() };
  const setWarning = vi.spyOn(device, 'setWarning');
  const unsetWarning = vi.spyOn(device, 'unsetWarning');
  return { device, planStatuses, readInsightsSetup, setWarning, unsetWarning };
}

async function start(initial: InsightsSetup) {
  const created = await create(initial);
  await created.device.onInit();
  return created;
}

describe('Insights setup warning', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['no_meter_reading', 'first power reading'],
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
    device.homey.settings.set(PRICE_SCHEME, 'norway');
    await vi.advanceTimersByTimeAsync(0);
    expect(device.warning).toBeNull();
    expect(unsetWarning).toHaveBeenCalledTimes(1);
    await device.onUninit();
    readInsightsSetup.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readInsightsSetup).not.toHaveBeenCalled();
  });

  it('does not wait for a reading in a home without a meter until a source is chosen', async () => {
    const { device } = await create('no_meter_reading');
    device.homey.settings.set(POWER_SOURCE, null);
    await device.onInit();
    expect(device.warning).toBeNull();
    device.homey.settings.set(POWER_SOURCE, 'homey_energy');
    await vi.advanceTimersByTimeAsync(0);
    expect(device.warning).toBeNull();
    device.homey.settings.set(POWER_SOURCE, 'flow');
    await vi.advanceTimersByTimeAsync(0);
    expect(device.warning).toContain('first power reading');
    await device.onUninit();
  });

  it('clears its recheck timer and settings listener on uninit', async () => {
    const { device, readInsightsSetup } = await start('no_meter_reading');
    expect(vi.getTimerCount()).toBe(1);
    expect(device.homey.settings.listenerCount('set')).toBe(1);
    await device.onUninit();
    expect(vi.getTimerCount()).toBe(0);
    expect(device.homey.settings.listenerCount('set')).toBe(0);
    readInsightsSetup.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readInsightsSetup).not.toHaveBeenCalled();
  });

  it('never starts its recheck timer when uninit lands while the device is still starting', async () => {
    const { device, readInsightsSetup, setWarning } = await create('no_meter_reading');
    const init = device.onInit();
    await device.onUninit();
    await init;
    expect(vi.getTimerCount()).toBe(0);
    expect(device.homey.settings.listenerCount('set')).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readInsightsSetup).not.toHaveBeenCalled();
    expect(setWarning).not.toHaveBeenCalled();
  });

  it.each(['setCapabilityOptions', 'setCapabilityValue'] as const)(
    'keeps no subscription when uninit lands during a %s of startup', async (step) => {
      const { device, planStatuses } = await create('ready');
      const currentPriceLevels = new CurrentPriceLevels();
      let subscribed = 0;
      for (const source of [currentPriceLevels, planStatuses]) {
        const subscribe = source.subscribe.bind(source) as (listener: never) => () => void;
        vi.spyOn(source, 'subscribe').mockImplementation((listener: unknown) => {
          const unsubscribe = subscribe(listener as never);
          subscribed += 1;
          return () => { subscribed -= 1; unsubscribe(); };
        });
      }
      currentPriceLevels.publish({ level: PriceLevel.CHEAP, prices: null });
      device.homey.app = { planStatuses, currentPriceLevels };
      vi.spyOn(device, step).mockImplementationOnce(async () => { await device.onUninit(); });
      await device.onInit();
      expect(device.homey.settings.listenerCount('set')).toBe(0);
      expect(subscribed).toBe(0);
    },
  );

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
