import { dailyBudgetManagerDeps } from '../helpers/dailyBudgetManagerDeps';
import {
  DailyBudgetManager,
  buildDefaultProfile,
} from '../../lib/dailyBudget/dailyBudgetManager';
import {
  getProfileBlendConfidence,
  normalizeWeights,
} from '../../lib/dailyBudget/dailyBudgetMath';
import { buildPriceData, buildPriceFactors } from '../../lib/dailyBudget/dailyBudgetPrices';
import { PRICE_SHAPING_FLEX_SHARE } from '../../lib/dailyBudget/dailyBudgetConstants';
import {
  buildLocalDayBuckets,
  getDateKeyInTimeZone,
  getDateKeyStartMs,
  getNextLocalDayStartUtcMs,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { buildDayContext } from '../../lib/dailyBudget/dailyBudgetState';
import { OBSERVED_HOURLY_STATS_FIELDS } from '../../lib/dailyBudget/observedHourlyStats';
import { recordDailyBudgetCap } from '../../lib/power/sampleIngest';
import { extractDailyBudgetHourKWh } from '../../lib/plan/planDailyBudgetWindow';

const TZ = 'Europe/Oslo';

const buildManager = (overrides: Partial<ConstructorParameters<typeof DailyBudgetManager>[0]> = {}) => (
  new DailyBudgetManager(dailyBudgetManagerDeps(overrides))
);

const buildSettings = (overrides: Partial<{
  enabled: boolean;
  dailyBudgetKWh: number;
  priceShapingEnabled: boolean;
  controlledUsageWeight: number;
  priceShapingFlexShare: number;
}> = {}) => ({
  enabled: true,
  dailyBudgetKWh: 10,
  priceShapingEnabled: false,
  controlledUsageWeight: 1,
  priceShapingFlexShare: PRICE_SHAPING_FLEX_SHARE,
  ...overrides,
});

describe('daily budget time boundaries', () => {
  it('computes local date key and day start from UTC', () => {
    const lateUtc = Date.UTC(2024, 0, 15, 22, 30);
    expect(getDateKeyInTimeZone(new Date(lateUtc), TZ)).toBe('2024-01-15');
    expect(new Date(getDateKeyStartMs('2024-01-15', TZ)).toISOString()).toBe('2024-01-14T23:00:00.000Z');

    const afterMidnightUtc = Date.UTC(2024, 0, 15, 23, 30);
    expect(getDateKeyInTimeZone(new Date(afterMidnightUtc), TZ)).toBe('2024-01-16');
    expect(new Date(getDateKeyStartMs('2024-01-16', TZ)).toISOString()).toBe('2024-01-15T23:00:00.000Z');
  });

  it('handles DST spring-forward and fall-back bucket counts', () => {
    const springKey = '2024-03-31';
    const springStart = getDateKeyStartMs(springKey, TZ);
    const springNext = getNextLocalDayStartUtcMs(springStart, TZ);
    const springBuckets = buildLocalDayBuckets({
      dayStartUtcMs: springStart,
      nextDayStartUtcMs: springNext,
      timeZone: TZ,
    }).bucketStartUtcMs;
    expect(springBuckets.length).toBe(23);

    const fallKey = '2024-10-27';
    const fallStart = getDateKeyStartMs(fallKey, TZ);
    const fallNext = getNextLocalDayStartUtcMs(fallStart, TZ);
    const fallBuckets = buildLocalDayBuckets({
      dayStartUtcMs: fallStart,
      nextDayStartUtcMs: fallNext,
      timeZone: TZ,
    }).bucketStartUtcMs;
    expect(fallBuckets.length).toBe(25);
  });
});

describe('daily budget profile blending', () => {
  it('ramps confidence from 0 to 1 over 14 days', () => {
    expect(getProfileBlendConfidence(0)).toBe(0);
    expect(getProfileBlendConfidence(7)).toBeCloseTo(0.5, 3);
    expect(getProfileBlendConfidence(14)).toBe(1);
  });

  it('reports profileBlendConfidence from total profile samples even when split samples lag', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);

    manager.loadState({
      profileUncontrolled: {
        weights: buildDefaultProfile(),
        sampleCount: 10,
      },
      profileControlled: {
        weights: buildDefaultProfile(),
        sampleCount: 10,
      },
      profileControlledShare: 0.5,
      profileSampleCount: 10,
      profileSplitSampleCount: 2,
    });

    const update = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 30 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: {} },
      priceOptimizationEnabled: false,
    });

    expect(update.snapshot.state.confidenceDebug?.profileBlendConfidence)
      .toBeCloseTo(getProfileBlendConfidence(10), 10);
  });

  it('builds history on the learned sample count, not the legacy profile field', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const yesterdayStartUtcMs = getDateKeyStartMs('2024-01-14', TZ);
    const firstBucketKey = new Date(yesterdayStartUtcMs).toISOString();

    // A current install: the learned profiles carry the count, and the legacy
    // `profile` field was never written.
    manager.loadState({
      profileUncontrolled: { weights: buildDefaultProfile(), sampleCount: 10 },
      profileControlled: { weights: buildDefaultProfile(), sampleCount: 10 },
      profileControlledShare: 0.5,
      profileSampleCount: 10,
      profileSplitSampleCount: 10,
      closedDayBudget: { dateKey: '2024-01-14', dailyBudgetKWh: 10 },
    });

    const powerTracker = {
      buckets: { [firstBucketKey]: 1.2 },
      dailyBudgetCaps: { [firstBucketKey]: 1 },
    };
    const history = manager.buildHistory(yesterdayStartUtcMs, TZ, powerTracker, settings, {
      combinedPrices: null,
      priceOptimizationEnabled: false,
      planningCeiling: null,
    });

    expect(history).not.toBeNull();
    expect(history?.state.confidence).toBeCloseTo(getProfileBlendConfidence(10), 10);
  });

  it('compares yesterday with the budget the day ran with, not the sum of its hourly caps', () => {
    // Prod, 2026-11-01: an 83 kWh day that ran under budget left hourly caps
    // summing to 117.7 kWh, because each hour's unused share was offered again
    // to the hours after it. Auto-apply then wrote the next day's budget just
    // after midnight, so the setting no longer held the closed day's either.
    const manager = buildManager();
    const dayStart = getDateKeyStartMs('2024-01-14', TZ);
    const nextDayStart = getDateKeyStartMs('2024-01-15', TZ);
    const { bucketStartUtcMs } = buildLocalDayBuckets({
      dayStartUtcMs: dayStart, nextDayStartUtcMs: nextDayStart, timeZone: TZ,
    });
    const keys = bucketStartUtcMs.map((ms) => new Date(ms).toISOString());
    const powerTracker = {
      buckets: Object.fromEntries(keys.map((key) => [key, 3])),
      dailyBudgetCaps: Object.fromEntries(keys.map((key, index) => [key, index < 12 ? 6 : 4])),
    };
    const update = (nowMs: number, dailyBudgetKWh: number) => manager.update({
      planningCeiling: null,
      nowMs,
      timeZone: TZ,
      settings: buildSettings({ dailyBudgetKWh }),
      powerTracker,
      priceOptimizationEnabled: false,
    });
    update(dayStart + 30 * 60 * 1000, 83);
    update(nextDayStart - 30 * 60 * 1000, 83);
    // The first update of the next day already reads the newly applied budget.
    update(nextDayStart + 10 * 60 * 1000, 88);

    const history = manager.buildHistory(dayStart, TZ, powerTracker, buildSettings({ dailyBudgetKWh: 88 }), {
      combinedPrices: null,
      priceOptimizationEnabled: false,
      planningCeiling: null,
    });

    expect(history?.budget.dailyBudgetKWh).toBe(83);
    expect(history?.state.allowedNowKWh).toBeCloseTo(83, 6);
    expect(history?.state.remainingKWh).toBeCloseTo(83 - 72, 6);
    // The day's shape is kept: the morning caps were half as large again as the evening ones.
    const planned = history?.buckets.plannedKWh ?? [];
    expect(planned[0]! / planned[23]!).toBeCloseTo(1.5, 6);
  });

  it('reports a day with no recorded budget without one', () => {
    const manager = buildManager();
    const yesterdayStartUtcMs = getDateKeyStartMs('2024-01-14', TZ);
    const firstBucketKey = new Date(yesterdayStartUtcMs).toISOString();
    // A closed day kept for an older date says nothing about this one.
    manager.loadState({ closedDayBudget: { dateKey: '2024-01-13', dailyBudgetKWh: 10 } });
    const history = manager.buildHistory(yesterdayStartUtcMs, TZ, {
      buckets: { [firstBucketKey]: 1.2 },
      dailyBudgetCaps: { [firstBucketKey]: 6 },
    }, buildSettings({ dailyBudgetKWh: 10 }), {
      combinedPrices: null,
      priceOptimizationEnabled: false,
      planningCeiling: null,
    });

    expect(history?.budget.enabled).toBe(false);
    expect(history?.budget.dailyBudgetKWh).toBe(0);
  });

  it('reuses cached confidence on background updates when refreshConfidence is false', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const now = new Date(Date.UTC(2024, 0, 15, 0, 30));
    const dateKey = getDateKeyInTimeZone(now, TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const flatBuckets: Record<string, number> = {};
    for (let dayOffset = 1; dayOffset <= 14; dayOffset += 1) {
      const priorDayStart = dayStart - dayOffset * 24 * 60 * 60 * 1000;
      const { bucketStartUtcMs } = buildLocalDayBuckets({
        dayStartUtcMs: priorDayStart,
        nextDayStartUtcMs: getNextLocalDayStartUtcMs(priorDayStart, TZ),
        timeZone: TZ,
      });
      for (const ts of bucketStartUtcMs) {
        flatBuckets[new Date(ts).toISOString()] = 1;
      }
    }

    const refreshed = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 30 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: flatBuckets },
      priceOptimizationEnabled: false,
      refreshConfidence: true,
    });
    expect(refreshed.snapshot.state.confidence).toBeGreaterThan(0);

    const background = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 31 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: {} },
      priceOptimizationEnabled: false,
      refreshConfidence: false,
    });

    expect(background.snapshot.state.confidence).toBeCloseTo(refreshed.snapshot.state.confidence, 10);
    expect(background.snapshot.state.confidenceDebug?.profileBlendConfidence)
      .toBeCloseTo(refreshed.snapshot.state.confidenceDebug?.profileBlendConfidence ?? 0, 10);
  });
  it('computes confidence on the first routine update, with no UI read to trigger it', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const flatBuckets: Record<string, number> = {};
    for (let dayOffset = 1; dayOffset <= 14; dayOffset += 1) {
      const priorDayStart = dayStart - dayOffset * 24 * 60 * 60 * 1000;
      const { bucketStartUtcMs } = buildLocalDayBuckets({
        dayStartUtcMs: priorDayStart,
        nextDayStartUtcMs: getNextLocalDayStartUtcMs(priorDayStart, TZ),
        timeZone: TZ,
      });
      for (const ts of bucketStartUtcMs) {
        flatBuckets[new Date(ts).toISOString()] = 1;
      }
    }

    const routine = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 30 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: flatBuckets },
      priceOptimizationEnabled: false,
    });

    expect(routine.snapshot.state.confidence).toBeGreaterThan(0);
    expect(routine.snapshot.state.confidenceDebug?.confidenceValidActualDays).toBe(14);
  });

  it('moves the adjacent-days mark when the first routine update learns observed stats after boot', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 12, 0)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const buckets: Record<string, number> = {};
    for (let dayOffset = 1; dayOffset <= 7; dayOffset += 1) {
      const priorDayStart = dayStart - dayOffset * 24 * 60 * 60 * 1000;
      const { bucketStartUtcMs } = buildLocalDayBuckets({
        dayStartUtcMs: priorDayStart,
        nextDayStartUtcMs: getNextLocalDayStartUtcMs(priorDayStart, TZ),
        timeZone: TZ,
      });
      for (const ts of bucketStartUtcMs) buckets[new Date(ts).toISOString()] = 1;
    }
    const powerTracker = { buckets, uncontrolledBuckets: buckets, lastTimestamp: dayStart + 60_000 };
    const base = { timeZone: TZ, settings, powerTracker, priceOptimizationEnabled: false, planningCeiling: null };

    manager.update({ ...base, nowMs: dayStart + 60_000, refreshObservedStats: false });
    const bootMark = manager.getAdjacentDaysInputsMark();
    manager.update({ ...base, nowMs: dayStart + 70_000 });
    const learnedMark = manager.getAdjacentDaysInputsMark();
    manager.update({ ...base, nowMs: dayStart + 80_000 });

    expect(learnedMark).not.toBe(bootMark);
    expect(manager.getAdjacentDaysInputsMark()).toBe(learnedMark);
  });

  it('learns house-load hours first seen after the first backfill, on the next local day', () => {
    const manager = buildManager();
    const settings = buildSettings({ enabled: false, dailyBudgetKWh: 0 });
    const hourMs = 60 * 60 * 1000;
    const installMs = Date.UTC(2024, 0, 15, 13, 0);
    const buckets: Record<string, number> = {};
    const record = (fromMs: number, toMs: number) => {
      for (let ts = fromMs; ts < toMs; ts += hourMs) buckets[new Date(ts).toISOString()] = 1.5;
    };
    const update = (nowMs: number) => manager.update({
      timeZone: TZ, settings, priceOptimizationEnabled: false, planningCeiling: null, nowMs,
      powerTracker: { buckets: { ...buckets }, lastTimestamp: nowMs },
    });

    // Installed in the afternoon: the first backfill sees three hours.
    record(installMs, installMs + 3 * hourMs);
    update(installMs + 3 * hourMs);
    // Two days later every hour of the day has been observed.
    const laterMs = installMs + 2 * 24 * hourMs;
    record(installMs + 3 * hourMs, laterMs);
    const result = update(laterMs);

    expect(manager.exportState().profileObservedGrossUncontrolledSampleCounts?.every((count) => count > 0)).toBe(true);
    const forecast = result.snapshot.buckets.plannedGrossUncontrolledKWh;
    expect(forecast).toBeDefined();
    expect(forecast?.at(-1)).toBeGreaterThan(0);
  });
});

