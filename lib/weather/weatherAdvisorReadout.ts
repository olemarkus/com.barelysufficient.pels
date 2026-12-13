import type {
  EnergySignatureFit,
  EnergySignatureSuggestion,
  WeatherAdvisorPrediction,
  WeatherAdvisorReadout,
  WeatherAdvisorReadoutPayload,
  WeatherAdvisorReadoutState,
  WeatherAdvisorSettings,
  WeatherAdvisorSuggestion,
  WeatherAdvisorYesterday,
  WeatherCoverageBin,
  WeatherDailyRecord,
  WeatherDeviceReading,
  WeatherForecastStatus,
  WeatherHistoryState,
  WeatherRecentDay,
  WeatherScatterBin,
} from '../../packages/contracts/src/weatherAdvisorTypes';
import {
  countUsableDays,
  isUsableSignatureDay,
  predictDailyKwh,
  quantile,
} from '../../packages/shared-domain/src/energySignature/energySignature';
import { suggestDailyBudgetKwh } from './suggestDailyBudget';
import type { PlanningPowerCeilingRead } from '../ports/planningCeilingSchedule';
import type { WeatherDeviceLookup } from './weatherDeviceRead';
import {
  getDateKeyInTimeZone,
  getDateKeyStartMs,
  getNextLocalDayStartUtcMs,
  shiftDateKey,
} from '../../packages/shared-domain/src/utils/dateUtils';
import {
  resolveComingDayFromState,
  resolveMetDay,
  resolvePersistenceMeanTempC,
} from './energySignatureService';

/**
 * Pure assembly of the settings-UI weather readout from the collector's
 * in-memory state. Owns the resolution-in-producer work: state enum, scatter
 * decimation (1 °C bins + ≤90 raw recent days), 5 °C coverage bins, and the
 * always-TOMORROW prediction/suggestion. Consumers (settings UI) never branch
 * on raw records or provenance. No I/O — names, budget, and capacity arrive
 * as flat inputs from the setup-layer assembler.
 *
 * Design of record: `notes/weather-insight-spec.md`.
 */

/** Decimation window: the scatter advertises "one dot per day from the last year". */
const SCATTER_WINDOW_DAYS = 365;
const RECENT_RAW_DAYS = 90;
const COVERAGE_BIN_WIDTH_C = 5;
/** ≥14 usable days in a 5 °C bin = the solid coverage shade. */
const COVERAGE_SUFFICIENT_DAYS = 14;
const DRIFT_RECENT_DAYS = 14;

export type WeatherAdvisorReadoutInput = {
  settings: WeatherAdvisorSettings;
  state: WeatherHistoryState;
  backfillRunning: boolean;
  /** On-demand read of the configured outdoor device; absent when none is configured. */
  outdoorDevice?: WeatherDeviceLookup;
  /** Active daily budget (kWh); undefined when the daily budget is disabled. */
  currentDailyBudgetKwh?: number;
  /** Whether the daily budget feature is on — gates the auto-apply inert hint. */
  dailyBudgetEnabled?: boolean;
  /**
   * The power owner's configured planning ceiling over the target day,
   * including any dated tariff transitions.
   */
  getPlanningPowerCeiling: PlanningPowerCeilingRead;
  /** The last MET fetch was refused for want of a hub location (`WeatherCollector`). */
  metLocationMissing: boolean;
  nowMs: number;
  timeZone: string;
};

/** The auto-apply echo, resolved once and shared by every payload branch. */
type AutoApplyEcho = Pick<
  WeatherAdvisorReadoutPayload,
  'dailyBudgetEnabled' | 'autoApplyDailyBudget' | 'lastAutoApply'
>;

function resolveAutoApplyEcho(input: WeatherAdvisorReadoutInput): AutoApplyEcho {
  const last = input.state.lastAutoApply;
  return {
    dailyBudgetEnabled: input.dailyBudgetEnabled ?? false,
    autoApplyDailyBudget: input.settings.autoApplyDailyBudget ?? false,
    lastAutoApply: last ? { dateKey: last.dateKey, kwh: last.kwh } : null,
  };
}

