import { tariffPowerTracker, type PowerTrackerReadout } from '../../lib/price/priceServiceNorgespris';
import { usesHouseholdMeter } from '../../lib/app/mainControlMode';
import type Homey from 'homey';
import PriceService from '../../lib/price/priceService';
import * as spotPriceFetch from '../../lib/price/spotPriceFetch';
import { createPriceDataStore } from '../../lib/price/priceDataStore';
import { createInMemoryPriceCache } from '../helpers/priceCacheForTests';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';
import {
  CONSUMPTION_TAX_STANDARD_2026_EX_VAT,
  VAT_MULTIPLIER_STANDARD,
} from '../../lib/price/priceComponents';
import {
  getDateKeyInTimeZone,
  getMonthStartInTimeZone,
  getZonedParts,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { PRICE_SCHEME } from '../../lib/utils/settingsKeys';
import {
  NORGESPRIS_CABIN_MONTHLY_CAP_KWH,
  NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH,
} from '../../lib/price/norwayPriceDefaults';
import { noHomeyEnergyPrices, noHomeyWebApi } from '../helpers/homeyWebApiStub';
import { testLogger } from '../utils/testLogger';

const SPOT_PRICE_EX_VAT = 160;
const GRID_TARIFF_EX_VAT = 28;
const NORGESPRIS_TARGET_EX_VAT_2026 = 40;
const NORGESPRIS_TARGET_INC_VAT_STANDARD = NORGESPRIS_TARGET_EX_VAT_2026 * VAT_MULTIPLIER_STANDARD;

const buildExpectedBaseTotalIncVat = (): number => (
  (SPOT_PRICE_EX_VAT + GRID_TARIFF_EX_VAT + CONSUMPTION_TAX_STANDARD_2026_EX_VAT)
  * VAT_MULTIPLIER_STANDARD
);

const buildExpectedNorgesprisAdjustment = (share: number): number => (
  (NORGESPRIS_TARGET_INC_VAT_STANDARD - SPOT_PRICE_EX_VAT * VAT_MULTIPLIER_STANDARD) * share
);

/**
 * The share of the current hour inside the cap when `remainingKwh` is left:
 * the cap is projected with the month's average hourly usage so far.
 */
const capShareOfCurrentHour = (now: Date, monthUsageKwh: number, remainingKwh: number): number => {
  const elapsedHours = (now.getTime() - getMonthStartInTimeZone(now, 'Europe/Oslo')) / (60 * 60 * 1000);
  return Math.min(1, remainingKwh / (monthUsageKwh / Math.max(1, elapsedHours)));
};

let priceCache = createInMemoryPriceCache();

const createService = (): PriceService => new PriceService(
  mockHomeyInstance as unknown as Homey.App['homey'],
  { structuredLog: testLogger },
  () => mockHomeyInstance.clock.getTimezone(),
  noHomeyEnergyPrices,
  createPriceDataStore(priceCache),
  // The live tracker, as these specs seed it: through the mock settings key.
  () => tariffPowerTracker(usesHouseholdMeter(mockHomeyInstance.settings),
    (mockHomeyInstance.settings.get('power_tracker_state') as PowerTrackerReadout | null) ?? {}),
  noHomeyWebApi,
  () => true,
);

const setNorwayNorgesprisSettings = (params: {
  now: Date;
  monthUsageKwh: number;
  lastPowerW?: number;
  norwayPriceModel?: 'stromstotte' | 'norgespris';
  tariffGroup?: string;
  countyCode?: string;
  priceArea?: string;
  gridTariffHour?: number;
  spotPrices?: Array<{ startsAt: string; spotPriceExVat: number; currency?: string }>;
  usageSource?: 'dailyTotals' | 'buckets';
  usageBucketIso?: string;
}) => {
  const {
    now,
    monthUsageKwh,
    lastPowerW,
    norwayPriceModel = 'norgespris',
    tariffGroup = 'Husholdning',
    countyCode = '03',
    priceArea = 'NO1',
    gridTariffHour,
    spotPrices = [{
      startsAt: now.toISOString(),
      spotPriceExVat: SPOT_PRICE_EX_VAT,
      currency: 'NOK',
    }],
    usageSource = 'dailyTotals',
    usageBucketIso = now.toISOString(),
  } = params;
  const norwayHour = getZonedParts(now, 'Europe/Oslo').hour;
  const tariffDateKey = getDateKeyInTimeZone(now, 'Europe/Oslo');
  const dailyTotalDateKeyUtc = now.toISOString().slice(0, 10);
  const powerTrackerState: { dailyTotals?: Record<string, number>; buckets?: Record<string, number>; lastPowerW?: number } = {
    lastPowerW,
  };
  if (usageSource === 'dailyTotals') {
    powerTrackerState.dailyTotals = { [dailyTotalDateKeyUtc]: monthUsageKwh };
  } else {
    powerTrackerState.buckets = { [usageBucketIso]: monthUsageKwh };
  }

  mockHomeyInstance.settings.set(PRICE_SCHEME, 'norway');
  mockHomeyInstance.settings.set('norway_price_model', norwayPriceModel);
  mockHomeyInstance.settings.set('price_area', priceArea);
  mockHomeyInstance.settings.set('nettleie_fylke', countyCode);
  mockHomeyInstance.settings.set('nettleie_tariffgruppe', tariffGroup);
  mockHomeyInstance.settings.set('provider_surcharge', 0);
  priceCache.write('spot_prices', spotPrices);
  priceCache.write('grid_tariff', [{
    dateKey: tariffDateKey,
    time: typeof gridTariffHour === 'number' ? gridTariffHour : norwayHour,
    energyFeeExVat: GRID_TARIFF_EX_VAT,
  }]);
  mockHomeyInstance.settings.set('power_tracker_state', powerTrackerState);
};

describe('Norway norgespris pricing', () => {
  beforeEach(() => {
    resetMockHomey();
    priceCache = createInMemoryPriceCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['stromstotte', 'norgespris'] as const)(
    'withholds old-area prices immediately after the area changes under %s, then recovers',
    (norwayPriceModel) => {
      const now = new Date('2026-01-15T10:00:00.000Z');
      vi.useFakeTimers().setSystemTime(now);
      setNorwayNorgesprisSettings({ now, monthUsageKwh: 0, norwayPriceModel, priceArea: 'NO1' });
      priceCache.write('spot_price_area', 'NO1');
      const service = createService();
      expect(service.getPriceTimeline().state).toBe('ready');

      mockHomeyInstance.settings.set('price_area', 'NO3');

      expect(service.getCombinedHourlyPrices()).toEqual([]);
      expect(service.getCombinedPricePeriods()).toEqual([]);
      expect(service.getPriceTimeline()).toEqual({ state: 'unavailable', reason: 'no_prices' });
      expect(service.getTaskPricePeriodsForUi()).toEqual([]);
      priceCache.write('spot_prices', [{ startsAt: now.toISOString(), spotPriceExVat: 60, currency: 'NOK' }]);
      priceCache.write('spot_price_area', 'NO3');
      expect(service.getCombinedHourlyPrices()).toHaveLength(1);
      expect(service.getPriceTimeline().state).toBe('ready');
    },
  );

  it('withdraws capped tariff prices after switching to price-only, including previously served planning prices', () => {
    const now = new Date('2026-01-15T10:00:00.000Z');
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({ now, monthUsageKwh: 150 });
    const service = createService();
    service.updateCombinedPrices();
    expect(service.getTaskPricePeriodsForUi()).toHaveLength(1);
    const sliceStart = now.getTime() + 60_000;
    const sliceEnd = sliceStart + 60_000;
    vi.setSystemTime(sliceEnd);
    expect(service.getMeteredPricePeriods(sliceStart, sliceEnd)).toHaveLength(1);
    mockHomeyInstance.settings.set('main_power_control_mode', { mode: 'price_only', generation: 1 });
    service.updateCombinedPrices();
    expect(service.needsMonthlyUsage()).toBe(true);
    expect(service.getMeteredPricePeriods(sliceStart, sliceEnd)).toEqual([]);
    expect(service.getTaskPricePeriodsForUi()).toEqual([]);
    expect(service.getCombinedHourlyPrices()).toEqual([]);
    mockHomeyInstance.settings.set('norway_price_model', 'stromstotte');
    expect(service.needsMonthlyUsage()).toBe(false);
    expect(service.getTaskPricePeriodsForUi()).toHaveLength(1);
  });

  it('keeps legacy spot prices without an area marker usable', () => {
    const now = new Date('2026-01-15T10:00:00.000Z');
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({ now, monthUsageKwh: 0, priceArea: 'NO3' });

    expect(priceCache.read('spot_price_area')).toBeNull();
    expect(createService().getPriceTimeline().state).toBe('ready');
  });

  it('keeps old-area prices withheld after a no-data refresh and recovers on the next successful refresh', async () => {
    const now = new Date('2026-01-15T10:00:00.000Z');
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({ now, monthUsageKwh: 0, priceArea: 'NO1' });
    priceCache.write('spot_price_area', 'NO1');
    const matchingPrices = [{ startsAt: now.toISOString(), spotPriceExVat: 60, currency: 'NOK' }];
    const fetch = vi.spyOn(spotPriceFetch, 'fetchSpotPricesForDate')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(matchingPrices)
      .mockResolvedValueOnce([]);
    const service = createService();
    mockHomeyInstance.settings.set('price_area', 'NO3');

    await service.refreshSpotPrices(true);

    expect(priceCache.read('spot_price_area')).toBe('NO1');
    expect(service.getCombinedHourlyPrices()).toEqual([]);
    expect(service.getPriceTimeline()).toEqual({ state: 'unavailable', reason: 'no_prices' });

    await service.refreshSpotPrices(true);

    expect(fetch.mock.calls.map(([request]) => request.priceArea)).toEqual(['NO3', 'NO3', 'NO3', 'NO3']);
    expect(priceCache.read('spot_price_area')).toBe('NO3');
    expect(service.getCombinedHourlyPrices()).toHaveLength(1);
    expect(service.getPriceTimeline().state).toBe('ready');
  });

  it('withholds an old-area fetch that completes after the owner chooses a new area', async () => {
    const now = new Date('2026-01-15T10:00:00.000Z');
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({ now, monthUsageKwh: 0, priceArea: 'NO1' });
    priceCache.write('spot_price_area', 'NO1');
    const oldPrices = [{ startsAt: now.toISOString(), spotPriceExVat: 160, currency: 'NOK' }];
    let finishFetch: (prices: spotPriceFetch.SpotPriceEntry[]) => void = () => undefined;
    const fetch = vi.spyOn(spotPriceFetch, 'fetchSpotPricesForDate')
      .mockReturnValueOnce(new Promise((resolve) => { finishFetch = resolve; }))
      .mockResolvedValueOnce([]);
    const service = createService();
    const pending = service.refreshSpotPrices(true);
    expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ priceArea: 'NO1' }));

    mockHomeyInstance.settings.set('price_area', 'NO3');
    finishFetch(oldPrices);
    await pending;

    expect(priceCache.read('spot_price_area')).toBe('NO1');
    expect(service.getCombinedHourlyPrices()).toEqual([]);
    expect(service.getPriceTimeline()).toEqual({ state: 'unavailable', reason: 'no_prices' });
  });

  it('discards an old-area refresh that finishes after the new area has already refreshed', async () => {
    const now = new Date('2026-01-15T10:00:00.000Z');
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({ now, monthUsageKwh: 0, priceArea: 'NO1' });
    priceCache.write('spot_price_area', 'NO1');
    const oldPrices = [{ startsAt: now.toISOString(), spotPriceExVat: 160, currency: 'NOK' }];
    const newPrices = [{ startsAt: now.toISOString(), spotPriceExVat: 60, currency: 'NOK' }];
    let finishOldFetch: (prices: spotPriceFetch.SpotPriceEntry[]) => void = () => undefined;
    const fetch = vi.spyOn(spotPriceFetch, 'fetchSpotPricesForDate')
      .mockReturnValueOnce(new Promise((resolve) => { finishOldFetch = resolve; }))
      .mockResolvedValueOnce(newPrices)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const service = createService();
    const oldRefresh = service.refreshSpotPrices(true);
    mockHomeyInstance.settings.set('price_area', 'NO3');

    await service.refreshSpotPrices(true);
    const newAreaTimeline = service.getPriceTimeline();
    expect(newAreaTimeline.state).toBe('ready');
    expect(priceCache.read('spot_price_area')).toBe('NO3');

    finishOldFetch(oldPrices);
    await oldRefresh;

    expect(fetch.mock.calls.map(([request]) => request.priceArea)).toEqual(['NO1', 'NO3', 'NO3', 'NO1']);
    expect(priceCache.read('spot_prices')).toEqual(newPrices);
    expect(priceCache.read('spot_price_area')).toBe('NO3');
    expect(service.getPriceTimeline()).toEqual(newAreaTimeline);
  });

  it('applies full norgespris adjustment below household cap', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: 4200,
      lastPowerW: 2000,
      tariffGroup: 'Husholdning',
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    const expectedAdjustment = buildExpectedNorgesprisAdjustment(1);
    const expectedTotal = buildExpectedBaseTotalIncVat() + expectedAdjustment;

    expect(firstPrice.norgesprisAdjustment).toBeCloseTo(expectedAdjustment, 2);
    expect(firstPrice.totalPrice).toBeCloseTo(expectedTotal, 2);
    expect((firstPrice.electricitySupport ?? 0)).toBeCloseTo(0, 5);
  });

  it('applies partial norgespris adjustment during household cap transition', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1,
      lastPowerW: 2000,
      tariffGroup: 'Husholdning',
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    // 1 kWh left over the month's average hourly usage, about 14.4 kWh.
    const share = capShareOfCurrentHour(now, NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1, 1);
    expect(share).toBeGreaterThan(0);
    expect(share).toBeLessThan(0.1);
    const expectedAdjustment = buildExpectedNorgesprisAdjustment(share);
    const expectedTotal = buildExpectedBaseTotalIncVat() + expectedAdjustment;

    expect(firstPrice.norgesprisAdjustment).toBeCloseTo(expectedAdjustment, 2);
    expect(firstPrice.totalPrice).toBeCloseTo(expectedTotal, 2);
    expect((firstPrice.electricitySupport ?? 0)).toBeCloseTo(0, 5);
  });

  it('uses non-support behavior when household month usage is above cap', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH + 1,
      lastPowerW: 2000,
      tariffGroup: 'Husholdning',
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    expect(firstPrice.norgesprisAdjustment).toBeCloseTo(0, 5);
    expect(firstPrice.totalPrice).toBeCloseTo(buildExpectedBaseTotalIncVat(), 2);
    expect((firstPrice.electricitySupport ?? 0)).toBeCloseTo(0, 5);
  });

  it('uses cabin cap from tariff group instead of configurable cap setting', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    vi.useFakeTimers().setSystemTime(now);
    // Legacy settings should be ignored.
    mockHomeyInstance.settings.set('norgespris_target_price', 999);
    mockHomeyInstance.settings.set('norgespris_monthly_cap_kwh', 1);
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_CABIN_MONTHLY_CAP_KWH + 1,
      lastPowerW: 2000,
      tariffGroup: 'Hytter og fritidshus',
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    expect(firstPrice.norgesprisAdjustment).toBeCloseTo(0, 5);
    expect(firstPrice.totalPrice).toBeCloseTo(buildExpectedBaseTotalIncVat(), 2);
  });

  it('uses 40 øre/kWh target in no-VAT area (NO4)', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: 0,
      lastPowerW: 2000,
      tariffGroup: 'Husholdning',
      priceArea: 'NO4',
      countyCode: '55',
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    expect(firstPrice.norgesprisAdjustment).toBeCloseTo(NORGESPRIS_TARGET_EX_VAT_2026 - SPOT_PRICE_EX_VAT, 2);
  });

  it('applies each year\'s policy to its own price hours across the new-year boundary', () => {
    const now = new Date('2027-01-02T12:00:00.000Z');
    vi.useFakeTimers().setSystemTime(now);
    const decemberHour = new Date('2026-12-31T22:00:00.000Z');
    const januaryHour = new Date('2026-12-31T23:00:00.000Z');
    const spotPrices = [decemberHour, januaryHour].map((hour) => ({
      startsAt: hour.toISOString(), spotPriceExVat: 160, currency: 'NOK',
    }));

    setNorwayNorgesprisSettings({ now, monthUsageKwh: 0, spotPrices });
    const prices = createService().getCombinedHourlyPrices();
    expect(prices[0]?.norgesprisAdjustment).toBeCloseTo((40 - 160) * 1.25, 2);
    expect(prices[1]?.norgesprisAdjustment).toBeCloseTo((45 - 160) * 1.25, 2);

    resetMockHomey();
    priceCache = createInMemoryPriceCache();
    setNorwayNorgesprisSettings({ now, monthUsageKwh: 0, norwayPriceModel: 'stromstotte', spotPrices: [
      { ...spotPrices[0]!, spotPriceExVat: 78 },
      { ...spotPrices[1]!, spotPriceExVat: 78 },
    ] });
    const supportedPrices = createService().getCombinedHourlyPrices();
    expect(supportedPrices[0]?.electricitySupport).toBeCloseTo(0.9 * 1.25, 2);
    expect(supportedPrices[0]?.consumptionTaxExVat).toBe(7.13);
    expect(supportedPrices[1]?.electricitySupport).toBe(0);
    expect(supportedPrices[1]?.consumptionTaxExVat).toBe(7.32);
  });

  it('uses 2027 rates for next-day prices published before New Year', () => {
    const now = new Date('2026-12-31T22:30:00.000Z');
    vi.useFakeTimers().setSystemTime(now);
    const decemberHour = new Date('2026-12-31T22:00:00.000Z');
    const januaryHour = new Date('2026-12-31T23:00:00.000Z');
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1,
      lastPowerW: 2000,
      usageSource: 'buckets',
      usageBucketIso: now.toISOString(),
      spotPrices: [decemberHour, januaryHour].map((hour) => ({
        startsAt: hour.toISOString(), spotPriceExVat: 160, currency: 'NOK',
      })),
    });
    priceCache.write('grid_tariff', [
      { dateKey: '2026-12-31', time: 23, energyFeeExVat: GRID_TARIFF_EX_VAT },
      { dateKey: '2027-01-01', time: 0, energyFeeExVat: GRID_TARIFF_EX_VAT },
    ]);

    const prices = createService().getCombinedHourlyPrices();
    const december = prices.find((entry) => entry.startsAt === decemberHour.toISOString());
    const january = prices.find((entry) => entry.startsAt === januaryHour.toISOString());
    // December's last hour has 1 kWh of its cap left; January starts a new cap.
    const decemberShare = capShareOfCurrentHour(now, NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1, 1);
    expect(december?.norgesprisAdjustment).toBeCloseTo(-150 * decemberShare, 2);
    expect(december?.consumptionTaxExVat).toBe(7.13);
    expect(december?.totalPrice).toBeCloseTo(243.9125 - 150 * decemberShare, 4);
    expect(january?.norgesprisAdjustment).toBeCloseTo(-143.75, 2);
    expect(january?.consumptionTaxExVat).toBe(7.32);
    expect(january?.totalPrice).toBeCloseTo(100.4, 4);
  });

  it('omits norgespris adjustment fields when strømstøtte model is active', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: 0,
      lastPowerW: 2000,
      norwayPriceModel: 'stromstotte',
      tariffGroup: 'Husholdning',
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    expect(firstPrice.norgesprisAdjustment).toBeUndefined();
    expect(firstPrice.norgesprisAdjustmentExVat).toBeUndefined();
    expect((firstPrice.electricitySupport ?? 0)).toBeGreaterThan(0);
  });

  it('does not consume current-month cap from past hours', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 15, 0));
    vi.useFakeTimers().setSystemTime(now);
    const previousHour = new Date(Date.UTC(2026, 0, 15, 9, 0, 0));
    const currentHour = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1,
      lastPowerW: 2000,
      tariffGroup: 'Husholdning',
      spotPrices: [
        { startsAt: previousHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
        { startsAt: currentHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
    });

    const prices = createService().getCombinedHourlyPrices();
    const current = prices.find((entry) => entry.startsAt === currentHour.toISOString());
    expect(current).toBeDefined();
    expect(current?.norgesprisAdjustment).toBeCloseTo(
      buildExpectedNorgesprisAdjustment(capShareOfCurrentHour(now, NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1, 1)),
      2,
    );
  });

  it('applies norgespris adjustment to past same-month hours without consuming future cap', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 15, 0));
    vi.useFakeTimers().setSystemTime(now);
    const previousHour = new Date(Date.UTC(2026, 0, 15, 9, 0, 0));
    const currentHour = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    // Past usage already covers half the cap; 2500 kWh left over the month's average
    // hourly usage still yields full eligibility for both rows.
    // The key check is that the past row gets the adjustment and the current row's
    // eligibility is not decremented by the past row.
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH / 2,
      lastPowerW: 2000,
      tariffGroup: 'Husholdning',
      spotPrices: [
        { startsAt: previousHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
        { startsAt: currentHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
    });

    const prices = createService().getCombinedHourlyPrices();
    const previous = prices.find((entry) => entry.startsAt === previousHour.toISOString());
    const current = prices.find((entry) => entry.startsAt === currentHour.toISOString());
    expect(previous).toBeDefined();
    expect(current).toBeDefined();
    const expectedAdjustment = buildExpectedNorgesprisAdjustment(1);
    // Past row shows the Norgespris model (adjustment applied), not the spot-only total.
    expect(previous?.norgesprisAdjustment).toBeCloseTo(expectedAdjustment, 2);
    // Current row remains fully eligible — the past row did not decrement future cap.
    expect(current?.norgesprisAdjustment).toBeCloseTo(expectedAdjustment, 2);
  });

  it('shows full norgespris adjustment for past hours regardless of live monthly cap snapshot', () => {
    // Late in the month, monthUsageKwh is near the cap (only 1 kWh remaining).
    // Past hours actually ran (or didn't) under the model at the time, so the live
    // forward-looking cap snapshot must not retroactively reduce their displayed
    // eligibility. Only current/future hours derive eligibility from remaining cap.
    const now = new Date(Date.UTC(2026, 0, 28, 10, 15, 0));
    vi.useFakeTimers().setSystemTime(now);
    const farPast = new Date(Date.UTC(2026, 0, 27, 8, 0, 0));
    const recentPast = new Date(Date.UTC(2026, 0, 28, 9, 0, 0));
    const currentHour = new Date(Date.UTC(2026, 0, 28, 10, 0, 0));
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1,
      lastPowerW: 2000,
      tariffGroup: 'Husholdning',
      spotPrices: [
        { startsAt: farPast.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
        { startsAt: recentPast.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
        { startsAt: currentHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
    });

    const prices = createService().getCombinedHourlyPrices();
    const fullEligibility = buildExpectedNorgesprisAdjustment(1);
    const partialEligibility = buildExpectedNorgesprisAdjustment(
      capShareOfCurrentHour(now, NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1, 1),
    );

    const farPastRow = prices.find((entry) => entry.startsAt === farPast.toISOString());
    const recentPastRow = prices.find((entry) => entry.startsAt === recentPast.toISOString());
    const currentRow = prices.find((entry) => entry.startsAt === currentHour.toISOString());
    expect(farPastRow).toBeDefined();
    expect(recentPastRow).toBeDefined();
    expect(currentRow).toBeDefined();

    // Both past rows display full Norgespris adjustment even though the live snapshot is near-cap.
    expect(farPastRow?.norgesprisAdjustment).toBeCloseTo(fullEligibility, 2);
    expect(recentPastRow?.norgesprisAdjustment).toBeCloseTo(fullEligibility, 2);
    // Current hour still derives eligibility from remaining cap over the month's average usage.
    expect(currentRow?.norgesprisAdjustment).toBeCloseTo(partialEligibility, 2);
  });

  it('shows full norgespris adjustment for past hours when live cap is fully consumed', () => {
    // Past hours preceded a usage spike that exhausted the cap. The historical display
    // must still show those hours under Norgespris (full adjustment), not under the
    // empty-cap fallback the current hour now sees.
    const now = new Date(Date.UTC(2026, 0, 28, 10, 15, 0));
    vi.useFakeTimers().setSystemTime(now);
    const previousHour = new Date(Date.UTC(2026, 0, 28, 9, 0, 0));
    const currentHour = new Date(Date.UTC(2026, 0, 28, 10, 0, 0));
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH + 100, // cap fully consumed
      lastPowerW: 2000,
      tariffGroup: 'Husholdning',
      spotPrices: [
        { startsAt: previousHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
        { startsAt: currentHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
    });

    const prices = createService().getCombinedHourlyPrices();
    const previous = prices.find((entry) => entry.startsAt === previousHour.toISOString());
    const current = prices.find((entry) => entry.startsAt === currentHour.toISOString());
    expect(previous).toBeDefined();
    expect(current).toBeDefined();
    // Past hour still gets full adjustment.
    expect(previous?.norgesprisAdjustment).toBeCloseTo(buildExpectedNorgesprisAdjustment(1), 2);
    // Current hour reflects the empty cap.
    expect(current?.norgesprisAdjustment).toBeCloseTo(0, 5);
  });

  it('keeps strømstøtte support behavior for past hours unchanged', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 15, 0));
    vi.useFakeTimers().setSystemTime(now);
    const previousHour = new Date(Date.UTC(2026, 0, 15, 9, 0, 0));
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: 0,
      lastPowerW: 2000,
      norwayPriceModel: 'stromstotte',
      tariffGroup: 'Husholdning',
      spotPrices: [
        { startsAt: previousHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
    });

    const [past] = createService().getCombinedHourlyPrices();
    expect(past.startsAt).toBe(previousHour.toISOString());
    expect(past?.norgesprisAdjustment).toBeUndefined();
    expect((past.electricitySupport ?? 0)).toBeGreaterThan(0);
  });

  it('uses Homey timezone month boundaries for norgespris cap', () => {
    const now = new Date('2026-01-31T23:30:00.000Z'); // Europe/Oslo: 2026-02-01 00:30
    vi.useFakeTimers().setSystemTime(now);
    const boundaryHour = new Date('2026-01-31T23:00:00.000Z'); // Europe/Oslo: 2026-02-01 00:00
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH + 1,
      lastPowerW: 2000,
      usageSource: 'buckets',
      usageBucketIso: boundaryHour.toISOString(),
      spotPrices: [
        { startsAt: boundaryHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
      gridTariffHour: 0,
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    expect(firstPrice.norgesprisAdjustment).toBeCloseTo(0, 5);
  });

  it('does not overcount UTC daily totals that only partially overlap local month', () => {
    const now = new Date('2026-01-31T23:30:00.000Z'); // Europe/Oslo: 2026-02-01 00:30
    vi.useFakeTimers().setSystemTime(now);
    const boundaryHour = new Date('2026-01-31T23:00:00.000Z'); // Europe/Oslo: 2026-02-01 00:00
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH + 1,
      lastPowerW: 2000,
      spotPrices: [
        { startsAt: boundaryHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
      gridTariffHour: 0,
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    expect(firstPrice.norgesprisAdjustment).toBeCloseTo(buildExpectedNorgesprisAdjustment(1), 2);
  });

  it('includes dailyTotals usage even when the same UTC day also has bucket entries', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: 0,
      lastPowerW: 2000,
      tariffGroup: 'Husholdning',
      usageSource: 'buckets',
      usageBucketIso: now.toISOString(),
    });

    const dayKeyUtc = now.toISOString().slice(0, 10);
    mockHomeyInstance.settings.set('power_tracker_state', {
      lastPowerW: 2000,
      dailyTotals: {
        [dayKeyUtc]: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1,
      },
      buckets: {
        [now.toISOString()]: 2,
      },
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    expect(firstPrice.norgesprisAdjustment).toBeCloseTo(0, 5);
    expect(firstPrice.totalPrice).toBeCloseTo(buildExpectedBaseTotalIncVat(), 2);
  });

  it('ignores spot entries with invalid startsAt timestamps', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    vi.useFakeTimers().setSystemTime(now);
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: 0,
      lastPowerW: 2000,
      spotPrices: [
        { startsAt: now.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
        { startsAt: 'not-a-valid-date', spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
    });

    const prices = createService().getCombinedHourlyPrices();
    expect(prices).toHaveLength(1);
    expect(prices[0].startsAt).toBe(now.toISOString());
  });

  it('uses Homey timezone hour for grid tariff matching', () => {
    const now = new Date('2026-01-31T23:30:00.000Z'); // Europe/Oslo: 00:30 next day
    vi.useFakeTimers().setSystemTime(now);
    const boundaryHour = new Date('2026-01-31T23:00:00.000Z'); // Europe/Oslo: 00:00
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: 0,
      lastPowerW: 2000,
      norwayPriceModel: 'stromstotte',
      spotPrices: [
        { startsAt: boundaryHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
      gridTariffHour: 0,
    });

    const [firstPrice] = createService().getCombinedHourlyPrices();
    expect(firstPrice.gridTariffExVat).toBeCloseTo(GRID_TARIFF_EX_VAT, 5);
  });

  it('resets norgespris cap at month boundary', () => {
    const now = new Date(Date.UTC(2026, 0, 31, 21, 15, 0)); // Europe/Oslo: 22:15 Jan 31
    vi.useFakeTimers().setSystemTime(now);
    const januaryHour = new Date(Date.UTC(2026, 0, 31, 22, 0, 0)); // Europe/Oslo: 23:00 Jan 31
    const februaryHour = new Date(Date.UTC(2026, 0, 31, 23, 0, 0)); // Europe/Oslo: 00:00 Feb 1
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH + 1,
      lastPowerW: 2000,
      usageSource: 'buckets',
      usageBucketIso: januaryHour.toISOString(),
      spotPrices: [
        { startsAt: januaryHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
        { startsAt: februaryHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
    });

    const prices = createService().getCombinedHourlyPrices();
    const january = prices.find((entry) => entry.startsAt === januaryHour.toISOString());
    const february = prices.find((entry) => entry.startsAt === februaryHour.toISOString());
    expect(january).toBeDefined();
    expect(february).toBeDefined();
    expect(january?.norgesprisAdjustment).toBeCloseTo(0, 5);
    expect(february?.norgesprisAdjustment).toBeCloseTo(buildExpectedNorgesprisAdjustment(1), 2);
  });

  it('applies cap eligibility in chronological order when spot list is unsorted', () => {
    const now = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    vi.useFakeTimers().setSystemTime(now);
    const currentHour = new Date(Date.UTC(2026, 0, 15, 10, 0, 0));
    const nextHour = new Date(Date.UTC(2026, 0, 15, 11, 0, 0));
    setNorwayNorgesprisSettings({
      now,
      monthUsageKwh: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1,
      lastPowerW: 2000,
      // Intentionally unsorted input.
      spotPrices: [
        { startsAt: nextHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
        { startsAt: currentHour.toISOString(), spotPriceExVat: SPOT_PRICE_EX_VAT, currency: 'NOK' },
      ],
    });

    const prices = createService().getCombinedHourlyPrices();
    expect(prices.map((entry) => entry.startsAt)).toEqual([currentHour.toISOString(), nextHour.toISOString()]);
    const current = prices[0];
    const next = prices[1];
    expect(current?.norgesprisAdjustment).toBeCloseTo(
      buildExpectedNorgesprisAdjustment(capShareOfCurrentHour(now, NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 1, 1)),
      2,
    );
    expect(next.norgesprisAdjustment).toBeCloseTo(0, 5);
  });
  describe('the current hour near the end of the cap', () => {
    // 15 kWh of the household cap left at 11:15 on 20 January, Oslo time, over
    // the current hour and the nine after it. A meter reading of 2 kW and one
    // of 5 kW once put different shares of those hours inside the cap.
    const now = new Date(Date.UTC(2026, 0, 20, 10, 15, 0));
    const currentHour = new Date(Date.UTC(2026, 0, 20, 10, 0, 0));
    const monthUsageKwh = NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH - 15;
    const spotPrices = Array.from({ length: 10 }, (_, index) => ({
      startsAt: new Date(currentHour.getTime() + index * 60 * 60 * 1000).toISOString(),
      spotPriceExVat: SPOT_PRICE_EX_VAT,
      currency: 'NOK',
    }));
    const currentLevels = (lastPowerW: number) => {
      vi.useFakeTimers().setSystemTime(now);
      setNorwayNorgesprisSettings({ now, monthUsageKwh, lastPowerW, spotPrices, usageSource: 'buckets' });
      mockHomeyInstance.settings.set('price_threshold_percent', 40);
      const service = createService();
      const timeline = service.getPriceTimeline();
      if (timeline.state !== 'ready') throw new Error('expected a price timeline');
      return {
        level: service.getCurrentHourPriceLevel(),
        viewLevel: timeline.periods.find((period) => period.startsAt === currentHour.toISOString())?.level,
      };
    };

    it('gives the current hour the same level whatever the meter reads, in the plan and the price view', () => {
      const at2kW = currentLevels(2000);
      const at5kW = currentLevels(5000);
      expect(at2kW.level).toBe(at5kW.level);
      expect(at2kW.viewLevel).toBe(at2kW.level);
      expect(at5kW.viewLevel).toBe(at5kW.level);
    });

    it('holds the hour\'s prices while usage grows within it, and takes the new usage at the next hour', () => {
      vi.useFakeTimers().setSystemTime(now);
      setNorwayNorgesprisSettings({ now, monthUsageKwh, lastPowerW: 2000, spotPrices, usageSource: 'buckets' });
      const service = createService();
      const held = service.getCombinedHourlyPrices();
      expect(held[1]?.norgesprisAdjustment).toBeLessThan(0);

      // The home uses the rest of its cap before the hour is out.
      mockHomeyInstance.settings.set('power_tracker_state', {
        lastPowerW: 9000, buckets: { [now.toISOString()]: NORGESPRIS_HOUSEHOLD_MONTHLY_CAP_KWH },
      });
      vi.setSystemTime(now.getTime() + 30 * 60 * 1000);
      expect(service.getCombinedHourlyPrices()).toEqual(held);

      vi.setSystemTime(now.getTime() + 60 * 60 * 1000);
      const nextHour = service.getCombinedHourlyPrices();
      expect(nextHour[1]?.norgesprisAdjustment).toBeCloseTo(0, 5);
    });
  });
});