describe('daily budget planning', () => {
  it('does not stringify plan debug payloads when the daily budget debug topic is disabled', () => {
    const manager = buildManager({
      isDebugTopicEnabled: () => false,
    });
    const stringify = vi.spyOn(JSON, 'stringify');
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);

    try {
      manager.update({
        planningCeiling: null,
        nowMs: dayStart + 30 * 60 * 1000,
        timeZone: TZ,
        settings,
        powerTracker: { buckets: {} },
        priceOptimizationEnabled: false,
        forcePlanRebuild: true,
      });

      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  it('summarizes long profile arrays in plan debug payloads', () => {
    const debugStructured = vi.fn();
    const manager = buildManager({
      debugStructured,
      isDebugTopicEnabled: () => true,
    });
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);

    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights([0.5, 0.5, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
      profileObservedP90UncontrolledKWh: Array.from({ length: 24 }, (_, index) => index),
    });
    manager.update({
      planningCeiling: null,
      nowMs: dayStart + 30 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: {} },
      priceOptimizationEnabled: false,
      forcePlanRebuild: true,
    });

    const debugCall = debugStructured.mock.calls.find((call) => (
      typeof call[0] === 'object'
      && call[0] !== null
      && call[0].event === 'daily_budget_plan_debug'
    ));
    expect(debugCall).toBeDefined();
    const payload = debugCall?.[0] as { meta: Record<string, { length: number; min: number; max: number; sum: number; mean: number }> };
    expect(payload.meta.profileDefaultWeights).toEqual(expect.objectContaining({
      length: 24,
      min: expect.any(Number),
      max: expect.any(Number),
    }));
    expect(payload.meta.profileDefaultWeights.sum).toBeCloseTo(1, 10);
    expect(payload.meta.profileDefaultWeights.mean).toBeCloseTo(1 / 24, 10);
    expect(payload.meta.profileWeightsUncontrolled).toEqual({
      length: 24,
      min: 0,
      max: 0.5,
      sum: 1,
      mean: 1 / 24,
    });
    expect(payload.meta.profileObservedP90UncontrolledKWh).toEqual({
      length: 24,
      min: 0,
      max: 23,
      sum: 276,
      mean: 11.5,
    });
  });

  it('builds an allowed curve from weights and daily budget', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 30 * 60 * 1000;
    const bucketKey = new Date(dayStart).toISOString();
    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights([0.5, 0.5, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
      plannedKWh: [],
    });
    const update = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });
    expect(update.snapshot.buckets.plannedKWh[0]).toBeCloseTo(5, 3);
    expect(update.snapshot.state.allowedNowKWh).toBeCloseTo(2.5, 3);
  });

  it('caps planned buckets to the capacity budget per hour', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 30 * 60 * 1000;
    const bucketKey = new Date(dayStart).toISOString();
    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights([0.5, 0.5, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
    });
    const update = manager.update({
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0.5 } },
      priceOptimizationEnabled: false,
      planningCeiling: { limit: 'capacity', kw: 2 },
    });
    const planned = update.snapshot.buckets.plannedKWh;
    const maxPlanned = Math.max(...planned);
    expect(maxPlanned).toBeLessThanOrEqual(2 + 1e-6);
    expect(planned[update.snapshot.currentBucketIndex]).toBeGreaterThanOrEqual(0.5);
  });

  // A power-limit toggle's forced replan can read settings that have not caught
  // up; the manager replans on whichever update first carries the new ceiling.
  it('replans today on a routine update when the accepted planning ceiling moves', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 30 * 60 * 1000;
    const bucketKey = new Date(dayStart).toISOString();
    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights([0.5, 0.5, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
    });
    const base = {
      timeZone: TZ, settings, powerTracker: { buckets: { [bucketKey]: 0.5 } }, priceOptimizationEnabled: false,
    };
    const capped = manager.update({ ...base, nowMs: now, planningCeiling: { limit: 'capacity', kw: 2 } });
    expect(Math.max(...capped.snapshot.buckets.plannedKWh)).toBeLessThanOrEqual(2 + 1e-6);
    const cappedMark = manager.getAdjacentDaysInputsMark();

    // Same bucket, same usage, no forced rebuild: only the ceiling moved.
    const uncapped = manager.update({ ...base, nowMs: now + 1_000, planningCeiling: null });
    expect(Math.max(...uncapped.snapshot.buckets.plannedKWh)).toBeGreaterThan(2 + 1e-6);
    expect(manager.getAdjacentDaysInputsMark()).not.toBe(cappedMark);

    // An unchanged ceiling is no reason to replan.
    const steady = manager.update({ ...base, nowMs: now + 2_000, planningCeiling: null });
    expect(steady.snapshot.buckets.plannedKWh).toEqual(uncapped.snapshot.buckets.plannedKWh);
  });

  it('keeps the current bucket plan stable when usage changes within the hour', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 10 * 60 * 1000;
    const bucketKey = new Date(dayStart).toISOString();
    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights([0.5, 0.5, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
    });

    const first = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });
    const firstPlanned = first.snapshot.buckets.plannedKWh[first.snapshot.currentBucketIndex];

    const second = manager.update({
      planningCeiling: null,
      nowMs: now + 2 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 2 } },
      priceOptimizationEnabled: false,
    });
    const secondPlanned = second.snapshot.buckets.plannedKWh[second.snapshot.currentBucketIndex];

    expect(secondPlanned).toBeCloseTo(firstPlanned, 6);
  });

  it('preserves gross background reservation when rebuilding a locked current bucket', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 10 * 60 * 1000;
    const bucketKey = new Date(dayStart).toISOString();
    const previousPlan = Array.from({ length: 24 }, () => 1);
    const previousGross = Array.from({ length: 24 }, () => 0.2);
    previousGross[0] = 3.5;

    manager.loadState({
      dateKey,
      dayStartUtcMs: dayStart,
      plannedKWh: previousPlan,
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.2),
      plannedGrossUncontrolledKWh: previousGross,
      plannedControlledKWh: Array.from({ length: 24 }, () => 0.8),
      lastPlanBucketStartUtcMs: dayStart,
      profileUncontrolled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 1)),
        sampleCount: 14,
      },
    });

    const update = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0.1 } },
      priceOptimizationEnabled: false,
      forcePlanRebuild: true,
    });

    expect(update.snapshot.buckets.plannedKWh[0]).toBeCloseTo(previousPlan[0], 6);
    expect(update.snapshot.buckets.plannedUncontrolledKWh[0]).toBeCloseTo(0.2, 6);
    expect(update.snapshot.buckets.plannedGrossUncontrolledKWh?.[0]).toBeCloseTo(3.5, 6);
    expect(manager.exportState().plannedGrossUncontrolledKWh?.[0]).toBeCloseTo(3.5, 6);
  });

  it('backfills locked current bucket gross reservation for legacy plans without gross split', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const bucketKey = new Date(dayStart).toISOString();
    const observedGrossBackground = Array.from({ length: 24 }, () => 0);
    observedGrossBackground[0] = 3.5;

    manager.loadState({
      dateKey,
      dayStartUtcMs: dayStart,
      plannedKWh: Array.from({ length: 24 }, () => 1),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.2),
      plannedControlledKWh: Array.from({ length: 24 }, () => 0.8),
      lastPlanBucketStartUtcMs: dayStart,
      profileUncontrolled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 1)),
        sampleCount: 14,
      },
      profileObservedP50GrossUncontrolledKWh: observedGrossBackground,
      profileObservedP75GrossUncontrolledKWh: observedGrossBackground,
      profileObservedP90GrossUncontrolledKWh: observedGrossBackground,
      profileObservedGrossUncontrolledSampleCounts: Array.from({ length: 24 }, () => 30),
    });

    const update = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 10 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0.1 } },
      priceOptimizationEnabled: false,
      forcePlanRebuild: true,
    });

    expect(update.snapshot.buckets.plannedUncontrolledKWh[0]).toBeCloseTo(0.2, 6);
    expect(update.snapshot.buckets.plannedGrossUncontrolledKWh?.[0]).toBeCloseTo(3.5, 6);
    expect(manager.exportState().plannedGrossUncontrolledKWh?.[0]).toBeCloseTo(3.5, 6);
  });

  it('backfills gross reservation for frozen legacy plans without rebuilding', () => {
    const debugStructured = vi.fn();
    const manager = buildManager({ debugStructured });
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const bucketKey = new Date(dayStart).toISOString();
    const observedGrossBackground = Array.from({ length: 24 }, () => 0);
    observedGrossBackground[0] = 3.5;

    manager.loadState({
      dateKey,
      dayStartUtcMs: dayStart,
      frozen: true,
      plannedKWh: Array.from({ length: 24 }, () => 1),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.2),
      plannedControlledKWh: Array.from({ length: 24 }, () => 0.8),
      lastPlanBucketStartUtcMs: dayStart,
      profileUncontrolled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 1)),
        sampleCount: 14,
      },
      profileObservedP50GrossUncontrolledKWh: observedGrossBackground,
      profileObservedP75GrossUncontrolledKWh: observedGrossBackground,
      profileObservedP90GrossUncontrolledKWh: observedGrossBackground,
      profileObservedGrossUncontrolledSampleCounts: Array.from({ length: 24 }, () => 30),
    });

    const update = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 10 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0.2 } },
      priceOptimizationEnabled: false,
    });
    const emittedPlanDebug = debugStructured.mock.calls.some(([payload]) => (
      payload.event === 'daily_budget_plan_debug'
    ));

    expect(emittedPlanDebug).toBe(false);
    expect(update.snapshot.state.frozen).toBe(true);
    expect(update.snapshot.buckets.plannedUncontrolledKWh[0]).toBeCloseTo(0.2, 6);
    expect(update.snapshot.buckets.plannedGrossUncontrolledKWh?.[0]).toBeCloseTo(3.5, 6);
    expect(manager.exportState().plannedGrossUncontrolledKWh?.[0]).toBeCloseTo(3.5, 6);
  });

  it('refreshes partial frozen gross backfills when later samples arrive', () => {
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const bucket0 = new Date(dayStart).toISOString();
    const bucket1 = new Date(dayStart + 60 * 60 * 1000).toISOString();
    const observedGrossBackground = Array.from({ length: 24 }, () => 0);
    const grossSampleCounts = Array.from({ length: 24 }, () => 0);
    observedGrossBackground[0] = 3.5;
    grossSampleCounts[0] = 30;
    const legacyState = {
      dateKey,
      dayStartUtcMs: dayStart,
      frozen: true,
      plannedKWh: Array.from({ length: 24 }, () => 1),
      plannedUncontrolledKWh: Array.from({ length: 24 }, () => 0.2),
      plannedControlledKWh: Array.from({ length: 24 }, () => 0.8),
      lastPlanBucketStartUtcMs: dayStart,
      profileUncontrolled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 1)),
        sampleCount: 14,
      },
      profileObservedP50GrossUncontrolledKWh: observedGrossBackground,
      profileObservedP75GrossUncontrolledKWh: observedGrossBackground,
      profileObservedP90GrossUncontrolledKWh: observedGrossBackground,
      profileObservedGrossUncontrolledSampleCounts: grossSampleCounts,
    };
    const manager = buildManager();
    manager.loadState(legacyState);

    const first = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 10 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucket0]: 0.2 } },
      priceOptimizationEnabled: false,
      refreshObservedStats: false,
    });
    expect(first.snapshot.buckets.plannedGrossUncontrolledKWh?.[0]).toBeCloseTo(3.5, 6);
    expect(first.snapshot.buckets.plannedGrossUncontrolledKWh?.[1]).toBeCloseTo(0.2, 6);
    expect(manager.exportState().plannedGrossUncontrolledKWh).toBeUndefined();

    const nextGrossBackground = [...observedGrossBackground];
    const nextSampleCounts = [...grossSampleCounts];
    nextGrossBackground[1] = 2.5;
    nextSampleCounts[1] = 30;
    const reloaded = buildManager();
    reloaded.loadState({
      ...manager.exportState(),
      profileObservedP50GrossUncontrolledKWh: nextGrossBackground,
      profileObservedP75GrossUncontrolledKWh: nextGrossBackground,
      profileObservedP90GrossUncontrolledKWh: nextGrossBackground,
      profileObservedGrossUncontrolledSampleCounts: nextSampleCounts,
    });

    const second = reloaded.update({
      planningCeiling: null,
      nowMs: dayStart + 70 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucket0]: 1, [bucket1]: 0.2 } },
      priceOptimizationEnabled: false,
      refreshObservedStats: false,
    });

    expect(second.snapshot.buckets.plannedGrossUncontrolledKWh?.[0]).toBeCloseTo(3.5, 6);
    expect(second.snapshot.buckets.plannedGrossUncontrolledKWh?.[1]).toBeCloseTo(2.5, 6);
  });

  it('preserves planned values for past buckets when rebuilding', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 1, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 2.5 * 60 * 60 * 1000;
    const bucketKey0 = new Date(dayStart).toISOString();
    const bucketKey1 = new Date(dayStart + 60 * 60 * 1000).toISOString();
    const previousPlan = Array.from({ length: 24 }, (_, index) => (index === 0 ? 0.5 : 1));

    manager.loadState({
      dateKey,
      dayStartUtcMs: dayStart,
      plannedKWh: previousPlan,
      profileUncontrolled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 1)),
        sampleCount: 14,
      },
    });

    const update = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey0]: 2, [bucketKey1]: 1.5 } },
      priceOptimizationEnabled: false,
      forcePlanRebuild: true,
    });

    expect(update.snapshot.buckets.plannedKWh[0]).toBeCloseTo(previousPlan[0], 6);
    expect(update.snapshot.buckets.plannedKWh[1]).toBeCloseTo(previousPlan[1], 6);
  });

  it('reports exempt usage in budget numbers without freezing the plan on exempt-only overage', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 4 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 30 * 60 * 1000;
    const bucketKey = new Date(dayStart).toISOString();

    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights([0.5, 0.5, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
    });

    const update = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: {
        buckets: { [bucketKey]: 2 },
        exemptBuckets: { [bucketKey]: 1 },
      },
      priceOptimizationEnabled: false,
    });

    expect(update.snapshot.state.usedNowKWh).toBeCloseTo(2, 6);
    expect(update.snapshot.state.deviationKWh).toBeGreaterThan(0);
    expect(update.snapshot.state.remainingKWh).toBeCloseTo(2, 6);
    expect(update.snapshot.state.exceeded).toBe(true);
    expect(update.snapshot.state.frozen).toBe(false);
    expect(manager.exportState().frozen).toBe(false);
    expect(manager.exportState().lastUsedNowKWh).toBeCloseTo(1, 6);
  });

  it('updates the learned profile on day rollover', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 8 });
    const previousKey = '2024-01-14';
    const previousStart = getDateKeyStartMs(previousKey, TZ);
    const previousBucketKey = new Date(previousStart).toISOString();
    manager.loadState({
      dateKey: previousKey,
      dayStartUtcMs: previousStart,
      profileUncontrolled: {
        weights: buildDefaultProfile(),
        sampleCount: 0,
      },
      profileControlled: {
        weights: buildDefaultProfile(),
        sampleCount: 0,
      },
      profileControlledShare: 0,
      profileSampleCount: 0,
    });
    manager.update({
      planningCeiling: null,
      nowMs: Date.UTC(2024, 0, 15, 1, 0),
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [previousBucketKey]: 4 } },
      priceOptimizationEnabled: false,
    });
    const nextState = manager.exportState();
    expect(nextState.profileSampleCount).toBe(1);
    expect(nextState.profileUncontrolled?.sampleCount).toBe(1);
    expect(nextState.profileUncontrolled?.weights[0]).toBeCloseTo(1, 3);
  });

  it('learns controlled and uncontrolled profiles separately', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 8 });
    const previousKey = '2024-01-14';
    const previousStart = getDateKeyStartMs(previousKey, TZ);
    const bucketKey0 = new Date(previousStart).toISOString();
    const bucketKey1 = new Date(previousStart + 60 * 60 * 1000).toISOString();
    manager.loadState({
      dateKey: previousKey,
      dayStartUtcMs: previousStart,
      profileUncontrolled: {
        weights: buildDefaultProfile(),
        sampleCount: 0,
      },
      profileControlled: {
        weights: buildDefaultProfile(),
        sampleCount: 0,
      },
      profileControlledShare: 0,
      profileSampleCount: 0,
    });

    manager.update({
      planningCeiling: null,
      nowMs: Date.UTC(2024, 0, 15, 1, 0),
      timeZone: TZ,
      settings,
      powerTracker: {
        buckets: { [bucketKey0]: 2, [bucketKey1]: 2 },
        controlledBuckets: { [bucketKey0]: 0, [bucketKey1]: 2 },
      },
      priceOptimizationEnabled: false,
    });

    const nextState = manager.exportState();
    expect(nextState.profileSampleCount).toBe(1);
    expect(nextState.profileControlledShare).toBeCloseTo(0.5, 4);
    expect(nextState.profileUncontrolled?.weights[0]).toBeCloseTo(1, 4);
    expect(nextState.profileUncontrolled?.weights[1]).toBeCloseTo(0, 4);
    expect(nextState.profileControlled?.weights[0]).toBeCloseTo(0, 4);
    expect(nextState.profileControlled?.weights[1]).toBeCloseTo(1, 4);
  });

  it('keeps learned profile allocation independent from unmanaged reserve mode', () => {
    const manager = buildManager();
    const splitState = {
      profileUncontrolled: {
        weights: normalizeWeights([1, 0, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
      profileControlled: {
        weights: normalizeWeights([0, 1, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
      profileControlledShare: 0.5,
      profileSampleCount: 14,
    };
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 30 * 60 * 1000;
    const bucketKey0 = new Date(dayStart).toISOString();

    manager.loadState(splitState);
    manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings: buildSettings({ dailyBudgetKWh: 8, controlledUsageWeight: 0 }),
      powerTracker: { buckets: { [bucketKey0]: 0 } },
      priceOptimizationEnabled: false,
    });
    const balanced = manager.getSnapshot()?.buckets.plannedKWh ?? [];

    const conservativeManager = buildManager();
    conservativeManager.loadState(splitState);
    conservativeManager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings: buildSettings({ dailyBudgetKWh: 8, controlledUsageWeight: 1 }),
      powerTracker: { buckets: { [bucketKey0]: 0 } },
      priceOptimizationEnabled: false,
    });
    const conservative = conservativeManager.getSnapshot()?.buckets.plannedKWh ?? [];

    expect(balanced[0]).toBeCloseTo(conservative[0], 6);
    expect(balanced[1]).toBeCloseTo(conservative[1], 6);
  });

  it('falls back to total usage when controlled data is missing', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 8 });
    const previousKey = '2024-01-14';
    const previousStart = getDateKeyStartMs(previousKey, TZ);
    const bucketKey0 = new Date(previousStart).toISOString();
    const bucketKey1 = new Date(previousStart + 60 * 60 * 1000).toISOString();
    manager.loadState({
      dateKey: previousKey,
      dayStartUtcMs: previousStart,
      profileUncontrolled: {
        weights: buildDefaultProfile(),
        sampleCount: 0,
      },
      profileControlled: {
        weights: buildDefaultProfile(),
        sampleCount: 0,
      },
      profileControlledShare: 0,
      profileSampleCount: 0,
    });

    manager.update({
      planningCeiling: null,
      nowMs: Date.UTC(2024, 0, 15, 1, 0),
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey0]: 3, [bucketKey1]: 1 } },
      priceOptimizationEnabled: false,
    });

    const nextState = manager.exportState();
    expect(nextState.profileUncontrolled?.weights[0]).toBeCloseTo(0.75, 4);
    expect(nextState.profileUncontrolled?.weights[1]).toBeCloseTo(0.25, 4);
    expect(nextState.profileControlledShare).toBeCloseTo(0, 4);
  });

  it('skips learning when previous day data is unreliable', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 8 });
    const previousKey = '2024-01-14';
    const previousStart = getDateKeyStartMs(previousKey, TZ);
    const bucketKey0 = new Date(previousStart).toISOString();
    const previousWeights = normalizeWeights([2, 1, ...Array.from({ length: 22 }, () => 0)]);
    manager.loadState({
      dateKey: previousKey,
      dayStartUtcMs: previousStart,
      profileUncontrolled: {
        weights: previousWeights,
        sampleCount: 3,
      },
      profileControlled: {
        weights: buildDefaultProfile(),
        sampleCount: 0,
      },
      profileControlledShare: 0,
      profileSampleCount: 3,
    });

    manager.update({
      planningCeiling: null,
      nowMs: Date.UTC(2024, 0, 15, 1, 0),
      timeZone: TZ,
      settings,
      powerTracker: {
        buckets: { [bucketKey0]: 4 },
        unreliablePeriods: [
          { start: previousStart + 10 * 60 * 1000, end: previousStart + 20 * 60 * 1000 },
        ],
      },
      priceOptimizationEnabled: false,
    });

    const nextState = manager.exportState();
    expect(nextState.profileSampleCount).toBe(3);
    expect(nextState.profileUncontrolled?.weights).toEqual(previousWeights);
  });
});

