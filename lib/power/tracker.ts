import {
  MAX_POWER_SAMPLE_GAP_MS,
  type HeldReading,
  type PowerSampleBooking,
  type PowerSampleReading,
  type PowerTrackerState,
  type RecordPowerSampleParams,
} from './trackerTypes';
import {
  truncateToUtcHour,
  getHourBucketKey,
} from '../utils/hourBuckets';
import { getZonedParts } from '../../packages/shared-domain/src/utils/dateUtils';
import { addPerfDuration } from '../utils/perfCounters';
import {
  accrueTrackedSampleFamilies,
  calculateEnergyAcrossBoundaries,
  foldAgedHourIntoDay,
  buildUncontrolledExemptAggregatePatch,
  resolveTrackedSample,
  pruneHourlyBucketsOnly,
  serializeDeviceBuckets,
} from './trackerEnergy';
import { startCapacityQuarterTracking } from './capacityQuarterTracking';
import { accrueSolarSample, buildSolarAggregatePatch, resolveSampleGenerationW } from './trackerSolar';
import { addToHourlyBuckets, updateHourlyBuckets } from './trackerBucketChanges';
import { resolveNextHeldReading, withEndedSuspectStretch, withSuspectStretchBeforeReset } from './heldReading';
import { resolveNextImportCounter } from './importCounter';
import { accrueSampleImport } from './trackerImport';
// 32 days keep every hour of the current calendar month, including a 31-day month with a 25-hour day.
export const HOURLY_RETENTION_DAYS = 32;
export const DAILY_RETENTION_DAYS = 365;
export type { PowerTrackerState, RecordPowerSampleParams } from './trackerTypes';
const MIN_VALID_TIMESTAMP_MS = 100000000000;

function shouldResetSampling(previousTs: number, nowMs: number): boolean {
  const elapsedMs = nowMs - previousTs;
  return previousTs < MIN_VALID_TIMESTAMP_MS || elapsedMs < 0 || elapsedMs > MAX_POWER_SAMPLE_GAP_MS;
}

function shouldResetSamplingState(state: PowerTrackerState, nowMs: number): boolean {
  const { lastTimestamp, lastPowerW } = state;
  if (typeof lastTimestamp !== 'number' || typeof lastPowerW !== 'number') return true;
  return shouldResetSampling(lastTimestamp, nowMs);
}

