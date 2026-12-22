import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockHomeyInstance, resetMockHomey } from '../../mocks/homey';
import { PriceCoordinator } from '../../../lib/price/priceCoordinator';
import { createPriceOptimizationSettingsStore } from '../../../lib/price/priceOptimizationSettingsStore';
import { createPriceDataStore } from '../../../lib/price/priceDataStore';
import { createInMemoryPriceCache } from '../../helpers/priceCacheForTests';
import {
  HOMEY_PRICES_TODAY, HOMEY_PRICES_TOMORROW, PRICE_SCHEME, SWEDEN_PRICE_AREA,
} from '../../../lib/utils/settingsKeys';
import { parseSwedenSpotDay } from '../../../lib/price/swedenSpotFetch';
import { swedenSpotFixture, swedenSpotResponse } from '../../helpers/swedenSpotFixture';
import { noHomeyWebApi, unknownHubMarket } from '../../helpers/homeyWebApiStub';
import { testLogger } from '../../utils/testLogger';
import { stubHttpRequest } from '../../helpers/httpRequestStub';

const HALF_HOUR_MS = 30 * 60 * 1000;

let priceCache = createInMemoryPriceCache();

const createCoordinator = () => new PriceCoordinator({
  structuredLog: testLogger,
  homey: mockHomeyInstance as never,
  priceOptimizationSettingsStore: createPriceOptimizationSettingsStore(mockHomeyInstance.settings),
  priceDataStore: createPriceDataStore(priceCache),
  readSwedishGridCharges: () => ({ kind: 'unavailable', reason: 'not_selected' }),
  getTimeZone: () => mockHomeyInstance.clock.getTimezone(),
  usesHouseholdMeter: () => true,
  getPowerTracker: () => ({}),
  isPowerHistoryRead: () => true,
  homeyWebApiGet: noHomeyWebApi,
  readHubMarket: unknownHubMarket,
  readHubLocation: async () => ({ kind: 'unavailable' }),
  error: () => undefined,
});

const storeDay = (key: typeof HOMEY_PRICES_TODAY | typeof HOMEY_PRICES_TOMORROW, dateKey: string) => {
  priceCache.write(key, { dateKey, pricesByHour: { '0': 1 }, updatedAt: new Date().toISOString() });
};

// The mock hub runs on Europe/Oslo (CET, UTC+1 in November).
describe('PriceCoordinator next-day retry on the Homey source', () => {
  beforeEach(() => {
    priceCache = createInMemoryPriceCache();
    resetMockHomey();
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'homey');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks again every half hour while tomorrow is due, and stops once it is stored', () => {
    // 15:32 local on 2026-11-20, today stored, tomorrow not.
    vi.useFakeTimers().setSystemTime(new Date('2026-11-20T14:32:00.000Z'));
    storeDay(HOMEY_PRICES_TODAY, '2026-11-20');
    const coordinator = createCoordinator();
    const refreshSpy = vi.spyOn(coordinator, 'refreshSpotPrices').mockResolvedValue(undefined);

    coordinator.startPriceRefresh();
    vi.advanceTimersByTime(HALF_HOUR_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HALF_HOUR_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    storeDay(HOMEY_PRICES_TOMORROW, '2026-11-21');
    vi.advanceTimersByTime(2 * HALF_HOUR_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    coordinator.stop();
  });

  it('waits for the three-hourly cycle before the next day is due', () => {
    // 10:00 local: tomorrow's prices are not published yet.
    vi.useFakeTimers().setSystemTime(new Date('2026-11-20T09:00:00.000Z'));
    storeDay(HOMEY_PRICES_TODAY, '2026-11-20');
    const coordinator = createCoordinator();
    const refreshSpy = vi.spyOn(coordinator, 'refreshSpotPrices').mockResolvedValue(undefined);

    coordinator.startPriceRefresh();
    vi.advanceTimersByTime(4 * HALF_HOUR_MS);
    expect(refreshSpy).not.toHaveBeenCalled();

    coordinator.stop();
  });

  it('treats a stored next day from an earlier date as outstanding', () => {
    vi.useFakeTimers().setSystemTime(new Date('2026-11-20T14:32:00.000Z'));
    storeDay(HOMEY_PRICES_TODAY, '2026-11-20');
    storeDay(HOMEY_PRICES_TOMORROW, '2026-11-20');
    const coordinator = createCoordinator();
    const refreshSpy = vi.spyOn(coordinator, 'refreshSpotPrices').mockResolvedValue(undefined);

    coordinator.startPriceRefresh();
    vi.advanceTimersByTime(HALF_HOUR_MS);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    coordinator.stop();
  });

  it('does not retry on another price source', () => {
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'flow');
    vi.useFakeTimers().setSystemTime(new Date('2026-11-20T14:32:00.000Z'));
    const coordinator = createCoordinator();
    const refreshSpy = vi.spyOn(coordinator, 'refreshSpotPrices').mockResolvedValue(undefined);

    coordinator.startPriceRefresh();
    vi.advanceTimersByTime(4 * HALF_HOUR_MS);
    expect(refreshSpy).not.toHaveBeenCalled();

    coordinator.stop();
  });

  it('stop() clears the retry', () => {
    vi.useFakeTimers().setSystemTime(new Date('2026-11-20T14:32:00.000Z'));
    storeDay(HOMEY_PRICES_TODAY, '2026-11-20');
    const coordinator = createCoordinator();
    const refreshSpy = vi.spyOn(coordinator, 'refreshSpotPrices').mockResolvedValue(undefined);

    coordinator.startPriceRefresh();
    coordinator.stop();
    vi.advanceTimersByTime(4 * HALF_HOUR_MS);
    expect(refreshSpy).not.toHaveBeenCalled();
  });
});