describe('daily budget price shaping', () => {
  it('weights cheaper hours higher within clamp limits', () => {
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const bucketStartUtcMs = [dayStart, dayStart + 60 * 60 * 1000];
    const priceData = {
      prices: [
        { startsAt: new Date(bucketStartUtcMs[0]).toISOString(), total: 10, isCheap: false, isExpensive: false },
        { startsAt: new Date(bucketStartUtcMs[1]).toISOString(), total: 100, isCheap: false, isExpensive: false },
      ],
    };
    const result = buildPriceFactors(bucketStartUtcMs, 0, priceData, true, true);
    expect(result.priceShapingActive).toBe(true);
    expect(result.priceFactors?.[0]).toBeGreaterThan(result.priceFactors?.[1] ?? 0);
    expect(result.priceFactors?.[0]).toBeLessThanOrEqual(1.3);
    expect(result.priceFactors?.[0]).toBeGreaterThanOrEqual(0.7);
  });

  it('shapes the day plan on the planning price while publishing money prices on total', () => {
    const manager = buildManager();
    const settings = buildSettings({
      dailyBudgetKWh: 10,
      priceShapingEnabled: true,
      priceShapingFlexShare: 0.5,
    });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 30 * 60 * 1000;
    const bucketKey0 = new Date(dayStart).toISOString();
    const surplusIndex = 12;
    // Flat totals ⇒ zero total-based shaping signal; the only spread comes from
    // the surplus bucket's planning price.
    const combinedPrices = {
      prices: Array.from({ length: 24 }, (_, index) => ({
        startsAt: new Date(dayStart + index * 60 * 60 * 1000).toISOString(),
        total: 100,
        ...(index === surplusIndex ? { budgetPrice: 10 } : {}),
        isCheap: false,
        isExpensive: false,
      })),
    };

    const { snapshot } = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey0]: 0 } },
      combinedPrices,
      priceOptimizationEnabled: true,
    });

    // Money surface: the published per-bucket price stays the import total.
    expect(snapshot.buckets.price).toEqual(Array.from({ length: 24 }, () => 100));
    // Planning surface: shaping favours the planning-cheap bucket.
    expect(snapshot.state.priceShapingActive).toBe(true);
    expect(snapshot.buckets.priceFactor?.[surplusIndex]).toBeCloseTo(1.3, 6);
    expect(snapshot.buckets.priceFactor?.[surplusIndex + 1]).toBeCloseTo(1, 6);
    // And the planned allocation actually moves energy into that bucket.
    const planned = snapshot.buckets.plannedKWh;
    expect(planned[surplusIndex]).toBeGreaterThan(planned[surplusIndex + 1]);
  });

  it('carries the effective price shaping flex share in the day price data', () => {
    const settings = buildSettings({
      dailyBudgetKWh: 10,
      priceShapingEnabled: true,
      priceShapingFlexShare: 0.5,
    });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const bucketKey0 = new Date(dayStart).toISOString();
    const combinedPrices = {
      prices: Array.from({ length: 24 }, (_, index) => ({
        startsAt: new Date(dayStart + index * 60 * 60 * 1000).toISOString(),
        total: 100 + index * 10,
        isCheap: false,
        isExpensive: false,
      })),
    };

    const context = buildDayContext(dayStart + 32 * 60 * 1000, TZ, { buckets: { [bucketKey0]: 0 } });
    const priceData = buildPriceData(context, settings, combinedPrices, true);
    expect(priceData.priceSpreadFactor).toBeGreaterThan(0);
    expect(priceData.effectivePriceShapingFlexShare).toBeCloseTo(settings.priceShapingFlexShare, 6);
  });
});

