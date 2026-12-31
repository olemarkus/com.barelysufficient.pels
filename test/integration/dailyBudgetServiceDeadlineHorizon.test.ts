import { collectBudgetOverlays } from '../../lib/objectives/deferredObjectives/taskBudgetOverlay';
import type Homey from 'homey';
import { partialDouble } from '../helpers/partialDouble';
import { testLogger } from '../utils/testLogger';

type AppHomey = Homey.App['homey'];
// Regression: when the daily-budget hot path runs many times before tomorrow's
// spot prices land, the cached snapshot must still expose tomorrow once prices
// arrive so the deferred-objective `policyHorizon` can reach a next-day deadline
// (the failure mode that produced "Deadline plan unavailable" in the UI).
import { DailyBudgetService } from '../../lib/dailyBudget/dailyBudgetService';
import {
  buildDeferredObjectivePolicyHorizon,
} from '../../lib/objectives/deferredObjectives/policyHorizon';
import { priceHorizonFromStore } from '../helpers/priceHorizonFromStore';
import { createCombinedPricesReader } from '../../lib/price/combinedPricesReader';
import { createPriceDataStore } from '../../lib/price/priceDataStore';
import { createInMemoryPriceCache } from '../helpers/priceCacheForTests';
import { createDailyBudgetSettingsStore } from '../../lib/dailyBudget/dailyBudgetSettingsStore';
import { createDailyBudgetStateStore } from '../../lib/dailyBudget/dailyBudgetStateStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import {
  COMBINED_PRICES,
  DAILY_BUDGET_ENABLED,
  DAILY_BUDGET_KWH,
  DAILY_BUDGET_PRICE_SHAPING_ENABLED,
} from '../../lib/utils/settingsKeys';
import { COMBINED_PRICES_VERSION, type CombinedPricesV2 } from '../../lib/price/priceTypes';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';
// Deliberately non-binding: a rate no plan in these cases can reach, so the
// reserved-headroom forecast never selects a lower rung than the case intends.
// (Omission was NOT equivalent — an absent forecast pins `resolveStepForBucket`
// to the FLOOR rung, so a high rate is what preserves these cases' behaviour.)
const TEST_PLANNING_CEILING_KW = 100;

const TZ = 'Europe/Oslo';
// 2026-05-10 21:00 local (Oslo CEST, UTC+2). Below the 06:00 next-day deadline
// we want policyHorizon to cover.
const NOW_MS = Date.UTC(2026, 4, 10, 19, 0, 0);
// 2026-05-11 06:00 local (Oslo CEST) → 04:00 UTC.
const DEADLINE_MS = Date.UTC(2026, 4, 11, 4, 0, 0);
const HOUR_MS = 60 * 60 * 1000;

const buildHours = (startMs: number, count: number) => (
  Array.from({ length: count }, (_, index) => ({
    startsAt: new Date(startMs + index * HOUR_MS).toISOString(),
    total: 1.5 + (index % 5) * 0.1,
    isCheap: false,
    isExpensive: false,
  }))
);

const buildCombinedPricesV2 = (
  days: Record<string, { startMs: number; count: number }>,
  lastFetched: string,
): CombinedPricesV2 => ({
  version: COMBINED_PRICES_VERSION,
  days: Object.fromEntries(
    Object.entries(days).map(([dateKey, { startMs, count }]) => [
      dateKey,
      { hours: buildHours(startMs, count) },
    ]),
  ),
  avgPrice: 1.6,
  lowThreshold: 1.2,
  highThreshold: 2.0,
  priceScheme: 'norway',
  priceUnit: 'kr/kWh',
  lastFetched,
});

// Today (Oslo) starts at 2026-05-09 22:00 UTC, tomorrow starts at 2026-05-10 22:00 UTC.
const TODAY_START_UTC_MS = Date.UTC(2026, 4, 9, 22, 0, 0);
const TOMORROW_START_UTC_MS = Date.UTC(2026, 4, 10, 22, 0, 0);

type SettingsStore = Record<string, unknown>;

const buildService = (initialSettings: SettingsStore): {
  service: DailyBudgetService;
  setCombinedPrices: (prices: SettingsStore[typeof COMBINED_PRICES]) => void;
} => {
  // The combined prices live in the price cache, not settings.
  const { [COMBINED_PRICES]: initialCombined, ...initialRest } = initialSettings;
  const settings: SettingsStore = { ...initialRest };
  const priceCache = createInMemoryPriceCache();
  if (initialCombined !== undefined) priceCache.write(COMBINED_PRICES, initialCombined);
  const get = vi.fn((key: string) => settings[key] ?? null);
  const set = vi.fn((key: string, value: unknown) => {
    settings[key] = value;
  });
  const homey = partialDouble<AppHomey>({
    settings: partialDouble<AppHomey['settings']>({
      get: get as AppHomey['settings']['get'],
      set: set as AppHomey['settings']['set'],
      on: vi.fn() as unknown as AppHomey['settings']['on'],
      off: vi.fn() as unknown as AppHomey['settings']['off'],
    }),
    clock: partialDouble<AppHomey['clock']>({ getTimezone: () => TZ }),
  });
  const service = new DailyBudgetService({
    structuredLog: testLogger,
    getTimeZone: () => TZ,
    getPowerTracker: () => ({ buckets: {} }),
    getPriceOptimizationEnabled: () => true,
    getCapacitySettings: () => capacityOnlyPowerLimits(10, 2),
    combinedPricesReader: createCombinedPricesReader(createPriceDataStore(priceCache), () => undefined),
    dailyBudgetSettingsStore: createDailyBudgetSettingsStore(homey.settings),
    dailyBudgetStateStore: createDailyBudgetStateStore(openUserdataDatabase(IN_MEMORY_DATABASE)),
  });
  service.loadSettings();
  return {
    service,
    setCombinedPrices: (value) => {
      priceCache.write(COMBINED_PRICES, value);
    },
  };
};