function buildNextPowerState(params: {
  state: PowerTrackerState;
  nextBuckets: Map<string, number>;
  nextHourlySampleCounts: Map<string, number>;
  nextBudgets: Map<string, number>;
  nextControlledBuckets?: Map<string, number>;
  nextUncontrolledBuckets?: Map<string, number>;
  nextExemptBuckets?: Map<string, number>;
  nextUncontrolledExemptBuckets?: Map<string, number>;
  nextGenerationBuckets: Map<string, number>;
  nextExportBuckets: Map<string, number>;
  nextDeviceBuckets: Map<string, Map<string, number>>;
  nowMs: number;
  currentPowerW: number;
  currentControlledPowerW?: number;
  currentUncontrolledPowerW?: number;
  currentExemptPowerW?: number;
  currentUncontrolledExemptPowerW?: number;
  currentTaskExemptPowerWindows: PowerTrackerState['lastTaskExemptPowerWindows'];
  currentGenerationW?: number;
  currentDevicePowerWById?: Record<string, number>;
  heldReading: HeldReading;
  importCounter: PowerTrackerState['importCounter'];
  unreliablePeriods?: Array<{ start: number; end: number }>;
  capacityQuarter: PowerTrackerState['capacityQuarter'];
  capacityMonthlyPeak: PowerTrackerState['capacityMonthlyPeak'];
}): PowerTrackerState {
  const {
    state,
    nextBuckets,
    nextHourlySampleCounts,
    nextBudgets,
    nextControlledBuckets,
    nextUncontrolledBuckets,
    nextExemptBuckets,
    nextUncontrolledExemptBuckets,
    nextGenerationBuckets,
    nextExportBuckets,
    nextDeviceBuckets,
    nowMs,
    currentPowerW,
    currentControlledPowerW,
    currentUncontrolledPowerW,
    currentExemptPowerW,
    currentUncontrolledExemptPowerW,
    currentTaskExemptPowerWindows,
    currentGenerationW,
    currentDevicePowerWById,
    heldReading,
    importCounter,
    unreliablePeriods,
    capacityQuarter,
    capacityMonthlyPeak,
  } = params;
  // The generation latch is absence-as-absence: a sample without a generation
  // reading must DROP any carried lastGenerationW rather than hold it stale, so
  // the base spread deliberately excludes it and the conditional spread below
  // re-adds it only when THIS sample carried one.
  // The accepted counter is absence-as-absence too: none is carried when the
  // sample resolved none (`resolveNextImportCounter`).
  const { lastGenerationW: _droppedGenerationLatch, importCounter: _replacedCounter, ...carriedState } = state;
  return {
    ...carriedState,
    buckets: addToHourlyBuckets(state.buckets, nextBuckets),
    capacityQuarter,
    capacityMonthlyPeak,
    hourlySampleCounts: addToHourlyBuckets(state.hourlySampleCounts, nextHourlySampleCounts),
    hourlyBudgets: updateHourlyBuckets(state.hourlyBudgets, nextBudgets),
    controlledBuckets: nextControlledBuckets
      ? addToHourlyBuckets(state.controlledBuckets, nextControlledBuckets)
      : state.controlledBuckets,
    uncontrolledBuckets: nextUncontrolledBuckets
      ? addToHourlyBuckets(state.uncontrolledBuckets, nextUncontrolledBuckets)
      : state.uncontrolledBuckets,
    exemptBuckets: nextExemptBuckets ? addToHourlyBuckets(state.exemptBuckets, nextExemptBuckets) : state.exemptBuckets,
    ...(nextUncontrolledExemptBuckets && nextUncontrolledExemptBuckets.size > 0
      ? {
        uncontrolledExemptBuckets: addToHourlyBuckets(state.uncontrolledExemptBuckets, nextUncontrolledExemptBuckets),
      } : {}),
    // Sparse solar families: serialize only when non-empty so a non-solar home
    // never gains the keys and its persisted state stays deep-equal (merge gate).
    ...(nextGenerationBuckets.size > 0
      ? { generationBuckets: addToHourlyBuckets(state.generationBuckets, nextGenerationBuckets) } : {}),
    ...(nextExportBuckets.size > 0
      ? { exportBuckets: addToHourlyBuckets(state.exportBuckets, nextExportBuckets) } : {}),
    ...(currentGenerationW !== undefined ? { lastGenerationW: currentGenerationW } : {}),
    deviceBuckets: serializeDeviceBuckets(state.deviceBuckets, nextDeviceBuckets),
    lastDevicePowerWById: currentDevicePowerWById,
    lastTimestamp: nowMs,
    lastPowerW: currentPowerW,
    heldReading,
    ...(importCounter === undefined ? {} : { importCounter }),
    lastControlledPowerW: currentControlledPowerW,
    lastUncontrolledPowerW: currentUncontrolledPowerW,
    lastExemptPowerW: currentExemptPowerW,
    lastUncontrolledExemptPowerW: currentUncontrolledExemptPowerW,
    lastTaskExemptPowerWindows: currentTaskExemptPowerWindows,
    unreliablePeriods: unreliablePeriods || state.unreliablePeriods,
  };
}

async function persistPowerSample(params: {
  nextState: PowerTrackerState;
  reading: PowerSampleReading;
  saveState: RecordPowerSampleParams['saveState'];
  /**
   * The power lane's own "the latch moved, decide again" callback. It takes no
   * trigger: the pipeline that supplies it resolves one from the sample it just
   * admitted (`PlanRebuildThrottle.onSample`). It used to be handed the string
   * `'power_tracker_persist'`, which every implementation discarded.
   */
  rebuildPlanFromCache: () => Promise<void>;
}): Promise<void> {
  const {
    nextState,
    reading,
    saveState,
    rebuildPlanFromCache,
  } = params;
  // `nextState.lastPowerW` is the only latch of the sample. It used to be
  // copied into `CapacityGuard.mainPowerKw` here as well, which gave consumers
  // two objects describing one sample; they now read `resolveLastTotalPowerKw`.
  saveState(nextState, reading);
  const rebuildWaitStart = Date.now();
  try {
    await rebuildPlanFromCache();
  } finally {
    addPerfDuration('power_sample_rebuild_wait_ms', Date.now() - rebuildWaitStart);
  }
}

