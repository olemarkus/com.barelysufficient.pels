import type { Mock } from 'vitest';
import https from 'https';
import {
  getLatestPlanSnapshotForTests,
  mockHomeyInstance,
  resetMockHomey,
  setMockDrivers,
  MockDevice,
  MockDriver,
} from '../mocks/homey';
import { createApp, cleanupApps, getStoredPriceCacheForTests } from '../utils/appTestUtils';
import {
  ELECTRICITY_SUPPORT_COVERAGE,
  getRegionalPricingRules,
} from '../../lib/price/priceComponents';
import { PriceCoordinator } from '../../lib/price/priceCoordinator';
import { createPriceOptimizationSettingsStore } from '../../lib/price/priceOptimizationSettingsStore';
import { createPriceDataStore } from '../../lib/price/priceDataStore';
import { createInMemoryPriceCache } from '../helpers/priceCacheForTests';
import { createCombinedPricesReader } from '../../lib/price/combinedPricesReader';
import { flattenAllHours, readCombinedPriceData } from '../../lib/price/priceStore';
import { buildPriceFactors } from '../../lib/dailyBudget/dailyBudgetPrices';
import type { CombinedPricesV2 } from '../../lib/price/priceTypes';
import type { SpotPriceEntry } from '../../lib/price/spotPriceFetch';
import { PriceLevel } from '../../lib/price/priceLevels';
import {
  buildLocalDayBuckets,
  getDateKeyInTimeZone,
  getDateKeyStartMs,
  getNextLocalDayStartUtcMs,
  getZonedParts,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { getHourStartInTimeZone } from '../../lib/utils/hourBuckets';
import { noHomeyWebApi, unknownHubMarket } from '../helpers/homeyWebApiStub';
import { DEFAULT_SURPLUS_LIFT_C } from '../../packages/shared-domain/src/settings/priceOptimization';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';
import { testLogger } from '../utils/testLogger';
import { refreshGridTariff } from '../../lib/price/gridTariffRefresh';
import type { PriceServiceLoggingSinks } from '../../lib/price/priceServiceLoggingSinks';

// Mock the https module
vi.mock('https', () => ({
  default: {
    get: vi.fn(),
  },
}));


// Use fake timers for setInterval only to prevent resource leaks from periodic refresh
vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

// Helper to wait for async operations
const flushPromises = () => new Promise((resolve) => process.nextTick(resolve));


type GridTariffRow = {
  dateKey: string;
  time: number;
  fixedFeeExVat: number;
  energyFeeExVat: number;
  fixedFeeIncVat: number;
  energyFeeIncVat: number;
};

type MockHttpsRequest = {
  on: ReturnType<typeof vi.fn>;
  setTimeout: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

const createErroringRequest = () => {
  const req: MockHttpsRequest = {
    on: vi.fn(),
    setTimeout: vi.fn(),
    destroy: vi.fn(),
  };
  req.on.mockImplementation((event: string, handler: Function) => {
    if (event === 'error') {
      handler(new Error('Network error'));
    }
    return req;
  });
  return req;
};

const formatDateInOslo = (date: Date): string => {
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Oslo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(date);
};

const getHourInOslo = (date: Date): number => {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Oslo',
    hour: '2-digit',
    hour12: false,
  });
  return parseInt(formatter.format(date), 10);
};

const subtractMonths = (date: Date, months: number): Date => {
  const target = new Date(date);
  const day = target.getDate();
  target.setDate(1);
  target.setMonth(target.getMonth() - months);
  const daysInMonth = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(day, daysInMonth));
  return target;
};

const buildExpectedGridTariffDates = (baseDate: Date): {
  today: string;
  yesterday: string;
  week: string;
  month: string;
  tomorrow: string;
} => {
  const tomorrowDate = new Date(baseDate);
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  const yesterdayDate = new Date(baseDate);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const weekDate = new Date(baseDate);
  weekDate.setDate(weekDate.getDate() - 7);
  const monthDate = subtractMonths(baseDate, 1);
  return {
    today: formatDateInOslo(baseDate),
    yesterday: formatDateInOslo(yesterdayDate),
    week: formatDateInOslo(weekDate),
    month: formatDateInOslo(monthDate),
    tomorrow: formatDateInOslo(tomorrowDate),
  };
};

// Mock response data structures based on real API responses
const mockHvakosterStrommenResponse = [
  {
    NOK_per_kWh: 0.35,
    EUR_per_kWh: 0.03,
    EXR: 11.5,
    time_start: '2025-12-01T00:00:00+01:00',
    time_end: '2025-12-01T01:00:00+01:00',
  },
  {
    NOK_per_kWh: 0.32,
    EUR_per_kWh: 0.028,
    EXR: 11.5,
    time_start: '2025-12-01T01:00:00+01:00',
    time_end: '2025-12-01T02:00:00+01:00',
  },
  {
    NOK_per_kWh: 0.28,
    EUR_per_kWh: 0.024,
    EXR: 11.5,
    time_start: '2025-12-01T02:00:00+01:00',
    time_end: '2025-12-01T03:00:00+01:00',
  },
  {
    NOK_per_kWh: 0.45,
    EUR_per_kWh: 0.039,
    EXR: 11.5,
    time_start: '2025-12-01T07:00:00+01:00',
    time_end: '2025-12-01T08:00:00+01:00',
  },
  {
    NOK_per_kWh: 0.52,
    EUR_per_kWh: 0.045,
    EXR: 11.5,
    time_start: '2025-12-01T08:00:00+01:00',
    time_end: '2025-12-01T09:00:00+01:00',
  },
];

const mockNveGridTariffResponse = [
  {
    datoId: '2025-12-01T00:00:00',
    time: 0,
    tariffgruppe: 'Husholdning',
    kundegruppe: 'Eksempelkunde 4 (sommer)/6 (vinter) kW, 20 000kWh',
    konsesjonar: 'ELVIA AS',
    organisasjonsnr: '980489698',
    fylkeNr: '03',
    fylke: 'Oslo',
    harMva: true,
    harForbruksavgift: true,
    fastleddEks: 244.0,
    energileddEks: 19.12,
    effekttrinnFraKw: 5.0,
    effekttrinnTilKw: 10.0,
    fastleddInk: 305.0,
    energileddInk: 35.79,
  },
  {
    datoId: '2025-12-01T00:00:00',
    time: 1,
    tariffgruppe: 'Husholdning',
    kundegruppe: 'Eksempelkunde 4 (sommer)/6 (vinter) kW, 20 000kWh',
    konsesjonar: 'ELVIA AS',
    organisasjonsnr: '980489698',
    fylkeNr: '03',
    fylke: 'Oslo',
    harMva: true,
    harForbruksavgift: true,
    fastleddEks: 244.0,
    energileddEks: 15.5,
    effekttrinnFraKw: 5.0,
    effekttrinnTilKw: 10.0,
    fastleddInk: 305.0,
    energileddInk: 29.8,
  },
  {
    datoId: '2025-12-01T00:00:00',
    time: 6,
    tariffgruppe: 'Husholdning',
    kundegruppe: 'Eksempelkunde 4 (sommer)/6 (vinter) kW, 20 000kWh',
    konsesjonar: 'ELVIA AS',
    organisasjonsnr: '980489698',
    fylkeNr: '03',
    fylke: 'Oslo',
    harMva: true,
    harForbruksavgift: true,
    fastleddEks: 244.0,
    energileddEks: 30.25,
    effekttrinnFraKw: 5.0,
    effekttrinnTilKw: 10.0,
    fastleddInk: 305.0,
    energileddInk: 50.12,
  },
];

// Helper to create a mock https response
type MockHttpsResponse = {
  statusCode: number;
  statusMessage: string;
  on: ReturnType<typeof vi.fn>;
};

const createMockHttpsResponse = (statusCode: number, data: unknown) => {
  const mockResponse: MockHttpsResponse = {
    statusCode,
    statusMessage: statusCode === 200 ? 'OK' : 'Error',
    on: vi.fn((event: string, callback: Function) => {
      if (event === 'data') {
        callback(JSON.stringify(data));
      }
      if (event === 'end') {
        callback();
      }
      return mockResponse;
    }),
  };
  return mockResponse;
};

// A global Date whose clock reads `now`: `new Date()` and `Date.now()` return
// it, and a Date built from arguments is built as usual. The `now` object is
// read on every call, so a case that moves it moves the clock.
const mockDateAt = (now: Date): DateConstructor => class extends Date {
  constructor(...args: unknown[]) {
    if (args.length === 0) {
      super(now.getTime());
    } else {
      // @ts-expect-error Date's constructor is overloaded, so a spread of the mock's rest args matches no single overload.
      super(...args);
    }
  }

  static now() {
    return now.getTime();
  }
} as DateConstructor;