describe('DailyBudgetService → deferred objective policy horizon', () => {
  it('seeds tomorrow on the next hot-path update once prices arrive, and policyHorizon then covers a next-day deadline', () => {
    const settings: SettingsStore = {
      [DAILY_BUDGET_ENABLED]: true,
      [DAILY_BUDGET_KWH]: 60,
      [DAILY_BUDGET_PRICE_SHAPING_ENABLED]: true,
      // Start with only today's prices — reproduces the user-observed state
      // where Nordpool tomorrow has not been published / fetched yet.
      [COMBINED_PRICES]: buildCombinedPricesV2(
        { '2026-05-10': { startMs: TODAY_START_UTC_MS, count: 24 } },
        '2026-05-10T05:00:00Z',
      ),
    };
    const { service, setCombinedPrices } = buildService(settings);

    // Today's price layer can supply a partial horizon through local midnight.
    const todayOnlyPrices = buildCombinedPricesV2(
      { '2026-05-10': { startMs: TODAY_START_UTC_MS, count: 24 } },
      '2026-05-10T05:00:00Z',
    );

    // Many hot-path power samples flow before any settings UI has opened.
    for (let i = 0; i < 25; i += 1) {
      service.updateState({ nowMs: NOW_MS + i * 10_000 });
    }
    let snapshot = service.getSnapshot();
    expect(snapshot?.todayKey).toBe('2026-05-10');
    let horizon = buildDeferredObjectivePolicyHorizon({
      hasSolarProduction: false,
      powerLimits: capacityOnlyPowerLimits(TEST_PLANNING_CEILING_KW),
      nowMs: NOW_MS,
      deadlineAtMs: DEADLINE_MS,
      priceOptimizationEnabled: true,
      priceHorizon: priceHorizonFromStore(todayOnlyPrices, NOW_MS, DEADLINE_MS),
      budgetOverlays: collectBudgetOverlays(snapshot),
      exemptFromBudget: false,
      higherPriorityUnbookedPower: () => 0,
      higherPriorityReservations: [],
    });
    expect(horizon.reasonCode).toBeNull();
    expect(horizon.buckets.at(-1)?.endMs).toBe(TOMORROW_START_UTC_MS);

    // User reloads prices: tomorrow's day-ahead lands. lastFetched changes too,
    // matching how the price service rewrites the COMBINED_PRICES setting.
    const withTomorrowPrices = buildCombinedPricesV2(
      {
        '2026-05-10': { startMs: TODAY_START_UTC_MS, count: 24 },
        '2026-05-11': { startMs: TOMORROW_START_UTC_MS, count: 24 },
      },
      '2026-05-10T13:00:00Z',
    );
    setCombinedPrices(withTomorrowPrices);

    // The very next plan-rebuild tick (a regular hot-path update; no
    // includeAdjacentDays) must seed tomorrow into the cached snapshot.
    service.updateState({ nowMs: NOW_MS + 30 * 10_000 });
    snapshot = service.getSnapshot();
    expect(snapshot?.tomorrowKey).toBe('2026-05-11');
    expect(snapshot?.days['2026-05-11']).toBeDefined();

    // policyHorizon now covers the 06:00 next-day deadline.
    horizon = buildDeferredObjectivePolicyHorizon({
      hasSolarProduction: false,
      powerLimits: capacityOnlyPowerLimits(TEST_PLANNING_CEILING_KW),
      nowMs: NOW_MS,
      deadlineAtMs: DEADLINE_MS,
      priceOptimizationEnabled: true,
      priceHorizon: priceHorizonFromStore(withTomorrowPrices, NOW_MS, DEADLINE_MS),
      budgetOverlays: collectBudgetOverlays(snapshot),
      exemptFromBudget: false,
      higherPriorityUnbookedPower: () => 0,
      higherPriorityReservations: [],
    });
    expect(horizon.reasonCode).toBeNull();
    expect(horizon.horizonBucketCount).toBeGreaterThan(0);
    const lastBucket = horizon.buckets[horizon.buckets.length - 1];
    expect(lastBucket.endMs).toBeGreaterThanOrEqual(DEADLINE_MS);
  });

  it('does not run repeated tomorrow rebuilds while prices are unchanged', () => {
    const settings: SettingsStore = {
      [DAILY_BUDGET_ENABLED]: true,
      [DAILY_BUDGET_KWH]: 60,
      [DAILY_BUDGET_PRICE_SHAPING_ENABLED]: true,
      [COMBINED_PRICES]: buildCombinedPricesV2(
        { '2026-05-10': { startMs: TODAY_START_UTC_MS, count: 24 } },
        '2026-05-10T05:00:00Z',
      ),
    };
    const { service } = buildService(settings);

    service.updateState({ nowMs: NOW_MS });
    const buildPreviewSpy = vi.spyOn(service as unknown as Record<'buildTomorrowPreview', (...args: never[]) => unknown>, 'buildTomorrowPreview');
    for (let i = 0; i < 20; i += 1) {
      service.updateState({ nowMs: NOW_MS + (i + 1) * 10_000 });
    }
    expect(buildPreviewSpy).not.toHaveBeenCalled();
  });
});
