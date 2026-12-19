import type MyApp from '../../app.ts';
import { partialDouble } from '../helpers/partialDouble';
import { PriceLevel, PRICE_LEVEL_OPTIONS } from '../../lib/price/priceLevels';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { CurrentPriceLevels } from '../../lib/price/currentPriceLevels';
import { PriceCoordinator } from '../../lib/price/priceCoordinator';
import { createPriceDataStore } from '../../lib/price/priceDataStore';
import { createPriceOptimizationSettingsStore } from '../../lib/price/priceOptimizationSettingsStore';
import {
  EXPORT_FIXED, EXPORT_PRICE_ENABLED, FLOW_PRICES_TODAY, FLOW_PRICES_TOMORROW, NORWAY_PRICE_MODEL,
  PRICE_SCHEME, PRICE_THRESHOLD_PERCENT,
} from '../../lib/utils/settingsKeys';
import { NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH } from '../../lib/price/norwayPriceDefaults';
import type { PowerTrackerState } from '../../packages/contracts/src/powerTrackerTypes';
import { createInMemoryPriceCache } from '../helpers/priceCacheForTests';
import { noHomeyWebApi, unknownHubMarket } from '../helpers/homeyWebApiStub';
import { testLogger } from '../utils/testLogger';

describe('Price level helpers', () => {
  it('exposes enum values and option metadata', () => {
    expect(PriceLevel.CHEAP).toBe('cheap');
    expect(PriceLevel.NORMAL).toBe('normal');
    expect(PriceLevel.EXPENSIVE).toBe('expensive');
    expect(PriceLevel.UNKNOWN).toBe('unknown');

    expect(PRICE_LEVEL_OPTIONS).toEqual([
      { id: PriceLevel.CHEAP, name: 'Cheap' },
      { id: PriceLevel.NORMAL, name: 'Normal' },
      { id: PriceLevel.EXPENSIVE, name: 'Expensive' },
      { id: PriceLevel.UNKNOWN, name: 'Unknown' },
    ]);
  });

});

describe('Price level flow cards', () => {
  beforeEach(() => {
    resetMockHomey();
    vi.clearAllTimers();
  });

  afterEach(async () => {
    await cleanupApps();
  });

  it('returns autocomplete options for price_level_changed trigger', async () => {
    const app = createApp();
    app.registerFlowCards();

    const listener = mockHomeyInstance.flow._triggerCardAutocompleteListeners?.price_level_changed?.level;
    expect(typeof listener).toBe('function');

    const results = await listener('che');
    expect(results).toEqual([{ id: PriceLevel.CHEAP, name: 'Cheap' }]);
  });

  // The condition asks the price service for the current hour's level — the
  // same producer the `price_level_changed` trigger fires from — never a
  // persisted status blob (the status lives in memory now, and a previous
  // run's level was the wrong answer anyway).
  it('matches price_level_is condition against the current hour\'s level', async () => {
    const app = createApp();
    app.priceCoordinator = partialDouble<MyApp['priceCoordinator']>({
      getCurrentHourPriceLevel: () => PriceLevel.EXPENSIVE,
    });
    app.registerFlowCards();

    const listener = mockHomeyInstance.flow._conditionCardListeners.price_level_is;
    expect(typeof listener).toBe('function');

    await expect(listener({ level: { id: PriceLevel.EXPENSIVE, name: 'Expensive' } })).resolves.toBe(true);
    await expect(listener({ level: PriceLevel.CHEAP })).resolves.toBe(false);
  });

  describe('price_level_changes_within condition', () => {
    const NOW = new Date('2026-06-01T08:30:00Z');

    const register = (read: ReturnType<MyApp['priceCoordinator']['getPriceLevelChangesWithin']>) => {
      const app = createApp();
      const lookahead = vi.fn(() => read);
      app.priceCoordinator = partialDouble<MyApp['priceCoordinator']>({
        getPriceLevelChangesWithin: lookahead,
      });
      vi.spyOn(app, 'getNow').mockReturnValue(NOW);
      app.registerFlowCards();
      const listener = mockHomeyInstance.flow._conditionCardListeners.price_level_changes_within;
      return { listener, lookahead };
    };

    it('asks for the window from now and matches a coming change to the chosen level', async () => {
      const { listener, lookahead } = register({ state: 'resolved', levels: [PriceLevel.NORMAL, PriceLevel.EXPENSIVE] });

      await expect(listener({ level: { id: PriceLevel.EXPENSIVE, name: 'Expensive' }, hours: 3 })).resolves.toBe(true);
      await expect(listener({ level: PriceLevel.CHEAP, hours: 3 })).resolves.toBe(false);
      expect(lookahead).toHaveBeenCalledWith({ nowMs: NOW.getTime(), horizonMs: 3 * 60 * 60 * 1000 });
    });

    it('fails the Flow when prices cannot be read, rather than answering no', async () => {
      const { listener } = register({ state: 'unavailable' });

      await expect(listener({ level: PriceLevel.EXPENSIVE, hours: 3 })).rejects.toThrow('no price for the current period');
    });

    it('rejects a window outside the card\'s 0.25 to 24 hours', async () => {
      const { listener, lookahead } = register({ state: 'resolved', levels: [PriceLevel.EXPENSIVE] });

      await expect(listener({ level: PriceLevel.EXPENSIVE, hours: 0 })).rejects.toThrow('Hours');
      await expect(listener({ level: PriceLevel.EXPENSIVE, hours: 0.1 })).rejects.toThrow('between 0.25 and 24');
      await expect(listener({ level: PriceLevel.EXPENSIVE, hours: 48 })).rejects.toThrow('between 0.25 and 24');
      await expect(listener({ level: PriceLevel.EXPENSIVE })).rejects.toThrow('Hours');
      expect(lookahead).not.toHaveBeenCalled();
    });

    it('does not offer Unknown, which a coming period never changes to', async () => {
      register({ state: 'resolved', levels: [] });
      const autocomplete = mockHomeyInstance.flow._conditionCardAutocompleteListeners
        .price_level_changes_within?.level;

      await expect(autocomplete('')).resolves.toEqual([
        { id: PriceLevel.CHEAP, name: 'Cheap' },
        { id: PriceLevel.NORMAL, name: 'Normal' },
        { id: PriceLevel.EXPENSIVE, name: 'Expensive' },
      ]);
    });
  });
});