describe('daily budget advanced weighting integration', () => {
  const buildSplitState = () => ({
    profileUncontrolled: {
      weights: normalizeWeights([1, 0, ...Array.from({ length: 22 }, () => 0)]),
      sampleCount: 14,
    },
    profileControlled: {
      weights: normalizeWeights([0, 1, ...Array.from({ length: 22 }, () => 0)]),
      sampleCount: 14,
    },
    profileControlledShare: 0.5,
    profileSampleCount: 14,
    profileSplitSampleCount: 14,
    // Seed explicit observed hour maxima for split caps.
    profileObservedMaxUncontrolledKWh: [1, ...Array.from({ length: 23 }, () => 0)],
    profileObservedMaxControlledKWh: [0, 2, ...Array.from({ length: 22 }, () => 0)],
  });

  const buildHourlyPrices = (dayStartUtcMs: number, values: number[]) => (
    values.map((total, hour) => ({
      startsAt: new Date(dayStartUtcMs + hour * 60 * 60 * 1000).toISOString(),
      total,
      isCheap: false,
      isExpensive: false,
    }))
  );

  it('caps budgeted uncontrolled load by observed peak when controlled weight is 0', () => {
    const manager = buildManager();
    const settings = buildSettings({
      dailyBudgetKWh: 10,
      controlledUsageWeight: 0,
    });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const now = dayStart + 5 * 60 * 1000;
    const currentBucketKey = new Date(dayStart).toISOString();
    manager.loadState(buildSplitState());

    const update = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [currentBucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });

    const plannedUncontrolled = update.snapshot.buckets.plannedUncontrolledKWh ?? [];
    expect(Math.max(...plannedUncontrolled)).toBeLessThanOrEqual(1.2 + 1e-6);
  });

  it('caps budgeted controlled load by observed peak when controlled weight is 1', () => {
    const manager = buildManager();
    const settings = buildSettings({
      dailyBudgetKWh: 10,
      controlledUsageWeight: 1,
    });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const now = dayStart + 5 * 60 * 1000;
    const currentBucketKey = new Date(dayStart).toISOString();
    manager.loadState(buildSplitState());

    const update = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [currentBucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });

    const plannedControlled = update.snapshot.buckets.plannedControlledKWh ?? [];
    expect(Math.max(...plannedControlled)).toBeLessThanOrEqual(2.4 + 1e-6);
  });

  it('uses full configured price flex for non-flat price ranges', () => {
    const manager = buildManager();
    const settings = buildSettings({
      dailyBudgetKWh: 24,
      controlledUsageWeight: 1,
      priceShapingEnabled: true,
      priceShapingFlexShare: 1,
    });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const now = dayStart + 5 * 60 * 1000;
    const currentBucketKey = new Date(dayStart).toISOString();

    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 0)),
        sampleCount: 14,
      },
      profileControlled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 1)),
        sampleCount: 14,
      },
      profileControlledShare: 1,
      profileSampleCount: 14,
      profileSplitSampleCount: 14,
    });

    const lowSpreadPrices = Array.from({ length: 24 }, (_, hour) => 100 + hour * 0.5);
    const highSpreadPrices = Array.from({ length: 24 }, (_, hour) => 20 + hour * 10);

    const lowSpreadUpdate = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [currentBucketKey]: 0 } },
      combinedPrices: { prices: buildHourlyPrices(dayStart, lowSpreadPrices) },
      priceOptimizationEnabled: true,
      forcePlanRebuild: true,
    });
    const lowSpreadPlanned = lowSpreadUpdate.snapshot.buckets.plannedKWh;
    const lowSpreadDelta = lowSpreadPlanned[0] - lowSpreadPlanned[23];

    const highSpreadUpdate = manager.update({
      planningCeiling: null,
      nowMs: now + 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [currentBucketKey]: 0 } },
      combinedPrices: { prices: buildHourlyPrices(dayStart, highSpreadPrices) },
      priceOptimizationEnabled: true,
      forcePlanRebuild: true,
    });
    const highSpreadPlanned = highSpreadUpdate.snapshot.buckets.plannedKWh;
    const highSpreadDelta = highSpreadPlanned[0] - highSpreadPlanned[23];

    expect(lowSpreadDelta).toBeGreaterThan(0);
    expect(highSpreadDelta).toBeCloseTo(lowSpreadDelta, 6);
  });

  it('reshapes the plan at the next update once the prices change, and only then', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 24, priceShapingEnabled: true, priceShapingFlexShare: 1 });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const currentBucketKey = new Date(dayStart).toISOString();
    const rising = buildHourlyPrices(dayStart, Array.from({ length: 24 }, (_, hour) => 20 + hour * 10));
    const falling = buildHourlyPrices(dayStart, Array.from({ length: 24 }, (_, hour) => 250 - hour * 10));
    const updateAt = (minute: number, prices: ReturnType<typeof buildHourlyPrices>) => manager.update({
      planningCeiling: null,
      nowMs: dayStart + minute * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [currentBucketKey]: 0 } },
      combinedPrices: { prices },
      priceOptimizationEnabled: true,
    }).snapshot.buckets.plannedKWh;

    const first = updateAt(5, rising);
    expect(first[1]).toBeGreaterThan(first[23]);
    expect(updateAt(6, rising)).toEqual(first);

    const reshaped = updateAt(7, falling);
    expect(reshaped[1]).toBeLessThan(reshaped[23]);
    expect(updateAt(8, falling)).toEqual(reshaped);
  });
});

