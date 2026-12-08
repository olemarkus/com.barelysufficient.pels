import { PriceCoordinator } from '../../lib/price/priceCoordinator';
import { createPriceOptimizationSettingsStore } from '../../lib/price/priceOptimizationSettingsStore';
import PriceService from '../../lib/price/priceService';
import type { PriceServiceLoggingSinks } from '../../lib/price/priceServiceLoggingSinks';
import { createPriceDataStore } from '../../lib/price/priceDataStore';
import { createInMemoryPriceCache } from '../helpers/priceCacheForTests';
import type { PriceCacheKey } from '../../lib/price/priceCacheStore';
import { mockHomeyInstance, resetMockHomey, setMockApiApp } from '../mocks/homey';
import {
  COMBINED_PRICES,
  EXPORT_FIXED,
  EXPORT_PRICE_ENABLED,
  EXPORT_PRICE_SOURCE,
  POWERHOUR_DEVICE_ID,
  POWERHOUR_PRICES_CURRENCY,
  POWERHOUR_PRICES_DEVICE,
  POWERHOUR_PRICES_TODAY,
  POWERHOUR_PRICES_TOMORROW,
  PRICE_SCHEME,
  PRICE_THRESHOLD_PERCENT,
} from '../../lib/utils/settingsKeys';
import { POWERHOUR_APP_ID } from '../../lib/price/powerhourPriceFetch';
import {
  getDateKeyInTimeZone,
  getDateKeyStartMs,
  shiftDateKey,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { hubMarketIn, noHomeyEnergyPrices, noHomeyWebApi } from '../helpers/homeyWebApiStub';
import type Homey from 'homey';
import { testLogger } from '../utils/testLogger';

const sinks = (overrides: Partial<PriceServiceLoggingSinks> = {}): PriceServiceLoggingSinks => ({
  structuredLog: testLogger,
  ...overrides,
});

// The price cache the service under test reads; each test starts on an empty one.
let priceCache = createInMemoryPriceCache();

/** Make every read of `key` fail, as a userdata read that throws does: `unreadable`, not absent. */
const failReadsOf = (key: PriceCacheKey) => {
  const read = priceCache.read.bind(priceCache);
  return vi.spyOn(priceCache, 'read').mockImplementation((candidate) => {
    if (candidate === key) throw new Error('userdata read failed');
    return read(candidate);
  });
};

const buildService = () => new PriceService(
  mockHomeyInstance as unknown as Homey.App['homey'],
  sinks(),
  () => 'Europe/Oslo',
  noHomeyEnergyPrices,
  createPriceDataStore(mockHomeyInstance.settings, priceCache),
  () => ({}),
  noHomeyWebApi,
);

describe('Power by the Hour price service', () => {
  const timeZone = 'Europe/Oslo';
  // 14:00 local, so the app's "current period onwards" answer is a partial day.
  const fixedNow = new Date(Date.UTC(2026, 0, 19, 13, 0, 0));
  const todayKey = getDateKeyInTimeZone(fixedNow, timeZone);
  const tomorrowKey = shiftDateKey(todayKey, 1);

  /** The app's payload: hourly slots from `fromHour` to the end of `dateKey`. */
  const dapPrices = (
    dateKey: string,
    fromHour: number,
    price: (hour: number) => number,
    exportPrice: (hour: number) => number = () => 0,
  ) => {
    const dayStartMs = getDateKeyStartMs(dateKey, timeZone);
    return {
      generatedAt: new Date().toISOString(),
      prices: [{
        deviceId: 'no2-device',
        deviceName: 'NO_Norway_2',
        driverType: 'dap',
        biddingZone: '10YNO-2--------T',
        currency: '€',
        priceInterval: 60,
        slots: Array.from({ length: 24 - fromHour }, (_, index) => ({
          time: new Date(dayStartMs + (fromHour + index) * 3_600_000).toISOString(),
          importPrice: price(fromHour + index),
          exportPrice: exportPrice(fromHour + index),
          isForecast: false,
        })),
      }],
    };
  };

  beforeEach(() => {
    priceCache = createInMemoryPriceCache();
    resetMockHomey();
    setMockApiApp(POWERHOUR_APP_ID, null);
    vi.useFakeTimers().setSystemTime(fixedNow);
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'powerhour');
  });

  afterEach(() => {
    setMockApiApp(POWERHOUR_APP_ID, null);
    vi.useRealTimers();
  });

  it('stores what the app publishes, and remembers which device it came from', async () => {
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, (hour) => hour / 100),
    });

    await buildService().refreshSpotPrices(true);

    const stored = priceCache.read(POWERHOUR_PRICES_TODAY) as {
      dateKey?: string; pricesByHour?: Record<string, number>;
    };
    expect(stored?.dateKey).toBe(todayKey);
    expect(stored?.pricesByHour?.['14']).toBeCloseTo(0.14);
    expect(priceCache.read(POWERHOUR_PRICES_CURRENCY)).toBe('€');
    expect(priceCache.read(POWERHOUR_PRICES_DEVICE)).toBe('no2-device');
  });

  it('serves the stored days to the planner as hourly prices', async () => {
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, () => 1.5),
    });

    const service = buildService();
    await service.refreshSpotPrices(true);
    const hourly = service.getCombinedHourlyPrices();

    expect(hourly).toHaveLength(10);
    expect(hourly.every((entry) => entry.totalPrice === 1.5)).toBe(true);
    // The whole cost stack is the Norwegian scheme's; this source publishes one
    // opaque total and nothing is invented to fill the rest in.
    expect(hourly[0]?.spotPriceExVat).toBeUndefined();
  });

  describe('the feed-in price the app publishes', () => {
    const refreshed = async () => {
      setMockApiApp(POWERHOUR_APP_ID, {
        installed: true,
        get: async () => dapPrices(todayKey, 14, () => 1.5, (hour) => hour / 100),
      });
      const service = buildService();
      await service.refreshSpotPrices(true);
      return service;
    };

    beforeEach(() => {
      mockHomeyInstance.settings.set(EXPORT_PRICE_ENABLED, true);
      mockHomeyInstance.settings.set(EXPORT_FIXED, 0.05);
    });

    it('prices export from it when the owner chose it, on the planner series and the widget', async () => {
      mockHomeyInstance.settings.set(EXPORT_PRICE_SOURCE, 'power_by_the_hour');
      const service = await refreshed();

      const hourly = service.getCombinedHourlyPrices();
      expect(hourly[0]?.exportPrice).toBeCloseTo(0.14);
      expect(hourly[9]?.exportPrice).toBeCloseTo(0.23);
      // The import side, and so the price level, is untouched by it.
      expect(hourly.every((entry) => entry.totalPrice === 1.5)).toBe(true);
      const timeline = service.getPriceTimeline();
      expect(timeline.state === 'ready' && timeline.hasExportPrice).toBe(true);
    });

    it('leaves the owner’s own amounts in force while they have not chosen it', async () => {
      const service = await refreshed();
      expect(service.getCombinedHourlyPrices().every((entry) => entry.exportPrice === 0.05)).toBe(true);
    });

    it('pays nothing for export with export pricing off, whichever source was chosen', async () => {
      mockHomeyInstance.settings.set(EXPORT_PRICE_SOURCE, 'power_by_the_hour');
      mockHomeyInstance.settings.set(EXPORT_PRICE_ENABLED, false);
      const service = await refreshed();
      expect(service.getCombinedHourlyPrices().some((entry) => entry.exportPrice !== undefined)).toBe(false);
    });
  });

  it('labels prices in the app’s own currency', async () => {
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, () => 1),
    });

    const service = buildService();
    await service.refreshSpotPrices(true);

    expect(service.getPriceUnitLabel()).toBe('€');
  });

  // The app answers from the current period onwards; a second refresh must not
  // delete the morning it already knows about.
  it('keeps hours the app no longer publishes', async () => {
    const service = buildService();
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 0, (hour) => hour),
    });
    await service.refreshSpotPrices(true);

    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 20, (hour) => hour),
    });
    await service.refreshSpotPrices(true);

    const stored = priceCache.read(POWERHOUR_PRICES_TODAY) as {
      pricesByHour?: Record<string, number>;
    };
    expect(Object.keys(stored?.pricesByHour ?? {})).toHaveLength(24);
    expect(stored?.pricesByHour?.['3']).toBe(3);
  });

  it('stores tomorrow once the app has it', async () => {
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => {
        const today = dapPrices(todayKey, 14, () => 1);
        const tomorrow = dapPrices(tomorrowKey, 0, () => 2);
        const [todayDevice] = today.prices;
        const [tomorrowDevice] = tomorrow.prices;
        return {
          generatedAt: today.generatedAt,
          prices: [{
            ...todayDevice,
            slots: [...(todayDevice?.slots ?? []), ...(tomorrowDevice?.slots ?? [])],
          }],
        };
      },
    });

    await buildService().refreshSpotPrices(true);

    const stored = priceCache.read(POWERHOUR_PRICES_TOMORROW) as { dateKey?: string };
    expect(stored?.dateKey).toBe(tomorrowKey);
  });

  // The app answers from the current period onwards, and only the ROTATION
  // moves a `tomorrow` payload that has become today into the today slot. Boot
  // after local midnight without rotating first and the merge base is dated
  // yesterday: today is written as the app's future-only answer, and the
  // rotation later in the series build then clears the copy of today that still
  // held the elapsed hours.
  it('keeps the elapsed hours across a local-day rollover', async () => {
    const nightKey = shiftDateKey(todayKey, -1);
    const fullDay = (dateKey: string) => ({
      dateKey,
      pricesByHour: Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), hour])),
      updatedAt: fixedNow.toISOString(),
    });
    // Yesterday in the today slot, and today's full day still in tomorrow's —
    // exactly what a home that has not rotated since midnight holds.
    priceCache.write(POWERHOUR_PRICES_TODAY, fullDay(nightKey));
    priceCache.write(POWERHOUR_PRICES_TOMORROW, fullDay(todayKey));
    priceCache.write(POWERHOUR_PRICES_DEVICE, 'no2-device');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, (hour) => hour),
    });

    await buildService().refreshSpotPrices(true);

    const stored = priceCache.read(POWERHOUR_PRICES_TODAY) as {
      dateKey?: string; pricesByHour?: Record<string, number>;
    };
    expect(stored?.dateKey).toBe(todayKey);
    expect(Object.keys(stored?.pricesByHour ?? {})).toHaveLength(24);
    expect(stored?.pricesByHour?.['3']).toBe(3);
  });

  // The app is installed and running; the route itself failed. Nothing about
  // that says the stored days are wrong.
  it('leaves the stored days untouched when the route rejects', async () => {
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, () => 1),
    });
    const service = buildService();
    await service.refreshSpotPrices(true);
    const before = priceCache.read(POWERHOUR_PRICES_TODAY);

    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => { throw new Error('route gone'); },
    });
    await service.refreshSpotPrices(true);

    expect(priceCache.read(POWERHOUR_PRICES_TODAY)).toEqual(before);
    expect(service.getPowerhourSourceUiStatus()).toEqual({ kind: 'app_unavailable' });
  });

  const buildCoordinator = () => new PriceCoordinator({
    homey: mockHomeyInstance as never,
    priceOptimizationSettingsStore: createPriceOptimizationSettingsStore(mockHomeyInstance.settings),
    priceDataStore: createPriceDataStore(mockHomeyInstance.settings, priceCache),
    readSwedishGridCharges: () => ({ kind: 'unavailable', reason: 'not_selected' }),
    getTimeZone: () => timeZone,
    usesHouseholdMeter: () => true,
    getPowerTracker: () => ({}),
    homeyWebApiGet: noHomeyWebApi,
    readHubMarket: hubMarketIn('NL'),
    readHubLocation: async () => ({ kind: 'unavailable' }),
    error: () => undefined,
    structuredLog: testLogger,
  });

  it('keeps both days through an empty startup reply and merges the retry', async () => {
    const today = dapPrices(todayKey, 14, () => 1);
    const tomorrow = dapPrices(tomorrowKey, 0, () => 2);
    const device = today.prices[0]!;
    const nextDay = tomorrow.prices[0]!;
    const get = vi.fn().mockResolvedValue({
      prices: [{ ...device, slots: [...device.slots, ...nextDay.slots] }],
    });
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get });
    mockHomeyInstance.settings.unset(PRICE_SCHEME);
    const starting = buildCoordinator();
    await starting.refreshSpotPrices();
    starting.stop();
    const cached = starting.getCombinedHourlyPrices();
    expect(cached).toHaveLength(34);

    get.mockReset().mockResolvedValue({ prices: [] });
    const restarted = buildCoordinator();
    restarted.startPriceRefresh();
    await restarted.refreshSpotPrices();
    expect(restarted.getCombinedHourlyPrices()).toEqual(cached);
    expect(priceCache.read(POWERHOUR_PRICES_DEVICE)).toBe('no2-device');

    get.mockResolvedValueOnce(dapPrices(todayKey, 15, () => 3));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const recovered = restarted.getCombinedHourlyPrices();
    expect(recovered.map((hour) => hour.totalPrice)).toEqual([
      1, ...Array<number>(9).fill(3), ...Array<number>(24).fill(2),
    ]);
    expect(get).toHaveBeenCalledTimes(2);
    restarted.stop();
  });

  it.each([
    ['retry', false],
    ['stop', true],
  ])('handles a first startup reply with no cache and a subsequent %s', async (_case, stop) => {
    const get = vi.fn().mockResolvedValue({ prices: [] });
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get });
    const coordinator = buildCoordinator();
    coordinator.startPriceRefresh();
    await coordinator.refreshSpotPrices();
    expect(coordinator.getCombinedHourlyPrices()).toEqual([]);
    if (stop) coordinator.stop();
    get.mockResolvedValue(dapPrices(todayKey, 14, () => 1));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(get).toHaveBeenCalledTimes(stop ? 1 : 2);
    expect(coordinator.getCombinedHourlyPrices()).toHaveLength(stop ? 0 : 10);
    coordinator.stop();
  });

  it.each([
    ['empty', []],
    ['unreadable', null],
  ])('keeps a chosen device’s prices while it is listed with %s slots', async (_reading, slots) => {
    mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, 'no2-device');
    const payload = dapPrices(todayKey, 14, () => 1);
    const [device] = payload.prices;
    const get = vi.fn().mockResolvedValueOnce(payload).mockResolvedValue({
      prices: [{ ...device, slots }, { ...device, deviceId: 'no1-device' }],
    });
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get });
    const coordinator = buildCoordinator();
    await coordinator.refreshSpotPrices();
    const before = coordinator.getCombinedHourlyPrices();
    expect(before).toHaveLength(10);
    await coordinator.refreshSpotPrices();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(coordinator.getCombinedHourlyPrices()).toEqual(before);
    expect(get).toHaveBeenCalledTimes(3);
    coordinator.stop();
  });

  it('clears cached prices when the inventory is still empty on the recovery read', async () => {
    const get = vi.fn().mockResolvedValueOnce(dapPrices(todayKey, 14, () => 1))
      .mockResolvedValue({ prices: [] });
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get });
    const coordinator = buildCoordinator();
    await coordinator.refreshSpotPrices();
    await coordinator.refreshSpotPrices();
    expect(coordinator.getCombinedHourlyPrices()).toHaveLength(10);
    expect(coordinator.combinedPricesReader.readStore(new Date(), timeZone)?.days[todayKey]).toBeDefined();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(coordinator.getCombinedHourlyPrices()).toEqual([]);
    expect(coordinator.combinedPricesReader.readStore(new Date(), timeZone)?.days).toEqual({});
    expect(priceCache.read(POWERHOUR_PRICES_DEVICE)).toBeNull();
    expect(get).toHaveBeenCalledTimes(3);
    coordinator.stop();
  });

  it('ignores an empty recovery reply overtaken by a successful refresh', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(dapPrices(todayKey, 14, () => 1))
      .mockResolvedValueOnce({ prices: [] });
    let answerRecovery = (_payload: { prices: unknown[] }): void => {};
    const recovery = new Promise<{ prices: unknown[] }>((resolve) => { answerRecovery = resolve; });
    get.mockReturnValueOnce(recovery).mockResolvedValue(dapPrices(todayKey, 15, () => 2));
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get });
    const coordinator = buildCoordinator();
    try {
      await coordinator.refreshSpotPrices();
      await coordinator.refreshSpotPrices();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(get).toHaveBeenCalledTimes(3);
      await coordinator.refreshSpotPrices();
      const refreshed = coordinator.getCombinedHourlyPrices();
      expect(refreshed).toHaveLength(10);
      expect(refreshed.at(-1)?.totalPrice).toBe(2);

      answerRecovery({ prices: [] });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(coordinator.getCombinedHourlyPrices()).toEqual(refreshed);
      expect(get).toHaveBeenCalledTimes(4);
    } finally {
      coordinator.stop();
    }
  });

  it('clears the previous device’s prices when a different device is chosen during an empty reply', async () => {
    const get = vi.fn().mockResolvedValueOnce(dapPrices(todayKey, 14, () => 1))
      .mockResolvedValue({ prices: [] });
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get });
    const service = buildService();
    await service.refreshSpotPrices();
    expect(service.getCombinedHourlyPrices()).toHaveLength(10);
    mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, 'no1-device');
    await service.refreshSpotPrices();
    expect(service.getCombinedHourlyPrices()).toEqual([]);
  });

  it.each(['empty', 'today', 'tomorrow'])(
    'invalidates persisted prices after a device change with a %s reply even if the combined rebuild fails',
    async (reply) => {
      const get = vi.fn().mockResolvedValueOnce(dapPrices(todayKey, 14, () => 1))
        .mockResolvedValue({ prices: [] });
      setMockApiApp(POWERHOUR_APP_ID, { installed: true, get });
      const service = buildService();
      await service.refreshSpotPrices();
      const oldCombined = priceCache.read(COMBINED_PRICES);
      expect(oldCombined).toMatchObject({
        days: { [todayKey]: { hours: expect.arrayContaining([expect.objectContaining({ total: 1 })]) } },
      });

      mockHomeyInstance.settings.set(COMBINED_PRICES, oldCombined);
      mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, 'no1-device');
      if (reply !== 'empty') {
        const payload = reply === 'today' ? dapPrices(todayKey, 14, () => 2) : dapPrices(tomorrowKey, 0, () => 2);
        get.mockResolvedValueOnce({ prices: payload.prices.map((device) => ({ ...device, deviceId: 'no1-device' })) });
      }
      const getSetting = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
      const settingsRead = vi.spyOn(mockHomeyInstance.settings, 'get').mockImplementation((key) => {
        if (key === PRICE_THRESHOLD_PERCENT) throw new Error('Price threshold unavailable');
        return getSetting(key);
      });
      try {
        await expect(service.refreshSpotPrices()).rejects.toThrow('Price threshold unavailable');
      } finally {
        settingsRead.mockRestore();
      }
      expect(priceCache.read(POWERHOUR_PRICES_DEVICE)).toBe(reply === 'empty' ? null : 'no1-device');
      expect(createPriceDataStore(mockHomeyInstance.settings, priceCache).readCombinedRaw()).toBeNull();

      await service.refreshSpotPrices();
      expect(priceCache.read(COMBINED_PRICES)).toBeNull();

      const payload = dapPrices(todayKey, 14, () => 2);
      get.mockResolvedValue({ prices: payload.prices.map((device) => ({ ...device, deviceId: 'no1-device' })) });
      await service.refreshSpotPrices();
      expect(priceCache.read(COMBINED_PRICES)).toMatchObject({
        days: { [todayKey]: { hours: expect.arrayContaining([expect.objectContaining({ total: 2 })]) } },
      });
    },
  );

  // "No device in force" and "priced from a device the owner has stopped using"
  // cannot both be true; the settings page says the first, so the cache goes.
  it('drops the previous device’s days once no device is in force', async () => {
    mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, 'no2-device');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, () => 1),
    });
    const service = buildService();
    await service.refreshSpotPrices(true);
    expect(priceCache.read(POWERHOUR_PRICES_TODAY)).toBeTruthy();

    // The owner's device is gone from the app, and another is in its place.
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => {
        const payload = dapPrices(todayKey, 14, () => 1);
        const [first] = payload.prices;
        return { ...payload, prices: [{ ...first, deviceId: 'no1-device' }] };
      },
    });
    await service.refreshSpotPrices(true);

    expect(priceCache.read(POWERHOUR_PRICES_TODAY)).toBeFalsy();
    expect(service.getCombinedHourlyPrices()).toEqual([]);
  });

  // A day cleared on a device change was
  // later read as `unreadable`, and the source never stored that day again — the
  // home stayed unpriced for good. A cleared day is now no row at all.
  it('prices the home again after the device is changed', async () => {
    mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, 'no2-device');
    const twoDevices = async () => {
      const payload = dapPrices(todayKey, 14, () => 1);
      const [first] = payload.prices;
      return {
        ...payload,
        prices: [first, { ...first, deviceId: 'no1-device', deviceName: 'NO_Norway_1' }],
      };
    };
    setMockApiApp(POWERHOUR_APP_ID, { installed: true, get: twoDevices });
    const service = buildService();
    await service.refreshSpotPrices(true);
    expect(priceCache.read(POWERHOUR_PRICES_TODAY)).toBeTruthy();

    // The owner un-chooses: the previous device's days are dropped.
    mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, '');
    await service.refreshSpotPrices(true);
    expect(priceCache.read(POWERHOUR_PRICES_TODAY)).toBeNull();

    // They pick the other one; prices must come back.
    mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, 'no1-device');
    await service.refreshSpotPrices(true);

    const stored = priceCache.read(POWERHOUR_PRICES_TODAY) as { dateKey?: string };
    expect(stored?.dateKey).toBe(todayKey);
    expect(service.getCombinedHourlyPrices().length).toBeGreaterThan(0);
  });

  // Codex P1 on #2462. With today stale and the tomorrow slot unreadable, a pass
  // that writes anything is fatal: it puts this device's future-only answer in
  // the today slot, and the NEXT pass — seeing today as current — clears the
  // tomorrow copy that still held the elapsed hours. So the pass decides nothing.
  // A boot whose import of a day came back empty leaves the day only in its old
  // settings key. The next pass must pick it up from there rather than merge the
  // app's future-only answer onto an empty day and lose this morning's hours.
  it('picks a day still pending its import up from the old settings key before merging', async () => {
    const wholeToday = {
      dateKey: todayKey,
      pricesByHour: Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), hour])),
      updatedAt: fixedNow.toISOString(),
    };
    mockHomeyInstance.settings.set(POWERHOUR_PRICES_TODAY, wholeToday);
    mockHomeyInstance.settings.set(POWERHOUR_PRICES_DEVICE, 'no2-device');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, (hour) => hour),
    });

    await buildService().refreshSpotPrices(true);

    const today = priceCache.read(POWERHOUR_PRICES_TODAY) as { pricesByHour?: Record<string, number> };
    expect(Object.keys(today?.pricesByHour ?? {})).toHaveLength(24);
    expect(today?.pricesByHour?.['3']).toBe(3);
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(POWERHOUR_PRICES_TODAY);
  });

  it('writes nothing over a day whose pending old key does not come back', async () => {
    const wholeToday = {
      dateKey: todayKey,
      pricesByHour: Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), hour])),
      updatedAt: fixedNow.toISOString(),
    };
    mockHomeyInstance.settings.set(POWERHOUR_PRICES_TODAY, wholeToday);
    priceCache.write(POWERHOUR_PRICES_DEVICE, 'no2-device');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, (hour) => hour),
    });
    const service = buildService();
    const originalGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    const get = vi.spyOn(mockHomeyInstance.settings, 'get')
      .mockImplementation((key: string) => (key === POWERHOUR_PRICES_TODAY ? undefined : originalGet(key)));

    await service.refreshSpotPrices(true);
    get.mockRestore();

    expect(priceCache.read(POWERHOUR_PRICES_TODAY)).toBeNull();
    expect(mockHomeyInstance.settings.getKeys()).toContain(POWERHOUR_PRICES_TODAY);

    await service.refreshSpotPrices(true);
    const today = priceCache.read(POWERHOUR_PRICES_TODAY) as { pricesByHour?: Record<string, number> };
    expect(Object.keys(today?.pricesByHour ?? {})).toHaveLength(24);
  });

  // A key list that cannot be read makes the import skip the key unread, and
  // the day it holds is not absent. Merged as absent, the app's future-only
  // answer became the whole day, and the next import retired the key under
  // that row with this morning's hours in it.
  it('writes nothing over a pending day while the key list cannot be read', async () => {
    const wholeToday = {
      dateKey: todayKey,
      pricesByHour: Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), hour])),
      updatedAt: fixedNow.toISOString(),
    };
    mockHomeyInstance.settings.set(POWERHOUR_PRICES_TODAY, wholeToday);
    priceCache.write(POWERHOUR_PRICES_DEVICE, 'no2-device');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, (hour) => hour),
    });
    const service = buildService();
    const getKeys = vi.spyOn(mockHomeyInstance.settings, 'getKeys').mockImplementation(() => {
      throw new Error('settings unavailable');
    });

    await service.refreshSpotPrices(true);
    getKeys.mockRestore();

    expect(priceCache.read(POWERHOUR_PRICES_TODAY)).toBeNull();
    expect(mockHomeyInstance.settings.get(POWERHOUR_PRICES_TODAY)).toEqual(wholeToday);

    await service.refreshSpotPrices(true);
    const today = priceCache.read(POWERHOUR_PRICES_TODAY) as { pricesByHour?: Record<string, number> };
    expect(Object.keys(today?.pricesByHour ?? {})).toHaveLength(24);
    expect(today?.pricesByHour?.['3']).toBe(3);
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(POWERHOUR_PRICES_TODAY);
  });

  // Only the import's own read flakes; the reader's read right after it finds
  // the whole day. That value is a day the import has yet to take, not
  // absence: merged as absent, the app's future-only answer became the whole
  // day, and the next import retired the key under that row.
  it('writes nothing over a pending day when only the import’s read of it throws', async () => {
    const wholeToday = {
      dateKey: todayKey,
      pricesByHour: Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), hour])),
      updatedAt: fixedNow.toISOString(),
    };
    mockHomeyInstance.settings.set(POWERHOUR_PRICES_TODAY, wholeToday);
    priceCache.write(POWERHOUR_PRICES_DEVICE, 'no2-device');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, (hour) => hour),
    });
    const service = buildService();
    const originalGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    let flaked = false;
    const get = vi.spyOn(mockHomeyInstance.settings, 'get').mockImplementation((key: string) => {
      if (key !== POWERHOUR_PRICES_TODAY || flaked) return originalGet(key);
      flaked = true;
      throw new Error('settings read failed');
    });

    await service.refreshSpotPrices(true);
    get.mockRestore();

    expect(flaked).toBe(true);
    expect(priceCache.read(POWERHOUR_PRICES_TODAY)).toBeNull();
    expect(mockHomeyInstance.settings.get(POWERHOUR_PRICES_TODAY)).toEqual(wholeToday);

    await service.refreshSpotPrices(true);
    const today = priceCache.read(POWERHOUR_PRICES_TODAY) as { pricesByHour?: Record<string, number> };
    expect(Object.keys(today?.pricesByHour ?? {})).toHaveLength(24);
    expect(today?.pricesByHour?.['3']).toBe(3);
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(POWERHOUR_PRICES_TODAY);
  });

  // A listed key reading back malformed is a failed read. Here the import's
  // read of the pending tomorrow key (today's whole day, not yet rotated)
  // comes back as garbage once, and the reader's read right after it finds the
  // day. Read as absent, the rotation cleared yesterday and promoted nothing,
  // the merge wrote the app's future-only answer as today, and the next
  // rotation cleared the imported tomorrow copy that held the elapsed hours.
  it('keeps a pending day across the rotation when only the import read it malformed', async () => {
    const fullDay = (dateKey: string) => ({
      dateKey,
      pricesByHour: Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), hour])),
      updatedAt: fixedNow.toISOString(),
    });
    const nightKey = shiftDateKey(todayKey, -1);
    priceCache.write(POWERHOUR_PRICES_TODAY, fullDay(nightKey));
    priceCache.write(POWERHOUR_PRICES_DEVICE, 'no2-device');
    mockHomeyInstance.settings.set(POWERHOUR_PRICES_TOMORROW, fullDay(todayKey));
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, (hour) => hour),
    });
    const service = buildService();
    const originalGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    let flaked = false;
    const get = vi.spyOn(mockHomeyInstance.settings, 'get').mockImplementation((key: string) => {
      if (key !== POWERHOUR_PRICES_TOMORROW || flaked) return originalGet(key);
      flaked = true;
      return 'garbage';
    });

    await service.refreshSpotPrices(true);
    get.mockRestore();

    expect(flaked).toBe(true);
    expect((priceCache.read(POWERHOUR_PRICES_TODAY) as { dateKey?: string })?.dateKey).toBe(nightKey);
    expect(mockHomeyInstance.settings.getKeys()).toContain(POWERHOUR_PRICES_TOMORROW);

    await service.refreshSpotPrices(true);
    await service.refreshSpotPrices(true);
    const today = priceCache.read(POWERHOUR_PRICES_TODAY) as {
      dateKey?: string; pricesByHour?: Record<string, number>;
    };
    expect(today?.dateKey).toBe(todayKey);
    expect(Object.keys(today?.pricesByHour ?? {})).toHaveLength(24);
    expect(today?.pricesByHour?.['3']).toBe(3);
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(POWERHOUR_PRICES_TOMORROW);
  });

  it('keeps the elapsed hours when a stored day cannot be read', async () => {
    const nightKey = shiftDateKey(todayKey, -1);
    const fullDay = (dateKey: string) => ({
      dateKey,
      pricesByHour: Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), hour])),
      updatedAt: fixedNow.toISOString(),
    });
    const wholeToday = fullDay(todayKey);
    priceCache.write(POWERHOUR_PRICES_TODAY, fullDay(nightKey));
    // Stored, but this read does not produce it — the transient the guard is for.
    priceCache.write(POWERHOUR_PRICES_TOMORROW, wholeToday);
    priceCache.write(POWERHOUR_PRICES_DEVICE, 'no2-device');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, (hour) => hour),
    });
    const service = buildService();

    const blind = failReadsOf(POWERHOUR_PRICES_TOMORROW);
    await service.refreshSpotPrices(true);
    blind.mockRestore();

    // Nothing was written while the cache could not be read.
    const afterBlind = priceCache.read(POWERHOUR_PRICES_TODAY) as { dateKey?: string };
    expect(afterBlind?.dateKey).toBe(nightKey);

    // The read recovers, with the full copy of today where it always was.
    await service.refreshSpotPrices(true);

    const today = priceCache.read(POWERHOUR_PRICES_TODAY) as {
      dateKey?: string; pricesByHour?: Record<string, number>;
    };
    expect(today?.dateKey).toBe(todayKey);
    expect(Object.keys(today?.pricesByHour ?? {})).toHaveLength(24);
    expect(today?.pricesByHour?.['3']).toBe(3);
  });

  // Codex P2 on #2462: the stored unit must name the device in force.
  it('drops the previous device’s currency when the new one states none', async () => {
    mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, 'no2-device');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, () => 1),
    });
    const service = buildService();
    await service.refreshSpotPrices(true);
    expect(priceCache.read(POWERHOUR_PRICES_CURRENCY)).toBe('€');

    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => {
        const payload = dapPrices(todayKey, 14, () => 1);
        const [first] = payload.prices;
        return { ...payload, prices: [{ ...first, currency: '' }] };
      },
    });
    await service.refreshSpotPrices(true);

    expect(priceCache.read(POWERHOUR_PRICES_CURRENCY)).toBeFalsy();
    // ...and the label falls back to the modelled unknown, not the stale unit.
    expect(service.getPriceUnitLabel()).toBe('price units');
  });

  // Codex P1 on #2462. A retained day still belongs to the PREVIOUS device, so
  // the marker must not advance past it — otherwise the next merge takes that
  // day for this device's own cache and mixes two bidding zones into one day.
  it('holds the device marker while a previous device’s day is unreadable', async () => {
    const stale = {
      dateKey: todayKey,
      pricesByHour: { 0: 99, 1: 99 },
      updatedAt: fixedNow.toISOString(),
    };
    mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, 'no2-device');
    priceCache.write(POWERHOUR_PRICES_DEVICE, 'no1-device');
    priceCache.write(POWERHOUR_PRICES_TODAY, stale);
    priceCache.write(POWERHOUR_PRICES_TOMORROW, stale);
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, () => 1),
    });
    const service = buildService();

    const blind = failReadsOf(POWERHOUR_PRICES_TODAY);
    await service.refreshSpotPrices(true);
    blind.mockRestore();
    // The pass decided nothing (today unreadable), so the marker still names the
    // device that actually wrote what is stored.
    expect(priceCache.read(POWERHOUR_PRICES_DEVICE)).toBe('no1-device');

    // Today becomes readable and is plainly the other device's. It must be
    // dropped, not merged, and only then may the marker move.
    await service.refreshSpotPrices(true);

    const today = priceCache.read(POWERHOUR_PRICES_TODAY) as {
      pricesByHour?: Record<string, number>;
    };
    expect(today?.pricesByHour?.['0']).toBeUndefined();
    expect(priceCache.read(POWERHOUR_PRICES_DEVICE)).toBe('no2-device');
  });

  it('reports no status at all off this price source', async () => {
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => dapPrices(todayKey, 14, () => 1),
    });
    const service = buildService();
    await service.refreshSpotPrices(true);
    expect(service.getPowerhourSourceUiStatus().kind).toBe('reading');

    mockHomeyInstance.settings.set(PRICE_SCHEME, 'norway');
    expect(service.getPowerhourSourceUiStatus()).toEqual({ kind: 'unknown' });
  });

  it('writes nothing when the app is not installed', async () => {
    setMockApiApp(POWERHOUR_APP_ID, { installed: false, get: async () => ({ prices: [] }) });
    priceCache.write(POWERHOUR_PRICES_TODAY, {
      dateKey: todayKey, pricesByHour: { 14: 9 }, updatedAt: fixedNow.toISOString(),
    });

    const service = buildService();
    await service.refreshSpotPrices(true);

    const stored = priceCache.read(POWERHOUR_PRICES_TODAY) as {
      pricesByHour?: Record<string, number>;
    };
    expect(stored?.pricesByHour?.['14']).toBe(9);
    expect(service.getPowerhourSourceUiStatus()).toEqual({ kind: 'app_unavailable' });
  });

  // An unregistered app is how the mock spells "no permission", which is what a
  // Cloud Homey and a missing app permission both look like.
  it('reports a refused handle without throwing', async () => {
    const service = buildService();
    await expect(service.refreshSpotPrices(true)).resolves.toBe('none');
    expect(service.getPowerhourSourceUiStatus()).toEqual({ kind: 'not_permitted' });
  });

  it('waits for the owner to choose between two price devices', async () => {
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => {
        const payload = dapPrices(todayKey, 14, () => 1);
        const [first] = payload.prices;
        return {
          ...payload,
          prices: [first, { ...first, deviceId: 'no1-device', deviceName: 'NO_Norway_1' }],
        };
      },
    });

    const service = buildService();
    await service.refreshSpotPrices(true);

    expect(priceCache.read(POWERHOUR_PRICES_TODAY)).toBeFalsy();
    const status = service.getPowerhourSourceUiStatus();
    expect(status.kind).toBe('device_missing');
    expect(status.kind === 'device_missing' && status.devices).toHaveLength(2);
  });

  it('prices from the device the owner chose', async () => {
    mockHomeyInstance.settings.set(POWERHOUR_DEVICE_ID, 'no1-device');
    setMockApiApp(POWERHOUR_APP_ID, {
      installed: true,
      get: async () => {
        const payload = dapPrices(todayKey, 14, () => 1);
        const [first] = payload.prices;
        return {
          ...payload,
          prices: [
            first,
            {
              ...first,
              deviceId: 'no1-device',
              deviceName: 'NO_Norway_1',
              slots: (first?.slots ?? []).map((s) => ({ ...s, importPrice: 7 })),
            },
          ],
        };
      },
    });

    const service = buildService();
    await service.refreshSpotPrices(true);

    expect(service.getCombinedHourlyPrices()[0]?.totalPrice).toBe(7);
    expect(priceCache.read(POWERHOUR_PRICES_DEVICE)).toBe('no1-device');
  });
});
