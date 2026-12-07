import { captureDebugTopic } from '../utils/loggerCapture';
import { DailyBudgetService } from '../../lib/dailyBudget/dailyBudgetService';
import type { CombinedPriceData } from '../../lib/dailyBudget/dailyBudgetMath';
import type { DailyBudgetPlanInputs } from '../../lib/dailyBudget/dailyBudgetManagerTypes';
import type { DailyBudgetPreview } from '../../lib/dailyBudget/dailyBudgetPreview';
import { NO_PRICE_DATA } from '../../lib/dailyBudget/dailyBudgetPrices';
import type { ConfidenceDebug, DailyBudgetDayPayload, DailyBudgetState, DailyBudgetStatePersistReason } from '../../lib/dailyBudget/dailyBudgetTypes';
import { getPerfSnapshot } from '../../lib/utils/perfCounters';
import { createDailyBudgetSettingsStore } from '../../setup/dailyBudgetSettingsAdapter';
import type Homey from 'homey';
import { partialDouble } from '../helpers/partialDouble';
import { capacityOnlyPowerLimits, powerLimits } from '../helpers/powerLimitSettings';
import type { PowerLimitSettings } from '../../packages/contracts/src/capacitySettings';
import type { Logger } from '../../lib/logging/logger';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { testLogger } from '../utils/testLogger';

type AppHomey = Homey.App['homey'];

const TZ = 'Europe/Oslo';

// Inert store for service tests that never read/write config (they exercise
// plan recompute / state persistence). Reads from a throwaway null homey →
// canonical defaults; never invoked by those tests.
const nullSettingsStore = createDailyBudgetSettingsStore(
  partialDouble<AppHomey>({
    settings: partialDouble<AppHomey['settings']>({ get: () => null, set: () => undefined }),
  }),
);
const NOW_MS = new Date('2025-03-15T12:00:00Z').getTime();

// An update's read of the prices, with price optimization off and no ceiling.
const planInputs = (combinedPrices: CombinedPriceData | null): DailyBudgetPlanInputs => ({
  combinedPrices,
  priceOptimizationEnabled: false,
  planningCeiling: null,
});

// A stubbed tomorrow builder's preview: the payload it hands back, planned on no prices.
const tomorrowPreviewOf = (snapshot: DailyBudgetDayPayload): DailyBudgetPreview => ({
  snapshot,
  priceData: NO_PRICE_DATA,
  bounds: { lockCurrentBucket: false, hasPreviousPlan: false, shouldLockCurrent: false, remainingStartIndex: 0 },
});

function buildConfidenceDebug(overrides: Partial<ConfidenceDebug> = {}): ConfidenceDebug {
  return {
    confidenceRegularity: 0.8,
    confidenceAdaptability: 0.4,
    confidenceAdaptabilityInfluence: 0.3,
    confidenceWeightedControlledShare: 0.25,
    confidenceValidActualDays: 12,
    confidenceValidPlannedDays: 4,
    confidenceBootstrapLow: 0.45,
    confidenceBootstrapHigh: 0.75,
    profileBlendConfidence: 0.6,
    ...overrides,
  };
}

function buildDayPayload(params: {
  dateKey: string;
  confidence: number;
  confidenceDebug?: ConfidenceDebug;
}): DailyBudgetDayPayload {
  const { dateKey, confidence, confidenceDebug } = params;
  return {
    dateKey,
    timeZone: TZ,
    nowUtc: new Date(NOW_MS).toISOString(),
    dayStartUtc: new Date('2025-03-15T00:00:00Z').toISOString(),
    currentBucketIndex: 0,
    budget: {
      enabled: true,
      dailyBudgetKWh: 10,
      priceShapingEnabled: true,
    },
    state: {
      usedNowKWh: 1,
      allowedNowKWh: 1.2,
      remainingKWh: 9,
      deviationKWh: -0.2,
      exceeded: false,
      frozen: false,
      confidence,
      priceShapingActive: true,
      confidenceDebug,
    },
    buckets: {
      startUtc: [new Date('2025-03-15T00:00:00Z').toISOString()],
      startLocalLabels: ['01'],
      plannedWeight: [1],
      plannedKWh: [10],
      plannedUncontrolledKWh: [4],
      plannedControlledKWh: [6],
      actualKWh: [1],
      actualControlledKWh: [0.6],
      actualUncontrolledKWh: [0.4],
      allowedCumKWh: [10],
      price: [0.5],
      priceFactor: [1],
    },
  };
}

