import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import type { PelsStatus } from '../../lib/plan/pelsStatus';
import { CurrentPriceLevels } from '../../lib/price/currentPriceLevels';
import { PriceLevelFlowPublisher } from '../../lib/price/priceLevelFlowPublisher';
import { PriceLevel } from '../../lib/price/priceLevels';
import { partialDouble } from '../helpers/partialDouble';
import { loadPelsInsightsDeviceClass, type PelsInsightsDeviceUnderTest } from '../helpers/pelsInsightsDeviceHarness';

vi.mock('homey', async () => {
  const { FakeInsightsDeviceBase: Device } = await import('../helpers/pelsInsightsDeviceHarness.js');
  return { default: { Device } };
});

let Device: new () => PelsInsightsDeviceUnderTest;
beforeAll(async () => { Device = await loadPelsInsightsDeviceClass(); });

const PRICE = 'pels_price_level';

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
        return { level: PriceLevel.CHEAP, nextBoundaryMs: start + quarter, usesLiveMeter: false };
      }
      if (now < start + 2 * quarter) {
        return { level: PriceLevel.UNKNOWN, nextBoundaryMs: start + 2 * quarter, usesLiveMeter: false };
      }
      return { level: PriceLevel.EXPENSIVE, nextBoundaryMs: null, usesLiveMeter: false };
    }, undefined, currentPriceLevels);
    publisher.start();
    const device = new Device();
    device.homey.app = { currentPriceLevels, planStatuses };
    await device.onInit();
    expect(device.capabilityValues.get(PRICE)).toBe(PriceLevel.CHEAP);

    await vi.advanceTimersByTimeAsync(quarter);
    expect(device.capabilityValues.get(PRICE)).toBeNull();
    await vi.advanceTimersByTimeAsync(quarter);
    expect(device.capabilityValues.get(PRICE)).toBe(PriceLevel.EXPENSIVE);
    planStatuses.publish('main', partialDouble<PelsStatus>({ priceLevel: PriceLevel.CHEAP, devicesOn: 2 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(device.capabilityValues.get('pels_devices_on')).toBe(2);
    expect(device.capabilityValues.get(PRICE)).toBe(PriceLevel.EXPENSIVE);
    await device.onUninit();
    publisher.stop();
  });

  it('leaves the last reading until a resolved gap and stops following at teardown', async () => {
    vi.useFakeTimers();
    const currentPriceLevels = new CurrentPriceLevels();
    const device = new Device();
    device.homey.app = { currentPriceLevels };
    device.capabilityValues.set(PRICE, PriceLevel.NORMAL);
    await device.onInit();
    expect(device.capabilityValues.get(PRICE)).toBe(PriceLevel.NORMAL);
    currentPriceLevels.publish(PriceLevel.UNKNOWN);
    await vi.advanceTimersByTimeAsync(0);
    expect(device.capabilityValues.get(PRICE)).toBeNull();

    await device.onUninit();
    currentPriceLevels.publish(PriceLevel.CHEAP);
    await vi.advanceTimersByTimeAsync(0);
    expect(device.capabilityValues.get(PRICE)).toBeNull();
  });
});