describe('Spot price fetching', () => {
  let mockHttpsGet: Mock;
  let allowConsoleErrorUntilCleanup = false;
  // Use require to avoid ESM extension issues in TS tests
  const { setAllowConsoleError } = require('../setup.ts');

  beforeEach(() => {
    resetMockHomey();
    vi.clearAllTimers();
    mockHttpsGet = https.get as Mock;
    mockHttpsGet.mockReset();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    if (allowConsoleErrorUntilCleanup) {
      setAllowConsoleError(false);
      allowConsoleErrorUntilCleanup = false;
    }
  });

  it('fetches and transforms spot prices from hvakosterstrommen.no', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set up price area
    mockHomeyInstance.settings.set('price_area', 'NO1');

    // Mock the HTTPS response
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, mockHvakosterStrommenResponse);
      callback(response);
      return {
        on: vi.fn(),
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      };
    });

    const app = createApp();
    await app.onInit();

    // Trigger spot price refresh
    mockHomeyInstance.settings.set('refresh_spot_prices', Date.now());

    // Allow async operations to complete
    await flushPromises();

    // Check that prices were stored
    const prices = getStoredPriceCacheForTests('spot_prices') as SpotPriceEntry[];
    expect(Array.isArray(prices)).toBe(true);
    expect(prices.length).toBeGreaterThan(0);

    // Check price transformation (NOK/kWh to øre/kWh, ex VAT)
    const firstPrice = prices[0];
    expect(firstPrice).toHaveProperty('startsAt');
    expect(firstPrice).toHaveProperty('spotPriceExVat');
    expect(firstPrice).toHaveProperty('currency', 'NOK');
    // 0.35 NOK/kWh * 100 = 35 øre/kWh
    expect(firstPrice.spotPriceExVat).toBeCloseTo(35, 1);
  });

  it('emits prices_updated realtime event when prices are refreshed', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('price_area', 'NO1');

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, mockHvakosterStrommenResponse);
      callback(response);
      return {
        on: vi.fn(),
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      };
    });

    const app = createApp();
    await app.onInit();

    // Clear events from initialization
    mockHomeyInstance.api.clearRealtimeEvents();

    // Trigger spot price refresh
    mockHomeyInstance.settings.set('refresh_spot_prices', Date.now());
    await flushPromises();

    // Check that prices_updated event was emitted
    const priceEvents = mockHomeyInstance.api._realtimeEvents.filter((e: { event: string }) => e.event === 'prices_updated');
    expect(priceEvents.length).toBeGreaterThan(0);

    // Verify the event data contains price info
    const lastPriceEvent = priceEvents[priceEvents.length - 1];
    expect(lastPriceEvent.data).toHaveProperty('days');
    expect(lastPriceEvent.data).toHaveProperty('avgPrice');
    const lastPriceData = lastPriceEvent.data as { version?: number; days?: unknown };
    expect(lastPriceData.version).toBe(2);
    expect(typeof lastPriceData.days).toBe('object');
  });

  it('uses VAT exemption for NO4 (Nord-Norge)', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set up price area NO4 (no VAT)
    mockHomeyInstance.settings.set('price_area', 'NO4');

    // Rolling 3-day purge means historical mock dates would be dropped; rebase
    // the fixture onto today so prices land within the window. Compute the
    // date key in Europe/Oslo (matching the runtime) so this stays stable
    // regardless of when the test runs relative to UTC midnight.
    const todayStr = getDateKeyInTimeZone(new Date(), 'Europe/Oslo');
    const todayResponse = mockHvakosterStrommenResponse.map((entry) => ({
      ...entry,
      time_start: entry.time_start.replace(/\d{4}-\d{2}-\d{2}/, todayStr),
      time_end: entry.time_end.replace(/\d{4}-\d{2}-\d{2}/, todayStr),
    }));
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, todayResponse);
      callback(response);
      return {
        on: vi.fn(),
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      };
    });

    const app = createApp();
    await app.onInit();

    mockHomeyInstance.settings.set('refresh_spot_prices', Date.now());
    await flushPromises();

    const combined = getStoredPriceCacheForTests('combined_prices') as CombinedPricesV2 | null;
    const flatPrices = flattenAllHours(combined);
    expect(flatPrices.length).toBeGreaterThan(0);
    const firstPrice = flatPrices[0];
    expect(firstPrice?.vatMultiplier).toBe(1);
    expect(firstPrice?.vatAmount).toBeCloseTo(0, 5);
    expect(firstPrice?.total).toBeCloseTo(firstPrice?.totalExVat ?? 0, 5);
  });

  it('handles 404 response gracefully (prices not yet available)', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('price_area', 'NO1');

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(404, null);
      callback(response);
      return {
        on: vi.fn(),
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      };
    });

    const app = createApp();
    await app.onInit();

    mockHomeyInstance.settings.set('refresh_spot_prices', Date.now());
    await flushPromises();

    // Should not throw, prices should be absent or empty
    const prices = getStoredPriceCacheForTests('spot_prices') as SpotPriceEntry[] | null;
    expect(prices === null || prices.length === 0).toBe(true);
  });

  it('handles network errors gracefully', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('price_area', 'NO1');

    mockHttpsGet.mockImplementation(() => createErroringRequest());

    setAllowConsoleError(true);
    allowConsoleErrorUntilCleanup = true;

    const app = createApp();
    await app.onInit();

    // Should not throw
    mockHomeyInstance.settings.set('refresh_spot_prices', Date.now());
    await flushPromises();

    // No prices stored due to error
    const prices = getStoredPriceCacheForTests('spot_prices') as SpotPriceEntry[] | null;
    expect(prices === null || prices.length === 0).toBe(true);
  });

  it('uses default price area NO1 when not configured', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // No price_area set

    let capturedUrl = '';
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      capturedUrl = url;
      const response = createMockHttpsResponse(200, mockHvakosterStrommenResponse);
      callback(response);
      return {
        on: vi.fn(),
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      };
    });

    const app = createApp();
    await app.onInit();

    mockHomeyInstance.settings.set('refresh_spot_prices', Date.now());
    await flushPromises();

    // Should use NO1 as default
    expect(capturedUrl).toContain('_NO1.json');
  });

  it('refetches prices when price area changes even if cache has today', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Freeze time to a morning UTC hour (before tomorrow-price window) for deterministic cache logic
    const now = new Date();
    now.setUTCHours(10, 0, 0, 0);
    const todayStr = now.toISOString().split('T')[0];
    const originalDate = global.Date;
    const MockDate = mockDateAt(now);
    global.Date = MockDate;

    // Seed cache for NO1, then switch to NO2
    mockHomeyInstance.settings.set('price_area', 'NO1');
    mockHomeyInstance.settings.set('electricity_prices_area', 'NO1');
    mockHomeyInstance.settings.set('electricity_prices', [{
      startsAt: `${todayStr}T00:00:00.000Z`,
      spotPriceExVat: 40,
      currency: 'NOK',
    }]);
    mockHomeyInstance.settings.set('price_area', 'NO2');

    let fetchCount = 0;
    let capturedUrl = '';
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      fetchCount++;
      capturedUrl = url;
      const response = createMockHttpsResponse(200, mockHvakosterStrommenResponse);
      callback(response);
      return {
        on: vi.fn(),
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      };
    });

    try {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      expect(fetchCount).toBeGreaterThan(0);
      expect(capturedUrl).toContain('_NO2.json');
    } finally {
      global.Date = originalDate;
    }
  });

  it('fetches the new area\'s spot prices as soon as the owner changes the price area', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });
    mockHomeyInstance.settings.set('price_scheme', 'norway');
    mockHomeyInstance.settings.set('price_area', 'NO1');

    const fetchedUrls: string[] = [];
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      fetchedUrls.push(url);
      callback(createMockHttpsResponse(200, mockHvakosterStrommenResponse));
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();
    fetchedUrls.length = 0;

    // The owner picks NO3, or accepts it from the location suggestion.
    mockHomeyInstance.settings.set('price_area', 'NO3');
    await flushPromises();

    expect(fetchedUrls.some((url) => url.includes('_NO3.json'))).toBe(true);
  });

  it('refreshes prices after 12:15 UTC if tomorrow prices are missing', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set time to 14:00 UTC (after 12:15 UTC threshold)
    const now = new Date();
    now.setUTCHours(14, 0, 0, 0);
    const todayStr = now.toISOString().split('T')[0];

    // Pre-populate with only today's prices (no tomorrow)
    const todayPrices = mockHvakosterStrommenResponse.map((p) => ({
      startsAt: p.time_start.replace(/\d{4}-\d{2}-\d{2}/, todayStr),
      spotPriceExVat: p.NOK_per_kWh * 100,
      currency: 'NOK',
    }));
    mockHomeyInstance.settings.set('electricity_prices', todayPrices);
    mockHomeyInstance.settings.set('price_area', 'NO1');

    let fetchCount = 0;
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      fetchCount++;
      const response = createMockHttpsResponse(200, mockHvakosterStrommenResponse);
      callback(response);
      return {
        on: vi.fn(),
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      };
    });

    // Mock Date to return 14:00 UTC
    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;
    const { setAllowConsoleError } = require('../setup.ts');
    setAllowConsoleError(true);

    try {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      // Should have fetched prices because it's after 12:15 UTC and tomorrow prices are missing
      expect(fetchCount).toBeGreaterThan(0);
    } finally {
      setAllowConsoleError(false);
      global.Date = originalDate;
    }
  });

  it('uses cache if tomorrow prices already exist after 12:15 UTC', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set time to 14:00 UTC (after 12:15 UTC threshold)
    const now = new Date();
    now.setUTCHours(14, 0, 0, 0);
    const todayStr = now.toISOString().split('T')[0];
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const tomorrowStr = tomorrow.toISOString().split('T')[0];

    // Pre-populate with today's AND tomorrow's prices
    const todayPrices = mockHvakosterStrommenResponse.map((p) => ({
      startsAt: p.time_start.replace(/\d{4}-\d{2}-\d{2}/, todayStr),
      spotPriceExVat: p.NOK_per_kWh * 100,
      currency: 'NOK',
    }));
    const tomorrowPrices = mockHvakosterStrommenResponse.map((p) => ({
      startsAt: p.time_start.replace(/\d{4}-\d{2}-\d{2}/, tomorrowStr),
      spotPriceExVat: p.NOK_per_kWh * 100,
      currency: 'NOK',
    }));
    mockHomeyInstance.settings.set('electricity_prices', [...todayPrices, ...tomorrowPrices]);
    mockHomeyInstance.settings.set('electricity_prices_area', 'NO1');
    mockHomeyInstance.settings.set('price_area', 'NO1');

    let fetchCount = 0;
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      fetchCount++;
      const response = createMockHttpsResponse(200, mockHvakosterStrommenResponse);
      callback(response);
      return {
        on: vi.fn(),
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      };
    });

    // Mock Date to return 14:00 UTC
    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;

    try {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      // Should NOT have fetched prices because we already have tomorrow's prices
      expect(fetchCount).toBe(0);
    } finally {
      global.Date = originalDate;
    }
  });

  it('uses cache before 12:15 UTC even without tomorrow prices', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set time to 10:00 UTC (before 12:15 UTC threshold)
    const now = new Date();
    now.setUTCHours(10, 0, 0, 0);
    const todayStr = now.toISOString().split('T')[0];

    // Pre-populate with only today's prices (no tomorrow)
    const todayPrices = mockHvakosterStrommenResponse.map((p) => ({
      startsAt: p.time_start.replace(/\d{4}-\d{2}-\d{2}/, todayStr),
      spotPriceExVat: p.NOK_per_kWh * 100,
      currency: 'NOK',
    }));
    mockHomeyInstance.settings.set('electricity_prices', todayPrices);
    mockHomeyInstance.settings.set('electricity_prices_area', 'NO1');
    mockHomeyInstance.settings.set('price_area', 'NO1');

    let fetchCount = 0;
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      fetchCount++;
      const response = createMockHttpsResponse(200, mockHvakosterStrommenResponse);
      callback(response);
      return {
        on: vi.fn(),
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      };
    });

    // Mock Date to return 10:00
    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;

    try {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      // Should NOT have fetched because it's before 12:15 UTC (tomorrow prices are not expected yet)
      expect(fetchCount).toBe(0);
    } finally {
      global.Date = originalDate;
    }
  });

  // The prices and their area import as two keys, so one transient read can
  // leave the prices cached without the area they were fetched for. Serving
  // them then could price NO2 with NO1's spot prices until the next boot.
  it('refetches cached prices whose area is not recorded, even when the cache is otherwise current', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    const now = new Date();
    now.setUTCHours(10, 0, 0, 0);
    const todayStr = now.toISOString().split('T')[0];
    mockHomeyInstance.settings.set('electricity_prices', mockHvakosterStrommenResponse.map((p) => ({
      startsAt: p.time_start.replace(/\d{4}-\d{2}-\d{2}/, todayStr),
      spotPriceExVat: p.NOK_per_kWh * 100,
      currency: 'NOK',
    })));
    mockHomeyInstance.settings.set('price_area', 'NO2');

    const fetchedUrls: string[] = [];
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      fetchedUrls.push(url);
      callback(createMockHttpsResponse(200, mockHvakosterStrommenResponse));
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });
    const originalDate = global.Date;
    global.Date = mockDateAt(now);

    try {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      expect(fetchedUrls.some((url) => url.includes('_NO2.json'))).toBe(true);
      expect(getStoredPriceCacheForTests('spot_price_area')).toBe('NO2');
    } finally {
      global.Date = originalDate;
    }
  });
});

// A grid company with no Fri Nettleie file, so it is priced from NVE (NVE is mocked).
const NVE_ONLY_ORGNR = '900000001';
const NVE_ONLY_COUNTY = '40';