describe('PriceCoordinator missing-day retry on the Swedish source', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('recovers a missing Swedish day after midnight before tomorrow is due', async () => {
    const yesterday = '2026-03-29';
    const today = '2026-03-30';
    // 23:45 Stockholm on the previous day. Its next day was never fetched.
    vi.useFakeTimers().setSystemTime(new Date('2026-03-29T21:45:00Z'));
    priceCache = createInMemoryPriceCache();
    resetMockHomey();
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'sweden');
    mockHomeyInstance.settings.set(SWEDEN_PRICE_AREA, 'SE3');
    priceCache.write('sweden_spot', {
      area: 'SE3', days: { [yesterday]: parseSwedenSpotDay(swedenSpotFixture(yesterday), yesterday) },
    });
    const request = vi.fn().mockResolvedValueOnce(swedenSpotResponse(null, 503))
      .mockImplementation(async () => swedenSpotResponse(JSON.stringify(swedenSpotFixture(today))));
    stubHttpRequest(request);
    const coordinator = createCoordinator();
    coordinator.startPriceRefresh();
    try {
      await vi.advanceTimersByTimeAsync(HALF_HOUR_MS);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(HALF_HOUR_MS);
      expect(request).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(HALF_HOUR_MS);
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls.map(([url]) => url)).toEqual([
        expect.stringContaining('/03-30_SE3.json'), expect.stringContaining('/03-30_SE3.json'),
      ]);
      expect(priceCache.read('sweden_spot')).toMatchObject({
        area: 'SE3', days: { [yesterday]: expect.any(Array), [today]: expect.any(Array) },
      });
    } finally {
      coordinator.stop();
    }
  });

  it('retries tomorrow after 13:00 Stockholm and stops once the published day is stored', async () => {
    const today = '2026-03-29';
    const tomorrow = '2026-03-30';
    // First summer-time day: 12:15 Stockholm even though UTC is 10:15.
    vi.useFakeTimers().setSystemTime(new Date(`${today}T10:15:00Z`));
    priceCache = createInMemoryPriceCache();
    resetMockHomey();
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'sweden');
    mockHomeyInstance.settings.set(SWEDEN_PRICE_AREA, 'SE3');
    priceCache.write('sweden_spot', { area: 'SE3', days: { [today]: parseSwedenSpotDay(swedenSpotFixture(today), today) } });
    const request = vi.fn().mockResolvedValueOnce(swedenSpotResponse(null, 404))
      .mockImplementation(async () => swedenSpotResponse(JSON.stringify(swedenSpotFixture(tomorrow))));
    stubHttpRequest(request);
    const coordinator = createCoordinator();
    coordinator.startPriceRefresh();

    await vi.advanceTimersByTimeAsync(HALF_HOUR_MS);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HALF_HOUR_MS);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(expect.stringContaining('/03-30_SE3.json'), expect.any(Object));
    await vi.advanceTimersByTimeAsync(HALF_HOUR_MS);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(HALF_HOUR_MS);
    expect(request).toHaveBeenCalledTimes(2);
    expect(priceCache.read('sweden_spot')).toMatchObject({
      area: 'SE3', days: { [today]: expect.any(Array), [tomorrow]: expect.any(Array) },
    });
    coordinator.stop();
  });
});