describe('daily budget migration and defaults', () => {
  it('does not apply observed-peak caps when legacy state has no observed max arrays', () => {
    const manager = buildManager();
    const settings = buildSettings({
      dailyBudgetKWh: 8,
      controlledUsageWeight: 1,
    });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 5 * 60 * 1000;
    const bucketKey = new Date(dayStart).toISOString();

    // Intentionally omit profileObservedMax* to simulate migrated legacy state.
    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 0)),
        sampleCount: 14,
      },
      profileControlled: {
        weights: normalizeWeights([0, 1, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
      profileControlledShare: 1,
      profileSampleCount: 14,
      profileSplitSampleCount: 14,
    });

    const update = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });

    const plannedControlled = update.snapshot.buckets.plannedControlledKWh ?? [];
    expect(plannedControlled[1]).toBeGreaterThan(7.9);

    const exported = manager.exportState();
    expect(exported.profileObservedMaxUncontrolledKWh).toHaveLength(24);
    expect(exported.profileObservedMaxControlledKWh).toHaveLength(24);
  });
});

describe('daily budget stale-plan and split persistence', () => {
  const buildHourlyRolloverSplitScenario = () => {
    const settings = buildSettings({
      dailyBudgetKWh: 10,
      controlledUsageWeight: 1,
      priceShapingEnabled: true,
      priceShapingFlexShare: 1,
    });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 10)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const firstNow = dayStart + 10 * 60 * 1000;
    const secondNow = dayStart + 70 * 60 * 1000;
    const firstBucketKey = new Date(dayStart).toISOString();
    const secondBucketKey = new Date(dayStart + 60 * 60 * 1000).toISOString();
    const powerTracker = { buckets: { [firstBucketKey]: 0, [secondBucketKey]: 0 } };
    const prices = [
      10,
      100,
      ...Array.from({ length: 22 }, () => 100),
    ].map((total, hour) => ({
      startsAt: new Date(dayStart + hour * 60 * 60 * 1000).toISOString(),
      total,
      isCheap: false,
      isExpensive: false,
    }));
    const initialState = {
      profileUncontrolled: {
        weights: normalizeWeights([1, 1, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
      profileControlled: {
        weights: normalizeWeights([1, 1, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
      profileControlledShare: 0.5,
      profileSampleCount: 14,
      profileSplitSampleCount: 14,
    };
    return {
      settings,
      initialState,
      firstNow,
      secondNow,
      powerTracker,
      combinedPrices: { prices },
    };
  };

  it('does not freeze from a stale plan when last plan bucket is outside current day', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 100 });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 30)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 30 * 60 * 1000;
    const bucketKey = new Date(dayStart).toISOString();

    manager.loadState({
      dateKey,
      dayStartUtcMs: dayStart,
      plannedKWh: Array.from({ length: 24 }, () => 0.1),
      lastPlanBucketStartUtcMs: dayStart - 60 * 60 * 1000,
      profileUncontrolled: {
        weights: buildDefaultProfile(),
        sampleCount: 14,
      },
      profileControlled: {
        weights: buildDefaultProfile(),
        sampleCount: 14,
      },
      profileControlledShare: 0,
      profileSampleCount: 14,
      profileSplitSampleCount: 14,
    });

    const update = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 1 } },
      priceOptimizationEnabled: false,
    });

    expect(update.snapshot.state.frozen).toBe(false);
    expect(update.snapshot.buckets.plannedKWh[0]).toBeGreaterThan(0.1);
  });

  it('keeps planned controlled/uncontrolled split stable when plan is not rebuilt', () => {
    const manager = buildManager();
    const settings = buildSettings({
      dailyBudgetKWh: 10,
      controlledUsageWeight: 0,
    });
    const dateKey = getDateKeyInTimeZone(new Date(Date.UTC(2024, 0, 15, 0, 10)), TZ);
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 10 * 60 * 1000;
    const bucketKey = new Date(dayStart).toISOString();

    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 1)),
        sampleCount: 14,
      },
      profileControlled: {
        weights: normalizeWeights(Array.from({ length: 24 }, () => 0)),
        sampleCount: 14,
      },
      profileControlledShare: 0,
      profileSampleCount: 14,
      profileSplitSampleCount: 14,
      profileObservedMinControlledKWh: [2, ...Array.from({ length: 23 }, () => 0)],
    });

    const first = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });
    const firstControlled = first.snapshot.buckets.plannedControlledKWh ?? [];
    const firstUncontrolled = first.snapshot.buckets.plannedUncontrolledKWh ?? [];

    const second = manager.update({
      planningCeiling: null,
      nowMs: now + 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });
    const secondControlled = second.snapshot.buckets.plannedControlledKWh ?? [];
    const secondUncontrolled = second.snapshot.buckets.plannedUncontrolledKWh ?? [];

    expect(secondControlled[0]).toBeCloseTo(firstControlled[0], 6);
    expect(secondUncontrolled[0]).toBeCloseTo(firstUncontrolled[0], 6);
  });

  it('keeps planned controlled/uncontrolled split stable for past buckets after an hourly rebuild', () => {
    const scenario = buildHourlyRolloverSplitScenario();
    const manager = buildManager();
    manager.loadState(scenario.initialState);

    const first = manager.update({
      planningCeiling: null,
      nowMs: scenario.firstNow,
      timeZone: TZ,
      settings: scenario.settings,
      powerTracker: scenario.powerTracker,
      combinedPrices: scenario.combinedPrices,
      priceOptimizationEnabled: true,
    });
    const firstControlled = first.snapshot.buckets.plannedControlledKWh ?? [];
    const firstUncontrolled = first.snapshot.buckets.plannedUncontrolledKWh ?? [];

    const second = manager.update({
      planningCeiling: null,
      nowMs: scenario.secondNow,
      timeZone: TZ,
      settings: scenario.settings,
      powerTracker: scenario.powerTracker,
      combinedPrices: scenario.combinedPrices,
      priceOptimizationEnabled: true,
    });
    const secondControlled = second.snapshot.buckets.plannedControlledKWh ?? [];
    const secondUncontrolled = second.snapshot.buckets.plannedUncontrolledKWh ?? [];

    expect(second.snapshot.buckets.plannedKWh[0]).toBeCloseTo(first.snapshot.buckets.plannedKWh[0], 6);
    expect(secondControlled[0]).toBeCloseTo(firstControlled[0], 6);
    expect(secondUncontrolled[0]).toBeCloseTo(firstUncontrolled[0], 6);
  });

  it('keeps planned controlled/uncontrolled split stable after exporting and reloading manager state', () => {
    const scenario = buildHourlyRolloverSplitScenario();
    const firstManager = buildManager();
    firstManager.loadState(scenario.initialState);

    const first = firstManager.update({
      planningCeiling: null,
      nowMs: scenario.firstNow,
      timeZone: TZ,
      settings: scenario.settings,
      powerTracker: scenario.powerTracker,
      combinedPrices: scenario.combinedPrices,
      priceOptimizationEnabled: true,
    });
    const firstControlled = first.snapshot.buckets.plannedControlledKWh ?? [];
    const firstUncontrolled = first.snapshot.buckets.plannedUncontrolledKWh ?? [];
    const exported = firstManager.exportState();

    expect(exported.plannedControlledKWh?.[0]).toBeCloseTo(firstControlled[0], 6);
    expect(exported.plannedUncontrolledKWh?.[0]).toBeCloseTo(firstUncontrolled[0], 6);

    const reloadedManager = buildManager();
    reloadedManager.loadState(exported);
    const second = reloadedManager.update({
      planningCeiling: null,
      nowMs: scenario.secondNow,
      timeZone: TZ,
      settings: scenario.settings,
      powerTracker: scenario.powerTracker,
      combinedPrices: scenario.combinedPrices,
      priceOptimizationEnabled: true,
    });
    const secondControlled = second.snapshot.buckets.plannedControlledKWh ?? [];
    const secondUncontrolled = second.snapshot.buckets.plannedUncontrolledKWh ?? [];

    expect(second.snapshot.buckets.plannedKWh[0]).toBeCloseTo(first.snapshot.buckets.plannedKWh[0], 6);
    expect(secondControlled[0]).toBeCloseTo(firstControlled[0], 6);
    expect(secondUncontrolled[0]).toBeCloseTo(firstUncontrolled[0], 6);
  });
});

