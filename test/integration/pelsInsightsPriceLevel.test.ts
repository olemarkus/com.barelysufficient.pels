import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import type { PelsStatus } from '../../lib/plan/pelsStatus';
import { CurrentPriceLevels } from '../../lib/price/currentPriceLevels';
import { PriceLevelFlowPublisher } from '../../lib/price/priceLevelFlowPublisher';
import { PriceLevel } from '../../lib/price/priceLevels';
import { captureLogger } from '../utils/loggerCapture';
import { partialDouble } from '../helpers/partialDouble';
import { loadPelsInsightsDeviceClass, type PelsInsightsDeviceUnderTest } from '../helpers/pelsInsightsDeviceHarness';

vi.mock('homey', async () => {
  const { FakeInsightsDeviceBase: Device } = await import('../helpers/pelsInsightsDeviceHarness.js');
  return { default: { Device } };
});

let Device: new () => PelsInsightsDeviceUnderTest;
beforeAll(async () => { Device = await loadPelsInsightsDeviceClass(); });

const PRICE = 'pels_price_level';
const IMPORT = 'pels_price_now';
const EXPORT = 'pels_export_price_now';
const prices = { importPrice: 0, exportPrice: -0.02, unit: '€/kWh' };

describe('PELS Insights follows the price clock independently of the plan', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('updates at the quarter, clears a gap and ignores older levels from a plan', async () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-06-01T08:00:00Z');
    vi.setSystemTime(start);
    const quarter = 15 * 60_000;
    const currentPriceLevels = new CurrentPriceLevels();
    const planStatuses = createPlanStatusRegistry();
    const flow = { getTriggerCard: () => ({ trigger: async () => undefined }) };
    const publisher = new PriceLevelFlowPublisher(flow, (now) => {
      if (now < start + quarter) {
        return { level: PriceLevel.CHEAP, prices, nextBoundaryMs: start + quarter, usesLiveMeter: false };
      }
      if (now < start + 2 * quarter) {
        return {
          level: PriceLevel.UNKNOWN, prices: null, nextBoundaryMs: start + 2 * quarter, usesLiveMeter: false,
        };
      }
      return {
        level: PriceLevel.EXPENSIVE, prices: { ...prices, importPrice: 0.6 },
        nextBoundaryMs: null, usesLiveMeter: false,
      };
    }, undefined, currentPriceLevels);
    publisher.start();
    const device = new Device();
    device.homey.app = { currentPriceLevels, planStatuses };
    await device.onInit();
    expect(device.capabilityValues.get(PRICE)).toBe(PriceLevel.CHEAP);
    expect(device.capabilityValues.get(IMPORT)).toBe(0);
    expect(device.capabilityValues.get(EXPORT)).toBe(-0.02);
    expect(device.getCapabilityOptions(IMPORT)).toEqual({ units: { en: '€/kWh' } });
    expect(device.getCapabilityOptions(EXPORT)).toEqual({ units: { en: '€/kWh' } });

    await vi.advanceTimersByTimeAsync(quarter);
    expect(device.capabilityValues.get(PRICE)).toBeNull();
    expect(device.capabilityValues.get(IMPORT)).toBeNull();
    expect(device.capabilityValues.get(EXPORT)).toBeNull();
    await vi.advanceTimersByTimeAsync(quarter);
    expect(device.capabilityValues.get(PRICE)).toBe(PriceLevel.EXPENSIVE);
    expect(device.capabilityValues.get(IMPORT)).toBe(0.6);
    expect(device.setCapabilityOptionsCalls.filter(([id]) => id === IMPORT)).toHaveLength(1);
    planStatuses.publish('main', partialDouble<PelsStatus>({ priceLevel: PriceLevel.CHEAP, devicesOn: 2 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(device.capabilityValues.get('pels_devices_on')).toBe(2);
    expect(device.capabilityValues.get(PRICE)).toBe(PriceLevel.EXPENSIVE);
    await device.onUninit();
    publisher.stop();
  });

  it('replays the latest values on Repair and updates units even if the price level stays the same', async () => {
    vi.useFakeTimers();
    const currentPriceLevels = new CurrentPriceLevels();
    const device = new Device();
    device.homey.app = { currentPriceLevels };
    await device.onInit();
    currentPriceLevels.publish({ level: PriceLevel.CHEAP, prices });
    await vi.advanceTimersByTimeAsync(0);
    device.capabilityValues.delete(EXPORT);
    await device.refreshPricesAfterRepair();
    expect(device.capabilityValues.get(EXPORT)).toBe(-0.02);

    const writes = vi.spyOn(device, 'setCapabilityValue');
    currentPriceLevels.publish({
      level: PriceLevel.CHEAP, prices: { importPrice: 12, exportPrice: null, unit: 'øre/kWh' },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(writes.mock.calls).toEqual([[IMPORT, null], [IMPORT, 12], [EXPORT, null]]);
    expect(device.getCapabilityOptions(IMPORT)).toEqual({ units: { en: 'øre/kWh' } });
    await device.onUninit();
  });

  it('initializes missing options, retries a rejected write and leaves repeated samples alone', async () => {
    const capture = captureLogger();
    const device = new Device();
    const currentPriceLevels = new CurrentPriceLevels();
    device.homey.app = { currentPriceLevels };
    await device.onInit();
    device.capabilityValues.set(IMPORT, null);
    const setOptions = vi.spyOn(device, 'setCapabilityOptions').mockRejectedValueOnce(new Error('unavailable'));
    currentPriceLevels.publish({ level: PriceLevel.NORMAL, prices });
    await vi.waitFor(() => expect(device.capabilityValues.get(EXPORT)).toBe(-0.02));
    expect(device.capabilityValues.get(IMPORT)).toBeNull();
    expect(capture.findEvent('pels_insights_update_price_failed')).toMatchObject({ capability: IMPORT });

    await device.refreshPricesAfterRepair();
    expect(device.capabilityValues.get(IMPORT)).toBe(0);
    const writes = vi.spyOn(device, 'setCapabilityValue');
    setOptions.mockClear();
    await device.refreshPricesAfterRepair();
    expect(setOptions).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();

    vi.spyOn(device, 'getCapabilityOptions').mockImplementationOnce(() => { throw new Error('SDK unavailable'); });
    await device.refreshPricesAfterRepair();
    expect(capture.findEvents('pels_insights_update_price_failed')).toHaveLength(2);
    expect(setOptions).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    await device.onUninit();
  });

  it('leaves the last reading until a resolved gap and stops following at teardown', async () => {
    vi.useFakeTimers();
    const currentPriceLevels = new CurrentPriceLevels();
    const device = new Device();
    device.homey.app = { currentPriceLevels };
    device.capabilityValues.set(PRICE, PriceLevel.NORMAL);
    await device.onInit();
    expect(device.capabilityValues.get(PRICE)).toBe(PriceLevel.NORMAL);
    currentPriceLevels.publish({ level: PriceLevel.UNKNOWN, prices: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(device.capabilityValues.get(PRICE)).toBeNull();

    await device.onUninit();
    currentPriceLevels.publish({ level: PriceLevel.CHEAP, prices });
    await vi.advanceTimersByTimeAsync(0);
    expect(device.capabilityValues.get(PRICE)).toBeNull();
  });
});