describe('Grid tariff fetching', () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    resetMockHomey();
    vi.clearAllTimers();

    // Mock global fetch for grid tariffs (uses fetch, not https)
    originalFetch = global.fetch;
    global.fetch = vi.fn();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    global.fetch = originalFetch;
  });

  it('fetches and stores grid tariff data from NVE API', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // A grid company Fri Nettleie does not cover is priced from NVE.
    mockHomeyInstance.settings.set('nettleie_fylke', NVE_ONLY_COUNTY);
    mockHomeyInstance.settings.set('nettleie_orgnr', NVE_ONLY_ORGNR);
    mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Husholdning');

    // Mock fetch response
    (global.fetch as Mock).mockResolvedValue({
      ok: true,
      json: async () => mockNveGridTariffResponse,
    });

    const app = createApp();
    await app.onInit();

    // Trigger grid tariff refresh
    mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
    await flushPromises();

    // Check that grid tariff data was stored
    // Today's and tomorrow's tariff, each dated with the day it was asked for.
    const gridTariffData = getStoredPriceCacheForTests('grid_tariff') as Array<Record<string, unknown>>;
    expect(Array.isArray(gridTariffData)).toBe(true);
    expect(gridTariffData.length).toBe(6);
    expect(new Set(gridTariffData.map((entry) => entry.dateKey)).size).toBe(2);

    // Check data structure
    const firstEntry = gridTariffData[0];
    expect(firstEntry).toHaveProperty('time', 0);
    expect(firstEntry).toHaveProperty('energyFeeExVat', 19.12);
    expect(firstEntry).toHaveProperty('energyFeeIncVat', 35.79);
    // The fixed fee is per capacity step and nothing reads it; it is not stored.
    expect(firstEntry).not.toHaveProperty('fixedFeeExVat');
    expect(firstEntry).toHaveProperty('dateKey');
  });

  it('drops the stored tariff once the owner clears the grid company', async () => {
    // Choosing another county clears the grid company: the tariff stored for
    // the old one must not stay in the prices.
    mockHomeyInstance.settings.set('nettleie_fylke', NVE_ONLY_COUNTY);
    mockHomeyInstance.settings.set('nettleie_orgnr', NVE_ONLY_ORGNR);
    mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Husholdning');
    (global.fetch as Mock).mockResolvedValue({ ok: true, json: async () => mockNveGridTariffResponse });
    const app = createApp();
    await app.onInit();
    mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
    await flushPromises();
    expect(getStoredPriceCacheForTests('grid_tariff')).toHaveLength(6);

    mockHomeyInstance.settings.set('nettleie_fylke', '55');
    mockHomeyInstance.settings.set('nettleie_orgnr', '');
    mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
    await flushPromises();

    expect(getStoredPriceCacheForTests('grid_tariff')).toEqual([]);
  });

  it('discards a tariff fetched for a grid company the owner has since cleared', async () => {
    mockHomeyInstance.settings.set('nettleie_fylke', NVE_ONLY_COUNTY);
    mockHomeyInstance.settings.set('nettleie_orgnr', NVE_ONLY_ORGNR);
    mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Husholdning');
    (global.fetch as Mock).mockResolvedValue({ ok: true, json: async () => [] });
    const app = createApp();
    await app.onInit();
    await flushPromises();

    // NVE answers the old company's request only after the owner moved county.
    let answerNve: (value: unknown) => void = () => undefined;
    (global.fetch as Mock).mockImplementation(() => new Promise((resolve) => { answerNve = resolve; }));
    mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
    await flushPromises();
    mockHomeyInstance.settings.set('nettleie_fylke', '55');
    mockHomeyInstance.settings.set('nettleie_orgnr', '');
    // The settings page refreshes the tariff after clearing the company.
    mockHomeyInstance.settings.set('refresh_nettleie', Date.now() + 1);
    await flushPromises();
    // Tomorrow's tariff, asked for once today's arrives, is answered at once.
    (global.fetch as Mock).mockResolvedValue({ ok: true, json: async () => mockNveGridTariffResponse });
    answerNve({ ok: true, json: async () => mockNveGridTariffResponse });
    await flushPromises();

    expect(getStoredPriceCacheForTests('grid_tariff') ?? []).toEqual([]);
  });

  it('skips fetch when organization number is not configured', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Only set county, no organization number
    mockHomeyInstance.settings.set('nettleie_fylke', '03');
    mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Husholdning');
    // No organization number set

    const app = createApp();
    await app.onInit();

    mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
    await flushPromises();

    // Fetch should not have been called
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('stores nothing when NVE fails for a company Fri Nettleie does not cover', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // An org number with no Fri Nettleie file and nothing saved.
    mockHomeyInstance.settings.set('nettleie_fylke', '03');
    mockHomeyInstance.settings.set('nettleie_orgnr', '999999999');
    mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Husholdning');

    (global.fetch as Mock).mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
    });

    const { setAllowConsoleError } = require('../setup.ts');
    setAllowConsoleError(true);
    try {
      const app = createApp();
      await app.onInit();
      mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
      await flushPromises();
    } finally {
      setAllowConsoleError(false);
    }

    // No fallback available and nothing cached → nothing stored.
    const gridTariffData = getStoredPriceCacheForTests('grid_tariff') as Array<Record<string, unknown>>;
    expect(gridTariffData).toBeNull();
  });

  it('clears stale fallback data when the operator no longer has a fallback', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Org switched to one with nothing saved, but a previous operator's
    // fallback is still cached.
    mockHomeyInstance.settings.set('nettleie_fylke', '03');
    mockHomeyInstance.settings.set('nettleie_orgnr', '999999999');
    mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Husholdning');
    mockHomeyInstance.settings.set('nettleie_data', [{
      time: 0,
      energyFeeExVat: 18.56,
      energyFeeIncVat: 23.2,
      fixedFeeExVat: 0,
      fixedFeeIncVat: 0,
      dateKey: '2026-06-03T00:00:00',
      source: 'fallback',
    }]);

    (global.fetch as Mock).mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
    });

    const { setAllowConsoleError } = require('../setup.ts');
    setAllowConsoleError(true);
    try {
      const app = createApp();
      await app.onInit();
      mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
      await flushPromises();
    } finally {
      setAllowConsoleError(false);
    }

    // Stale fallback for the wrong operator is cleared, not left serving.
    expect(getStoredPriceCacheForTests('grid_tariff')).toEqual([]);
  });

  it('uses correct URL format with encoded parameters', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('nettleie_fylke', NVE_ONLY_COUNTY);
    mockHomeyInstance.settings.set('nettleie_orgnr', NVE_ONLY_ORGNR);
    mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Hytter og fritidshus');

    let capturedUrl = '';
    (global.fetch as Mock).mockImplementation((url: string) => {
      capturedUrl = url;
      return Promise.resolve({
        ok: true,
        json: async () => [],
      });
    });

    const app = createApp();
    await app.onInit();

    mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
    await flushPromises();

    // Check URL contains correct parameters
    expect(capturedUrl).toContain('nettleietariffer.dataplattform.nve.no');
    expect(capturedUrl).toContain(`FylkeNr=${NVE_ONLY_COUNTY}`);
    expect(capturedUrl).toContain(`OrganisasjonsNr=${NVE_ONLY_ORGNR}`);
    // URLSearchParams uses + for spaces, which is valid URL encoding
    expect(capturedUrl).toMatch(/Tariffgruppe=Hytter(\+|%20)og(\+|%20)fritidshus/);
  });

  it('falls back to earlier dates and stops after successful response', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('nettleie_fylke', NVE_ONLY_COUNTY);
    mockHomeyInstance.settings.set('nettleie_orgnr', NVE_ONLY_ORGNR);
    mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Hytter og fritidshus');

    const now = new Date(2026, 0, 3, 12, 0, 0);
    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;

    try {
      const { today, yesterday, week, tomorrow } = buildExpectedGridTariffDates(now);
      const requestedDates: string[] = [];
      (global.fetch as Mock).mockImplementation((url: string) => {
        const date = new URL(url).searchParams.get('ValgtDato') ?? '';
        requestedDates.push(date);
        const payload = date === week ? mockNveGridTariffResponse : [];
        return Promise.resolve({
          ok: true,
          json: async () => payload,
        });
      });

      const app = createApp();
      await app.onInit();
      requestedDates.length = 0;
      (global.fetch as Mock).mockClear();

      mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
      await flushPromises();

      // Tomorrow is asked for once, with no earlier-date fallback of its own.
      expect(requestedDates).toEqual([today, yesterday, week, tomorrow]);
      const gridTariffData = getStoredPriceCacheForTests('grid_tariff') as Array<Record<string, unknown>>;
      expect(Array.isArray(gridTariffData)).toBe(true);
      expect(gridTariffData.length).toBe(mockNveGridTariffResponse.length);
    } finally {
      global.Date = originalDate;
    }
  });

  describe('NVE stand-in days', () => {
    // NVE's tariff for a day: 26.6 on 06-22, 14.6 otherwise.
    const nveDay = (date: string) => Array.from({ length: 24 }, (_, time) => ({
      datoId: `${date}T00:00:00`,
      time,
      energileddEks: time >= 6 && time < 22 ? 26.6 : 14.6,
      energileddInk: time >= 6 && time < 22 ? 33.25 : 18.25,
    }));

    // `forced` is the settings page's refresh; otherwise the refresh at startup.
    const refreshAt = async (now: Date, answer: (date: string) => unknown[], forced = true) => {
      mockHomeyInstance.settings.set('nettleie_fylke', NVE_ONLY_COUNTY);
      mockHomeyInstance.settings.set('nettleie_orgnr', NVE_ONLY_ORGNR);
      mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Husholdning');
      const originalDate = global.Date;
      global.Date = mockDateAt(now);
      try {
        (global.fetch as Mock).mockImplementation((url: string) => {
          const date = new URL(url).searchParams.get('ValgtDato') ?? '';
          return Promise.resolve({ ok: true, json: async () => answer(date) });
        });
        const app = createApp();
        await app.onInit();
        if (forced) mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
        await flushPromises();
      } finally {
        global.Date = originalDate;
      }
      return getStoredPriceCacheForTests('grid_tariff') as Array<{ dateKey: string; time: number; energyFeeExVat: number }>;
    };

    const feeAt = (rows: Array<{ dateKey: string; time: number; energyFeeExVat: number }>, date: string, time: number) => (
      rows.find((row) => row.dateKey.startsWith(date) && row.time === time)?.energyFeeExVat
    );

    it('keeps an earlier day standing in for today as NVE serves it', async () => {
      // Monday with nothing from NVE for Monday: Sunday's tariff stands in.
      const rows = await refreshAt(
        new Date(2026, 9, 26, 14, 0, 0),
        (date) => (date === '2026-10-26' ? [] : nveDay(date)),
      );
      expect(feeAt(rows, '2026-10-25', 12)).toBe(26.6);
    });

    it('keeps the cached tariff for today over an earlier day standing in for it', async () => {
      const cachedMonday = Array.from({ length: 24 }, (_, time) => ({
        time,
        energyFeeExVat: time >= 6 && time < 22 ? 26.6 : 14.6,
        energyFeeIncVat: time >= 6 && time < 22 ? 33.25 : 18.25,
        dateKey: '2026-10-26T00:00:00',
      }));
      mockHomeyInstance.settings.set('nettleie_data', cachedMonday);
      const rows = await refreshAt(
        new Date(2026, 9, 26, 14, 0, 0),
        (date) => (date === '2026-10-26' ? [] : nveDay(date)),
        false,
      );
      expect(rows.filter((row) => row.dateKey.startsWith('2026-10-26'))).toEqual(cachedMonday);
      expect(rows.some((row) => row.dateKey.startsWith('2026-10-25'))).toBe(false);
      expect(feeAt(rows, '2026-10-27', 12)).toBe(26.6);
    });
  });

  describe('Fri Nettleie', () => {
    // Elvia's file as Fri Nettleie publishes it (trimmed), with a period
    // starting tomorrow added.
    const elviaFile = `---
netteier: 'Elvia AS'
gln:
  - '7080005046220'
sist_oppdatert: '2026-06-05'
tariffer:
  - kundegrupper:
      - husholdning
      - fritid
    fastledd:
      metode: TRE_DØGNMAX_MND
      terskel_inkludert: true
      terskler:
        - terskel: 0
          pris: 1296
    energiledd:
      grunnpris: 16.99
      unntak:
        - navn: Virkedag
          timer: 6-21
          dager: [virkedag]
          pris: 28.99
    gyldig_fra: '2026-07-01'
    gyldig_til: '2026-11-03'
  - kundegrupper:
      - husholdning
    fastledd:
      metode: TRE_DØGNMAX_MND
      terskel_inkludert: true
      terskler:
        - terskel: 0
          pris: 1296
    energiledd:
      grunnpris: 20
    gyldig_fra: '2026-11-03'
`;

    // The live fetch reads the body as a stream, as Homey's fetch serves it.
    const streamedTextResponse = (text: string) => {
      let sent = false;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: new TextEncoder().encode(text) };
            },
            cancel: async () => undefined,
          }),
        },
      };
    };

    type Refresh = { now: Date; respond: (url: string) => unknown };

    // One app refreshing Elvia's tariff at each step in turn; the rows stored after the last.
    const refreshElvia = async (...refreshes: Refresh[]) => {
      mockHomeyInstance.settings.set('nettleie_fylke', '03');
      mockHomeyInstance.settings.set('nettleie_orgnr', '980489698');
      mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Husholdning');
      const originalDate = global.Date;
      const { setAllowConsoleError } = require('../setup.ts');
      setAllowConsoleError(true);
      try {
        let app: ReturnType<typeof createApp> | null = null;
        for (const { now, respond } of refreshes) {
          global.Date = mockDateAt(now);
          (global.fetch as Mock).mockImplementation((url: string) => Promise.resolve(respond(url)));
          if (!app) {
            app = createApp();
            await app.onInit();
          }
          mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
          await flushPromises();
        }
      } finally {
        setAllowConsoleError(false);
        global.Date = originalDate;
      }
      return getStoredPriceCacheForTests('grid_tariff') as Array<{
        dateKey: string; time: number; energyFeeExVat: number; source?: string;
      }>;
    };
    const refreshElviaAt = (now: Date, respond: (url: string) => unknown) => refreshElvia({ now, respond });

    const FRIDAY = new Date(2026, 9, 30, 14, 0, 0);
    const MONDAY = new Date(2026, 10, 2, 14, 0, 0);
    const liveFile = () => streamedTextResponse(elviaFile);
    const failingNve = { ok: false, status: 500, statusText: 'Internal Server Error' };

    const feeAt = (rows: Array<{ dateKey: string; time: number; energyFeeExVat: number }>, date: string, time: number) => (
      rows.find((row) => row.dateKey.startsWith(date) && row.time === time)?.energyFeeExVat
    );

    it('prices a covered grid company on its live file, tomorrow on its own period, without asking NVE', async () => {
      const requested: string[] = [];
      // Monday 2026-11-02; the new period starts Tuesday.
      const rows = await refreshElviaAt(new Date(2026, 10, 2, 14, 0, 0), (url) => {
        requested.push(url);
        return streamedTextResponse(elviaFile);
      });
      expect(requested.every((url) => url.includes('raw.githubusercontent.com/kraftsystemet/fri-nettleie'))).toBe(true);
      expect(requested.some((url) => url.endsWith('/tariffer/elvia.yml'))).toBe(true);
      expect(rows).toHaveLength(48);
      expect(rows.every((row) => row.source === undefined)).toBe(true);
      // The Enova fee is added to Fri Nettleie's rates.
      expect(feeAt(rows, '2026-11-02', 3)).toBeCloseTo(17.99, 5);
      expect(feeAt(rows, '2026-11-02', 12)).toBeCloseTo(29.99, 5);
      expect(feeAt(rows, '2026-11-03', 12)).toBeCloseTo(21, 5);
    });

    it('falls back to the saved file when the live file is over the size cap', async () => {
      const rows = await refreshElvia(
        { now: FRIDAY, respond: liveFile },
        { now: MONDAY, respond: () => streamedTextResponse(`${elviaFile}# ${'x'.repeat(300 * 1024)}\n`) },
      );
      expect(rows).toHaveLength(48);
      expect(rows.every((row) => row.source === 'fallback')).toBe(true);
    });

    it('falls back to the saved file when the live file is unreadable', async () => {
      const rows = await refreshElvia(
        { now: FRIDAY, respond: liveFile },
        { now: MONDAY, respond: () => streamedTextResponse('tariffer: {flow: map}') },
      );
      expect(rows).toHaveLength(48);
      expect(rows.every((row) => row.source === 'fallback')).toBe(true);
      expect(feeAt(rows, '2026-11-02', 12)).toBeCloseTo(29.99, 5);
    });

    // The refresh as the price service runs it, on its own store, with what it
    // logs recorded.
    const createDirectRefresh = () => {
      const store = createPriceDataStore(mockHomeyInstance.settings, createInMemoryPriceCache());
      const warn = vi.fn();
      const sinks = {
        structuredLog: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
        errorLog: vi.fn(),
      } as unknown as PriceServiceLoggingSinks;
      const refresh = async (now: Date, respond: (url: string) => unknown, forceRefresh = false) => {
        const originalDate = global.Date;
        global.Date = mockDateAt(now);
        (global.fetch as Mock).mockImplementation((url: string) => Promise.resolve(respond(url)));
        try {
          return await refreshGridTariff(
            { countyCode: '03', organizationNumber: '980489698', tariffGroup: 'Husholdning' },
            () => '980489698', store, 'Europe/Oslo', sinks, forceRefresh,
          );
        } finally {
          global.Date = originalDate;
        }
      };
      return { store, warn, refresh };
    };

    it('warns with the live file\'s failure each time it prices on the saved file', async () => {
      const { warn, refresh } = createDirectRefresh();
      await refresh(FRIDAY, liveFile);
      await refresh(MONDAY, () => streamedTextResponse('tariffer: {flow: map}'));
      // Stores nothing new: the saved rows already price Monday.
      await refresh(MONDAY, () => ({ ok: false, status: 503 }));

      expect(warn.mock.calls.map(([payload]) => payload)).toEqual([
        expect.objectContaining({
          event: 'grid_tariff_saved_file_used', source: 'fri-nettleie', file: 'elvia.yml',
          organizationNumber: '980489698', reason: expect.stringContaining('unreadable'), stored: true,
        }),
        expect.objectContaining({
          event: 'grid_tariff_saved_file_used', source: 'fri-nettleie', reason: 'HTTP 503', stored: false,
        }),
      ]);
    });

    it('keeps a stored fallback while every source is down and none is saved, until a forced refresh', async () => {
      // An install that held the bundled tariff snapshot, on its first boot with
      // Fri Nettleie down and nothing saved; NVE has nothing either.
      const { store, refresh } = createDirectRefresh();
      const fallback = Array.from({ length: 24 }, (_, time) => ({
        time, energyFeeExVat: 30.99, energyFeeIncVat: 38.74, dateKey: '2026-11-02T00:00:00', source: 'fallback',
      }));
      store.writeNettleie(fallback);

      await expect(refresh(MONDAY, () => failingNve)).resolves.toBe('unchanged');
      expect(store.readNettleie()).toEqual(fallback);

      // A change of grid company forces the refresh: the fallback may be the
      // previous company's.
      await expect(refresh(MONDAY, () => failingNve, true)).resolves.toBe('rebuild');
      expect(store.readNettleie()).toEqual([]);
    });

    it('keeps the rows fetched live today when a later fetch the same day fails', async () => {
      const rows = await refreshElvia(
        { now: MONDAY, respond: liveFile },
        { now: MONDAY, respond: () => streamedTextResponse('tariffer: {flow: map}') },
      );
      expect(rows).toHaveLength(48);
      expect(rows.every((row) => row.source === undefined)).toBe(true);
    });

    it('prices later days on the saved file, each on its own day type and period, when the live file fails', async () => {
      // Fetched live on Friday; by Monday the file is unreadable. Pricing Monday
      // on Friday's rows would miss Monday's own day type and Tuesday's new period.
      const rows = await refreshElvia(
        { now: FRIDAY, respond: liveFile },
        { now: MONDAY, respond: () => streamedTextResponse('tariffer: {flow: map}') },
      );
      expect(rows).toHaveLength(48);
      expect(rows.every((row) => row.source === 'fallback')).toBe(true);
      expect(feeAt(rows, '2026-11-02', 3)).toBeCloseTo(17.99, 5);
      expect(feeAt(rows, '2026-11-02', 12)).toBeCloseTo(29.99, 5);
      expect(feeAt(rows, '2026-11-03', 12)).toBeCloseTo(21, 5);
    });

    it('keeps a live tariff an overlapping refresh stored while a slower one failed', async () => {
      mockHomeyInstance.settings.set('nettleie_fylke', '03');
      mockHomeyInstance.settings.set('nettleie_orgnr', '980489698');
      mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Husholdning');
      const originalDate = global.Date;
      const { setAllowConsoleError } = require('../setup.ts');
      setAllowConsoleError(true);
      try {
        // Friday: fetched live, so a file is saved.
        global.Date = mockDateAt(FRIDAY);
        (global.fetch as Mock).mockImplementation(() => Promise.resolve(liveFile()));
        const app = createApp();
        await app.onInit();
        mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
        await flushPromises();

        // Monday: the periodic refresh waits on a fetch that will fail; the
        // settings page's refresh, started meanwhile, fetches the file live and
        // stores Monday's tariff first. The two are not serialized.
        global.Date = mockDateAt(MONDAY);
        let failSlowFetch: (value: unknown) => void = () => undefined;
        (global.fetch as Mock).mockImplementationOnce(() => new Promise((resolve) => { failSlowFetch = resolve; }));
        const periodic = app.priceCoordinator.refreshGridTariffData();
        await flushPromises();
        (global.fetch as Mock).mockImplementation(() => Promise.resolve(liveFile()));
        mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
        await flushPromises();
        failSlowFetch(streamedTextResponse('tariffer: {flow: map}'));
        await periodic;
        await flushPromises();
      } finally {
        setAllowConsoleError(false);
        global.Date = originalDate;
      }
      const rows = getStoredPriceCacheForTests('grid_tariff') as Array<{ dateKey: string; source?: string }>;
      expect(rows.some((row) => row.dateKey.startsWith('2026-11-02'))).toBe(true);
      expect(rows.every((row) => row.source === undefined)).toBe(true);
    });

    it('prices from NVE when the live file fails and none is saved', async () => {
      const rows = await refreshElviaAt(MONDAY, (url) => (
        url.includes('nve.no')
          ? { ok: true, json: async () => mockNveGridTariffResponse }
          : failingNve
      ));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.source === undefined)).toBe(true);
      expect(rows[0]).toHaveProperty('energyFeeExVat', 19.12);
    });

    it('stores nothing when the live file and NVE both fail and none is saved', async () => {
      expect(await refreshElviaAt(MONDAY, () => failingNve)).toBeNull();
    });

    it('keeps a live tariff cached for today when the live file fails', async () => {
      mockHomeyInstance.settings.set('nettleie_data', Array.from({ length: 24 }, (_, time) => ({
        time, energyFeeExVat: 11.11, energyFeeIncVat: 13.89, dateKey: '2026-11-02T00:00:00',
      })));
      const rows = await refreshElviaAt(new Date(2026, 10, 2, 14, 0, 0), () => (
        streamedTextResponse('tariffer: {flow: map}')
      ));
      expect(rows).toHaveLength(24);
      expect(rows.every((row) => row.source === undefined && row.energyFeeExVat === 11.11)).toBe(true);
    });
  });

  it('keeps real cached tariff data when all NVE attempts are empty', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('nettleie_fylke', NVE_ONLY_COUNTY);
    mockHomeyInstance.settings.set('nettleie_orgnr', NVE_ONLY_ORGNR);
    mockHomeyInstance.settings.set('nettleie_tariffgruppe', 'Hytter og fritidshus');

    // A real (non-fallback) cache from an earlier successful fetch. Its old date
    // means the top-level cache check misses, so NVE is retried; once every
    // attempt comes back empty, this real cache must be preserved (not replaced
    // by a fallback).
    const realCache = [{
      time: 0,
      energyFeeExVat: 11.11,
      energyFeeIncVat: 13.89,
      fixedFeeExVat: 0,
      fixedFeeIncVat: 0,
      dateKey: '2020-01-01T00:00:00',
    }];
    mockHomeyInstance.settings.set('nettleie_data', realCache);

    const now = new Date(2026, 0, 3, 12, 0, 0);
    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;

    // Capture console.error calls with a local spy (setup.ts spy not reachable via require)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { today, yesterday, week, month } = buildExpectedGridTariffDates(now);
      const requestedDates: string[] = [];
      (global.fetch as Mock).mockImplementation((url: string) => {
        const date = new URL(url).searchParams.get('ValgtDato') ?? '';
        requestedDates.push(date);
        return Promise.resolve({
          ok: true,
          json: async () => [],
        });
      });

      const app = createApp();
      await app.onInit();
      requestedDates.length = 0;
      (global.fetch as Mock).mockClear();

      mockHomeyInstance.settings.set('refresh_nettleie', Date.now());
      await flushPromises();

      expect(requestedDates).toEqual([today, yesterday, week, month]);
      const errorCalls = errorSpy.mock.calls;
      const cachedCall = errorCalls.find(([message]) => (
        typeof message === 'string'
        && message.includes('Keeping cached tariff data (no live tariff)')
      ));
      expect(cachedCall).toBeTruthy();
      const payload = cachedCall?.[1] as { attempts?: Array<{ label: string; date: string }> } | undefined;
      expect(payload?.attempts).toEqual([
        { label: 'today', date: today },
        { label: 'yesterday', date: yesterday },
        { label: 'week', date: week },
        { label: 'month', date: month },
      ]);
      // The real cache is preserved untouched — not overwritten by the fallback.
      expect(getStoredPriceCacheForTests('grid_tariff')).toEqual(realCache);
    } finally {
      errorSpy.mockRestore();
      global.Date = originalDate;
    }
  });
});