describe('daily budget preview', () => {
  it('builds a tomorrow preview without a current bucket', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 24 });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const preview = manager.buildPreview(dayStart, TZ, settings, {
      combinedPrices: null,
      priceOptimizationEnabled: false,
      planningCeiling: null,
    }).snapshot;

    expect(preview.currentBucketIndex).toBe(-1);
    expect(preview.state.allowedNowKWh).toBe(0);
    const plannedTotal = preview.buckets.plannedKWh.reduce((sum, value) => sum + value, 0);
    expect(plannedTotal).toBeCloseTo(settings.dailyBudgetKWh, 6);
  });

  it('includes gross background reserves in tomorrow preview plans', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 12 });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const flatProfile = normalizeWeights(Array.from({ length: 24 }, () => 1));
    const observedGrossBackground = Array.from({ length: 24 }, () => 0.2);

    manager.loadState({
      profileUncontrolled: {
        weights: flatProfile,
        sampleCount: 30,
      },
      profileControlled: {
        weights: flatProfile,
        sampleCount: 30,
      },
      profileControlledShare: 0,
      profileSampleCount: 30,
      profileSplitSampleCount: 30,
      profileObservedP50GrossUncontrolledKWh: observedGrossBackground,
      profileObservedP75GrossUncontrolledKWh: observedGrossBackground,
      profileObservedP90GrossUncontrolledKWh: observedGrossBackground,
      profileObservedGrossUncontrolledSampleCounts: Array.from({ length: 24 }, () => 30),
    });

    const preview = manager.buildPreview(dayStart, TZ, settings, {
      combinedPrices: null,
      priceOptimizationEnabled: false,
      planningCeiling: null,
    }).snapshot;

    expect(preview.buckets.plannedUncontrolledKWh[0]).toBeGreaterThan(0.2);
    expect(preview.buckets.plannedGrossUncontrolledKWh).toHaveLength(preview.buckets.plannedKWh.length);
    expect(preview.buckets.plannedGrossUncontrolledKWh?.[0]).toBeCloseTo(0.2, 6);
  });
});

describe('daily budget exceeded state', () => {
  it('freezes when usage exceeds the allowed curve', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 1 });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const bucketKey = new Date(dayStart).toISOString();
    const update = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 10 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 2 } },
      priceOptimizationEnabled: false,
    });
    expect(update.snapshot.state.exceeded).toBe(true);
    expect(update.snapshot.state.frozen).toBe(true);
  });

  it('unfreezes once usage returns under plan', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const bucketKey = new Date(dayStart).toISOString();
    const nextBucketKey = new Date(dayStart + 60 * 60 * 1000).toISOString();

    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights([0.5, 0.5, ...Array.from({ length: 22 }, () => 0)]),
        sampleCount: 14,
      },
    });

    manager.update({
      planningCeiling: null,
      nowMs: dayStart + 5 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });

    const overUpdate = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 30 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 6 } },
      priceOptimizationEnabled: false,
    });
    expect(overUpdate.snapshot.state.frozen).toBe(true);

    const underUpdate = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 60 * 60 * 1000 + 12 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 6, [nextBucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });

    expect(underUpdate.snapshot.state.frozen).toBe(false);
  });

  it('keeps the current-hour allocation across an unfreeze that spanned an hour transition', () => {
    // Regression: unfreezing used to null the current-hour lock, so the next
    // rebuild re-spread `budget - used` across ALL remaining hours including the
    // one in progress, collapsing it to `used + a marginal share` right after an
    // overrun (and, via a stale lock persisted during the freeze, on the first
    // rebuild after an app restart).
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const hour = 60 * 60 * 1000;
    const bucketKey = (index: number) => new Date(dayStart + index * hour).toISOString();

    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights([0.4, 0.4, 0.2, ...Array.from({ length: 21 }, () => 0)]),
        sampleCount: 14,
      },
    });

    // 00:05 — plan builds: h0=4, h1=4, h2=2; lock = hour 0.
    manager.update({
      planningCeiling: null,
      nowMs: dayStart + 5 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey(0)]: 0 } },
      priceOptimizationEnabled: false,
    });

    // 00:30 — usage runs ahead of the allowance: freeze (no rebuilds from here).
    const frozenUpdate = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 30 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey(0)]: 5 } },
      priceOptimizationEnabled: false,
    });
    expect(frozenUpdate.snapshot.state.frozen).toBe(true);
    const frozenPlan = frozenUpdate.snapshot.buckets.plannedKWh;
    expect(frozenPlan[1]).toBeCloseTo(4, 6);

    // 01:30 — hour transition happened WHILE frozen (lock stale at hour 0);
    // the allowance ramp has caught up, so this update unfreezes.
    const unfreezeUpdate = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 90 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey(0)]: 5, [bucketKey(1)]: 0 } },
      priceOptimizationEnabled: false,
    });
    expect(unfreezeUpdate.snapshot.state.frozen).toBe(false);

    // 01:36 — first rebuild after the unfreeze: the hour in progress keeps its
    // planned allocation; only future hours re-spread the remaining budget.
    const rebuildUpdate = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 96 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey(0)]: 5, [bucketKey(1)]: 0 } },
      priceOptimizationEnabled: false,
    });
    const rebuiltPlan = rebuildUpdate.snapshot.buckets.plannedKWh;
    expect(rebuildUpdate.snapshot.state.frozen).toBe(false);
    expect(rebuiltPlan[1]).toBeCloseTo(frozenPlan[1], 6);
    expect(rebuiltPlan[2]).toBeCloseTo(1, 6);
    expect(manager.exportState().lastPlanBucketStartUtcMs).toBe(dayStart + hour);
  });

  it('re-spreads future hours on the first update after an unfreeze even when the last rebuild is fresh', () => {
    // Regression for the trigger gap: per-sample usage deltas stay below the
    // usage-change rebuild threshold, so with the current-hour lock kept an
    // unfreeze less than an hour after the last rebuild would leave the stale
    // frozen plan's future hours in place until the hourly interval. The
    // unfreeze resets the rebuild clock so the very next update re-spreads.
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 10 });
    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const hour = 60 * 60 * 1000;
    const bucketKey = (index: number) => new Date(dayStart + index * hour).toISOString();

    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights([0.4, 0.4, 0.2, ...Array.from({ length: 21 }, () => 0)]),
        sampleCount: 14,
      },
    });

    // 00:55 — plan builds (h0=4, h1=4, h2=2); the rebuild clock is FRESH.
    manager.update({
      planningCeiling: null,
      nowMs: dayStart + 55 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey(0)]: 0 } },
      priceOptimizationEnabled: false,
    });

    // 01:05 — overshoot: freeze before any hour-1 rebuild ran.
    const frozenUpdate = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 65 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey(0)]: 6 } },
      priceOptimizationEnabled: false,
    });
    expect(frozenUpdate.snapshot.state.frozen).toBe(true);

    // 01:40 — the allowance ramp caught up: unfreeze (no rebuild this update).
    const unfreezeUpdate = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 100 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey(0)]: 6, [bucketKey(1)]: 0 } },
      priceOptimizationEnabled: false,
    });
    expect(unfreezeUpdate.snapshot.state.frozen).toBe(false);

    // 01:44 — 49 min after the last rebuild, no usage movement: the interval
    // and usage triggers are both silent, so only the unfreeze's rebuild-clock
    // reset makes this update rebuild. Current hour locked, future re-spread.
    const rebuildUpdate = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 104 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey(0)]: 6, [bucketKey(1)]: 0 } },
      priceOptimizationEnabled: false,
    });
    const rebuiltPlan = rebuildUpdate.snapshot.buckets.plannedKWh;
    expect(rebuiltPlan[1]).toBeCloseTo(4, 6);
    // remaining = 10 - 6 used, fully reserved by the locked current hour:
    // the stale h2=2 must have been re-spread down, not left in place.
    expect(rebuiltPlan[2]).toBeCloseTo(0, 6);
    expect(manager.exportState().lastPlanBucketStartUtcMs).toBe(dayStart + hour);
  });

  it.each([false, true])('reallocates frozen future hours after tariff refresh (restart: %s)', (restart) => {
    let manager = buildManager();
    const dateKey = '2024-01-15';
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const hour = 3_600_000;
    const settings = buildSettings({ dailyBudgetKWh: 70 });
    const tracker = { buckets: { [new Date(dayStart).toISOString()]: 5 } };
    const params = {
      nowMs: dayStart + hour + 10 * 60_000,
      timeZone: TZ, settings, powerTracker: tracker, priceOptimizationEnabled: false,
      tariffSelected: true,
      planningCeiling: { limit: 'capacity' as const, kw: 9 },
    };
    const initial = manager.update(params).snapshot;
    expect(initial.buckets.plannedKWh.slice(2).some((kWh) => kWh > 1)).toBe(true);
    // Force budget deviation without waiting for a new hour; this freezes the existing allocations.
    const frozen = manager.update({
      ...params,
      powerTracker: { buckets: { [new Date(dayStart).toISOString()]: 12 } },
    }).snapshot;
    expect(frozen.state.frozen).toBe(true);
    if (restart) {
      const saved = manager.exportState();
      manager = buildManager();
      manager.loadState(saved);
    }

    const changed = manager.update({
      ...params,
      powerTracker: { buckets: { [new Date(dayStart).toISOString()]: 12 } },
      planningCeiling: { limit: 'capacity', kw: 1 },
    }).snapshot;
    expect(changed.state.frozen).toBe(true);
    expect(changed.buckets.plannedKWh.slice(0, 2)).toEqual(frozen.buckets.plannedKWh.slice(0, 2));
    expect(changed.buckets.plannedKWh.slice(2).every((kWh) => kWh <= 1 + 1e-6)).toBe(true);
  });

  it('recomputes future buckets from a frozen plan while keeping the current bucket locked', () => {
    const manager = buildManager();
    const settings = buildSettings({ dailyBudgetKWh: 12 });
    const dateKey = '2024-01-15';
    const dayStart = getDateKeyStartMs(dateKey, TZ);
    const now = dayStart + 70 * 60 * 1000;
    const firstBucketKey = new Date(dayStart).toISOString();
    const currentBucketKey = new Date(dayStart + 60 * 60 * 1000).toISOString();
    const previousPlan = Array.from({ length: 24 }, () => 1);
    const profileWeights = Array.from({ length: 24 }, () => 0);
    profileWeights[3] = 1;

    manager.loadState({
      dateKey,
      dayStartUtcMs: dayStart,
      plannedKWh: previousPlan,
      frozen: true,
      lastPlanBucketStartUtcMs: dayStart,
      profileUncontrolled: {
        weights: normalizeWeights(profileWeights),
        sampleCount: 14,
      },
    });

    const update = manager.update({
      planningCeiling: null,
      nowMs: now,
      timeZone: TZ,
      settings,
      powerTracker: {
        buckets: {
          [firstBucketKey]: 0.5,
          [currentBucketKey]: 0.1,
        },
      },
      priceOptimizationEnabled: false,
      forcePlanRebuild: true,
      recomputeFrozenPlan: true,
    });

    const planned = update.snapshot.buckets.plannedKWh;
    expect(planned[0]).toBeCloseTo(previousPlan[0], 6);
    expect(planned[1]).toBeCloseTo(previousPlan[1], 6);
    expect(planned[2]).toBeLessThan(0.6);
    expect(planned[3]).toBeGreaterThan(3);
    expect(update.snapshot.state.frozen).toBe(false);
  });
});