/** `inactive` = feature flag off → the UI renders no weather surface at all. */
export function buildWeatherAdvisorReadout(
  input: WeatherAdvisorReadoutInput,
): WeatherAdvisorReadout {
  const { settings, state } = input;
  if (!settings.enabled) return { kind: 'inactive' };

  const settingsEcho = resolveSettingsEcho(input);
  const todayKey = getDateKeyInTimeZone(new Date(input.nowMs), input.timeZone);
  const tomorrowKey = shiftDateKey(todayKey, 1);
  // Both validity lines use the INSTANT on-demand device read (resolved in the
  // assembler), so a just-picked device confirms itself immediately and a
  // sub-capability-only forecast device is caught at once — rather than waiting
  // for a sample cycle (outdoor) or a full tomorrow profile (forecast).
  const outdoorReading = resolveDeviceReading(settings.outdoorDeviceId, input.outdoorDevice);
  // The forecast comes from a direct MET Norway fetch, not a device — there is
  // no forecast device to validate, so the picker and its reading are gone.
  const dailyBudgetKwh = input.currentDailyBudgetKwh ?? null;

  // No configured device → an intentionally empty setup payload. Leftover
  // records (a previously-configured device's history) must not leak into the
  // setup card as if they described the current configuration.
  const autoApplyEcho = resolveAutoApplyEcho(input);
  // A recent-days fallback whose cause is a missing hub location says so.
  const withLocationCause = (status: WeatherForecastStatus): WeatherForecastStatus => (
    status === 'recent_days' && input.metLocationMissing ? 'no_location' : status
  );
  if (!settings.outdoorDeviceId) {
    const needsDevice = buildNeedsDevicePayload({
      settingsEcho,
      forecastStatus: withLocationCause(resolvePayloadForecastStatus(state, tomorrowKey)),
      outdoorReading,
      dailyBudgetKwh,
      autoApplyEcho,
      outlookDateKey: tomorrowKey,
      nowMs: input.nowMs,
    });
    return { kind: 'readout', payload: needsDevice };
  }
  const fit = state.latestFit ?? null;
  const readoutState = resolveReadoutState(input.backfillRunning, fit);

  const yearRecords = state.records.filter(
    (record) => record.dateKey >= shiftDateKey(todayKey, -SCATTER_WINDOW_DAYS),
  );
  const usableYearRecords = yearRecords.filter((record) => isUsableSignatureDay(record));

  const tomorrow = fit ? resolveTomorrowOutlook(input, fit, todayKey) : null;
  const forecastStatus = withLocationCause(resolveOutlookForecastStatus(tomorrow, state, tomorrowKey));

  const payload: WeatherAdvisorReadoutPayload = {
    state: readoutState,
    driftSuspected: fit?.driftSuspected ?? false,
    driftDeviationKwh: resolveDriftDeviationKwh(fit, usableYearRecords),
    settings: settingsEcho,
    forecastStatus,
    outdoorReading,
    dailyBudgetKwh,
    ...autoApplyEcho,
    fit,
    outlookDateKey: tomorrowKey,
    coverage: buildCoverageBins(usableYearRecords, tomorrow?.prediction.tempMeanC),
    prediction: tomorrow?.prediction ?? null,
    suggestion: tomorrow?.suggestion ?? null,
    scatter: buildScatterBins(usableYearRecords),
    recentDays: buildRecentDays(yearRecords),
    yesterday: buildYesterday(state.records, fit, todayKey),
    usableDays: countUsableDays(state.records),
    backfilledDays: usableYearRecords.filter((record) => record.quality.backfilled).length,
    suppressedDaysExcluded: fit?.suppressedDaysExcluded ?? 0,
    generatedAtMs: input.nowMs,
  };
  return { kind: 'readout', payload };
}

function resolveSettingsEcho(input: WeatherAdvisorReadoutInput): WeatherAdvisorReadoutPayload['settings'] {
  return {
    outdoorDeviceId: input.settings.outdoorDeviceId ?? null,
    outdoorDeviceName: input.outdoorDevice?.kind === 'found' ? input.outdoorDevice.name ?? null : null,
  };
}