// These maps hold ONLY this sample's increments (budgets hold replacement values).
// The retained histories stay in state; materialization copies a dictionary only
// when a value changes, preserving the snapshots held by the SQLite diff base.
function createSampleBucketChanges() {
  return {
    nextBuckets: new Map<string, number>(),
    nextHourlySampleCounts: new Map<string, number>(),
    nextBudgets: new Map<string, number>(),
    nextControlledBuckets: new Map<string, number>(),
    nextUncontrolledBuckets: new Map<string, number>(),
    nextExemptBuckets: new Map<string, number>(),
    nextUncontrolledExemptBuckets: new Map<string, number>(),
    nextGenerationBuckets: new Map<string, number>(),
    nextExportBuckets: new Map<string, number>(),
    nextDeviceBuckets: new Map<string, Map<string, number>>(),
  };
}

function applyCurrentHourSample(params: {
  nextHourlySampleCounts: Map<string, number>;
  nextBudgets: Map<string, number>;
  nowMs: number;
  hourBudgetKWh?: number;
}): number | null {
  const {
    nextHourlySampleCounts,
    nextBudgets,
    nowMs,
    hourBudgetKWh,
  } = params;
  const budgetKWh = typeof hourBudgetKWh === 'number' ? hourBudgetKWh : null;
  const currentHourKey = getHourBucketKey(nowMs);
  if (budgetKWh !== null) {
    nextBudgets.set(currentHourKey, budgetKWh);
  }
  nextHourlySampleCounts.set(currentHourKey, (nextHourlySampleCounts.get(currentHourKey) || 0) + 1);
  return budgetKWh;
}

function resolveUnreliablePeriods(params: {
  state: PowerTrackerState;
  previousTs: number;
  nowMs: number;
}): PowerTrackerState['unreliablePeriods'] {
  const { state, previousTs, nowMs } = params;
  const gapDuration = nowMs - previousTs;
  const crossesHour = truncateToUtcHour(previousTs) !== truncateToUtcHour(nowMs);
  const oneMinGap = gapDuration > 60 * 1000;
  return (gapDuration > 60 * 60 * 1000 || (oneMinGap && crossesHour))
    ? [...(state.unreliablePeriods || []), { start: previousTs, end: nowMs }]
    : state.unreliablePeriods;
}

export function getUtcDayOfWeek(date: Date): number {
  return date.getUTCDay();
}

const processDayHourBuckets = (
  dayHourBuckets: Map<string, Map<number, number>>,
  averages: Map<string, { sum: number; count: number }>,
) => {
  for (const [dateKey, hours] of dayHourBuckets.entries()) {
    // dateKey is YYYY-MM-DD (UTC date or Homey-local date, depending on caller).
    // Parsing midnight-UTC of the same YYYY-MM-DD gives the right calendar weekday
    // either way — weekday is a property of the date label itself, not its instant.
    const date = new Date(`${dateKey}T00:00:00.000Z`);
    const dayOfWeek = getUtcDayOfWeek(date);
    // Only fold in hours actually aged out this prune run. Hourly buckets cross the
    // 30-day threshold gradually (~one hour per tick), so a single calendar day can
    // span two prune runs. Iterating a fixed 0..23 range would add count+1 for every
    // weekday/hour slot — including hours absent this run — inflating the divisor with
    // zero-sum contributions and biasing typical-day averages low. The map only holds
    // hours present this run, so each hour's count is incremented exactly once total.
    for (const [hour, kWh] of hours.entries()) {
      const patternKey = `${dayOfWeek}_${hour}`;
      const existingPattern = averages.get(patternKey) || { sum: 0, count: 0 };
      averages.set(patternKey, {
        sum: existingPattern.sum + kWh,
        count: existingPattern.count + 1,
      });
    }
  }
};
const pruneDailyTotals = (
  totals: Map<string, number>,
  threshold: number,
) => {
  const next = new Map<string, number>(totals);
  for (const dateKey of next.keys()) {
    const timestamp = new Date(dateKey).getTime();
    if (!Number.isNaN(timestamp) && timestamp < threshold) {
      next.delete(dateKey);
    }
  }
  return next;
};
function resolveDayHourKey(date: Date, timeZone: string): { dateKey: string; hourOfDay: number } {
  // Call getZonedParts once — each call allocates an Intl.DateTimeFormat; avoid the
  // double allocation that would result from calling getDateKeyInTimeZone + getZonedParts
  // separately (getDateKeyInTimeZone already calls getZonedParts internally).
  const { year, month, day, hour } = getZonedParts(date, timeZone);
  const yyyy = year.toString().padStart(4, '0');
  const mm = month.toString().padStart(2, '0');
  const dd = day.toString().padStart(2, '0');
  const dateKey = `${yyyy}-${mm}-${dd}`;
  return { dateKey, hourOfDay: hour };
}