describe('Price data structures', () => {
  it('hvakosterstrommen response has expected fields', () => {
    const entry = mockHvakosterStrommenResponse[0];
    expect(entry).toHaveProperty('NOK_per_kWh');
    expect(entry).toHaveProperty('EUR_per_kWh');
    expect(entry).toHaveProperty('EXR');
    expect(entry).toHaveProperty('time_start');
    expect(entry).toHaveProperty('time_end');
    expect(typeof entry.NOK_per_kWh).toBe('number');
    expect(typeof entry.time_start).toBe('string');
  });

  it('NVE grid tariff response has expected fields', () => {
    const entry = mockNveGridTariffResponse[0];
    expect(entry).toHaveProperty('datoId');
    expect(entry).toHaveProperty('time');
    expect(entry).toHaveProperty('tariffgruppe');
    expect(entry).toHaveProperty('konsesjonar');
    expect(entry).toHaveProperty('organisasjonsnr');
    expect(entry).toHaveProperty('fylkeNr');
    expect(entry).toHaveProperty('fylke');
    expect(entry).toHaveProperty('harMva');
    expect(entry).toHaveProperty('harForbruksavgift');
    expect(entry).toHaveProperty('fastleddEks');
    expect(entry).toHaveProperty('energileddEks');
    expect(entry).toHaveProperty('fastleddInk');
    expect(entry).toHaveProperty('energileddInk');
    expect(entry).toHaveProperty('effekttrinnFraKw');
    expect(entry).toHaveProperty('effekttrinnTilKw');
    expect(typeof entry.time).toBe('number');
    expect(typeof entry.energileddInk).toBe('number');
  });
});

