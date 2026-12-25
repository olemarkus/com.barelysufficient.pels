import {
  MAX_POWER_SAMPLE_GAP_MS,
  type PowerSampleBooking,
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
  accrueEnergy,
  foldAgedHourIntoDay,
  buildUncontrolledExemptAggregatePatch,
  resolveTrackedSample,
  pruneHourlyBucketsOnly,
  serializeDeviceBuckets,
  type TrackedSample,
} from './trackerEnergy';
import { startCapacityQuarterTracking } from './capacityQuarterTracking';
import { accrueSolarSample, buildSolarAggregatePatch, resolveSampleGenerationW } from './trackerSolar';
import {
  addToHourlyBuckets, createSampleBucketChanges, updateHourlyBuckets, type SampleBucketChanges,
} from './trackerBucketChanges';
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

/** What one sample settled beside its bucket changes, each replacing its counterpart in state. */
type SettledSample = Required<Pick<PowerTrackerState, 'heldReading'>> & {
  [K in 'capacityQuarter' | 'capacityMonthlyPeak' | 'importCounter' | 'unreliablePeriods']: PowerTrackerState[K];
};

function buildNextPowerState(
  booking: PowerSampleBooking,
  sample: TrackedSample,
  changes: SampleBucketChanges,
  settled: SettledSample,
): PowerTrackerState {
  const { state } = booking;
  const { importCounter, ...settledFields } = settled;
  // Producer-resolved gross generation for THIS sample; `undefined` = no
  // generation signal (boundary/absence rules live in trackerSolar.ts).
  const generationW = resolveSampleGenerationW(booking.generationW);
  // The generation latch is absence-as-absence: a sample without a generation
  // reading must DROP any carried lastGenerationW rather than hold it stale, so
  // the base spread deliberately excludes it and the conditional spread below
  // re-adds it only when THIS sample carried one.
  // The accepted counter is absence-as-absence too: none is carried when the
  // sample resolved none (`resolveNextImportCounter`).
  const { lastGenerationW: _droppedGenerationLatch, importCounter: _replacedCounter, ...carriedState } = state;
  return {
    ...carriedState,
    ...settledFields,
    ...(importCounter === undefined ? {} : { importCounter }),
    buckets: addToHourlyBuckets(state.buckets, changes.buckets),
    hourlySampleCounts: addToHourlyBuckets(state.hourlySampleCounts, changes.hourlySampleCounts),
    hourlyBudgets: updateHourlyBuckets(state.hourlyBudgets, changes.hourlyBudgets),
    controlledBuckets: addToHourlyBuckets(state.controlledBuckets, changes.controlledBuckets),
    uncontrolledBuckets: addToHourlyBuckets(state.uncontrolledBuckets, changes.uncontrolledBuckets),
    exemptBuckets: addToHourlyBuckets(state.exemptBuckets, changes.exemptBuckets),
    ...(changes.uncontrolledExemptBuckets.size > 0 ? {
      uncontrolledExemptBuckets: addToHourlyBuckets(state.uncontrolledExemptBuckets, changes.uncontrolledExemptBuckets),
    } : {}),
    // Sparse solar families: serialize only when non-empty so a non-solar home
    // never gains the keys and its persisted state stays deep-equal (merge gate).
    ...(changes.generationBuckets.size > 0
      ? { generationBuckets: addToHourlyBuckets(state.generationBuckets, changes.generationBuckets) } : {}),
    ...(changes.exportBuckets.size > 0
      ? { exportBuckets: addToHourlyBuckets(state.exportBuckets, changes.exportBuckets) } : {}),
    ...(generationW !== undefined ? { lastGenerationW: generationW } : {}),
    deviceBuckets: serializeDeviceBuckets(state.deviceBuckets, changes.deviceBuckets),
    lastDevicePowerWById: sample.devicePowerWById,
    lastTimestamp: booking.nowMs,
    lastPowerW: booking.currentPowerW,
    lastControlledPowerW: sample.controlledPowerW,
    lastUncontrolledPowerW: sample.uncontrolledPowerW,
    lastExemptPowerW: sample.exemptPowerW,
    lastUncontrolledExemptPowerW: sample.uncontrolledExemptPowerW,
    lastTaskExemptPowerWindows: sample.taskExemptPowerWindows,
  };
}