describe('daily budget profile learning math', () => {
  let manager: ReturnType<typeof buildManager>;
  const settings = buildSettings({ dailyBudgetKWh: 10 });
  const PREVIOUS_DATE_KEY = '2024-01-14';

  beforeEach(() => {
    manager = buildManager();
  });

  it('learns usage pattern from a single day', () => {
    const previousStart = getDateKeyStartMs(PREVIOUS_DATE_KEY, TZ);
    // Create bucket keys for hours 18 and 3
    const bucket18 = new Date(previousStart + 18 * 60 * 60 * 1000).toISOString();
    const bucket3 = new Date(previousStart + 3 * 60 * 60 * 1000).toISOString();

    manager.loadState({
      dateKey: PREVIOUS_DATE_KEY,
      dayStartUtcMs: previousStart,
      profileUncontrolled: {
        weights: buildDefaultProfile(),
        sampleCount: 0,
      },
    });

    // Simulate rollover with usage spike at hour 18, small usage at hour 3
    manager.update({
      planningCeiling: null,
      nowMs: Date.UTC(2024, 0, 15, 1, 0),
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucket18]: 8, [bucket3]: 1 } },
      priceOptimizationEnabled: false,
    });

    const nextState = manager.exportState();
    expect(nextState.profileSampleCount).toBe(1);
    // Hour 18 should have high weight, hour 3 should have low weight
    expect(nextState.profileUncontrolled?.weights[18]).toBeGreaterThan(nextState.profileUncontrolled?.weights[3] ?? 0);
    // With only one sample, weights should directly reflect usage pattern
    // 8 / 9 = 0.889 for hour 18, 1 / 9 = 0.111 for hour 3
    expect(nextState.profileUncontrolled?.weights[18]).toBeCloseTo(8 / 9, 3);
    expect(nextState.profileUncontrolled?.weights[3]).toBeCloseTo(1 / 9, 3);
  });

  it('averages usage patterns across multiple days using cumulative formula', () => {
    // Start with a profile weighted towards hour 10
    const initialWeights = Array.from({ length: 24 }, (_, hour) => (hour === 10 ? 1 : 0));
    manager.loadState({
      dateKey: PREVIOUS_DATE_KEY,
      dayStartUtcMs: getDateKeyStartMs(PREVIOUS_DATE_KEY, TZ),
      profileUncontrolled: {
        weights: normalizeWeights(initialWeights),
        sampleCount: 4,
      },
    });

    // New day with ALL usage at hour 20
    const previousStart = getDateKeyStartMs(PREVIOUS_DATE_KEY, TZ);
    const bucket20 = new Date(previousStart + 20 * 60 * 60 * 1000).toISOString();

    manager.update({
      planningCeiling: null,
      nowMs: Date.UTC(2024, 0, 15, 1, 0),
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucket20]: 5 } },
      priceOptimizationEnabled: false,
    });

    const nextState = manager.exportState();
    expect(nextState.profileSampleCount).toBe(5);

    // Cumulative average: (oldWeight * 4 + newWeight) / 5
    // Hour 10: (1.0 * 4 + 0) / 5 = 0.8
    // Hour 20: (0.0 * 4 + 1) / 5 = 0.2
    // After normalization, hour 10 should still be dominant
    const weights = nextState.profileUncontrolled?.weights ?? [];
    expect(weights[10]).toBeGreaterThan(weights[20]);
    // Verify the ratio: hour10 / hour20 should be approximately 4:1
    expect(weights[10] / weights[20]).toBeCloseTo(4, 0);
  });

  it('dampens single day outliers when history exists', () => {
    // Profile with 9 samples, evenly distributed
    const evenWeights = normalizeWeights(Array.from({ length: 24 }, () => 1));
    manager.loadState({
      dateKey: PREVIOUS_DATE_KEY,
      dayStartUtcMs: getDateKeyStartMs(PREVIOUS_DATE_KEY, TZ),
      profileUncontrolled: {
        weights: evenWeights,
        sampleCount: 9,
      },
    });

    // Massive outlier: single-hour usage (100 kWh) dominates the daily pattern
    const previousStart = getDateKeyStartMs(PREVIOUS_DATE_KEY, TZ);
    const bucket18 = new Date(previousStart + 18 * 60 * 60 * 1000).toISOString();

    manager.update({
      planningCeiling: null,
      nowMs: Date.UTC(2024, 0, 15, 1, 0),
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucket18]: 100 } },
      priceOptimizationEnabled: false,
    });

    const nextState = manager.exportState();
    expect(nextState.profileSampleCount).toBe(10);

    // Hour 18 should only increase by ~10% (1/10th contribution)
    // Original: 1/24, new day: 1.0, next: (1/24 * 9 + 1) / 10 = 0.1375
    // All other hours: (1/24 * 9 + 0) / 10 = 0.0375
    const weights = nextState.profileUncontrolled?.weights ?? [];
    const expectedHour18 = ((1 / 24) * 9 + 1) / 10;
    const expectedOther = ((1 / 24) * 9 + 0) / 10;
    // After normalization, hour 18 should be higher but not dominating
    expect(weights[18]).toBeGreaterThan(weights[0]);
    // The ratio should be approximately expectedHour18 / expectedOther ≈ 3.67
    expect(weights[18] / weights[0]).toBeCloseTo(expectedHour18 / expectedOther, 1);
  });
});

describe('daily budget plan allocation math', () => {
  let manager: ReturnType<typeof buildManager>;
  const settings = buildSettings({ dailyBudgetKWh: 10 });
  const PRECISION_EPSILON = 1e-6;

  beforeEach(() => {
    manager = buildManager();
  });

  it('distributes remaining budget proportionally to profile weights', () => {
    // Profile with weights concentrated in first 3 hours: [0.5, 0.3, 0.2]
    const weights = [0.5, 0.3, 0.2, ...Array.from({ length: 21 }, () => 0)];
    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights(weights),
        sampleCount: 14,
      },
    });

    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const bucketKey = new Date(dayStart).toISOString();

    const update = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 5 * 60 * 1000, // 5 minutes into first bucket
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0 } },
      priceOptimizationEnabled: false,
    });

    const planned = update.snapshot.buckets.plannedKWh;
    // Should distribute 10 kWh as [5, 3, 2] based on weights
    expect(planned[0]).toBeCloseTo(5, 1);
    expect(planned[1]).toBeCloseTo(3, 1);
    expect(planned[2]).toBeCloseTo(2, 1);
  });

  it('redistributes overflow when capacity cap is hit', () => {
    // Profile wants 80% in first hour (8 kWh) but cap is 2 kWh
    const weights = [0.8, 0.1, 0.1, ...Array.from({ length: 21 }, () => 0)];
    manager.loadState({
      profileUncontrolled: {
        weights: normalizeWeights(weights),
        sampleCount: 14,
      },
    });

    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    const bucketKey = new Date(dayStart).toISOString();

    const update = manager.update({
      nowMs: dayStart + 5 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0 } },
      priceOptimizationEnabled: false,
      planningCeiling: { limit: 'capacity', kw: 2 },
    });

    const planned = update.snapshot.buckets.plannedKWh;
    // Hour 0 should be capped at 2 kWh (with tolerance for floating point)
    expect(planned[0]).toBeLessThanOrEqual(2 + PRECISION_EPSILON);
    // Total should still sum to budget
    const total = planned.reduce((sum, value) => sum + value, 0);
    expect(total).toBeCloseTo(10, 1);
  });

  it('uses blended weights for future buckets when previous plan exists', () => {
    const settings = buildSettings({ dailyBudgetKWh: 24 });
    // Flat profile: 1 kWh per hour
    const flatWeights = normalizeWeights(Array.from({ length: 24 }, () => 1));
    // Previous plan with 2 kWh at hour 10, 1 kWh elsewhere
    const previousPlan = Array.from({ length: 24 }, (_, i) => (i === 10 ? 2 : 1));
    // Flat plan would allocate 1 kWh per hour (24 kWh / 24 hours)
    const flatPlanHour10 = 1;
    // Previous plan has 2 kWh at hour 10
    const previousPlanHour10 = 2;
    // The implementation blends normalized weight distributions derived from the
    // previous plan with newly computed weights, then scales to the remaining budget.
    // This causes hour 10 to land between the flat and previous allocations,
    // biased towards the previous plan due to the 70/30 blend ratio.

    const dayStart = getDateKeyStartMs('2024-01-15', TZ);
    manager.loadState({
      dateKey: '2024-01-15',
      dayStartUtcMs: dayStart,
      plannedKWh: previousPlan,
      profileUncontrolled: {
        weights: flatWeights,
        sampleCount: 14,
      },
    });

    const bucketKey = new Date(dayStart).toISOString();
    const update = manager.update({
      planningCeiling: null,
      nowMs: dayStart + 5 * 60 * 1000,
      timeZone: TZ,
      settings,
      powerTracker: { buckets: { [bucketKey]: 0 } },
      priceOptimizationEnabled: false,
      forcePlanRebuild: true,
    });

    const planned = update.snapshot.buckets.plannedKWh;
    // Hour 10 should be blended: strictly between flat (1) and previous (2)
    // The 70/30 blend means it should be closer to 2 than to 1
    expect(planned[10]).toBeGreaterThan(flatPlanHour10);
    expect(planned[10]).toBeLessThan(previousPlanHour10);
    // Verify it's closer to previous than to flat (due to 70/30 weighting)
    const distanceToFlat = planned[10] - flatPlanHour10;
    const distanceToPrevious = previousPlanHour10 - planned[10];
    expect(distanceToFlat).toBeGreaterThan(distanceToPrevious);
  });
});