export function aggregateAndPruneHistory(
  state: PowerTrackerState,
  // dailyTotals/hourlyAverages buckets are keyed by the Homey-local calendar date and
  // hour-of-day.
  timeZone: string,
): PowerTrackerState {
  const now = Date.now();
  const hourlyRetentionMs = HOURLY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const hourlyThreshold = now - hourlyRetentionMs;
  const dailyRetentionMs = DAILY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

  const aggregateBucketsForRetention = (params: {
    buckets?: Record<string, number>;
    existingDailyTotals?: Record<string, number>;
    existingHourlyAverages?: Record<string, { sum: number; count: number }>;
  }) => {
    const { buckets, existingDailyTotals, existingHourlyAverages } = params;
    const nextDailyTotals = new Map<string, number>(Object.entries(existingDailyTotals || {}));
    const nextHourlyAverages = new Map<string, { sum: number; count: number }>(
      Object.entries(existingHourlyAverages || {}) as Array<[string, { sum: number; count: number }]>,
    );
    const nextBuckets = new Map<string, number>();
    // Sparse per-day hour map: only hours that aged out this prune run are present.
    // See processDayHourBuckets for why a dense 0..23 array would overcount.
    const dayHourBuckets = new Map<string, Map<number, number>>();

    if (buckets) {
      for (const [isoKey, kWh] of Object.entries(buckets)) {
        const timestamp = new Date(isoKey).getTime();
        if (Number.isNaN(timestamp)) continue;

        if (timestamp < hourlyThreshold) {
          const { dateKey, hourOfDay } = resolveDayHourKey(new Date(isoKey), timeZone);
          foldAgedHourIntoDay(dayHourBuckets, nextDailyTotals, dateKey, hourOfDay, kWh);
        } else {
          nextBuckets.set(isoKey, kWh);
        }
      }
    }

    processDayHourBuckets(dayHourBuckets, nextHourlyAverages);
    const prunedDaily = pruneDailyTotals(nextDailyTotals, now - dailyRetentionMs);
    return {
      nextBuckets,
      nextDailyTotals: prunedDaily,
      nextHourlyAverages,
    };
  };

  const aggregateForType = (
    buckets?: Record<string, number>,
    dailyTotals?: Record<string, number>,
    hourlyAverages?: Record<string, { sum: number; count: number }>,
  ) => {
    const { nextBuckets, nextDailyTotals, nextHourlyAverages } = aggregateBucketsForRetention({
      buckets,
      existingDailyTotals: dailyTotals,
      existingHourlyAverages: hourlyAverages,
    });
    return {
      nextBuckets,
      buckets: buckets ? Object.fromEntries(nextBuckets) : buckets,
      dailyTotals: Object.fromEntries(nextDailyTotals),
      hourlyAverages: Object.fromEntries(nextHourlyAverages),
    };
  };
  const totalAggregate = aggregateForType(state.buckets, state.dailyTotals, state.hourlyAverages);
  const nextHourlySampleCounts = new Map<string, number>();
  for (const isoKey of totalAggregate.nextBuckets.keys()) {
    const sampleCount = state.hourlySampleCounts?.[isoKey];
    if (typeof sampleCount === 'number' && Number.isFinite(sampleCount) && sampleCount > 0) {
      nextHourlySampleCounts.set(isoKey, sampleCount);
    }
  }
  const controlledAggregate = aggregateForType(
    state.controlledBuckets,
    state.controlledDailyTotals,
    state.controlledHourlyAverages,
  );
  const uncontrolledAggregate = aggregateForType(
    state.uncontrolledBuckets,
    state.uncontrolledDailyTotals,
    state.uncontrolledHourlyAverages,
  );
  const exemptAggregate = aggregateForType(
    state.exemptBuckets,
    state.exemptDailyTotals,
    state.exemptHourlyAverages,
  );
  const uncontrolledExemptPatch = buildUncontrolledExemptAggregatePatch(state, aggregateForType);
  // Solar families: gate + averages-discard rules live in trackerSolar.ts.
  const solarAggregatePatch = buildSolarAggregatePatch(state, aggregateForType);
  const deviceBucketEntries = (
    Object.entries(state.deviceBuckets || {}).flatMap(([deviceId, buckets]) => {
      const retained = Object.fromEntries(pruneHourlyBucketsOnly({ buckets, hourlyThreshold }) || []);
      return Object.keys(retained).length > 0 ? [[deviceId, retained] as const] : [];
    })
  );
  const deviceBuckets = deviceBucketEntries.length > 0 ? Object.fromEntries(deviceBucketEntries) : undefined;

  const nextBudgets = new Map<string, number>();
  const nextDailyCaps = new Map<string, number>();
  for (const isoKey of totalAggregate.nextBuckets.keys()) {
    const budget = (state.hourlyBudgets || {})[isoKey];
    if (budget !== undefined) nextBudgets.set(isoKey, budget);
    const dailyCap = (state.dailyBudgetCaps || {})[isoKey];
    if (dailyCap !== undefined) nextDailyCaps.set(isoKey, dailyCap);
  }

  return {
    ...state,
    buckets: totalAggregate.buckets,
    hourlySampleCounts: Object.fromEntries(nextHourlySampleCounts),
    hourlyBudgets: Object.fromEntries(nextBudgets),
    dailyBudgetCaps: Object.fromEntries(nextDailyCaps),
    dailyTotals: totalAggregate.dailyTotals,
    hourlyAverages: totalAggregate.hourlyAverages,
    controlledBuckets: controlledAggregate.buckets,
    uncontrolledBuckets: uncontrolledAggregate.buckets,
    exemptBuckets: exemptAggregate.buckets,
    controlledDailyTotals: controlledAggregate.dailyTotals,
    uncontrolledDailyTotals: uncontrolledAggregate.dailyTotals,
    exemptDailyTotals: exemptAggregate.dailyTotals,
    controlledHourlyAverages: controlledAggregate.hourlyAverages,
    uncontrolledHourlyAverages: uncontrolledAggregate.hourlyAverages,
    exemptHourlyAverages: exemptAggregate.hourlyAverages,
    ...uncontrolledExemptPatch,
    ...solarAggregatePatch,
    deviceBuckets,
    unreliablePeriods: (state.unreliablePeriods || []).filter((p) => p.end >= hourlyThreshold),
  };
}