type TestHomeySettings = { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
const testSettingsByService = new WeakMap<DailyBudgetService, TestHomeySettings>();
const stateWritesByService = new WeakMap<DailyBudgetService, ReturnType<typeof vi.fn>>();
const stateWritesFor = (service: DailyBudgetService): ReturnType<typeof vi.fn> => {
  const writes = stateWritesByService.get(service);
  if (!writes) throw new Error('service was not built by buildService');
  return writes;
};
const testSettingsFor = (service: DailyBudgetService): TestHomeySettings => {
  const settings = testSettingsByService.get(service);
  if (!settings) throw new Error('service was not built by buildService');
  return settings;
};

function buildService(): DailyBudgetService {
  const settings: TestHomeySettings = {
    get: vi.fn(() => null),
    set: vi.fn(),
  };
  const stateWrites = vi.fn();
  const homey = partialDouble<AppHomey>({
    settings: partialDouble<AppHomey['settings']>({ get: settings.get as AppHomey['settings']['get'], set: settings.set as AppHomey['settings']['set'] }),
    clock: partialDouble<AppHomey['clock']>({ getTimezone: () => TZ }),
  });
  const service = new DailyBudgetService({
    structuredLog: testLogger,
    getTimeZone: () => TZ,
    getPowerTracker: () => ({ buckets: {} }),
    getPriceOptimizationEnabled: () => false,
    getCapacitySettings: () => capacityOnlyPowerLimits(0), combinedPricesReader: { readStore: () => null },
    dailyBudgetSettingsStore: createDailyBudgetSettingsStore(homey),
    dailyBudgetStateStore: { read: () => null, write: stateWrites },
  });
  testSettingsByService.set(service, settings);
  stateWritesByService.set(service, stateWrites);
  return service;
}

const perfCount = (key: string): number => getPerfSnapshot().counts[key] ?? 0;

describe('DailyBudgetService', () => {
  it('applies the same overall confidence to adjacent day payloads', () => {
    const service = buildService();
    const todayDebug = buildConfidenceDebug();
    const today = buildDayPayload({
      dateKey: '2025-03-15',
      confidence: 0.72,
      confidenceDebug: todayDebug,
    });
    const tomorrow = buildDayPayload({
      dateKey: '2025-03-16',
      confidence: 0.15,
      confidenceDebug: buildConfidenceDebug({ profileBlendConfidence: 0.15 }),
    });
    const yesterday = buildDayPayload({
      dateKey: '2025-03-14',
      confidence: 0.2,
      confidenceDebug: buildConfidenceDebug({ profileBlendConfidence: 0.2 }),
    });

    service['buildTomorrowPreview'] = vi.fn(() => tomorrowPreviewOf(tomorrow));
    service['buildYesterdayHistory'] = vi.fn(() => yesterday);

    service['setDaySnapshot'](today, NOW_MS, planInputs(null), true);

    const snapshot = service.getSnapshot();
    expect(snapshot?.days['2025-03-15']?.state.confidence).toBe(0.72);
    expect(snapshot?.days['2025-03-16']?.state.confidence).toBe(0.72);
    expect(snapshot?.days['2025-03-16']?.state.confidenceDebug).toEqual(todayDebug);
    expect(snapshot?.days['2025-03-14']?.state.confidence).toBe(0.72);
    expect(snapshot?.days['2025-03-14']?.state.confidenceDebug).toEqual(todayDebug);
  });

  it('preserves cached tomorrow and yesterday across hot-path snapshot updates', () => {
    const service = buildService();
    const today = buildDayPayload({ dateKey: '2025-03-15', confidence: 0.72 });
    const tomorrow = buildDayPayload({ dateKey: '2025-03-16', confidence: 0.15 });
    const yesterday = buildDayPayload({ dateKey: '2025-03-14', confidence: 0.2 });

    service['buildTomorrowPreview'] = vi.fn(() => tomorrowPreviewOf(tomorrow));
    service['buildYesterdayHistory'] = vi.fn(() => yesterday);

    service['setDaySnapshot'](today, NOW_MS, planInputs(null), true);
    const cachedTomorrow = service.getSnapshot()?.days['2025-03-16'];
    const cachedYesterday = service.getSnapshot()?.days['2025-03-14'];
    expect(service.getSnapshot()?.tomorrowKey).toBe('2025-03-16');
    expect(service.getSnapshot()?.yesterdayKey).toBe('2025-03-14');

    service['buildTomorrowPreview'] = vi.fn(() => {
      throw new Error('buildTomorrowPreview should not run on hot-path updates');
    });
    service['buildYesterdayHistory'] = vi.fn(() => {
      throw new Error('buildYesterdayHistory should not run on hot-path updates');
    });

    const refreshedToday = buildDayPayload({ dateKey: '2025-03-15', confidence: 0.65 });
    service['setDaySnapshot'](refreshedToday, NOW_MS, planInputs(null));

    const snapshot = service.getSnapshot();
    expect(snapshot?.todayKey).toBe('2025-03-15');
    expect(snapshot?.days['2025-03-15']?.state.confidence).toBe(0.65);
    expect(snapshot?.tomorrowKey).toBe('2025-03-16');
    expect(snapshot?.days['2025-03-16']).toBe(cachedTomorrow);
    expect(snapshot?.yesterdayKey).toBe('2025-03-14');
    expect(snapshot?.days['2025-03-14']).toBe(cachedYesterday);
  });

  it('re-seeds adjacent days when the day rolls over on a hot-path update', () => {
    const service = buildService();
    const today = buildDayPayload({ dateKey: '2025-03-15', confidence: 0.72 });
    const tomorrow = buildDayPayload({ dateKey: '2025-03-16', confidence: 0.15 });
    const yesterday = buildDayPayload({ dateKey: '2025-03-14', confidence: 0.2 });

    service['buildTomorrowPreview'] = vi.fn(() => tomorrowPreviewOf(tomorrow));
    service['buildYesterdayHistory'] = vi.fn(() => yesterday);

    service['setDaySnapshot'](today, NOW_MS, planInputs(null), true);

    const newToday = buildDayPayload({ dateKey: '2025-03-17', confidence: 0.5 });
    const newTomorrow = buildDayPayload({ dateKey: '2025-03-18', confidence: 0.5 });
    const newYesterday = buildDayPayload({ dateKey: '2025-03-16', confidence: 0.5 });
    service['buildTomorrowPreview'] = vi.fn(() => tomorrowPreviewOf(newTomorrow));
    service['buildYesterdayHistory'] = vi.fn(() => newYesterday);
    service['setDaySnapshot'](newToday, NOW_MS, planInputs(null));

    const snapshot = service.getSnapshot();
    expect(snapshot?.todayKey).toBe('2025-03-17');
    expect(snapshot?.tomorrowKey).toBe('2025-03-18');
    expect(snapshot?.yesterdayKey).toBe('2025-03-16');
    expect(Object.keys(snapshot?.days ?? {}).sort()).toEqual([
      '2025-03-16',
      '2025-03-17',
      '2025-03-18',
    ]);
  });

  // A power-limit toggle forces a replan, but that replan may still read the old
  // settings; the owner must catch the accepted ceiling moving on any later
  // update, or tomorrow stays capped by a limit that is off.
  it('re-seeds tomorrow on a routine update once the accepted planning ceiling moves', () => {
    let powerLimitSettings = capacityOnlyPowerLimits(5, 0.2);
    const homey = partialDouble<AppHomey>({
      settings: partialDouble<AppHomey['settings']>({ get: vi.fn(() => null), set: vi.fn() }),
      clock: partialDouble<AppHomey['clock']>({ getTimezone: () => TZ }),
    });
    const service = new DailyBudgetService({
      structuredLog: testLogger,
      getTimeZone: () => TZ,
      getPowerTracker: () => ({ buckets: {} }),
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => powerLimitSettings,
      combinedPricesReader: { readStore: () => null },
      dailyBudgetSettingsStore: createDailyBudgetSettingsStore(homey),
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
    });
    const tomorrowBuilder = vi.fn(() => null);
    service['buildTomorrowPreview'] = tomorrowBuilder;
    service['buildYesterdayHistory'] = vi.fn(() => null);

    service.updateState({ nowMs: NOW_MS });
    service.updateState({ nowMs: NOW_MS + 1_000 });
    expect(tomorrowBuilder).toHaveBeenCalledTimes(1);

    powerLimitSettings = powerLimits({ enabled: false, limitKw: 5, marginKw: 0.2 }, 17);
    service.updateState({ nowMs: NOW_MS + 2_000 });
    expect(tomorrowBuilder).toHaveBeenCalledTimes(2);
  });

  it('seeds tomorrow on a hot-path update once tomorrow prices become available', () => {
    const service = buildService();
    const today = buildDayPayload({ dateKey: '2025-03-15', confidence: 0.72 });

    let combinedPrices: { prices: { startsAt: string; total: number, isCheap: false, isExpensive: false }[]; lastFetched: string } | null = {
      prices: [{ startsAt: '2025-03-15T00:00:00Z', total: 1, isCheap: false, isExpensive: false }],
      lastFetched: '2025-03-15T10:00:00Z',
    };

    // First hot-path update: tomorrow prices not yet available.
    const noTomorrowBuilder = vi.fn(() => null);
    service['buildTomorrowPreview'] = noTomorrowBuilder;
    service['buildYesterdayHistory'] = vi.fn(() => null);
    service['setDaySnapshot'](today, NOW_MS, planInputs(combinedPrices));
    expect(service.getSnapshot()?.tomorrowKey).toBe(null);
    expect(noTomorrowBuilder).toHaveBeenCalledTimes(1);

    // Subsequent hot-path updates with the same prices: no rebuild attempt.
    service['setDaySnapshot'](today, NOW_MS, planInputs(combinedPrices));
    service['setDaySnapshot'](today, NOW_MS, planInputs(combinedPrices));
    expect(noTomorrowBuilder).toHaveBeenCalledTimes(1);

    // Tomorrow prices arrive: a new entry appears.
    const tomorrow = buildDayPayload({ dateKey: '2025-03-16', confidence: 0.3 });
    combinedPrices = {
      prices: [
        { startsAt: '2025-03-15T00:00:00Z', total: 1, isCheap: false, isExpensive: false },
        { startsAt: '2025-03-16T00:00:00Z', total: 1, isCheap: false, isExpensive: false },
      ],
      lastFetched: '2025-03-15T13:00:00Z',
    };
    const tomorrowBuilder = vi.fn(() => tomorrowPreviewOf(tomorrow));
    service['buildTomorrowPreview'] = tomorrowBuilder;

    service['setDaySnapshot'](today, NOW_MS, planInputs(combinedPrices));
    expect(tomorrowBuilder).toHaveBeenCalledTimes(1);
    expect(service.getSnapshot()?.tomorrowKey).toBe('2025-03-16');
    expect(service.getSnapshot()?.days['2025-03-16']).toBeDefined();

    // Once seeded, further hot-path updates do not re-attempt the rebuild.
    service['setDaySnapshot'](today, NOW_MS, planInputs(combinedPrices));
    expect(tomorrowBuilder).toHaveBeenCalledTimes(1);
  });

  it('does not re-seed adjacent days when only combined_prices.lastFetched changes', () => {
    // PriceService.updateCombinedPrices may bump `lastFetched` on a no-op
    // refresh. Such ticks must not trigger the expensive adjacent-day rebuild.
    const service = buildService();
    const today = buildDayPayload({ dateKey: '2025-03-15', confidence: 0.72 });
    const tomorrow = buildDayPayload({ dateKey: '2025-03-16', confidence: 0.3 });
    const prices = {
      prices: [
        { startsAt: '2025-03-15T00:00:00Z', total: 1, isCheap: false, isExpensive: false },
        { startsAt: '2025-03-16T00:00:00Z', total: 1, isCheap: false, isExpensive: false },
      ],
      lastFetched: '2025-03-15T13:00:00Z',
    };
    service['buildTomorrowPreview'] = vi.fn(() => tomorrowPreviewOf(tomorrow));
    service['buildYesterdayHistory'] = vi.fn(() => null);
    service['setDaySnapshot'](today, NOW_MS, planInputs(prices));
    expect(service.getSnapshot()?.tomorrowKey).toBe('2025-03-16');

    const builderSpy = vi.spyOn(service as unknown as Record<'rebuildSnapshotWithAdjacentDays', (...args: never[]) => unknown>, 'rebuildSnapshotWithAdjacentDays');
    for (const lastFetched of [
      '2026-01-01T00:00:00Z',
      '2026-01-01T01:00:00Z',
      '2026-01-01T02:00:00Z',
    ]) {
      service['setDaySnapshot'](today, NOW_MS, planInputs({ ...prices, lastFetched }));
    }
    expect(builderSpy).not.toHaveBeenCalled();
  });

  it('serves the UI payload from the current snapshot without computing anything', () => {
    const service = buildService();
    const updateSpy = vi.fn(() => ({
      snapshot: buildDayPayload({ dateKey: '2025-03-15', confidence: 0.72 }),
      persistReason: null,
    }));
    service['manager'].update = updateSpy;
    service['buildTomorrowPreview'] = vi.fn(() => null);
    service['buildYesterdayHistory'] = vi.fn(() => null);
    service.updateState({ nowMs: NOW_MS });
    const snapshot = service.getSnapshot();
    service['buildTomorrowPreview'] = vi.fn(() => {
      throw new Error('buildTomorrowPreview should not run on a UI read');
    });
    service['buildYesterdayHistory'] = vi.fn(() => {
      throw new Error('buildYesterdayHistory should not run on a UI read');
    });
    updateSpy.mockClear();
    const computesBefore = perfCount('daily_budget_compute_total');

    const read = service.getUiPayload();
    service.getUiPayload();

    expect(read).toEqual({ kind: 'budget', payload: snapshot });
    expect(updateSpy).not.toHaveBeenCalled();
    expect(perfCount('daily_budget_compute_total')).toBe(computesBefore);
  });

  it('answers unavailable from the UI read before the first compute', () => {
    expect(buildService().getUiPayload()).toEqual({ kind: 'unavailable' });
  });

  // Real manager, stubbed builders: counts adjacent-day rebuilds as the tracker
  // underneath the service changes.
  type AdjacentBuilders = Record<'buildTomorrowPreview' | 'buildYesterdayHistory', () => null>;
  const trackAdjacentRebuilds = (service: DailyBudgetService) => {
    const builders = service as unknown as AdjacentBuilders;
    vi.spyOn(builders, 'buildYesterdayHistory').mockReturnValue(null);
    return vi.spyOn(builders, 'buildTomorrowPreview').mockReturnValue(null);
  };

  it('rebuilds the adjacent days on a forced update even when nothing else moved', () => {
    const service = buildService();
    const tomorrow = trackAdjacentRebuilds(service);
    service.updateState({ nowMs: NOW_MS });
    service.updateState({ nowMs: NOW_MS + 10_000 });
    expect(tomorrow).toHaveBeenCalledTimes(1);

    service.updateState({ nowMs: NOW_MS + 20_000, forcePlanRebuild: true });

    expect(tomorrow).toHaveBeenCalledTimes(2);
  });

  it('re-seeds the adjacent days when a late sample closes a past day, then holds', () => {
    const service = buildService();
    const tomorrow = trackAdjacentRebuilds(service);
    let tracker: PowerTrackerState = { buckets: {}, lastTimestamp: NOW_MS - 24 * 60 * 60 * 1000 };
    service['deps'].getPowerTracker = () => tracker;
    service.updateState({ nowMs: NOW_MS });
    service.updateState({ nowMs: NOW_MS + 10_000 });
    expect(tomorrow).toHaveBeenCalledTimes(1);

    // The meter returns: the gap is booked across midnight and marked unreliable.
    tracker = { buckets: {}, lastTimestamp: NOW_MS + 20_000, unreliablePeriods: [{ start: NOW_MS - 86_400_000, end: NOW_MS + 20_000 }] };
    service.updateState({ nowMs: NOW_MS + 20_000 });
    service.updateState({ nowMs: NOW_MS + 30_000 });

    expect(tomorrow).toHaveBeenCalledTimes(2);
  });

  it('re-seeds the adjacent days when learning is reset', () => {
    const service = buildService();
    const tomorrow = trackAdjacentRebuilds(service);
    service.updateState({ nowMs: NOW_MS });
    expect(tomorrow).toHaveBeenCalledTimes(1);

    service.resetLearning();
    service.updateState({ nowMs: NOW_MS + 10_000 });

    expect(tomorrow).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('passes the daily_budget topic (%s) as the bootstrap flag on routine updates', (topicOn) => {
    const service = buildService();
    const updateSpy = vi.fn(() => ({
      snapshot: buildDayPayload({ dateKey: '2025-03-15', confidence: 0.72 }),
      persistReason: null,
    }));
    captureDebugTopic('daily_budget', { enabled: topicOn });
    service['manager'].update = updateSpy;

    service.updateState({ nowMs: NOW_MS });

    expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({
      includeConfidenceBootstrapDebug: topicOn,
    }));
    expect(updateSpy).not.toHaveBeenCalledWith(expect.objectContaining({ refreshConfidence: true }));
  });

  it('normalizes legacy persisted tuning values to dropdown modes on load', () => {
    const service = buildService();
    testSettingsFor(service).get = vi.fn((key: string) => {
      if (key === 'daily_budget_enabled') return true;
      if (key === 'daily_budget_kwh') return 24;
      if (key === 'daily_budget_price_shaping_enabled') return true;
      if (key === 'daily_budget_controlled_weight') return 0.3;
      if (key === 'daily_budget_price_flex_share') return 0.35;
      return null;
    });

    service.loadSettings();

    expect(service['settings']).toEqual(expect.objectContaining({
      controlledUsageWeight: 0,
      priceShapingFlexShare: 0.6,
    }));
  });

  it('recomputes today plan with frozen-plan override and adjacent day payloads', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const service = buildService();
    const today = buildDayPayload({
      dateKey: '2025-03-15',
      confidence: 0.72,
      confidenceDebug: buildConfidenceDebug(),
    });
    const updateSpy = vi.fn(() => ({
      snapshot: today,
      persistReason: null,
    }));
    service['manager'].update = updateSpy;

    const read = service.recomputeTodayPlan();

    expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({
      nowMs: NOW_MS,
      forcePlanRebuild: true,
      recomputeFrozenPlan: true,
      refreshConfidence: true,
    }));
    expect(read).toMatchObject({ kind: 'budget', payload: { todayKey: '2025-03-15' } });
    vi.useRealTimers();
  });

  it('previews draft settings without persisting them', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const service = buildService();
    const set = testSettingsFor(service).set as ReturnType<typeof vi.fn>;

    const preview = service.previewModelSettings({
      enabled: true,
      dailyBudgetKWh: 24,
      priceShapingEnabled: true,
      controlledUsageWeight: 0.7,
      priceShapingFlexShare: 0.4,
    });

    expect(set).not.toHaveBeenCalled();
    expect(stateWritesFor(service)).not.toHaveBeenCalled();
    expect(preview.settings.dailyBudgetKWh).toBe(24);
    expect(preview.candidate.todayKey).toBe('2025-03-15');
    expect(preview.candidate.tomorrowKey).toBe('2025-03-16');
    vi.useRealTimers();
  });

  it('applies draft settings before recomputing the active plan', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const service = buildService();
    const set = testSettingsFor(service).set as ReturnType<typeof vi.fn>;

    const read = service.applyModelSettings({
      enabled: true,
      dailyBudgetKWh: 24,
      priceShapingEnabled: false,
      controlledUsageWeight: 0.7,
      priceShapingFlexShare: 0.4,
    });

    expect(set).toHaveBeenCalledWith('daily_budget_enabled', true);
    expect(set).toHaveBeenCalledWith('daily_budget_kwh', 24);
    expect(set).toHaveBeenCalledWith('daily_budget_price_shaping_enabled', false);
    expect(set).toHaveBeenCalledWith('daily_budget_controlled_weight', 0.7);
    expect(set).toHaveBeenCalledWith('daily_budget_price_flex_share', 0.4);
    if (read.kind !== 'budget') throw new Error('expected an applied budget read');
    expect(read.payload.days[read.payload.todayKey]?.budget.dailyBudgetKWh).toBe(24);
    vi.useRealTimers();
  });

  it('applyAutoSuggestedBudget: no-op returning false when the daily budget is off', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const service = buildService();
    service.applyModelSettings({ enabled: false });
    const set = testSettingsFor(service).set as ReturnType<typeof vi.fn>;
    set.mockClear();

    expect(service.applyAutoSuggestedBudget(48)).toBe(false);
    expect(service.isEnabled()).toBe(false);
    // Leave-off semantics: no budget kWh write when the feature is disabled.
    expect(set.mock.calls.some(([key]) => key === 'daily_budget_kwh')).toBe(false);
    vi.useRealTimers();
  });

  it('applyAutoSuggestedBudget: applies the suggested kWh and returns true when enabled', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const service = buildService();
    service.applyModelSettings({ enabled: true, dailyBudgetKWh: 30 });
    const set = testSettingsFor(service).set as ReturnType<typeof vi.fn>;
    set.mockClear();

    expect(service.applyAutoSuggestedBudget(48)).toBe(true);
    expect(service.isEnabled()).toBe(true);
    expect(set).toHaveBeenCalledWith('daily_budget_kwh', 48);
    vi.useRealTimers();
  });

  it('applyAutoSuggestedBudget: skips (no throw, no write) an out-of-range suggestion', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    const service = buildService();
    service.applyModelSettings({ enabled: true, dailyBudgetKWh: 30 });
    const set = testSettingsFor(service).set as ReturnType<typeof vi.fn>;
    set.mockClear();

    // A sub-MIN suggestion (a pathological capacity cap) must not throw via
    // applyModelSettings — it returns false and leaves the budget untouched.
    expect(() => service.applyAutoSuggestedBudget(5)).not.toThrow();
    expect(service.applyAutoSuggestedBudget(5)).toBe(false);
    expect(service.applyAutoSuggestedBudget(9999)).toBe(false);
    expect(service.applyAutoSuggestedBudget(Number.NaN)).toBe(false);
    expect(set.mock.calls.some(([key]) => key === 'daily_budget_kwh')).toBe(false);
    vi.useRealTimers();
  });

  it('logs daily budget update failures as a structured event', () => {
    const error = vi.fn();
    const service = new DailyBudgetService({
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
      getTimeZone: () => TZ,
      getPowerTracker: () => ({ buckets: {} }),
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => capacityOnlyPowerLimits(0), combinedPricesReader: { readStore: () => null }, dailyBudgetSettingsStore: nullSettingsStore,
      structuredLog: partialDouble<Logger>({ error: error as Logger['error'] }),
    });
    service['manager'].update = vi.fn(() => {
      throw 'boom';
    });

    service.updateState();

    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      event: 'daily_budget_state_update_failed',
      err: expect.objectContaining({ message: 'boom' }),
    }));
  });

  it('does not emit budget_recomputed when refreshing for periodic status only', () => {
    const info = vi.fn();
    const service = new DailyBudgetService({
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
      getTimeZone: () => TZ,
      getPowerTracker: () => ({ buckets: {} }),
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => capacityOnlyPowerLimits(0), combinedPricesReader: { readStore: () => null }, dailyBudgetSettingsStore: nullSettingsStore,
      structuredLog: partialDouble<Logger>({ info: info as Logger['info'] }),
    });
    service['manager'].update = vi.fn(() => ({
      snapshot: buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      persistReason: null,
    }));

    const fields = service.getPeriodicStatusFields();
    const result = service.getPeriodicStatusLog();

    expect(fields).toEqual(expect.objectContaining({
      event: 'daily_budget_periodic_status',
      originalBudgetKWh: expect.any(Number),
      currentBudgetKWh: expect.any(Number),
      actualKWh: expect.any(Number),
      budgetedKWh: expect.any(Number),
      remainingOriginalKWh: expect.any(Number),
      remainingCurrentKWh: expect.any(Number),
      exceeded: false,
    }));
    expect(result).toContain('Daily budget:');
    expect(info).not.toHaveBeenCalled();
  });

  it('emits budget_recomputed during normal updates', () => {
    const info = vi.fn();
    const service = new DailyBudgetService({
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
      getTimeZone: () => TZ,
      getPowerTracker: () => ({ buckets: {} }),
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => capacityOnlyPowerLimits(0), combinedPricesReader: { readStore: () => null }, dailyBudgetSettingsStore: nullSettingsStore,
      structuredLog: partialDouble<Logger>({ info: info as Logger['info'] }),
    });
    service['manager'].update = vi.fn(() => ({
      snapshot: buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      persistReason: null,
    }));

    service.updateState();

    expect(info).toHaveBeenCalledWith({
      event: 'budget_recomputed',
      newBudgetKWh: 10,
      actualKWh: 1,
      remainingNewKWh: 9,
      exceeded: false,
    });
  });

  it('does not emit budget_recomputed repeatedly for unchanged steady-state updates', () => {
    const info = vi.fn();
    const service = new DailyBudgetService({
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
      getTimeZone: () => TZ,
      getPowerTracker: () => ({ buckets: {} }),
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => capacityOnlyPowerLimits(0), combinedPricesReader: { readStore: () => null }, dailyBudgetSettingsStore: nullSettingsStore,
      structuredLog: partialDouble<Logger>({ info: info as Logger['info'] }),
    });
    service['manager'].update = vi.fn(() => ({
      snapshot: buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      persistReason: null,
    }));

    service.updateState();
    service.updateState();

    expect(info).toHaveBeenCalledTimes(1);
  });

  it('emits budget_recomputed when exceeded state changes', () => {
    const info = vi.fn();
    const service = new DailyBudgetService({
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
      getTimeZone: () => TZ,
      getPowerTracker: () => ({ buckets: {} }),
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => capacityOnlyPowerLimits(0), combinedPricesReader: { readStore: () => null }, dailyBudgetSettingsStore: nullSettingsStore,
      structuredLog: partialDouble<Logger>({ info: info as Logger['info'] }),
    });
    const snapshots = [
      buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      {
        ...buildDayPayload({
          dateKey: '2025-03-15',
          confidence: 0.72,
          confidenceDebug: buildConfidenceDebug(),
        }),
        state: {
          ...buildDayPayload({
            dateKey: '2025-03-15',
            confidence: 0.72,
            confidenceDebug: buildConfidenceDebug(),
          }).state,
          exceeded: true,
        },
      },
    ];
    service['manager'].update = vi
      .fn()
      .mockReturnValueOnce({ snapshot: snapshots[0], persistReason: null })
      .mockReturnValueOnce({ snapshot: snapshots[1], persistReason: null });

    service.updateState();
    service.updateState();

    expect(info).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenLastCalledWith(expect.objectContaining({
      event: 'budget_recomputed',
      exceeded: true,
    }));
  });

  // The planning ceiling the day's hours are capped by follows the power-limit
  // switches, never a hidden hard cap: a 5 kW capacity user who switches to a
  // 17 kW grid import limit must stop being paced near 4.8 kW.
  const planningCeilingForUpdate = (settings: PowerLimitSettings): unknown => {
    const service = new DailyBudgetService({
      structuredLog: testLogger,
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
      getTimeZone: () => TZ,
      getPowerTracker: () => ({ buckets: {} }),
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => settings,
      combinedPricesReader: { readStore: () => null }, dailyBudgetSettingsStore: nullSettingsStore,
    });
    const updateSpy = vi.fn((_params: { planningCeiling?: unknown }) => ({
      snapshot: buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      persistReason: null,
    }));
    service['manager'].update = updateSpy;

    service.updateState();

    expect(updateSpy).toHaveBeenCalledTimes(1);
    return updateSpy.mock.calls[0]?.[0].planningCeiling;
  };

  it('learns physical background while Daily budget is disabled without inventing a zero forecast', () => {
    const daytime = '2025-03-14T17:00:00.000Z';
    const nighttime = '2025-03-14T22:00:00.000Z';
    const service = new DailyBudgetService({
      structuredLog: testLogger,
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
      getTimeZone: () => 'UTC',
      getPowerTracker: () => ({
        buckets: { [daytime]: 5, [nighttime]: 1 },
        controlledBuckets: { [daytime]: 2, [nighttime]: 1 },
        uncontrolledBuckets: { [daytime]: 3, [nighttime]: 0 },
      }),
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => capacityOnlyPowerLimits(9, 0),
      combinedPricesReader: { readStore: () => null },
      dailyBudgetSettingsStore: nullSettingsStore,
    });
    service.updateState({ nowMs: NOW_MS });
    expect(service.getSnapshot()?.days['2025-03-15']?.budget.enabled).toBe(false);
    expect(service.getGrossBackgroundKwh(17)).toBe(3);
    expect(service.getGrossBackgroundKwh(22)).toBeUndefined();
    expect(service.getGrossBackgroundKwh(23)).toBeUndefined();
  });

  it.each([true, false])('refreshes disabled-budget background at rollover only with tariff=%s', (selected) => {
    const first = '2025-03-14T17:00:00.000Z';
    const second = '2025-03-15T17:00:00.000Z';
    let tracker: PowerTrackerState = {
      buckets: { [first]: 5 },
      controlledBuckets: { [first]: 2 },
      uncontrolledBuckets: { [first]: 3 },
    };
    const service = new DailyBudgetService({
      structuredLog: testLogger,
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
      getTimeZone: () => 'UTC',
      getPowerTracker: () => tracker,
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => ({
        ...capacityOnlyPowerLimits(9, 0),
        ...(selected ? { tariffSchedule: { fingerprint: 'fixture', at: () => 3, transitions: () => [] } } : {}),
      }),
      combinedPricesReader: { readStore: () => null },
      dailyBudgetSettingsStore: nullSettingsStore,
    });
    service.updateState({ nowMs: NOW_MS });
    expect(service.getGrossBackgroundKwh(17)).toBe(3);
    tracker = {
      buckets: { [first]: 5, [second]: 9 },
      controlledBuckets: { [first]: 2, [second]: 2 },
      uncontrolledBuckets: { [first]: 3, [second]: 7 },
    };
    service.updateState({ nowMs: NOW_MS + 24 * 3_600_000 });
    expect(service.getGrossBackgroundKwh(17)).toBe(selected ? 5 : 3);
    expect(service.getSnapshot()?.days['2025-03-16']?.budget.enabled).toBe(false);
  });

  it('reallocates tomorrow using refreshed future ceilings without changing the daily allowance', () => {
    const midnight = Date.parse('2025-03-15T23:00:00Z');
    const transition = midnight + 12 * 3_600_000;
    let overnightKw = 9;
    const service = new DailyBudgetService({
      structuredLog: testLogger,
      dailyBudgetStateStore: { read: () => null, write: vi.fn() },
      getTimeZone: () => TZ,
      getPowerTracker: () => ({ buckets: {} }),
      getPriceOptimizationEnabled: () => false,
      getCapacitySettings: () => ({
        ...capacityOnlyPowerLimits(9, 0),
        tariffSchedule: {
          fingerprint: String(overnightKw),
          at: (atMs) => atMs >= midnight && atMs < transition ? overnightKw : 3,
          transitions: (startMs, endMs) => [midnight, transition].filter((ms) => ms > startMs && ms < endMs),
        },
      }),
      combinedPricesReader: { readStore: () => null },
      dailyBudgetSettingsStore: {
        read: () => ({
          enabled: true, dailyBudgetKWh: 100, priceShapingEnabled: false,
          controlledUsageWeight: 0, priceShapingFlexShare: 0,
        }),
        write: vi.fn(),
      },
    });
    service.loadSettings();
    service.updateState({ nowMs: NOW_MS });
    const before = service.getSnapshot()?.days['2025-03-16'];
    expect(before?.state.allocationPressure?.powerLimitCeiling?.maxFittingDailyBudgetKWh).toBe(144);
    expect(before?.buckets.plannedKWh.reduce((sum, kWh) => sum + kWh, 0)).toBeCloseTo(100);
    overnightKw = 4;
    service.updateState({ nowMs: NOW_MS + 1000 });
    const after = service.getSnapshot()?.days['2025-03-16'];
    expect(after?.budget.dailyBudgetKWh).toBe(100);
    expect(after?.state.allocationPressure?.powerLimitCeiling?.maxFittingDailyBudgetKWh).toBe(84);
    expect(after?.buckets.plannedKWh.reduce((sum, kWh) => sum + kWh, 0)).toBeCloseTo(84);
    expect(after?.buckets.plannedKWh.slice(12).every((kWh) => kWh <= 3 + 1e-6)).toBe(true);
  });

  it('uses usable hourly capacity when updating daily budget plans', () => {
    expect(planningCeilingForUpdate(capacityOnlyPowerLimits(5, 1))).toEqual({ limit: 'capacity', kw: 4 });
  });

  it('plans with no power-limit cap when both limits are off', () => {
    expect(planningCeilingForUpdate(powerLimits({ enabled: false, limitKw: 5, marginKw: 0.2 }, null))).toBeNull();
  });

  it('caps the hours by the grid import target once Capacity limit is off', () => {
    expect(planningCeilingForUpdate(powerLimits({ enabled: false, limitKw: 5, marginKw: 0.2 }, 17)))
      .toEqual({ limit: 'grid', kw: 17 * 0.95 });
  });

  it('caps the hours by the lower limit when both are on', () => {
    expect(planningCeilingForUpdate(powerLimits({ enabled: true, limitKw: 10, marginKw: 0.2 }, 7.4)))
      .toEqual({ limit: 'grid', kw: 7.4 * 0.95 });
    expect(planningCeilingForUpdate(powerLimits({ enabled: true, limitKw: 5, marginKw: 0.2 }, 17)))
      .toEqual({ limit: 'capacity', kw: expect.closeTo(4.8, 9) });
  });

  it('throttles low-priority daily budget state writes from frequent updates', () => {
    const skippedBefore = perfCount('daily_budget_persist_skipped_throttle_total');
    const service = buildService();
    const write = stateWritesFor(service);
    // `exportState` reads the current state, so the revision advances with each
    // update rather than with each export — the persisted value must not depend
    // on how many times the service chose to export.
    let revision = 0;
    const updateSpy = vi.fn(() => {
      revision += 1;
      return {
        snapshot: buildDayPayload({
          dateKey: '2025-03-15',
          confidence: 0.72,
          confidenceDebug: buildConfidenceDebug(),
        }),
        persistReason: 'runtime' as const,
      };
    });
    service['manager'].update = updateSpy;
    service['manager'].exportState = vi.fn(() => ({ lastUsedNowKWh: revision }));

    service.updateState({ nowMs: NOW_MS });
    service.updateState({ nowMs: NOW_MS + 60_000 });
    service.updateState({ nowMs: NOW_MS + 2 * 60_000 });
    service.updateState({ nowMs: NOW_MS + 10 * 60_000 });

    expect(write.mock.calls.length).toBe(2);
    expect(write).toHaveBeenNthCalledWith(1, { lastUsedNowKWh: 1 });
    expect(write).toHaveBeenLastCalledWith({ lastUsedNowKWh: 4 });
    expect(perfCount('daily_budget_persist_skipped_throttle_total')).toBe(skippedBefore + 2);
  });

  it('does not export or serialize a state the low-priority throttle will discard', () => {
    const service = buildService();
    let revision = 0;
    service['manager'].update = vi.fn(() => {
      revision += 1;
      return {
        snapshot: buildDayPayload({
          dateKey: '2025-03-15',
          confidence: 0.72,
          confidenceDebug: buildConfidenceDebug(),
        }),
        persistReason: 'runtime' as const,
      };
    });
    const exportState = vi.fn(() => ({ lastUsedNowKWh: revision }));
    service['manager'].exportState = exportState;

    service.updateState({ nowMs: NOW_MS });
    expect(exportState).toHaveBeenCalledTimes(1); // the write exported once

    service.updateState({ nowMs: NOW_MS + 60_000 });
    service.updateState({ nowMs: NOW_MS + 2 * 60_000 });

    // The throttle is a pure clock check, so the two throttled updates must not
    // have built the state whose serialization they would only have thrown away.
    expect(exportState).toHaveBeenCalledTimes(1);
  });

  it('counts a throttled low-priority skip as throttled even when the state is unchanged', () => {
    // Deliberate: asking the throttle first means a call that is both throttled and
    // unchanged is attributed to the throttle. Telling the two apart would need the
    // serialization this ordering exists to avoid. Neither case writes.
    const throttledBefore = perfCount('daily_budget_persist_skipped_throttle_total');
    const unchangedBefore = perfCount('daily_budget_persist_skipped_unchanged_total');
    const service = buildService();
    const write = stateWritesFor(service);
    service['manager'].update = vi.fn(() => ({
      snapshot: buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      persistReason: 'runtime' as const,
    }));
    service['manager'].exportState = vi.fn(() => ({ lastUsedNowKWh: 7 }));

    service.updateState({ nowMs: NOW_MS });
    service.updateState({ nowMs: NOW_MS + 60_000 }); // inside the window, same state

    expect(write.mock.calls.length).toBe(1);
    expect(perfCount('daily_budget_persist_skipped_throttle_total')).toBe(throttledBefore + 1);
    expect(perfCount('daily_budget_persist_skipped_unchanged_total')).toBe(unchangedBefore);
  });

  it('skips daily budget state writes when exported state is unchanged', () => {
    const skippedBefore = perfCount('daily_budget_persist_skipped_unchanged_total');
    const service = buildService();
    const write = stateWritesFor(service);
    service['manager'].update = vi.fn(() => ({
      snapshot: buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      persistReason: 'manual' as const,
    }));
    service['manager'].exportState = vi.fn(() => ({ plannedKWh: [10] }));

    service.updateState({ nowMs: NOW_MS });
    service.updateState({ nowMs: NOW_MS + 1_000 });

    expect(write.mock.calls.length).toBe(1);
    expect(perfCount('daily_budget_persist_skipped_unchanged_total')).toBe(skippedBefore + 1);
  });

  it('persists manual and rollover daily budget state changes despite low-priority throttling', () => {
    const service = buildService();
    const write = stateWritesFor(service);
    const reasons: (DailyBudgetStatePersistReason | null)[] = ['runtime', 'manual', 'rollover'];
    let exportIndex = 0;
    service['manager'].update = vi.fn(() => ({
      snapshot: buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      persistReason: reasons.shift() ?? null,
    }));
    service['manager'].exportState = vi.fn(() => ({ revision: exportIndex++ } as DailyBudgetState));

    service.updateState({ nowMs: NOW_MS });
    service.updateState({ nowMs: NOW_MS + 1_000 });
    service.updateState({ nowMs: NOW_MS + 2_000 });

    expect(write.mock.calls.length).toBe(3);
    expect(write).toHaveBeenNthCalledWith(1, { revision: 0 });
    expect(write).toHaveBeenNthCalledWith(2, { revision: 1 });
    expect(write).toHaveBeenNthCalledWith(3, { revision: 2 });
  });

  it('throttles low-priority writes after a recent high-priority persist', () => {
    const skippedBefore = perfCount('daily_budget_persist_skipped_throttle_total');
    const service = buildService();
    const write = stateWritesFor(service);
    const reasons: (DailyBudgetStatePersistReason | null)[] = ['manual', 'runtime'];
    let exportIndex = 0;
    service['manager'].update = vi.fn(() => ({
      snapshot: buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      persistReason: reasons.shift() ?? null,
    }));
    service['manager'].exportState = vi.fn(() => ({ revision: exportIndex++ } as DailyBudgetState));

    service.updateState({ nowMs: NOW_MS });
    service.updateState({ nowMs: NOW_MS + 1_000 });

    expect(write.mock.calls.length).toBe(1);
    expect(perfCount('daily_budget_persist_skipped_throttle_total')).toBe(skippedBefore + 1);
  });

  it('persists reset learning immediately with a reset reason counter', () => {
    const reasonBefore = perfCount('daily_budget_persist_reason.reset_total');
    const service = buildService();
    const write = stateWritesFor(service);

    service.resetLearning();

    expect(write.mock.calls.length).toBe(1);
    expect(perfCount('daily_budget_persist_reason.reset_total')).toBe(reasonBefore + 1);
  });

  it('persistState flushes a throttled low-priority write on shutdown', () => {
    const service = buildService();
    const write = stateWritesFor(service);
    let revision = 0;
    service['manager'].update = vi.fn(() => {
      revision += 1;
      return {
        snapshot: buildDayPayload({
          dateKey: '2025-03-15',
          confidence: 0.72,
          confidenceDebug: buildConfidenceDebug(),
        }),
        persistReason: 'runtime' as const,
      };
    });
    service['manager'].exportState = vi.fn(() => ({ lastUsedNowKWh: revision }));

    service.updateState({ nowMs: NOW_MS });
    service.updateState({ nowMs: NOW_MS + 60_000 });
    expect(write.mock.calls.length).toBe(1);

    service.persistState('runtime', NOW_MS + 60_000);

    expect(write.mock.calls.length).toBe(2);
    expect(write).toHaveBeenLastCalledWith({ lastUsedNowKWh: 2 });
  });

  it('persistState is a no-op when the exported state matches the last persisted write', () => {
    const service = buildService();
    const write = stateWritesFor(service);
    service['manager'].update = vi.fn(() => ({
      snapshot: buildDayPayload({
        dateKey: '2025-03-15',
        confidence: 0.72,
        confidenceDebug: buildConfidenceDebug(),
      }),
      persistReason: 'manual' as const,
    }));
    service['manager'].exportState = vi.fn(() => ({ plannedKWh: [10] }));

    service.updateState({ nowMs: NOW_MS });
    expect(write.mock.calls.length).toBe(1);
    const skippedBefore = perfCount('daily_budget_persist_skipped_unchanged_total');

    service.persistState('runtime', NOW_MS + 1_000);

    expect(write.mock.calls.length).toBe(1);
    expect(perfCount('daily_budget_persist_skipped_unchanged_total')).toBe(skippedBefore + 1);
  });

  it('does not carry reset persistence reason into the next update', () => {
    const reasonBefore = perfCount('daily_budget_persist_reason.reset_total');
    const service = buildService();

    service.resetLearning();
    service.updateState({ nowMs: NOW_MS });

    expect(perfCount('daily_budget_persist_reason.reset_total')).toBe(reasonBefore + 1);
  });

  it('re-seeds adjacent days when only price tier flags flip on existing entries', () => {
    // A price-threshold or surcharge change can rebuild combined_prices with the
    // same horizon (entry count and bounds unchanged) but flip per-entry
    // isCheap/isExpensive flags. Without folding those flags into the
    // signature, the cached tomorrow keeps stale price-tier metadata until the
    // next includeAdjacentDays caller forces a rebuild.
    const service = buildService();
    const today = buildDayPayload({ dateKey: '2025-03-15', confidence: 0.72 });
    const tomorrow = buildDayPayload({ dateKey: '2025-03-16', confidence: 0.3 });
    const baseEntries = [
      { startsAt: '2025-03-15T00:00:00Z', total: 1, isCheap: false, isExpensive: false },
      { startsAt: '2025-03-16T00:00:00Z', total: 1, isCheap: false, isExpensive: false },
    ];
    service['buildTomorrowPreview'] = vi.fn(() => tomorrowPreviewOf(tomorrow));
    service['buildYesterdayHistory'] = vi.fn(() => null);
    service['setDaySnapshot'](today, NOW_MS, planInputs({ prices: baseEntries }));
    expect(service.getSnapshot()?.tomorrowKey).toBe('2025-03-16');

    const builderSpy = vi.spyOn(service as unknown as Record<'rebuildSnapshotWithAdjacentDays', (...args: never[]) => unknown>, 'rebuildSnapshotWithAdjacentDays');
    // Same entry count, same first/last startsAt — only the price-tier flags differ.
    const flippedEntries = [
      { startsAt: '2025-03-15T00:00:00Z', total: 1, isCheap: true, isExpensive: false },
      { startsAt: '2025-03-16T00:00:00Z', total: 1, isCheap: false, isExpensive: true },
    ];
    service['setDaySnapshot'](today, NOW_MS, planInputs({ prices: flippedEntries }));
    expect(builderSpy).toHaveBeenCalledTimes(1);
  });

  it('re-seeds adjacent days when only per-entry totals change on existing entries', () => {
    // A surcharge/tariff/raw-price refresh can rebuild combined_prices with the
    // same horizon (entry count and bounds unchanged) and the same tier flags
    // but shifted per-entry `total` values. Those totals drive `buckets.price`,
    // `priceFactor`, and planned allocation in the rebuilt tomorrow/yesterday
    // snapshots, so the cached preview must be re-seeded when they move.
    const service = buildService();
    const today = buildDayPayload({ dateKey: '2025-03-15', confidence: 0.72 });
    const tomorrow = buildDayPayload({ dateKey: '2025-03-16', confidence: 0.3 });
    const baseEntries = [
      { startsAt: '2025-03-15T00:00:00Z', total: 1, isCheap: false, isExpensive: false },
      { startsAt: '2025-03-16T00:00:00Z', total: 1, isCheap: false, isExpensive: false },
    ];
    service['buildTomorrowPreview'] = vi.fn(() => tomorrowPreviewOf(tomorrow));
    service['buildYesterdayHistory'] = vi.fn(() => null);
    service['setDaySnapshot'](today, NOW_MS, planInputs({ prices: baseEntries }));
    expect(service.getSnapshot()?.tomorrowKey).toBe('2025-03-16');

    const builderSpy = vi.spyOn(service as unknown as Record<'rebuildSnapshotWithAdjacentDays', (...args: never[]) => unknown>, 'rebuildSnapshotWithAdjacentDays');
    // Same horizon and tier flags — only the totals differ (e.g., surcharge bump).
    const shiftedTotals = [
      { startsAt: '2025-03-15T00:00:00Z', total: 1.25, isCheap: false, isExpensive: false },
      { startsAt: '2025-03-16T00:00:00Z', total: 1.25, isCheap: false, isExpensive: false },
    ];
    service['setDaySnapshot'](today, NOW_MS, planInputs({ prices: shiftedTotals }));
    expect(builderSpy).toHaveBeenCalledTimes(1);
  });

  it('forces a daily-budget state flush across an hour boundary even with low-priority reasons', () => {
    // Without an hour-boundary bypass, `runtime`/`plan` writes are throttled
    // for 10 minutes. On a crash inside that window, the in-memory
    // lastUsedNowKWh increment since the last persist is lost. Hour-boundary
    // forcing caps that loss at the most recent hour bucket of accumulation,
    // which matches how the daily budget reconstructs (in hour buckets).
    const service = buildService();
    const write = stateWritesFor(service);
    let revision = 0;
    service['manager'].update = vi.fn(() => {
      revision += 1;
      return {
        snapshot: buildDayPayload({
          dateKey: '2025-03-15',
          confidence: 0.72,
          confidenceDebug: buildConfidenceDebug(),
        }),
        persistReason: 'runtime' as const,
      };
    });
    service['manager'].exportState = vi.fn(() => ({ lastUsedNowKWh: revision }));

    // First persist happens at 10:55. Subsequent samples land within the 10-min
    // throttle window but cross the 11:00 hour boundary.
    const firstPersistMs = new Date('2025-03-15T10:55:00Z').getTime();
    service.updateState({ nowMs: firstPersistMs }); // first persist
    service.updateState({ nowMs: firstPersistMs + 1 * 60_000 }); // 10:56, throttled
    service.updateState({ nowMs: firstPersistMs + 6 * 60_000 }); // 11:01, hour boundary -> persist
    service.updateState({ nowMs: firstPersistMs + 8 * 60_000 }); // 11:03, throttled (same new hour)

    expect(write.mock.calls.length).toBe(2);
    expect(write).toHaveBeenLastCalledWith({ lastUsedNowKWh: 3 });
  });
});