function buildNeedsDevicePayload(params: {
  settingsEcho: WeatherAdvisorReadoutPayload['settings'];
  forecastStatus: WeatherForecastStatus;
  outdoorReading: WeatherDeviceReading;
  dailyBudgetKwh: number | null;
  autoApplyEcho: AutoApplyEcho;
  outlookDateKey: string;
  nowMs: number;
}): WeatherAdvisorReadoutPayload {
  return {
    state: 'needs_device',
    driftSuspected: false,
    driftDeviationKwh: null,
    settings: params.settingsEcho,
    forecastStatus: params.forecastStatus,
    outdoorReading: params.outdoorReading,
    dailyBudgetKwh: params.dailyBudgetKwh,
    ...params.autoApplyEcho,
    fit: null,
    outlookDateKey: params.outlookDateKey,
    coverage: [],
    prediction: null,
    suggestion: null,
    scatter: [],
    recentDays: [],
    yesterday: null,
    usableDays: 0,
    backfilledDays: 0,
    suppressedDaysExcluded: 0,
    generatedAtMs: params.nowMs,
  };
}

/**
 * Live reading of a configured device, for the Settings picker validity line.
 * No device → `no_device` (the picker shows only its hint); a device Homey no
 * longer has → `removed`; configured but no current value → `unreadable`;
 * otherwise the live reading.
 */
function resolveDeviceReading(
  deviceId: string | undefined,
  lookup: WeatherDeviceLookup | undefined,
): WeatherDeviceReading {
  if (!deviceId) return { status: 'no_device' };
  if (lookup?.kind === 'removed') return { status: 'removed' };
  return lookup?.kind === 'found' && lookup.temperatureC !== undefined
    ? { status: 'reading', tempC: lookup.temperatureC }
    : { status: 'unreadable' };
}

function resolveDriftDeviationKwh(
  fit: EnergySignatureFit | null,
  usableYearRecords: WeatherDailyRecord[],
): number | null {
  if (!fit?.driftSuspected) return null;
  return computeDriftDeviationKwh(usableYearRecords, fit);
}

function resolveReadoutState(
  backfillRunning: boolean,
  fit: EnergySignatureFit | null,
): WeatherAdvisorReadoutState {
  if (fit) return 'ready';
  return backfillRunning ? 'backfilling' : 'learning';
}

/** A resolved coming-day mean + the suggestion result + display/verdict context. */
type ResolvedOutlook = {
  meanTempC: number;
  source: EnergySignatureSuggestion['forecastSource'];
  tempMinC?: number;
  tempMaxC?: number;
  coldEveningSuspected?: boolean;
  result: Pick<
    EnergySignatureSuggestion,
    'predictedKwh' | 'predictedLowKwh' | 'predictedHighKwh' | 'suggestedBudgetKwh'
    | 'beyondObservedCold' | 'beyondObservedWarm' | 'budgetMayBeLimiting' | 'budgetPressureKwh'
  >;
};

/** Whether a forecast source is one the current pipeline emits (vs a legacy persisted value). */
const isCurrentForecastSource = (source: string): boolean => (
  source === 'met_api' || source === 'recent_days'
);

/**
 * The stored suggestion to reuse for tomorrow's outlook, or undefined to recompute.
 * Reused only when it targets tomorrow AND carries a CURRENT source: a pre-MET
 * upgrade can leave a `forecast_device`-sourced suggestion whose device-derived
 * numbers would be mislabeled `recent_days` if reused, so any legacy source is
 * recomputed through the MET/persistence resolver instead.
 */
const reusableStoredSuggestion = (
  stored: EnergySignatureSuggestion | undefined,
  tomorrowKey: string,
): EnergySignatureSuggestion | undefined => (
  stored !== undefined
    && stored.targetDateKey === tomorrowKey
    && isCurrentForecastSource(stored.forecastSource)
    ? stored
    : undefined
);