describe('Price-level publication', () => {
  let coordinator: PriceCoordinator;
  let currentPriceLevels: CurrentPriceLevels;
  let priceStore: ReturnType<typeof createPriceDataStore>;
  let tracker: PowerTrackerState;
  let historyRead: boolean;

  const setPrices = (
    dateKey: string,
    startMs: number,
    durationMinutes: number,
    prices: number[],
    day: typeof FLOW_PRICES_TODAY | typeof FLOW_PRICES_TOMORROW = FLOW_PRICES_TODAY,
  ) => {
    priceStore.writeFlowPayload(day, {
      dateKey,
      pricesByHour: {},
      updatedAt: new Date().toISOString(),
      pricesByPeriod: prices.map((totalPrice, index) => ({
        startsAt: new Date(startMs + index * durationMinutes * 60_000).toISOString(),
        totalPrice,
        durationMinutes,
      })),
    });
    coordinator.updateCombinedPrices();
  };

  const triggers = () => mockHomeyInstance.flow._triggerCardTriggers.price_level_changed ?? [];
  const levels = () => triggers().map((trigger) => trigger.state?.priceLevel);

  beforeEach(() => {
    resetMockHomey();
    vi.useFakeTimers();
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'flow');
    priceStore = createPriceDataStore(createInMemoryPriceCache());
    tracker = {};
    historyRead = true;
    currentPriceLevels = new CurrentPriceLevels();
    coordinator = new PriceCoordinator({
      currentPriceLevels,
      homey: mockHomeyInstance,
      flow: mockHomeyInstance.flow,
      priceDataStore: priceStore,
      readSwedishGridCharges: () => ({ kind: 'unavailable', reason: 'not_selected' }),
      priceOptimizationSettingsStore: createPriceOptimizationSettingsStore(mockHomeyInstance.settings),
      getTimeZone: () => 'Europe/Oslo',
      usesHouseholdMeter: () => true,
      getPowerTracker: () => tracker,
      isPowerHistoryRead: () => historyRead,
      homeyWebApiGet: noHomeyWebApi,
      readHubMarket: unknownHubMarket,
      readHubLocation: async () => ({ kind: 'unavailable' }),
      error: () => undefined,
      structuredLog: testLogger,
    });
  });

  afterEach(() => {
    coordinator.stop();
    vi.useRealTimers();
  });

  it('publishes every changed native quarter-hour level and the end of the series', () => {
    const start = Date.parse('2026-06-01T08:00:00Z');
    vi.setSystemTime(start);
    setPrices('2026-06-01', start, 15, [3, 1, 1, 3]);
    expect(levels()).toEqual([]);
    coordinator.startPriceRefresh();

    vi.advanceTimersByTime(15 * 60_000 - 1);
    expect(levels()).toEqual([PriceLevel.EXPENSIVE]);
    vi.advanceTimersByTime(1);
    expect(triggers()[1]).toMatchObject({
      tokens: { level: PriceLevel.CHEAP },
      state: { priceLevel: PriceLevel.CHEAP },
    });
    vi.advanceTimersByTime(45 * 60_000);
    expect(levels()).toEqual([PriceLevel.EXPENSIVE, PriceLevel.CHEAP, PriceLevel.EXPENSIVE, PriceLevel.UNKNOWN]);
  });

  it('updates signed prices each quarter even when the level stays the same', () => {
    const start = Date.parse('2026-06-01T08:00:00Z');
    vi.setSystemTime(start);
    mockHomeyInstance.settings.set(EXPORT_PRICE_ENABLED, true);
    mockHomeyInstance.settings.set(EXPORT_FIXED, -0.12);
    setPrices('2026-06-01', start, 15, [1, 1.1]);
    coordinator.startPriceRefresh();
    expect(currentPriceLevels.read()?.prices).toEqual({ importPrice: 1, exportPrice: -0.12, unit: '' });
    vi.advanceTimersByTime(15 * 60_000);
    expect(currentPriceLevels.read()?.prices).toEqual({ importPrice: 1.1, exportPrice: -0.12, unit: '' });
    expect(levels()).toEqual([PriceLevel.NORMAL]);
    vi.advanceTimersByTime(15 * 60_000);
    expect(currentPriceLevels.read()?.prices).toBeNull();
  });

  it('holds the Norgespris level for the hour as usage crosses the cap, and moves at the next hour', () => {
    const start = Date.parse('2026-06-20T08:00:00Z');
    const hourMs = 60 * 60_000;
    vi.setSystemTime(start);
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'norway');
    mockHomeyInstance.settings.set(NORWAY_PRICE_MODEL, 'norgespris');
    priceStore.writeSpotPrices(Array.from({ length: 8 }, (_, index) => ({
      startsAt: new Date(start - (6 - index) * hourMs).toISOString(), spotPriceExVat: 160, currency: 'NOK',
    })));
    const bucket = new Date(start).toISOString();
    // About 10.7 kWh an hour so far this month, with 20 kWh of the cap left.
    tracker = { lastPowerW: 1000, buckets: { [bucket]: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 20 } };
    const heard = vi.fn();
    currentPriceLevels.subscribe(heard);
    const readSetting = vi.spyOn(mockHomeyInstance.settings, 'get');
    coordinator.startPriceRefresh();
    expect(levels()).toEqual([PriceLevel.NORMAL]);
    // One series build for the level, and one rebuild of the stored prices
    // onto the hour's answer (its build and its monthly-usage check).
    expect(readSetting.mock.calls.filter(([key]) => key === NORWAY_PRICE_MODEL)).toHaveLength(3);

    vi.advanceTimersByTime(10 * 60_000);
    tracker = { lastPowerW: 9000, buckets: { [bucket]: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH } };
    expect(coordinator['priceService'].getCurrentHourPriceLevel()).toBe(PriceLevel.NORMAL);
    expect(levels()).toEqual([PriceLevel.NORMAL]);

    vi.advanceTimersByTime(50 * 60_000);
    expect(levels()).toEqual([PriceLevel.NORMAL, PriceLevel.EXPENSIVE]);
    expect(heard).toHaveBeenLastCalledWith(expect.objectContaining({ level: PriceLevel.EXPENSIVE }));
  });

  it('rebuilds the stored prices onto the next hour\'s Norgespris answer before waking the planner', () => {
    const start = Date.parse('2026-06-20T08:00:00Z');
    const hourMs = 60 * 60_000;
    vi.setSystemTime(start);
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'norway');
    mockHomeyInstance.settings.set(NORWAY_PRICE_MODEL, 'norgespris');
    priceStore.writeSpotPrices(Array.from({ length: 10 }, (_, index) => ({
      startsAt: new Date(start - (6 - index) * hourMs).toISOString(), spotPriceExVat: 160, currency: 'NOK',
    })));
    const bucket = new Date(start).toISOString();
    tracker = { lastPowerW: 1000, buckets: { [bucket]: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 20 } };
    const stored = new Map<string, { total: number; isCheap: boolean; isExpensive: boolean }>();
    const onPricePeriod = vi.fn(() => {
      // What a reader of the stored prices sees when the planner wakes.
      const payload = coordinator.getCombinedPricesForUi() as {
        days?: Record<string, { hours: Array<{ startsAt: string; total: number; isCheap: boolean; isExpensive: boolean }> }>;
      } | null;
      stored.clear();
      for (const hour of Object.values(payload?.days ?? {}).flatMap((day) => day.hours)) stored.set(hour.startsAt, hour);
    });
    coordinator.stop();
    coordinator = new PriceCoordinator({
      currentPriceLevels,
      homey: mockHomeyInstance,
      flow: mockHomeyInstance.flow,
      priceDataStore: priceStore,
      readSwedishGridCharges: () => ({ kind: 'unavailable', reason: 'not_selected' }),
      priceOptimizationSettingsStore: createPriceOptimizationSettingsStore(mockHomeyInstance.settings),
      getTimeZone: () => 'Europe/Oslo',
      usesHouseholdMeter: () => true,
      getPowerTracker: () => tracker,
      isPowerHistoryRead: () => historyRead,
      homeyWebApiGet: noHomeyWebApi,
      readHubMarket: unknownHubMarket,
      readHubLocation: async () => ({ kind: 'unavailable' }),
      error: () => undefined,
      structuredLog: testLogger,
      onPricePeriod,
    });
    // Prices stored on the hour's answer, as a price refresh leaves them.
    coordinator.updateCombinedPrices();
    coordinator.startPriceRefresh();
    // The home uses the rest of its cap within the hour; the next hour's
    // answer puts that hour above the cap.
    vi.advanceTimersByTime(10 * 60_000);
    tracker = { lastPowerW: 9000, buckets: { [bucket]: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH } };
    onPricePeriod.mockClear();

    vi.advanceTimersByTime(50 * 60_000);
    expect(onPricePeriod).toHaveBeenCalledTimes(1);
    const level = coordinator.getCurrentHourPriceLevel();
    expect(level).toBe(PriceLevel.EXPENSIVE);
    const nextHour = new Date(start + hourMs).toISOString();
    const timeline = coordinator.getPriceTimeline();
    if (timeline.state !== 'ready') throw new Error('expected a price timeline');
    const current = timeline.periods.find((period) => period.startsAt === nextHour);
    // The "Right now" price, its level and its stored breakdown agree.
    expect(current?.level).toBe(level);
    expect(stored.get(nextHour)?.total).toBeCloseTo(current?.importPrice ?? Number.NaN, 6);
    expect(stored.get(nextHour)).toMatchObject({ isCheap: false, isExpensive: true });
    // So does the smart task's cheap flag for the hour.
    const taskPeriod = coordinator.getTaskPricePeriodsForUi()
      .find((period) => period.startsAtMs === start + hourMs);
    expect(taskPeriod).toMatchObject({ isCheap: false, isExpensive: true });
  });

  it('holds no Norgespris answer before the usage history is read, and stores the hydrated one', () => {
    const start = Date.parse('2026-06-20T08:00:00Z');
    const hourMs = 60 * 60_000;
    vi.setSystemTime(start + 5 * 60_000);
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'norway');
    mockHomeyInstance.settings.set(NORWAY_PRICE_MODEL, 'norgespris');
    priceStore.writeSpotPrices(Array.from({ length: 4 }, (_, index) => ({
      startsAt: new Date(start + index * hourMs).toISOString(), spotPriceExVat: 160, currency: 'NOK',
    })));
    const currentHour = new Date(start).toISOString();
    const storedCurrentTotal = () => {
      const payload = coordinator.getCombinedPricesForUi() as {
        days: Record<string, { hours: Array<{ startsAt: string; total: number }> }>;
      };
      return Object.values(payload.days).flatMap((day) => day.hours)
        .find((hour) => hour.startsAt === currentHour)?.total;
    };
    const currentPeriod = () => {
      const timeline = coordinator.getPriceTimeline();
      if (timeline.state !== 'ready') throw new Error('expected a price timeline');
      return timeline.periods.find((period) => period.startsAt === currentHour);
    };
    const currentImportPrice = () => currentPeriod()?.importPrice;

    // Boot, before the stored history is read: the tracker is still empty,
    // and a settings read builds the stored prices on it.
    historyRead = false;
    const beforeHydration = currentImportPrice();
    coordinator.updateCombinedPrices();
    expect(storedCurrentTotal()).toBeCloseTo(beforeHydration ?? Number.NaN, 6);

    // The history arrives within the same hour: 5 kWh of the cap left.
    const bucket = new Date(start).toISOString();
    tracker = { lastPowerW: 1000, buckets: { [bucket]: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 5 } };
    historyRead = true;
    coordinator.startPriceRefresh();

    const hydrated = currentImportPrice();
    expect(hydrated).toBeGreaterThan((beforeHydration ?? 0) + 1);
    expect(storedCurrentTotal()).toBeCloseTo(hydrated ?? Number.NaN, 6);
    expect(coordinator.getCurrentHourPriceLevel()).toBe(currentPeriod()?.level);
  });

  it('publishes changed inputs inside a period even with the same hourly average', () => {
    const start = Date.parse('2026-06-01T08:00:00Z');
    vi.setSystemTime(start);
    coordinator.startPriceRefresh();

    setPrices('2026-06-01', start, 15, [1, 3, 1, 3]);
    setPrices('2026-06-01', start, 15, [3, 1, 1, 3]);
    mockHomeyInstance.settings.set(PRICE_THRESHOLD_PERCENT, 90);
    coordinator.updateCombinedPrices();
    expect(levels()).toEqual([PriceLevel.CHEAP, PriceLevel.EXPENSIVE, PriceLevel.NORMAL]);
  });

  it('publishes at both occurrences of a repeated local hour and stops on shutdown', () => {
    const start = Date.parse('2026-10-25T00:00:00Z');
    vi.setSystemTime(start);
    setPrices('2026-10-25', start, 60, [1, 3, 1]);
    coordinator.startPriceRefresh();

    vi.advanceTimersByTime(60 * 60_000);
    expect(levels()).toEqual([PriceLevel.CHEAP, PriceLevel.EXPENSIVE]);
    coordinator.stop();
    vi.advanceTimersByTime(60 * 60_000);
    expect(levels()).toEqual([PriceLevel.CHEAP, PriceLevel.EXPENSIVE]);
  });

  it('classifies midnight using the new local day before the cache rotates', () => {
    const midnight = Date.parse('2026-06-01T22:00:00Z');
    vi.setSystemTime(midnight - 1000);
    setPrices('2026-06-01', midnight - 60 * 60_000, 60, [10]);
    setPrices('2026-06-02', midnight, 60, [2, 3], FLOW_PRICES_TOMORROW);
    coordinator.startPriceRefresh();

    vi.advanceTimersByTime(1000);
    expect(levels()).toEqual([PriceLevel.EXPENSIVE, PriceLevel.NORMAL]);
    vi.advanceTimersByTime(30_000);
    expect(levels()).toEqual([PriceLevel.EXPENSIVE, PriceLevel.NORMAL]);
  });

  it('keeps the last published level on a read failure and rechecks after recovery', () => {
    const start = Date.parse('2026-06-01T08:00:00Z');
    vi.setSystemTime(start);
    setPrices('2026-06-01', start, 15, [1, 3]);
    coordinator.startPriceRefresh();
    vi.spyOn(coordinator['priceService'], 'getPriceLevelSchedule').mockImplementationOnce(() => {
      throw new Error('Price settings temporarily unavailable');
    });
    const heard = vi.fn();
    currentPriceLevels.subscribe(heard);

    vi.advanceTimersByTime(15 * 60_000);
    expect(levels()).toEqual([PriceLevel.CHEAP]);
    expect(heard.mock.calls).toEqual([[expect.objectContaining({ level: PriceLevel.CHEAP })]]);
    vi.advanceTimersByTime(30_000);
    expect(heard).toHaveBeenLastCalledWith(expect.objectContaining({ level: PriceLevel.EXPENSIVE }));
    expect(levels()).toEqual([PriceLevel.CHEAP, PriceLevel.EXPENSIVE]);
  });
});