describe('Price optimization', () => {
  let mockHttpsGet: Mock;
  let originalFetch: typeof global.fetch;
  const HOUR_MS = 60 * 60 * 1000;
  const MINUTE_MS = 60 * 1000;
  const APP_TIME_ZONE = mockHomeyInstance.clock.getTimezone();
  const HOST_TIME_ZONE_FOR_DST_REGRESSION = 'America/Los_Angeles';
  const FIXED_NON_DST_APP_DATE_KEY = '2026-01-15';
  type StoredSpotPriceFixture = {
    startsAt: string;
    spotPriceExVat: number;
    currency: string;
  };
  type RawSpotPriceFixture = {
    NOK_per_kWh: number;
    EUR_per_kWh: number;
    EXR: number;
    time_start: string;
    time_end: string;
  };
  type HostClockScenario = {
    label: string;
    nowIso: string;
    expectedAppDateKey: string;
    expectedHostDateKey: string;
  };
  // Hold the app-local time steady at 03:30 while the host clock in the regression suite
  // first lands on the day before the US spring-forward transition and then on the transition day.
  const HOST_CLOCK_DST_SCENARIOS = Object.freeze<HostClockScenario[]>([
    {
      label: 'host clock on the day before the US DST transition in America/Los_Angeles',
      nowIso: '2026-03-08T02:30:00.000Z',
      expectedAppDateKey: '2026-03-08',
      expectedHostDateKey: '2026-03-07',
    },
    {
      label: 'host clock on the US DST transition day in America/Los_Angeles',
      nowIso: '2026-03-09T02:30:00.000Z',
      expectedAppDateKey: '2026-03-09',
      expectedHostDateKey: '2026-03-08',
    },
  ]);

  const buildAppDayBucketStartsForDateKey = (dateKey: string): {
    bucketStartUtcMs: number[];
    nextDayStartUtcMs: number;
  } => {
    const dayStartUtcMs = getDateKeyStartMs(dateKey, APP_TIME_ZONE);
    const nextDayStartUtcMs = getNextLocalDayStartUtcMs(dayStartUtcMs, APP_TIME_ZONE);
    return {
      bucketStartUtcMs: buildLocalDayBuckets({
        dayStartUtcMs,
        nextDayStartUtcMs,
        timeZone: APP_TIME_ZONE,
      }).bucketStartUtcMs,
      nextDayStartUtcMs,
    };
  };

  const buildAppDayBucketStartsForDate = (date: Date) => (
    buildAppDayBucketStartsForDateKey(getDateKeyInTimeZone(date, APP_TIME_ZONE))
  );

  const { bucketStartUtcMs: FIXED_NON_DST_APP_BUCKET_STARTS } = buildAppDayBucketStartsForDateKey(
    FIXED_NON_DST_APP_DATE_KEY,
  );
  if (FIXED_NON_DST_APP_BUCKET_STARTS.length !== 24) {
    throw new Error(
      `Expected 24 hourly buckets for fixed app test day ${FIXED_NON_DST_APP_DATE_KEY}, `
      + `got ${FIXED_NON_DST_APP_BUCKET_STARTS.length}`,
    );
  }

  const buildFixedNonDstAppDate = (hour = 0, minute = 0): Date => {
    if (!Number.isInteger(hour) || hour < 0 || hour >= FIXED_NON_DST_APP_BUCKET_STARTS.length) {
      throw new Error(
        `Hour out of range for fixed app test day: ${hour} `
        + `(valid 0-${FIXED_NON_DST_APP_BUCKET_STARTS.length - 1})`,
      );
    }
    if (!Number.isInteger(minute) || minute < 0 || minute >= 60) {
      throw new Error(`Minute out of range for fixed app test day: ${minute} (valid 0-59)`);
    }
    return new Date(FIXED_NON_DST_APP_BUCKET_STARTS[hour] + minute * MINUTE_MS);
  };

  const buildSpotPricesForFixedNonDstAppDay = (
    resolveSpotPriceExVat: (hour: number) => number,
  ): StoredSpotPriceFixture[] => (
    FIXED_NON_DST_APP_BUCKET_STARTS.map((bucketStartUtcMs, hour) => {
      const date = new Date(bucketStartUtcMs);
      return {
        startsAt: date.toISOString(),
        spotPriceExVat: resolveSpotPriceExVat(hour),
        currency: 'NOK',
      };
    })
  );

  const buildHostClockDstRegressionFixture = (params: {
    scenario: HostClockScenario;
    currentHourPriceExVat: number;
    defaultPriceExVat: number;
  }): {
    now: Date;
    spotPrices: StoredSpotPriceFixture[];
  } => {
    const { scenario, currentHourPriceExVat, defaultPriceExVat } = params;
    const now = new Date(scenario.nowIso);
    const appDateKey = getDateKeyInTimeZone(now, APP_TIME_ZONE);
    if (appDateKey !== scenario.expectedAppDateKey) {
      throw new Error(`Unexpected app-local date for ${scenario.label}: ${appDateKey}`);
    }
    const appParts = getZonedParts(now, APP_TIME_ZONE);
    if (appParts.hour !== 3 || appParts.minute !== 30) {
      throw new Error(
        `Expected ${scenario.label} to land at 03:30 in ${APP_TIME_ZONE}, `
        + `got ${appParts.hour.toString().padStart(2, '0')}:${appParts.minute.toString().padStart(2, '0')}`,
      );
    }
    const hostDateKey = getDateKeyInTimeZone(now, HOST_TIME_ZONE_FOR_DST_REGRESSION);
    if (hostDateKey !== scenario.expectedHostDateKey) {
      throw new Error(`Unexpected host date for ${scenario.label}: ${hostDateKey}`);
    }

    const { bucketStartUtcMs } = buildAppDayBucketStartsForDate(now);
    const currentBucketStartUtcMs = getHourStartInTimeZone(now, APP_TIME_ZONE);
    const currentBucketIndex = bucketStartUtcMs.indexOf(currentBucketStartUtcMs);
    if (currentBucketIndex < 0) {
      throw new Error(
        `Could not locate app-local bucket ${new Date(currentBucketStartUtcMs).toISOString()} `
        + `for ${scenario.label}`,
      );
    }

    return {
      now,
      spotPrices: bucketStartUtcMs.map((bucketStartUtcMs, index) => ({
        startsAt: new Date(bucketStartUtcMs).toISOString(),
        spotPriceExVat: index === currentBucketIndex ? currentHourPriceExVat : defaultPriceExVat,
        currency: 'NOK',
      })),
    };
  };

  const withMockedNow = async <T>(now: Date, run: () => Promise<T>): Promise<T> => {
    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;
    try {
      return await run();
    } finally {
      global.Date = originalDate;
    }
  };

  // The cache a hand-built coordinator reads; the spot prices are seeded into it.
  let priceCache = createInMemoryPriceCache();

  const createPriceCoordinatorForTest = (overrides: Partial<ConstructorParameters<typeof PriceCoordinator>[0]> = {}): PriceCoordinator => new PriceCoordinator({
    structuredLog: testLogger,
    homey: mockHomeyInstance as never,
    priceOptimizationSettingsStore: createPriceOptimizationSettingsStore(mockHomeyInstance.settings),
    priceDataStore: createPriceDataStore(mockHomeyInstance.settings, priceCache),
    readSwedishGridCharges: () => ({ kind: 'unavailable', reason: 'not_selected' }),
    getTimeZone: () => mockHomeyInstance.clock.getTimezone(),
    usesHouseholdMeter: () => true,
    getPowerTracker: () => ({}),
    homeyWebApiGet: noHomeyWebApi,
    readHubMarket: unknownHubMarket,
    readHubLocation: async () => ({ kind: 'unavailable' }),
    error: () => undefined,
    ...overrides,
  });

  // Generate mock prices for the app-local day that contains the provided timestamp.
  const generateMockPricesForAppDay = (baseDate: Date) => {
    const { bucketStartUtcMs } = buildAppDayBucketStartsForDate(baseDate);
    const prices: RawSpotPriceFixture[] = [];
    for (const [hour, startUtcMs] of bucketStartUtcMs.entries()) {
      const date = new Date(startUtcMs);
      // Cheap hours: 2-5 (night), expensive hours: 7-9 and 17-19 (morning/evening peaks)
      let priceNok = 0.30;
      if (hour >= 2 && hour <= 5) priceNok = 0.15; // cheap
      if ((hour >= 7 && hour <= 9) || (hour >= 17 && hour <= 19)) priceNok = 0.60; // expensive

      prices.push({
        NOK_per_kWh: priceNok,
        EUR_per_kWh: priceNok / 11.5,
        EXR: 11.5,
        time_start: date.toISOString(),
        time_end: new Date(date.getTime() + HOUR_MS).toISOString(),
      });
    }
    return prices;
  };

  // Generate grid tariff data for 24 hours
  const generateMockGridTariffFor24Hours = () => {
    const data: GridTariffRow[] = [];
    for (let hour = 0; hour < 24; hour++) {
      // Day rate (6-22) vs night rate (22-6)
      const isNight = hour < 6 || hour >= 22;
      data.push({
        dateKey: '2025-12-01T00:00:00',
        time: hour,
        fixedFeeExVat: 244.0,
        energyFeeExVat: isNight ? 15.0 : 25.0,
        fixedFeeIncVat: 305.0,
        energyFeeIncVat: isNight ? 20.0 : 35.0,
      });
    }
    return data;
  };

  beforeEach(() => {
    resetMockHomey();
    priceCache = createInMemoryPriceCache();
    vi.clearAllTimers();
    mockHttpsGet = https.get as Mock;
    mockHttpsGet.mockReset();
    originalFetch = global.fetch;
    global.fetch = vi.fn();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    global.fetch = originalFetch;
  });

  it('combines spot prices and grid tariffs correctly for total cost', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    waterHeater.setCapabilityValue('target_temperature', 55);
    waterHeater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    // Store mock price data directly (simulating already fetched data)
    const now = new Date();
    now.setMinutes(0, 0, 0);
    const spotPrices = generateMockPricesForAppDay(now).map((p) => ({
      startsAt: p.time_start,
      spotPriceExVat: p.NOK_per_kWh * 100,
      currency: 'NOK',
    }));
    const gridTariffData = generateMockGridTariffFor24Hours();

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', gridTariffData);

    // Mock https for the refresh that happens on init
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, generateMockPricesForAppDay(now));
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();

    const combinedPrices = app.priceCoordinator.getCombinedHourlyPrices();

    expect(Array.isArray(combinedPrices)).toBe(true);
    expect(combinedPrices.length).toBeGreaterThan(0);

    // Each combined price should include all components
    const firstPrice = combinedPrices[0];
    expect(firstPrice).toHaveProperty('startsAt');
    expect(firstPrice).toHaveProperty('spotPriceExVat');
    expect(firstPrice).toHaveProperty('gridTariffExVat');
    expect(firstPrice).toHaveProperty('providerSurchargeExVat');
    expect(firstPrice).toHaveProperty('consumptionTaxExVat');
    expect(firstPrice).toHaveProperty('vatMultiplier');
    expect(firstPrice).toHaveProperty('vatAmount');
    expect(firstPrice).toHaveProperty('electricitySupport');
    expect(firstPrice).toHaveProperty('totalExVat');
    expect(firstPrice).toHaveProperty('totalPrice');
    expect(firstPrice.totalExVat).toBeCloseTo(
      (firstPrice.spotPriceExVat ?? NaN)
        + (firstPrice.gridTariffExVat ?? NaN)
        + (firstPrice.providerSurchargeExVat ?? NaN)
        + (firstPrice.consumptionTaxExVat ?? NaN),
      5,
    );
    expect(firstPrice.totalPrice).toBeCloseTo(
      (firstPrice.totalExVat ?? NaN) * (firstPrice.vatMultiplier ?? NaN) - (firstPrice.electricitySupport ?? NaN),
      5,
    );
  });

  it('treats provider surcharge as VAT-inclusive in settings', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const now = new Date();
    now.setMinutes(0, 0, 0);
    const spotPrices = [{
      startsAt: now.toISOString(),
      spotPriceExVat: 100,
      currency: 'NOK',
    }];

    mockHomeyInstance.settings.set('price_area', 'NO1');
    mockHomeyInstance.settings.set('electricity_prices_area', 'NO1');
    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);
    mockHomeyInstance.settings.set('provider_surcharge', 12.5);

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();

    const [firstPrice] = app.priceCoordinator.getCombinedHourlyPrices();
    expect(firstPrice.providerSurchargeExVat).toBeCloseTo(10, 5);
  });

  it('applies electricity support when spot price exceeds the threshold', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const now = new Date();
    now.setMinutes(0, 0, 0);
    const supportThresholdExVat = getRegionalPricingRules('NO1', '03', now.getTime()).supportThresholdExVat;
    const spotPriceExVat = supportThresholdExVat + 20;
    const spotPrices = [{
      startsAt: now.toISOString(),
      spotPriceExVat,
      currency: 'NOK',
    }];

    mockHomeyInstance.settings.set('price_area', 'NO1');
    mockHomeyInstance.settings.set('electricity_prices_area', 'NO1');
    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();

    const [firstPrice] = app.priceCoordinator.getCombinedHourlyPrices();
    const expectedSupportExVat = (spotPriceExVat - supportThresholdExVat) * ELECTRICITY_SUPPORT_COVERAGE;
    expect(firstPrice.electricitySupportExVat).toBeCloseTo(expectedSupportExVat, 5);
    expect(firstPrice.electricitySupport).toBeCloseTo(expectedSupportExVat * (firstPrice.vatMultiplier ?? NaN), 5);
    expect(firstPrice.totalPrice).toBeCloseTo(
      (firstPrice.totalExVat ?? NaN) * (firstPrice.vatMultiplier ?? NaN) - (firstPrice.electricitySupport ?? NaN),
      5,
    );
  });

  it('matches the price breakdown example for a high-price hour in NO1', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const vatMultiplier = 1.25;
    const spotPriceIncVat = 200;
    const gridTariffIncVat = 35;
    const spotPriceExVat = spotPriceIncVat / vatMultiplier;
    const gridTariffExVat = gridTariffIncVat / vatMultiplier;

    const now = new Date('2026-06-15T10:00:00.000Z');
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);

    mockHomeyInstance.settings.set('price_area', 'NO1');
    mockHomeyInstance.settings.set('nettleie_fylke', '03');
    // A stored tariff belongs to a grid company: without one PELS leaves it out.
    mockHomeyInstance.settings.set('nettleie_orgnr', '980489698');
    mockHomeyInstance.settings.set('electricity_prices_area', 'NO1');
    mockHomeyInstance.settings.set('provider_surcharge', 0);
    mockHomeyInstance.settings.set('electricity_prices', [
      { startsAt: now.toISOString(), spotPriceExVat, currency: 'NOK' },
      { startsAt: tomorrow.toISOString(), spotPriceExVat, currency: 'NOK' },
    ]);
    mockHomeyInstance.settings.set('nettleie_data', [{
      dateKey: now.toISOString().split('T')[0],
      time: getHourInOslo(now),
      energyFeeExVat: gridTariffExVat,
    }]);

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, mockHvakosterStrommenResponse);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    await withMockedNow(now, async () => {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      const [firstPrice] = app.priceCoordinator.getCombinedHourlyPrices();
      expect(firstPrice.spotPriceExVat).toBeCloseTo(160, 5);
      expect(firstPrice.gridTariffExVat).toBeCloseTo(28, 5);
      expect((firstPrice.consumptionTaxExVat ?? NaN) * (firstPrice.vatMultiplier ?? NaN)).toBeCloseTo(8.91, 2);
      expect(firstPrice.electricitySupport).toBeCloseTo(93.38, 2);
      expect(firstPrice.totalPrice).toBeCloseTo(150.54, 2);
    });
  });

  it('persists budgetPrice end-to-end: producer → settings payload → reader → daily-budget shaping', async () => {
    // Pins the full chain against a future field-whitelisting re-map: the
    // producer's budgetPrice must survive the persisted `combined_prices`
    // payload and come back through the typed reader, and the daily-budget
    // shaping must actually shift off that read-back value.
    const now = new Date('2026-06-15T10:00:00.000Z');
    const hourStartMs = now.getTime();
    const surplusIndex = 2;
    const hourStarts = [0, 1, 2, 3, 4, 5].map((h) => hourStartMs + h * HOUR_MS);
    const surplusHourMs = hourStarts[surplusIndex];
    const surplusHourIso = new Date(surplusHourMs).toISOString();
    priceCache.write('spot_prices', hourStarts.map((startMs) => ({
      startsAt: new Date(startMs).toISOString(),
      spotPriceExVat: 50,
      currency: 'NOK',
    })));
    // Pure fixed feed-in tariff of 1 øre ⇒ every hour's exportPrice is 1.
    mockHomeyInstance.settings.set('export_price_enabled', true);
    mockHomeyInstance.settings.set('export_spot_factor', 0);
    mockHomeyInstance.settings.set('export_fixed', 1);

    await withMockedNow(now, async () => {
      const coordinator = createPriceCoordinatorForTest();
      coordinator.setBudgetPriceInputs({
        getPowerLimitSettings: () => capacityOnlyPowerLimits(5),
        getSurplusKwh: (startsAtMs) => (startsAtMs === surplusHourMs ? 5 : undefined),
      });
      coordinator.updateCombinedPrices();

      // Read back through the persisted-store reader path (the adapter every
      // combined-prices consumer uses), not the in-memory producer.
      const reader = createCombinedPricesReader(createPriceDataStore(mockHomeyInstance.settings, priceCache), () => {});
      const data = readCombinedPriceData(reader, new Date(), APP_TIME_ZONE);
      const persisted = data?.prices?.find((entry) => entry.startsAt === surplusHourIso);
      expect(persisted?.budgetPrice).toBe(1);
      expect(persisted?.exportPrice).toBe(1);
      expect(persisted?.total).toBeGreaterThan(1); // money price untouched

      // Daily-budget shaping consumes the read-back planning price.
      const shaped = buildPriceFactors(hourStarts, 0, data, true, true);
      expect(shaped.planningPrices?.[surplusIndex]).toBe(1);
      expect(shaped.prices?.[surplusIndex]).toBe(persisted?.total ?? Number.NaN);
      expect(shaped.priceFactors?.[surplusIndex] ?? 0).toBeGreaterThan(1);
    });
  });

  it('keeps the price level on the import price while a solar surplus lowers the planning price', async () => {
    // Flat spot prices: every hour's import price is equal, so nothing is cheap.
    // The current hour gets a full surplus, so its planning price drops to the
    // 1 øre export price. Solar never changes a level: the current level stays
    // normal and no change is reported ahead, while the planning price is still
    // produced for the schedulers.
    const now = new Date('2026-06-15T10:00:00.000Z');
    const hourStartMs = now.getTime();
    const hourStarts = [0, 1, 2, 3, 4, 5].map((h) => hourStartMs + h * HOUR_MS);
    priceCache.write('spot_prices', hourStarts.map((startMs) => ({
      startsAt: new Date(startMs).toISOString(),
      spotPriceExVat: 50,
      currency: 'NOK',
    })));
    mockHomeyInstance.settings.set('export_price_enabled', true);
    mockHomeyInstance.settings.set('export_spot_factor', 0);
    mockHomeyInstance.settings.set('export_fixed', 1);

    await withMockedNow(new Date(hourStartMs + 30 * 60 * 1000), async () => {
      const coordinator = createPriceCoordinatorForTest();
      coordinator.setBudgetPriceInputs({
        getPowerLimitSettings: () => capacityOnlyPowerLimits(5),
        getSurplusKwh: (startsAtMs) => (startsAtMs === hourStarts[0] || startsAtMs === hourStarts[2] ? 5 : undefined),
      });
      const [current] = coordinator.getCombinedHourlyPrices();
      expect(current.budgetPrice).toBe(1);
      expect(coordinator.getCurrentHourPriceLevel()).toBe(PriceLevel.NORMAL);
      expect(coordinator.getPriceLevelChangesWithin({ nowMs: Date.now(), horizonMs: 5 * HOUR_MS }))
        .toEqual({ state: 'resolved', levels: [] });
    });
  });

  it('serves the price widget a timeline whose current period carries the current level', async () => {
    const now = new Date('2026-06-15T10:00:00.000Z');
    const hourStartMs = now.getTime();
    const spot = [20, 100, 100, 100, 100, 200];
    priceCache.write('spot_prices', spot.map((spotPriceExVat, h) => ({
      startsAt: new Date(hourStartMs + h * HOUR_MS).toISOString(),
      spotPriceExVat,
      currency: 'NOK',
    })));
    mockHomeyInstance.settings.set('export_price_enabled', true);
    mockHomeyInstance.settings.set('export_spot_factor', 0);
    mockHomeyInstance.settings.set('export_fixed', 1);

    await withMockedNow(new Date(hourStartMs + 30 * 60 * 1000), async () => {
      const coordinator = createPriceCoordinatorForTest();
      const timeline = coordinator.getPriceTimeline();
      if (timeline.state !== 'ready') throw new Error('expected a ready timeline');
      const current = timeline.periods.find((period) => Date.parse(period.startsAt) === hourStartMs);
      expect(current?.level).toBe(coordinator.getCurrentHourPriceLevel());
      expect(current?.exportPrice).toBe(1);
      expect(timeline.hasExportPrice).toBe(true);
      expect(timeline.priceUnit).toBe('øre/kWh');
      for (const period of timeline.periods) {
        if (period.importPrice <= timeline.lines.cheapAtOrBelow) expect(period.level).toBe('cheap');
        else if (period.importPrice >= timeline.lines.expensiveFrom) expect(period.level).toBe('expensive');
        else expect(period.level).toBe('normal');
      }
    });
  });

  it('applies cheapDelta temperature during cheap hours', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    waterHeater.setCapabilityValue('target_temperature', 55);
    waterHeater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    // Set current hour to a cheap hour (hour 3)
    const now = new Date();
    now.setHours(3, 30, 0, 0);

    const spotPrices = generateMockPricesForAppDay(new Date(now.getFullYear(), now.getMonth(), now.getDate())).map((p) => ({
      startsAt: p.time_start,
      spotPriceExVat: p.NOK_per_kWh * 100,
      currency: 'NOK',
    }));
    const gridTariffData = generateMockGridTariffFor24Hours();

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', gridTariffData);

    // Configure price optimization for the water heater with delta-based settings
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'water-heater-1': {
        enabled: true,
        cheapDelta: 10, // +10°C during cheap hours
        expensiveDelta: -5, // -5°C during expensive hours
      },
    });

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, generateMockPricesForAppDay(new Date(now.getFullYear(), now.getMonth(), now.getDate())));
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();

    // The app should have loaded the price optimization settings
    expect(app['priceOptimizationSettings']).toBeDefined();
    expect(app['priceOptimizationSettings']['water-heater-1']).toBeDefined();
    expect(app['priceOptimizationSettings']['water-heater-1'].enabled).toBe(true);
    expect(app['priceOptimizationSettings']['water-heater-1'].cheapDelta).toBe(10);
    expect(app['priceOptimizationSettings']['water-heater-1'].expensiveDelta).toBe(-5);
  });

  it('applies expensiveDelta temperature during expensive hours', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    waterHeater.setCapabilityValue('target_temperature', 75);
    waterHeater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    // Set current hour to an expensive hour (hour 8)
    const now = new Date();
    now.setHours(8, 30, 0, 0);

    const spotPrices = generateMockPricesForAppDay(new Date(now.getFullYear(), now.getMonth(), now.getDate())).map((p) => ({
      startsAt: p.time_start,
      spotPriceExVat: p.NOK_per_kWh * 100,
      currency: 'NOK',
    }));
    const gridTariffData = generateMockGridTariffFor24Hours();

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', gridTariffData);

    // Configure price optimization with delta-based settings
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'water-heater-1': {
        enabled: true,
        cheapDelta: 10,
        expensiveDelta: -5,
      },
    });

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, generateMockPricesForAppDay(new Date(now.getFullYear(), now.getMonth(), now.getDate())));
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();

    // Check that the price optimization settings are loaded
    expect(app['priceOptimizationSettings']['water-heater-1'].expensiveDelta).toBe(-5);
  });

  it('does not apply optimization for disabled devices', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    waterHeater.setCapabilityValue('target_temperature', 55);
    waterHeater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const now = new Date();
    const spotPrices = generateMockPricesForAppDay(now).map((p) => ({
      startsAt: p.time_start,
      spotPriceExVat: p.NOK_per_kWh * 100,
      currency: 'NOK',
    }));

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', generateMockGridTariffFor24Hours());

    // Configure price optimization but DISABLED
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'water-heater-1': {
        enabled: false, // Disabled
        cheapDelta: 10,
        expensiveDelta: -5,
      },
    });

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, generateMockPricesForAppDay(now));
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();

    // Device temp should remain unchanged since optimization is disabled
    expect(app['priceOptimizationSettings']['water-heater-1'].enabled).toBe(false);
  });

  it('loads price optimization settings from Homey settings', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const settings = {
      'water-heater-1': {
        enabled: true,
        cheapDelta: 15,
        expensiveDelta: -10,
      },
      'water-heater-2': {
        enabled: false,
        cheapDelta: 5,
        expensiveDelta: -3,
      },
    };
    mockHomeyInstance.settings.set('price_optimization_settings', settings);

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();

    expect(app['priceOptimizationSettings']).toEqual({
      'water-heater-1': {
        ...settings['water-heater-1'],
        priceConfigured: true,
        surplusWilling: false,
        gridWhenPanelsStop: false,
        surplusDelta: DEFAULT_SURPLUS_LIFT_C,
      },
      'water-heater-2': {
        ...settings['water-heater-2'],
        priceConfigured: true,
        surplusWilling: false,
        gridWhenPanelsStop: false,
        surplusDelta: DEFAULT_SURPLUS_LIFT_C,
      },
    });
  });

  it('updates settings when price_optimization_settings changes', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();

    // Initially no settings
    expect(Object.keys(app['priceOptimizationSettings']).length).toBe(0);

    // Set new settings with delta-based schema
    const newSettings = {
      'water-heater-1': {
        enabled: true,
        cheapDelta: 10,
        expensiveDelta: -5,
      },
    };
    mockHomeyInstance.settings.set('price_optimization_settings', newSettings);
    await flushPromises();

    // The SDK boundary resolves legacy omissions before runtime consumers see it.
    expect(app['priceOptimizationSettings']).toEqual({
      'water-heater-1': {
        ...newSettings['water-heater-1'],
        priceConfigured: true,
        surplusWilling: false,
        gridWhenPanelsStop: false,
        surplusDelta: DEFAULT_SURPLUS_LIFT_C,
      },
    });
  });

  it('skips price optimization when globally disabled', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    waterHeater.setCapabilityValue('target_temperature', 55);
    waterHeater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    // Create price data that makes the current hour clearly cheap
    const spotPrices = buildSpotPricesForFixedNonDstAppDay((hour) => (hour === 3 ? 20 : 50));

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);
    mockHomeyInstance.settings.set('controllable_devices', { 'water-heater-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'water-heater-1': true });
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'water-heater-1': 55 } });
    mockHomeyInstance.settings.set('operating_mode', 'Home');
    mockHomeyInstance.settings.set('capacity_dry_run', false); // Not dry run

    // Configure price optimization for the device
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'water-heater-1': {
        enabled: true,
        cheapDelta: 10,
        expensiveDelta: -5,
      },
    });

    // GLOBALLY DISABLE price optimization
    mockHomeyInstance.settings.set('price_optimization_enabled', false);

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();
    await app.onInit();
    await flushPromises();

    // Even though price optimization is configured for the device and it's a cheap hour,
    // the temperature should remain at 55 because price optimization is globally disabled
    expect(await waterHeater.getCapabilityValue('target_temperature')).toBe(55);
  });

  it('respects price_optimization_enabled setting change at runtime', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    waterHeater.setCapabilityValue('target_temperature', 55);
    waterHeater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    // Start with global price optimization DISABLED
    mockHomeyInstance.settings.set('price_optimization_enabled', false);

    const app = createApp();
    await app.onInit();
    await flushPromises();

    // Verify it's disabled
    expect(app.priceCoordinator.getPriceOptimizationEnabled()).toBe(false);

    // Enable it at runtime
    mockHomeyInstance.settings.set('price_optimization_enabled', true);
    await flushPromises();

    // Verify it's now enabled
    expect(app.priceCoordinator.getPriceOptimizationEnabled()).toBe(true);
  });

  it('stores flow price data from single-quote JSON and builds combined prices', async () => {
    mockHomeyInstance.settings.set('price_scheme', 'flow');

    const app = createApp();
    await app.onInit();
    await flushPromises();

    const result = app.priceCoordinator.storeFlowPriceData('today', "{'0':0.2747,'1':0.2678,'2':0.261}");
    expect(result.storedCount).toBe(3);

    const combined = getStoredPriceCacheForTests('combined_prices') as CombinedPricesV2 | null;
    expect(combined?.priceScheme).toBe('flow');
    expect(combined?.priceUnit).toBe('price units');
    const totals = flattenAllHours(combined).map((entry) => entry.total);
    expect(totals).toContain(0.2747);
    expect(totals).toContain(0.2678);
    expect(totals).toContain(0.261);
  });

  it('plan shows cheapDelta applied during cheap hours', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    waterHeater.setCapabilityValue('target_temperature', 55);
    waterHeater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const now = buildFixedNonDstAppDate(3, 30);
    const spotPrices = buildSpotPricesForFixedNonDstAppDay((hour) => (hour === 3 ? 20 : 50));

    // No grid tariff to keep prices simple
    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);
    mockHomeyInstance.settings.set('controllable_devices', { 'water-heater-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'water-heater-1': true });

    // Set mode target for the device
    mockHomeyInstance.settings.set('mode_device_targets', {
      Home: { 'water-heater-1': 55 },
    });
    mockHomeyInstance.settings.set('operating_mode', 'Home');

    // Configure price optimization with delta-based settings
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'water-heater-1': {
        enabled: true,
        cheapDelta: 10, // +10°C during cheap hours
        expensiveDelta: -5, // -5°C during expensive hours
      },
    });

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    // Set up mock driver for the device so DeviceTransport can find it
    const waterHeater2 = new MockDevice(
      'water-heater-1', 'Water Heater', ['target_temperature', 'onoff', 'measure_power'],
    );
    waterHeater2.setCapabilityValue('target_temperature', 55);
    waterHeater2.setCapabilityValue('onoff', true);
    waterHeater2.setCapabilityValue('measure_power', 1_000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater2]),
    });

    await withMockedNow(now, async () => {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      // Get the plan from settings
      const plan = getLatestPlanSnapshotForTests();
      expect(plan).toBeDefined();
      expect(plan.devices).toBeDefined();

      const waterHeaterPlan = plan.devices.find((d: { id: string }) => d.id === 'water-heater-1');
      expect(waterHeaterPlan).toBeDefined();

      // During cheap hour, plannedTarget should be base (55) + cheapDelta (10) = 65
      expect(waterHeaterPlan.plannedTarget).toBe(65);
    });
  });

  it('plan shows expensiveDelta applied during expensive hours', async () => {
    const waterHeater = new MockDevice(
      'water-heater-1', 'Water Heater', ['target_temperature', 'onoff', 'measure_power'],
    );
    waterHeater.setCapabilityValue('target_temperature', 55);
    waterHeater.setCapabilityValue('onoff', true);
    waterHeater.setCapabilityValue('measure_power', 1_000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    // Create price data that makes the current hour clearly expensive
    const now = buildFixedNonDstAppDate(8, 30);

    // Create simple controlled prices - hour 8 will be 80 øre, others 50 øre
    const spotPrices = buildSpotPricesForFixedNonDstAppDay((hour) => (hour === 8 ? 80 : 50));

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);
    mockHomeyInstance.settings.set('controllable_devices', { 'water-heater-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'water-heater-1': true });

    // Set mode target for the device
    mockHomeyInstance.settings.set('mode_device_targets', {
      Home: { 'water-heater-1': 55 },
    });
    mockHomeyInstance.settings.set('operating_mode', 'Home');

    // Configure price optimization with delta-based settings
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'water-heater-1': {
        enabled: true,
        cheapDelta: 10,
        expensiveDelta: -5, // -5°C during expensive hours
      },
    });

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();

    // Mock Date to return hour 8
    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;

    try {
      await app.onInit();
      await flushPromises();

      // Get the plan from settings
      const plan = getLatestPlanSnapshotForTests();
      expect(plan).toBeDefined();
      expect(plan.devices).toBeDefined();

      const waterHeaterPlan = plan.devices.find((d: { id: string }) => d.id === 'water-heater-1');
      expect(waterHeaterPlan).toBeDefined();

      // During expensive hour, plannedTarget should be base (55) + expensiveDelta (-5) = 50
      expect(waterHeaterPlan.plannedTarget).toBe(50);
    } finally {
      global.Date = originalDate;
    }
  });

  it('plan shows base temperature during normal hours (no delta)', async () => {
    const waterHeater = new MockDevice(
      'water-heater-1', 'Water Heater', ['target_temperature', 'onoff', 'measure_power'],
    );
    waterHeater.setCapabilityValue('target_temperature', 55);
    waterHeater.setCapabilityValue('onoff', true);
    waterHeater.setCapabilityValue('measure_power', 1_000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    // All prices the same = normal hour
    const now = buildFixedNonDstAppDate(12, 30);

    const spotPrices = buildSpotPricesForFixedNonDstAppDay(() => 50);

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);
    mockHomeyInstance.settings.set('controllable_devices', { 'water-heater-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'water-heater-1': true });

    // Set mode target for the device
    mockHomeyInstance.settings.set('mode_device_targets', {
      Home: { 'water-heater-1': 55 },
    });
    mockHomeyInstance.settings.set('operating_mode', 'Home');

    // Configure price optimization with delta-based settings
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'water-heater-1': {
        enabled: true,
        cheapDelta: 10,
        expensiveDelta: -5,
      },
    });

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();

    // Mock Date to return hour 12
    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;

    try {
      await app.onInit();
      await flushPromises();

      // Get the plan from settings
      const plan = getLatestPlanSnapshotForTests();
      expect(plan).toBeDefined();
      expect(plan.devices).toBeDefined();

      const waterHeaterPlan = plan.devices.find((d: { id: string }) => d.id === 'water-heater-1');
      expect(waterHeaterPlan).toBeDefined();

      // During normal hour, plannedTarget should be base temperature (55), no delta applied
      expect(waterHeaterPlan.plannedTarget).toBe(55);
    } finally {
      global.Date = originalDate;
    }
  });

  it('plan does not apply delta when price optimization is disabled', async () => {
    const waterHeater = new MockDevice(
      'water-heater-1', 'Water Heater', ['target_temperature', 'onoff', 'measure_power'],
    );
    waterHeater.setCapabilityValue('target_temperature', 55);
    waterHeater.setCapabilityValue('onoff', true);
    waterHeater.setCapabilityValue('measure_power', 1_000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    // Hour 3 is cheap, but optimization is disabled
    const now = buildFixedNonDstAppDate(3, 30);

    const spotPrices = buildSpotPricesForFixedNonDstAppDay((hour) => (hour === 3 ? 20 : 50));

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);
    mockHomeyInstance.settings.set('controllable_devices', { 'water-heater-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'water-heater-1': true });

    // Set mode target for the device
    mockHomeyInstance.settings.set('mode_device_targets', {
      Home: { 'water-heater-1': 55 },
    });
    mockHomeyInstance.settings.set('operating_mode', 'Home');

    // Configure price optimization but DISABLED
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'water-heater-1': {
        enabled: false, // Disabled!
        cheapDelta: 10,
        expensiveDelta: -5,
      },
    });

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    const app = createApp();

    // Mock Date to return hour 3
    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;

    try {
      await app.onInit();
      await flushPromises();

      // Get the plan from settings
      const plan = getLatestPlanSnapshotForTests();
      expect(plan).toBeDefined();
      expect(plan.devices).toBeDefined();

      const waterHeaterPlan = plan.devices.find((d: { id: string }) => d.id === 'water-heater-1');
      expect(waterHeaterPlan).toBeDefined();

      // Even during cheap hour, disabled optimization means base temp (55)
      expect(waterHeaterPlan.plannedTarget).toBe(55);
    } finally {
      global.Date = originalDate;
    }
  });

  it('applies the expensive-hour delta at the first reading after startup', async () => {
    const waterHeater = new MockDevice(
      'water-heater-1', 'Connected 300', ['target_temperature', 'onoff', 'measure_power'],
    );
    waterHeater.setCapabilityValue('target_temperature', 65);
    waterHeater.setCapabilityValue('onoff', true);
    waterHeater.setCapabilityValue('measure_power', 1_000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    // Set current time to hour 8 (will be expensive)
    const now = buildFixedNonDstAppDate(8, 40);

    // Create spot prices where hour 8 is expensive (80 øre ex VAT, avg ~51)
    const spotPrices = buildSpotPricesForFixedNonDstAppDay((hour) => (hour === 8 ? 80 : 50));

    // Mock https to return spot prices when fetched
    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      // Return spot prices for hvakosterstrommen API
      if (url.includes('hvakosterstrommen')) {
        const hvakosterResponse = spotPrices.map((p) => ({
          NOK_per_kWh: p.spotPriceExVat / 100,
          time_start: p.startsAt,
          time_end: new Date(new Date(p.startsAt).getTime() + 3600000).toISOString(),
        }));
        const response = createMockHttpsResponse(200, hvakosterResponse);
        callback(response);
      } else {
        const response = createMockHttpsResponse(200, []);
        callback(response);
      }
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    // Set up settings - price optimization enabled with -5 delta for expensive hours
    mockHomeyInstance.settings.set('controllable_devices', { 'water-heater-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'water-heater-1': true });
    mockHomeyInstance.settings.set('mode_device_targets', {
      'Home Office': { 'water-heater-1': 65 },
    });
    mockHomeyInstance.settings.set('operating_mode', 'Home Office');
    mockHomeyInstance.settings.set('capacity_dry_run', false); // Disable dry run to allow actuation
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'water-heater-1': {
        enabled: true,
        cheapDelta: 10,
        expensiveDelta: -5,
      },
    });
    mockHomeyInstance.settings.set('price_area', 'NO3');

    const MockDate = mockDateAt(now);
    const originalDate = global.Date;
    global.Date = MockDate;

    try {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      // Verify that it's detected as expensive hour
      expect((app.priceCoordinator.getCurrentHourPriceLevel() === PriceLevel.EXPENSIVE)).toBe(true);

      // The price-shifted setpoint arrives with the first reading once prices are
      // loaded: a price change does not rebuild the plan on its own.
      await app['powerSamplePipeline'].recordPowerSample(1_000);
      await flushPromises();

      // 65 base - 5 expensive delta
      const currentTarget = await waterHeater.getCapabilityValue('target_temperature');
      expect(currentTarget).toBe(60); // 65 - 5 = 60
    } finally {
      global.Date = originalDate;
    }
  });

  it('reads the hour as cheap when its price is 25% below average', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const now = buildFixedNonDstAppDate(3, 30);
    const spotPrices = buildSpotPricesForFixedNonDstAppDay((hour) => (hour === 3 ? 20 : 50));

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    await withMockedNow(now, async () => {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      const isCheap = (app.priceCoordinator.getCurrentHourPriceLevel() === PriceLevel.CHEAP);
      expect(isCheap).toBe(true);
    });
  });

  it('reads the hour as expensive when its price is 25% above average', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const now = buildFixedNonDstAppDate(8, 30);

    // Average = ~51.25, threshold = 66.6
    // Hour 8 at 80 is above threshold
    const spotPrices = buildSpotPricesForFixedNonDstAppDay((hour) => (hour === 8 ? 80 : 50));

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    await withMockedNow(now, async () => {
      const app = createApp();
      await app.onInit();
      await flushPromises();

      const isExpensive = (app.priceCoordinator.getCurrentHourPriceLevel() === PriceLevel.EXPENSIVE);
      expect(isExpensive).toBe(true);
    });
  });

  it('respects configurable threshold percent', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const now = buildFixedNonDstAppDate(3, 30);
    const spotPrices = buildSpotPricesForFixedNonDstAppDay((hour) => (hour === 3 ? 40 : 50));

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    await withMockedNow(now, async () => {
      const app = createApp();

      // With default 25% threshold, 20% deviation is NOT cheap
      await app.onInit();
      await flushPromises();
      expect((app.priceCoordinator.getCurrentHourPriceLevel() === PriceLevel.CHEAP)).toBe(false);

      // Set threshold to 15% - now 20% deviation IS cheap
      mockHomeyInstance.settings.set('price_threshold_percent', 15);
      expect((app.priceCoordinator.getCurrentHourPriceLevel() === PriceLevel.CHEAP)).toBe(true);
    });
  });

  it('respects minimum price difference setting', async () => {
    const waterHeater = new MockDevice('water-heater-1', 'Water Heater', ['target_temperature', 'onoff']);
    setMockDrivers({
      driverA: new MockDriver('driverA', [waterHeater]),
    });

    const now = buildFixedNonDstAppDate(3, 30);
    const spotPrices = buildSpotPricesForFixedNonDstAppDay((hour) => (hour === 3 ? 34 : 50));

    mockHomeyInstance.settings.set('electricity_prices', spotPrices);
    mockHomeyInstance.settings.set('nettleie_data', []);
    mockHomeyInstance.settings.set('price_threshold_percent', 25);

    mockHttpsGet.mockImplementation((url: string, options: unknown, callback: Function) => {
      const response = createMockHttpsResponse(200, []);
      callback(response);
      return { on: vi.fn(), setTimeout: vi.fn(), destroy: vi.fn() };
    });

    await withMockedNow(now, async () => {
      const app = createApp();

      // With no min diff, the current bucket is cheap (~19 øre below average)
      mockHomeyInstance.settings.set('price_min_diff_ore', 0);
      await app.onInit();
      await flushPromises();
      expect((app.priceCoordinator.getCurrentHourPriceLevel() === PriceLevel.CHEAP)).toBe(true);

      // With 20 øre min diff, 15 øre difference is NOT enough to be cheap
      mockHomeyInstance.settings.set('price_min_diff_ore', 20);
      expect((app.priceCoordinator.getCurrentHourPriceLevel() === PriceLevel.CHEAP)).toBe(false);

      // With 10 øre min diff, 15 øre difference IS enough
      mockHomeyInstance.settings.set('price_min_diff_ore', 10);
      expect((app.priceCoordinator.getCurrentHourPriceLevel() === PriceLevel.CHEAP)).toBe(true);
    });
  });

  it.each(HOST_CLOCK_DST_SCENARIOS)(
    'isCurrentHourCheap uses the app timezone when the host clock is $label',
    async (scenario) => {
      const { now, spotPrices } = buildHostClockDstRegressionFixture({
        scenario,
        currentHourPriceExVat: 20,
        defaultPriceExVat: 50,
      });
      priceCache.write('spot_prices', spotPrices);
      mockHomeyInstance.settings.set('price_threshold_percent', 25);
      mockHomeyInstance.settings.set('price_min_diff_ore', 0);

      await withMockedNow(now, async () => {
        const coordinator = createPriceCoordinatorForTest();
        expect(coordinator.getCurrentHourPriceLevel()).toBe(PriceLevel.CHEAP);
      });
    },
  );

  it.each(HOST_CLOCK_DST_SCENARIOS)(
    'cheap-hour thresholds still apply when the host clock is $label',
    async (scenario) => {
      const { now, spotPrices } = buildHostClockDstRegressionFixture({
        scenario,
        currentHourPriceExVat: 40,
        defaultPriceExVat: 50,
      });
      priceCache.write('spot_prices', spotPrices);

      await withMockedNow(now, async () => {
        const coordinator = createPriceCoordinatorForTest();

        mockHomeyInstance.settings.set('price_threshold_percent', 25);
        mockHomeyInstance.settings.set('price_min_diff_ore', 0);
        expect(coordinator.getCurrentHourPriceLevel()).not.toBe(PriceLevel.CHEAP);

        mockHomeyInstance.settings.set('price_threshold_percent', 15);
        expect(coordinator.getCurrentHourPriceLevel()).toBe(PriceLevel.CHEAP);
      });
    },
  );

  it('emits structured failure events for direct grid tariff refreshes', async () => {
    const error = vi.fn();
    const structuredLog: Pick<import('../../lib/logging/logger').Logger, 'error'> = { error: vi.fn() };
    const coordinator = createPriceCoordinatorForTest({
      error,
      structuredLog: structuredLog as unknown as import('../../lib/logging/logger').Logger,
    });
    const refreshError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    coordinator['priceService'].refreshGridTariffData = vi.fn().mockRejectedValue(refreshError);

    await expect(coordinator.refreshGridTariffData(true)).rejects.toThrow('socket hang up');

    expect(structuredLog.error).toHaveBeenCalledWith(expect.objectContaining({
      event: 'price_fetch_failed',
      priceSource: 'grid_tariff',
      reasonCode: 'socket_hangup',
      err: refreshError,
    }));
  });

  it('normalizes non-Error spot refresh failures before rethrowing', async () => {
    const error = vi.fn();
    const structuredLog: Pick<import('../../lib/logging/logger').Logger, 'error'> = { error: vi.fn() };
    const coordinator = createPriceCoordinatorForTest({
      error,
      structuredLog: structuredLog as unknown as import('../../lib/logging/logger').Logger,
    });
    coordinator['priceService'].refreshSpotPrices = vi.fn().mockRejectedValue('timeout');

    await expect(coordinator.refreshSpotPrices(true)).rejects.toThrow('timeout');

    expect(structuredLog.error).toHaveBeenCalledWith(expect.objectContaining({
      event: 'price_fetch_failed',
      priceSource: 'spot',
      reasonCode: 'request_timeout',
      err: expect.any(Error),
    }));
  });
});