/**
 * The card is forward-looking, so the outlook always targets TOMORROW. The
 * persisted `latestSuggestion` already targets tomorrow (MET gives a complete
 * forward profile, so the midnight recompute targets tomorrow directly), so it
 * is reused as-is when it points there; otherwise the cheap suggestion layer is
 * recomputed here from the persisted fit + tomorrow's MET cache / persistence.
 */
function resolveTomorrowOutlook(
  input: WeatherAdvisorReadoutInput,
  fit: EnergySignatureFit,
  todayKey: string,
): {
  prediction: WeatherAdvisorPrediction;
  suggestion: WeatherAdvisorSuggestion;
  forecastStatus: WeatherForecastStatus;
} | null {
  const tomorrowKey = shiftDateKey(todayKey, 1);
  const stored = reusableStoredSuggestion(input.state.latestSuggestion, tomorrowKey);
  const resolved = stored
    ? outlookFromStoredSuggestion(stored)
    : recomputeTomorrowSuggestion(input, fit, tomorrowKey);
  if (!resolved) return null;

  const capacityDayHours = resolveLocalDayHours(tomorrowKey, input.timeZone);
  const ceiling = readDayPlanningCeiling(input, tomorrowKey);
  const capacityCapKwh = ceiling !== null && ceiling.kw > 0
    ? ceiling.kw * capacityDayHours
    : Number.POSITIVE_INFINITY;
  // A stored outlook may predate a newly published calendar. Recompute from
  // its forecast rather than displaying a suggestion the current cap cannot fit.
  const result = resolved.result.suggestedBudgetKwh > capacityCapKwh
    ? suggestDailyBudgetKwh({
      fit, targetDateKey: tomorrowKey, forecastMeanTempC: resolved.meanTempC,
      planningCeilingKw: ceiling?.kw, capacityDayHours, budgetPressure: input.state.budgetPressure,
    })
    : resolved.result;
  return {
    prediction: {
      tempMeanC: resolved.meanTempC,
      ...(resolved.tempMinC !== undefined ? { tempMinC: resolved.tempMinC } : {}),
      ...(resolved.tempMaxC !== undefined ? { tempMaxC: resolved.tempMaxC } : {}),
      kwh: result.predictedKwh,
      lowKwh: result.predictedLowKwh,
      highKwh: result.predictedHighKwh,
      beyondObservedCold: result.beyondObservedCold,
      beyondObservedWarm: result.beyondObservedWarm,
    },
    suggestion: {
      kwh: result.suggestedBudgetKwh,
      currentDailyBudgetKwh: input.currentDailyBudgetKwh ?? null,
      // Set only when tomorrow's EXPECTED usage exceeds what the cap can deliver
      // in a day — the over-cap banner's actual claim. Gating on the predicted
      // demand (not the clamped suggestion) avoids a false positive when a tiny
      // hard cap clamps the [20,360] floor below the cap on a low-demand day.
      // It names the limit that sets the ceiling, so the banner never blames a
      // hard cap that is switched off; with no power limit there is no cap.
      cappedByPowerLimit: ceiling !== null && result.predictedKwh >= capacityCapKwh - 1e-6
        ? ceiling.limit
        : null,
      budgetMayBeLimiting: result.budgetMayBeLimiting,
      budgetPressureKwh: result.budgetPressureKwh,
      ...(resolved.coldEveningSuspected !== undefined
        ? { coldEveningSuspected: resolved.coldEveningSuspected } : {}),
    },
    forecastStatus: resolveForecastStatusFromSource(resolved.source),
  };
}

// Persisted optionals may round-trip as null; only present values reach the readout.
function outlookFromStoredSuggestion(stored: EnergySignatureSuggestion): ResolvedOutlook {
  return {
    meanTempC: stored.forecastMeanTempC,
    source: stored.forecastSource,
    ...(stored.tempMinC != null ? { tempMinC: stored.tempMinC } : {}),
    ...(stored.tempMaxC != null ? { tempMaxC: stored.tempMaxC } : {}),
    ...(stored.coldEveningSuspected != null ? { coldEveningSuspected: stored.coldEveningSuspected } : {}),
    result: stored,
  };
}