export async function recordPowerSample(params: RecordPowerSampleParams): Promise<void> {
  const bookkeepingStart = Date.now();
  const {
    state, nowMs = Date.now(), rebuildPlanFromCache, saveState, ...reading
  } = params;
  const nextState = bookPowerSample({ ...reading, state, nowMs });
  addPerfDuration('power_sample_bookkeeping_ms', Date.now() - bookkeepingStart);
  await persistPowerSample({ nextState, reading, saveState, rebuildPlanFromCache });
}

/**
 * The state after one sample: the energy since the sample before it, booked to
 * the hours it fell in, and this sample latched.
 */
export function bookPowerSample(params: PowerSampleBooking): PowerTrackerState {
  const { state, currentPowerW, nowMs, hourBudgetKWh } = params;
  // Producer-resolved gross generation for THIS sample; `undefined` = no
  // generation signal (boundary/absence rules live in trackerSolar.ts).
  const currentGenerationW = resolveSampleGenerationW(params.generationW);

  const {
    nextBuckets,
    nextHourlySampleCounts,
    nextBudgets,
    nextControlledBuckets,
    nextUncontrolledBuckets,
    nextExemptBuckets,
    nextUncontrolledExemptBuckets,
    nextGenerationBuckets,
    nextExportBuckets,
    nextDeviceBuckets,
  } = createSampleBucketChanges();
  const budgetKWh = applyCurrentHourSample({ nextHourlySampleCounts, nextBudgets, nowMs, hourBudgetKWh });

  const sample = resolveTrackedSample(params);
  const resetSampling = shouldResetSamplingState(state, nowMs);
  const heldReading = resolveNextHeldReading(state, currentPowerW, params.managedDraw, nowMs, resetSampling);
  // Shared next-state args for both the reset path (no accrual — the current
  // readings, including the generation latch, are recorded as-is) and the
  // normal accrual path below.
  const nextStateArgs = {
    state,
    nextBuckets,
    nextHourlySampleCounts,
    nextBudgets,
    nextControlledBuckets,
    nextUncontrolledBuckets,
    nextExemptBuckets,
    nextUncontrolledExemptBuckets,
    nextGenerationBuckets,
    nextExportBuckets,
    nextDeviceBuckets,
    nowMs,
    currentPowerW,
    currentControlledPowerW: sample.controlledPowerW,
    currentUncontrolledPowerW: sample.uncontrolledPowerW,
    currentExemptPowerW: sample.exemptPowerW,
    currentUncontrolledExemptPowerW: sample.uncontrolledExemptPowerW,
    currentTaskExemptPowerWindows: sample.taskExemptPowerWindows,
    currentGenerationW,
    currentDevicePowerWById: sample.devicePowerWById,
    heldReading,
  };

  if (resetSampling) {
    return buildNextPowerState({
      ...nextStateArgs,
      importCounter: resolveNextImportCounter(state.importCounter, params.importCounter, null),
      capacityQuarter: startCapacityQuarterTracking(nowMs),
      capacityMonthlyPeak: state.capacityMonthlyPeak,
      unreliablePeriods: withSuspectStretchBeforeReset(state.unreliablePeriods, state.heldReading),
    });
  }

  const previousTs = state.lastTimestamp as number;
  const previousPower = state.lastPowerW as number;
  const {
    heldFromMs, recoveredW, importCounter, capacityQuarter, capacityMonthlyPeak,
  } = accrueSampleImport(params, budgetKWh, nextBuckets, nextBudgets);
  const unreliablePeriods = withEndedSuspectStretch(
    resolveUnreliablePeriods({ state, previousTs, nowMs }), state.heldReading, heldReading);
  // Nothing attributed the recovered energy to a device, so it is background.
  if (state.lastUncontrolledPowerW !== undefined && sample.uncontrolledPowerW !== undefined) {
    calculateEnergyAcrossBoundaries({
      startTs: previousTs, endTs: heldFromMs, powerW: recoveredW,
      buckets: nextUncontrolledBuckets, budgets: new Map(), budgetKWh: null,
    });
  }

  // Solar accounting (sparse export/generation families) — sparseness and
  // absence-as-absence rules live in trackerSolar.ts.
  accrueSolarSample({
    previousPowerW: previousPower,
    generationSegments: params.generationSegments,
    startTs: previousTs,
    endTs: nowMs,
    exportBuckets: nextExportBuckets,
    generationBuckets: nextGenerationBuckets,
  });

  accrueTrackedSampleFamilies({
    previous: {
      controlledPowerW: state.lastControlledPowerW,
      uncontrolledPowerW: state.lastUncontrolledPowerW,
      exemptPowerW: state.lastExemptPowerW,
      uncontrolledExemptPowerW: state.lastUncontrolledExemptPowerW,
      taskExemptPowerWindows: state.lastTaskExemptPowerWindows,
      devicePowerWById: state.lastDevicePowerWById,
    },
    next: sample,
    startTs: heldFromMs,
    endTs: nowMs,
    controlledBuckets: nextControlledBuckets,
    uncontrolledBuckets: nextUncontrolledBuckets,
    exemptBuckets: nextExemptBuckets,
    uncontrolledExemptBuckets: nextUncontrolledExemptBuckets,
    deviceBuckets: nextDeviceBuckets,
  });

  return buildNextPowerState({
    ...nextStateArgs,
    capacityQuarter,
    capacityMonthlyPeak,
    importCounter,
    unreliablePeriods,
  });
}