function applyCurrentHourSample(changes: SampleBucketChanges, nowMs: number, hourBudgetKWh: number | undefined): void {
  const currentHourKey = getHourBucketKey(nowMs);
  if (hourBudgetKWh !== undefined) changes.hourlyBudgets.set(currentHourKey, hourBudgetKWh);
  changes.hourlySampleCounts.set(currentHourKey, 1);
}

function resolveUnreliablePeriods(
  state: PowerTrackerState,
  previousTs: number,
  nowMs: number,
): PowerTrackerState['unreliablePeriods'] {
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
  // Call getZonedParts once: getDateKeyInTimeZone + getZonedParts would resolve the
  // same zoned parts twice (getDateKeyInTimeZone already calls getZonedParts internally).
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

  const aggregateForType = (
    buckets?: Record<string, number>,
    dailyTotals?: Record<string, number>,
    hourlyAverages?: Record<string, { sum: number; count: number }>,
  ) => {
    const nextDailyTotals = new Map<string, number>(Object.entries(dailyTotals || {}));
    const nextHourlyAverages = new Map<string, { sum: number; count: number }>(Object.entries(hourlyAverages || {}));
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
    return {
      nextBuckets,
      buckets: buckets ? Object.fromEntries(nextBuckets) : buckets,
      dailyTotals: Object.fromEntries(pruneDailyTotals(nextDailyTotals, now - dailyRetentionMs)),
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
  // `nextState.lastPowerW` is the only latch of the sample; consumers read it
  // through `resolveLastTotalPowerKw`.
  saveState(nextState, reading);
  const rebuildWaitStart = Date.now();
  try {
    await rebuildPlanFromCache();
  } finally {
    addPerfDuration('power_sample_rebuild_wait_ms', Date.now() - rebuildWaitStart);
  }
}

/**
 * The state after one sample: the energy since the sample before it, booked to
 * the hours it fell in, and this sample latched.
 */
export function bookPowerSample(params: PowerSampleBooking): PowerTrackerState {
  const { state, currentPowerW, nowMs } = params;
  const changes = createSampleBucketChanges();
  applyCurrentHourSample(changes, nowMs, params.hourBudgetKWh);

  const sample = resolveTrackedSample(params);
  const resetSampling = shouldResetSamplingState(state, nowMs);
  const heldReading = resolveNextHeldReading(state, currentPowerW, params.managedDraw, nowMs, resetSampling);

  // A reset accrues nothing: the current readings, including the generation
  // latch, are recorded as-is.
  if (resetSampling) {
    return buildNextPowerState(params, sample, changes, {
      heldReading,
      importCounter: resolveNextImportCounter(state.importCounter, params.importCounter, null),
      capacityQuarter: startCapacityQuarterTracking(nowMs),
      capacityMonthlyPeak: state.capacityMonthlyPeak,
      unreliablePeriods: withSuspectStretchBeforeReset(state.unreliablePeriods, state.heldReading),
    });
  }

  const previousTs = state.lastTimestamp as number;
  const previousPower = state.lastPowerW as number;
  const { heldFromMs, recoveredW, ...settledImport } = accrueSampleImport(params, changes);
  // Nothing attributed the recovered energy to a device, so it is background.
  if (state.lastUncontrolledPowerW !== undefined && sample.uncontrolledPowerW !== undefined) {
    accrueEnergy(changes.uncontrolledBuckets, recoveredW, previousTs, heldFromMs);
  }

  // Solar accounting (sparse export/generation families) — sparseness and
  // absence-as-absence rules live in trackerSolar.ts.
  accrueSolarSample(params, changes, previousPower, previousTs);
  accrueTrackedSampleFamilies(state, sample, changes, heldFromMs, nowMs);

  return buildNextPowerState(params, sample, changes, {
    ...settledImport,
    heldReading,
    unreliablePeriods: withEndedSuspectStretch(
      resolveUnreliablePeriods(state, previousTs, nowMs), state.heldReading, heldReading,
    ),
  });
}