function recomputeTomorrowSuggestion(
  input: WeatherAdvisorReadoutInput,
  fit: EnergySignatureFit,
  tomorrowKey: string,
): ResolvedOutlook | null {
  const met = resolveComingDayFromState(input.state, fit, tomorrowKey);
  const meanTempC = met?.meanTempC ?? resolvePersistenceMeanTempC(input.state);
  if (meanTempC === undefined) return null;
  return {
    meanTempC,
    source: met ? met.source : 'recent_days',
    ...(met?.tempMinC !== undefined ? { tempMinC: met.tempMinC } : {}),
    ...(met?.tempMaxC !== undefined ? { tempMaxC: met.tempMaxC } : {}),
    ...(met?.coldEveningSuspected !== undefined ? { coldEveningSuspected: met.coldEveningSuspected } : {}),
    // Same inputs the runtime recompute uses, so the number the card shows for
    // tomorrow is the number auto-apply would write — a readout that recomputed
    // without the pressure term would understate it.
    result: suggestDailyBudgetKwh({
      fit,
      targetDateKey: tomorrowKey,
      forecastMeanTempC: meanTempC,
      planningCeilingKw: readDayPlanningCeiling(input, tomorrowKey)?.kw,
      capacityDayHours: resolveLocalDayHours(tomorrowKey, input.timeZone),
      ...(input.state.budgetPressure !== undefined ? { budgetPressure: input.state.budgetPressure } : {}),
    }),
  };
}

const readDayPlanningCeiling = (input: WeatherAdvisorReadoutInput, dateKey: string) => {
  const startMs = getDateKeyStartMs(dateKey, input.timeZone);
  return input.getPlanningPowerCeiling(startMs, getNextLocalDayStartUtcMs(startMs, input.timeZone));
};

const resolveLocalDayHours = (dateKey: string, timeZone: string): number => {
  const dayStartMs = getDateKeyStartMs(dateKey, timeZone);
  return (getNextLocalDayStartUtcMs(dayStartMs, timeZone) - dayStartMs) / (60 * 60 * 1000);
};

/**
 * Payload forecastStatus: a prediction follows ITS provenance; without one
 * (learning / backfilling / needs_device), fall back to whether the MET cache
 * covers tomorrow so the always-rendered footer stays honest before the first fit.
 */
function resolveOutlookForecastStatus(
  outlook: { forecastStatus: WeatherForecastStatus } | null,
  state: WeatherHistoryState,
  tomorrowKey: string,
): WeatherForecastStatus {
  return outlook ? outlook.forecastStatus : resolvePayloadForecastStatus(state, tomorrowKey);
}

/**
 * The forecast comes from MET Norway: `met_api` → `forecast`; the persistence
 * fallback (`recent_days`) → `recent_days`. A lingering stored suggestion from
 * the retired +24h-device source would also be a non-`met_api` value, so it maps
 * to `recent_days` (its mean was a recent-days proxy anyway).
 */
function resolveForecastStatusFromSource(
  source: EnergySignatureSuggestion['forecastSource'],
): WeatherForecastStatus {
  return source === 'met_api' ? 'forecast' : 'recent_days';
}

/**
 * Forecast provenance when there is NO prediction — resolved from whether the
 * MET cache covers tomorrow so the always-rendered footer stays honest before
 * the first fit exists.
 */
function resolvePayloadForecastStatus(
  state: WeatherHistoryState,
  tomorrowKey: string,
): WeatherForecastStatus {
  // Mirror the suggestion path (resolveComingDayFromState): only credit MET when
  // tomorrow is FULLY covered. A partial cached day is rejected for the numbers
  // (→ recent_days), so the footer/attribution must not label it `forecast` either.
  return resolveMetDay(state.metForecast, tomorrowKey)?.fullDayCoverage === true ? 'forecast' : 'recent_days';
}