describe('daily budget default profile shape', () => {
  const profile = buildDefaultProfile();

  it('has evening peak higher than night hours', () => {
    expect(profile).toHaveLength(24);
    // Hour 19 (7 PM) should be higher than hour 3 (3 AM)
    expect(profile[19]).toBeGreaterThan(profile[3] * 1.5);
  });

  it('has morning peak higher than night hours', () => {
    // Hour 7 (7 AM) should be higher than hour 3 (3 AM)
    expect(profile[7]).toBeGreaterThan(profile[3]);
  });

  it('has highest weight in evening hours', () => {
    // Find the maximum weight and its index
    const maxWeight = Math.max(...profile);
    const maxIndex = profile.indexOf(maxWeight);
    // Peak should be in evening hours (17-22)
    expect(maxIndex).toBeGreaterThanOrEqual(17);
    expect(maxIndex).toBeLessThanOrEqual(22);
  });

  it('observedGrossBackgroundKwh returns the learned p50 gross reserve for a local hour-of-day', () => {
    const manager = buildManager();
    manager.loadState({
      profileObservedP50GrossUncontrolledKWh: Array.from({ length: 24 }, (_, h) => h * 0.1),
      profileObservedGrossUncontrolledSampleCounts: Array.from({ length: 24 }, () => 30),
    });
    expect(manager.observedGrossBackgroundKwh(12)).toBeCloseTo(1.2, 9);
    expect(manager.observedGrossBackgroundKwh(0)).toBe(0); // learned zero (30 samples) is a real value
  });

  it('observedGrossBackgroundKwh returns undefined for an hour with no learned samples (seeded fallback)', () => {
    const manager = buildManager();
    manager.loadState({
      profileObservedP50GrossUncontrolledKWh: Array.from({ length: 24 }, () => 0), // zero-seeded fallback
      profileObservedGrossUncontrolledSampleCounts: Array.from({ length: 24 }, () => 0), // but no samples
    });
    expect(manager.observedGrossBackgroundKwh(12)).toBeUndefined();
  });

  it('observedGrossBackgroundKwh returns undefined when no gross-background profile is learned', () => {
    expect(buildManager().observedGrossBackgroundKwh(12)).toBeUndefined();
  });
});

describe('daily budget profile learning with the budget off', () => {
  const PREVIOUS_DATE_KEY = '2024-01-14';
  const previousStart = getDateKeyStartMs(PREVIOUS_DATE_KEY, TZ);
  // 02:00 local on the next day: the first update after the day closed.
  const rolloverMs = Date.UTC(2024, 0, 15, 1, 0);
  const onSettings = buildSettings({ dailyBudgetKWh: 20 });
  // Off with a budget figure still configured, as after a user switches it off.
  const offSettings = buildSettings({ enabled: false, dailyBudgetKWh: 20 });
  const LEARNED_FIELDS = [
    'profileUncontrolled',
    'profileControlled',
    'profileControlledShare',
    'profileSampleCount',
    'profileSplitSampleCount',
    ...OBSERVED_HOURLY_STATS_FIELDS,
  ] as const;

  // The closed day: a flat background with managed load in the small hours.
  const buildClosedDayTracker = () => {
    const { bucketStartUtcMs } = buildLocalDayBuckets({
      dayStartUtcMs: previousStart,
      nextDayStartUtcMs: getNextLocalDayStartUtcMs(previousStart, TZ),
      timeZone: TZ,
    });
    const buckets: Record<string, number> = {};
    const controlledBuckets: Record<string, number> = {};
    bucketStartUtcMs.forEach((ts, hour) => {
      const key = new Date(ts).toISOString();
      const controlled = hour >= 2 && hour <= 4 ? 3 : 0;
      buckets[key] = 0.5 + controlled;
      controlledBuckets[key] = controlled;
    });
    return { buckets, controlledBuckets, lastTimestamp: rolloverMs };
  };

  // Thirteen days already learned on the default shape, so the closed day
  // lands at full blend confidence and its shape reaches the plan.
  const loadClosedDay = (manager: DailyBudgetManager) => manager.loadState({
    dateKey: PREVIOUS_DATE_KEY,
    dayStartUtcMs: previousStart,
    profileUncontrolled: { weights: buildDefaultProfile(), sampleCount: 13 },
    profileControlled: { weights: buildDefaultProfile(), sampleCount: 13 },
    profileControlledShare: 0.2,
    profileSampleCount: 13,
    profileSplitSampleCount: 13,
  });

  const update = (manager: DailyBudgetManager, settings: ReturnType<typeof buildSettings>, nowMs = rolloverMs) => (
    manager.update({
      planningCeiling: null,
      nowMs,
      timeZone: TZ,
      settings,
      powerTracker: buildClosedDayTracker(),
      priceOptimizationEnabled: false,
    })
  );

  const learnedFields = (manager: DailyBudgetManager) => {
    const state = manager.exportState();
    return Object.fromEntries(LEARNED_FIELDS.map((field) => [field, state[field]]));
  };

  it('learns the closed day exactly as it does with the budget on', () => {
    const on = buildManager();
    const off = buildManager();
    loadClosedDay(on);
    loadClosedDay(off);

    update(on, onSettings);
    update(off, offSettings);

    expect(off.exportState().profileSampleCount).toBe(14);
    expect(off.exportState().profileSplitSampleCount).toBe(14);
    expect(learnedFields(off)).toEqual(learnedFields(on));
  });

  it('builds no plan, cap or freeze for the day while the budget is off', () => {
    const off = buildManager();
    loadClosedDay(off);

    const { snapshot } = update(off, offSettings);
    const tracker = buildClosedDayTracker();
    const payload = { days: { [snapshot.dateKey]: snapshot }, todayKey: snapshot.dateKey, tomorrowKey: null, yesterdayKey: null };
    const recorded = recordDailyBudgetCap({ powerTracker: tracker, snapshot: payload });

    expect(snapshot.budget.enabled).toBe(false);
    expect(snapshot.buckets.plannedKWh.every((kWh) => kWh === 0)).toBe(true);
    expect(snapshot.buckets.plannedControlledKWh.every((kWh) => kWh === 0)).toBe(true);
    expect(snapshot.state.allowedNowKWh).toBe(0);
    expect(snapshot.state.deviationKWh).toBe(0);
    expect(snapshot.state.exceeded).toBe(false);
    expect(snapshot.state.frozen).toBe(false);
    expect(snapshot.state.allocationPressure?.constrained ?? false).toBe(false);
    expect(snapshot.state.priceShapingActive).toBe(false);
    expect(recorded).toBe(tracker);
    // The planner's daily soft limit, the source of a daily limit reason.
    expect(extractDailyBudgetHourKWh(payload)).toBeUndefined();
    expect(off.exportState().plannedUncontrolledKWh).toBeUndefined();
    expect(off.exportState().plannedControlledKWh).toBeUndefined();
  });

  it('keeps the house-load forecast an off budget publishes', () => {
    const learning = buildManager();
    // The same home with today's date already recorded: no day to close.
    const notLearning = buildManager();
    loadClosedDay(learning);
    notLearning.loadState({ ...learning.exportState(), dateKey: '2024-01-15', dayStartUtcMs: getDateKeyStartMs('2024-01-15', TZ) });

    const forecast = update(learning, offSettings).snapshot.buckets.plannedGrossUncontrolledKWh;

    expect(forecast?.some((kWh) => kWh > 0)).toBe(true);
    expect(forecast).toEqual(update(notLearning, offSettings).snapshot.buckets.plannedGrossUncontrolledKWh);
  });

  it('plans from the learned profile once the budget is turned on', () => {
    const on = buildManager();
    const off = buildManager();
    // What an off budget used to leave behind: the day closed without learning.
    const unlearned = buildManager();
    loadClosedDay(on);
    loadClosedDay(off);
    unlearned.loadState({ ...off.exportState(), dateKey: '2024-01-15', dayStartUtcMs: getDateKeyStartMs('2024-01-15', TZ) });

    const onPlan = update(on, onSettings).snapshot.buckets.plannedKWh;
    update(off, offSettings);
    const turnedOnPlan = update(off, onSettings).snapshot.buckets.plannedKWh;
    const unlearnedPlan = update(unlearned, onSettings).snapshot.buckets.plannedKWh;

    expect(turnedOnPlan).toEqual(onPlan);
    expect(turnedOnPlan).not.toEqual(unlearnedPlan);
  });

  it('restarts learning from a reset while the budget is off', () => {
    const off = buildManager();
    loadClosedDay(off);
    update(off, offSettings);

    off.resetLearning();
    expect(off.exportState().profileSampleCount).toBe(0);
    expect(off.exportState().profileSplitSampleCount).toBe(0);

    // The next day closes: the reset profile learns from it alone.
    const nextDayMs = rolloverMs + 24 * 60 * 60 * 1000;
    const { bucketStartUtcMs } = buildLocalDayBuckets({
      dayStartUtcMs: getDateKeyStartMs('2024-01-15', TZ),
      nextDayStartUtcMs: getNextLocalDayStartUtcMs(getDateKeyStartMs('2024-01-15', TZ), TZ),
      timeZone: TZ,
    });
    const buckets = Object.fromEntries(bucketStartUtcMs.map((ts) => [new Date(ts).toISOString(), 1]));
    off.update({
      planningCeiling: null,
      nowMs: nextDayMs,
      timeZone: TZ,
      settings: offSettings,
      powerTracker: { buckets, lastTimestamp: nextDayMs },
      priceOptimizationEnabled: false,
    });

    expect(off.exportState().profileSampleCount).toBe(1);
    expect(off.exportState().profileUncontrolled?.sampleCount).toBe(1);
  });
});