/** 1 °C bins over usable days — the count-weighted symbols the chart renders. */
function buildScatterBins(usableRecords: WeatherDailyRecord[]): WeatherScatterBin[] {
  const byBin = new Map<number, number[]>();
  for (const record of usableRecords) {
    const bin = Math.round(record.tempMeanC);
    byBin.set(bin, [...(byBin.get(bin) ?? []), record.kwhTotal as number]);
  }
  return [...byBin.entries()]
    .sort(([a], [b]) => a - b)
    .map(([tempBinC, kwhs]) => ({
      tempBinC,
      kwhMedian: quantile(kwhs, 0.5),
      kwhQ1: quantile(kwhs, 0.25),
      kwhQ3: quantile(kwhs, 0.75),
      count: kwhs.length,
    }));
}

/**
 * 5 °C coverage bins from the coldest to the warmest observed usable day,
 * extended one bin when tomorrow's forecast falls outside the observed range
 * so the band can show tomorrow standing on thin ice.
 */
function buildCoverageBins(
  usableRecords: WeatherDailyRecord[],
  tomorrowTempC: number | undefined,
): WeatherCoverageBin[] {
  if (usableRecords.length === 0) return [];
  const temps = usableRecords.map((record) => record.tempMeanC);
  const spanTemps = tomorrowTempC === undefined ? temps : [...temps, tomorrowTempC];
  const firstBin = Math.floor(Math.min(...spanTemps) / COVERAGE_BIN_WIDTH_C) * COVERAGE_BIN_WIDTH_C;
  const lastBin = Math.floor(Math.max(...spanTemps) / COVERAGE_BIN_WIDTH_C) * COVERAGE_BIN_WIDTH_C;
  const binCount = Math.round((lastBin - firstBin) / COVERAGE_BIN_WIDTH_C) + 1;
  return Array.from({ length: binCount }, (_, index) => {
    const fromC = firstBin + index * COVERAGE_BIN_WIDTH_C;
    const days = temps.filter((temp) => temp >= fromC && temp < fromC + COVERAGE_BIN_WIDTH_C).length;
    return {
      fromC,
      toC: fromC + COVERAGE_BIN_WIDTH_C,
      days,
      sufficient: days >= COVERAGE_SUFFICIENT_DAYS,
    };
  });
}

/** Raw recent days (any quality, plottable kWh) for the accent overlay + tooltips. */
function buildRecentDays(yearRecords: WeatherDailyRecord[]): WeatherRecentDay[] {
  return yearRecords
    .filter((record) => (
      Number.isFinite(record.tempMeanC)
      && typeof record.kwhTotal === 'number'
      && Number.isFinite(record.kwhTotal)
      && record.kwhTotal > 0
    ))
    .slice(-RECENT_RAW_DAYS)
    .map((record) => ({
      dateKey: record.dateKey,
      tempMeanC: record.tempMeanC,
      kwhTotal: record.kwhTotal as number,
      quality: record.quality,
    }));
}

function buildYesterday(
  records: WeatherDailyRecord[],
  fit: EnergySignatureFit | null,
  todayKey: string,
): WeatherAdvisorYesterday | null {
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const record = records.find((entry) => entry.dateKey === yesterdayKey);
  if (!record || !isUsableSignatureDay(record)) return null;
  const kwhTotal = record.kwhTotal as number;
  return {
    dateKey: record.dateKey,
    tempMeanC: record.tempMeanC,
    kwhTotal,
    deviationKwh: fit ? kwhTotal - typicalKwhFor(fit, record) : null,
  };
}

/** Median residual of the most recent usable days — the drift sentence's magnitude. */
function computeDriftDeviationKwh(usableRecords: WeatherDailyRecord[], fit: EnergySignatureFit): number {
  const residuals = usableRecords
    .slice(-DRIFT_RECENT_DAYS)
    .map((record) => (record.kwhTotal as number) - typicalKwhFor(fit, record));
  return quantile(residuals, 0.5);
}

const typicalKwhFor = (fit: EnergySignatureFit, record: WeatherDailyRecord): number => (
  predictDailyKwh(fit, record.tempMeanC, record.dateKey) ?? fit.medianDayKwh
);
