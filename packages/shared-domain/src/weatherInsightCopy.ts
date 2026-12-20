// User-facing copy + number formatting for the hidden "Weather insight"
// surface (Budget Tomorrow card, detail view, Settings pickers).
//
// Lives in shared-domain so the settings UI and any future runtime logging
// speak the same words for the same signal (`feedback_ui_text_shared_with_logs`).
// Import this module DIRECTLY — there is no shared-domain barrel.
//
// Copy spec of record: `notes/weather-insight-spec.md` (S1–S8 states,
// formatting-rules table, marker grammar). Vocabulary rules:
// no "model/regression/R²/HDD" anywhere; confidence is words (`Estimating` /
// `Refining` / silence) reusing the smart-task vocabulary; remedies name the
// daily budget, never the hard cap.

import type {
  EnergySignatureConfidence,
  WeatherCoverageBin,
  WeatherAdvisorSettingsEcho,
  WeatherDeviceReading,
  WeatherForecastStatus,
} from '../../contracts/src/weatherAdvisorTypes';

// U+2212 minus (repo convention for negative numbers in UI copy).
const MINUS = '−';

const signed = (value: number, formatted: string): string => (
  value < 0 ? `${MINUS}${formatted}` : formatted
);

/** Whole number at ≥ 10 kWh, one decimal below (`47 kWh`, `8.5 kWh`). */
export const formatDailyKwh = (value: number): string => {
  const abs = Math.abs(value);
  const text = abs >= 10 ? String(Math.round(abs)) : abs.toFixed(1);
  return `${signed(value, text)} kWh`;
};

/** Expected range, whole kWh with an en dash (`41–52 kWh`). */
export const formatKwhRange = (lowKwh: number, highKwh: number): string => (
  `${Math.round(lowKwh)}–${Math.round(highKwh)} kWh`
);

/** Per-degree extra, one decimal with a leading `+` (`+1.8 kWh/day`). */
export const formatPerDegree = (kwhPerDegree: number): string => (
  `+${Math.abs(kwhPerDegree).toFixed(1)} kWh/day`
);

/** Whole °C (`2 °C`, `−8 °C`). */
export const formatTempC = (value: number): string => {
  const rounded = Math.round(value);
  return `${signed(rounded, String(Math.abs(rounded)))} °C`;
};

/** Approximate temperature (`≈ 13 °C`). */
export const formatApproxTempC = (value: number): string => `≈ ${formatTempC(value)}`;

/** Tomorrow's forecast low/high (`Low −4 °C · High 6 °C`); whole °C, U+2212 minus. */
export const composeTomorrowLowHigh = (lowC: number, highC: number): string => (
  `Low ${formatTempC(lowC)} · High ${formatTempC(highC)}`
);

/** Heat loss to the nearest 10 W (`≈ 150 W per °C`). */
export const formatHeatLossW = (wPerK: number): string => (
  `≈ ${Math.round(wPerK / 10) * 10} W per °C`
);

const formatDays = (days: number): string => (days === 1 ? '1 day' : `${days} days`);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** `2026-03-12` → `12 Mar` (scatter dot tooltips). */
export const formatTooltipDate = (dateKey: string): string => {
  const month = Number.parseInt(dateKey.slice(5, 7), 10);
  const day = Number.parseInt(dateKey.slice(8, 10), 10);
  if (!Number.isFinite(month) || !Number.isFinite(day) || month < 1 || month > 12) return dateKey;
  return `${day} ${MONTHS[month - 1]}`;
};

// ── Feature naming + chips ─────────────────────────────────────────────────

export const WEATHER_INSIGHT_TITLE = 'Weather insight';
export const WEATHER_CHIP_ROUGH_ESTIMATE = 'Rough estimate';
/**
 * MET Norway CC-BY 4.0 attribution — a HARD requirement wherever the forecast
 * shows (the detail device footer is its home; also rendered on the Tomorrow
 * card). The data is fetched from MET Norway Locationforecast 2.0.
 */
export const WEATHER_ATTRIBUTION_MET = 'Weather data from MET Norway';

/** Smart-task confidence vocabulary: low → Estimating, medium → Refining, high → no chip. */
export const resolveWeatherConfidenceChip = (
  confidence: EnergySignatureConfidence,
): string | null => {
  if (confidence === 'low') return 'Estimating';
  if (confidence === 'medium') return 'Refining';
  return null;
};

// ── Tomorrow card (Budget plan view) ───────────────────────────────────────

export const composeTomorrowTitle = (tempC: number): string => (
  `Tomorrow: around ${formatTempC(tempC)}`
);

export const WEATHER_SOURCE_FORECAST = 'Forecast for tomorrow’s average';
/**
 * MET unavailable / partial → the prediction leans on the trailing week of
 * observed days.
 */
export const WEATHER_SOURCE_PERSISTENCE = 'Forecast unavailable — showing what recent weather suggests.';
/** No hub location: the same fallback, naming the one fix the owner controls. */
export const WEATHER_SOURCE_NO_LOCATION = 'Showing what recent weather suggests: your Homey has no location set. '
  + 'Set it in the Homey app to get tomorrow’s forecast.';

/** Maps the producer-resolved forecast provenance to the Tomorrow-card source line. */
export const composeForecastSourceLine = (status: WeatherForecastStatus): string => {
  if (status === 'forecast') return WEATHER_SOURCE_FORECAST;
  return status === 'no_location' ? WEATHER_SOURCE_NO_LOCATION : WEATHER_SOURCE_PERSISTENCE;
};

export const WEATHER_ROW_EXPECTED_USAGE = 'Expected usage';
export const WEATHER_ROW_SUGGESTED_BUDGET = 'Suggested daily budget';
export const WEATHER_ROW_YOUR_BUDGET = 'Your daily budget';
/** S5: the expected range comes from recent days, not a temperature estimate. */
export const WEATHER_EXPECTED_FROM_RECENT_DAYS = 'Based on your recent days.';

export const WEATHER_BUTTON_ADJUST_BUDGET = 'Adjust budget';
export const WEATHER_BUTTON_DETAILS = 'Weather details';

export const WEATHER_REASON_COLDER_THAN_OBSERVED = 'Tomorrow looks colder than any day PELS has '
  + 'measured — the range is wider than usual.';
export const WEATHER_REASON_DRIFT_WIDER = 'Recent days ran higher than usual, so the range is wider.';
// Says "your devices", not "recent cold days". Two fixes over the old wording:
// the trigger is no longer gated on a cold forecast (a home is limited by its
// budget in mild weather just as easily — the case the cold-only wording
// described wrongly), and a budget limits DEVICES, not days. "recently" carries
// the time anchor once, so the follow-on clause does not have to restate it with
// a different span in mind.
export const WEATHER_REASON_BUDGET_LIMITING = 'Your budget has recently been limiting your devices, '
  + 'so the suggestion is raised to match.';
/**
 * A raised suggestion with no device recently proven held back. The correction
 * behind it grows from usage that went over the budget, heater demand the
 * budget held back, and smart tasks the budget made miss their deadline, and it
 * fades over more days than the recent-limiting check looks back. A smart task
 * the budget made miss raises it even on a day that ended under the budget. So
 * the sentence names what all three share, recent demand, and claims neither an
 * overshoot nor a budget that was too small.
 */
export const WEATHER_REASON_RECENT_DEMAND = 'The suggestion includes extra room based on recent demand.';

/**
 * The reason line under a raised suggestion. Names the part of the raise that
 * covers measured extra usage or unresolved demand, because "raised to match"
 * with no number leaves the owner unable to tell a small nudge from a large
 * correction.
 *
 * Name the suggestion explicitly: the correction is a component of that total,
 * and can exceed the visible difference from the currently applied budget.
 * Callers pass the contribution that survived the clamp ladder, so the sentence
 * never claims a raise the suggestion did not receive; under 1 kWh it is dropped
 * as too small to act on.
 */
export const composeBudgetLimitingReason = (budgetPressureKwh: number, budgetMayBeLimiting = true): string => {
  const sized = Number.isFinite(budgetPressureKwh) && budgetPressureKwh >= 1;
  if (!budgetMayBeLimiting) {
    // One sentence, the same source-neutral claim, with the size of the room.
    return sized
      ? `The suggestion includes ${formatDailyKwh(budgetPressureKwh)} of extra room based on recent demand.`
      : WEATHER_REASON_RECENT_DEMAND;
  }
  if (!sized) return WEATHER_REASON_BUDGET_LIMITING;
  return `${WEATHER_REASON_BUDGET_LIMITING} ${formatDailyKwh(budgetPressureKwh)} of the suggestion `
    + 'covers recent demand beyond your budget.';
};

// Tomorrow’s expected usage is higher than PELS can plan within this target.
export const WEATHER_WARN_OVER_HARDCAP_TITLE = 'Tomorrow may need more than your peak demand target allows';
export const WEATHER_WARN_OVER_HARDCAP_BODY = 'PELS may need to limit some devices in the coldest hours '
  + 'to stay within your peak demand target.';

// The same warning when the grid import limit sets the day's ceiling (Capacity
// limit off, or a grid limit below hard cap minus safety margin): naming the hard
// cap there would blame a limit that is not binding. The grid import limit is not
// a remedy either, and PELS is not a circuit breaker, so the body says PELS
// reduces flexible loads rather than promising to hold import under the limit.
export const WEATHER_WARN_OVER_GRID_LIMIT_TITLE = 'Tomorrow may need more than your grid import limit allows';
export const WEATHER_WARN_OVER_GRID_LIMIT_BODY = 'Tomorrow’s expected usage is higher than your grid import '
  + 'limit can deliver in a day. PELS will reduce flexible loads near the limit, so some managed usage may be '
  + 'limited in the coldest hours.';

// The same warning when Main fuse sets the grid ceiling, below any Grid import limit.
export const WEATHER_WARN_OVER_MAIN_FUSE_TITLE = 'Tomorrow may need more than your main fuse allows';
export const WEATHER_WARN_OVER_MAIN_FUSE_BODY = 'Tomorrow’s expected usage is higher than your main fuse '
  + 'can deliver in a day. PELS will reduce flexible loads near the limit, so some managed usage may be '
  + 'limited in the coldest hours.';

export type WeatherVerdictTone = 'ok' | 'warn';
export type WeatherTomorrowVerdict = { text: string; tone: WeatherVerdictTone };

export const WEATHER_VERDICT_COVERS_WITH_ROOM = 'Your budget covers tomorrow with room to spare.';
export const WEATHER_VERDICT_SHOULD_COVER = 'Your budget should cover tomorrow.';
/** Tight-tier reason when tomorrow genuinely has a cold evening (producer-resolved). */
export const WEATHER_VERDICT_MAY_BE_TIGHT_COLD_EVENING
  = 'Tomorrow may be tight — a cold evening could use the whole budget.';
/** Tight-tier reason otherwise: the tightness is variance, not a forecast cold snap. */
export const WEATHER_VERDICT_MAY_BE_TIGHT
  = 'Tomorrow may be tight — a heavier-than-usual day could use the whole budget.';
export const WEATHER_VERDICT_LIKELY_SHORT = 'Tomorrow likely needs more than your budget. '
  + 'PELS will hold managed devices back to stay inside it.';

/**
 * Verdict ladder: the active daily budget vs tomorrow's prediction quantiles
 * (q50/q80/q90 = prediction + residual quantiles). Null when no daily budget
 * is set — the card then shows the numbers without a judgment. The TIER is
 * driven purely by the quantiles so it never contradicts the suggested budget;
 * `coldEveningSuspected` only chooses WHICH tight-tier sentence to show, so the
 * "cold evening" clause is never claimed on a mild day (it is producer-resolved
 * from the forecast's evening hours vs the balance point).
 */
export const resolveTomorrowVerdict = (params: {
  currentDailyBudgetKwh: number | null;
  predictionKwh: number;
  residualQ50: number;
  residualQ80: number;
  residualQ90: number;
  coldEveningSuspected?: boolean;
}): WeatherTomorrowVerdict | null => {
  const { currentDailyBudgetKwh, predictionKwh, residualQ50, residualQ80, residualQ90 } = params;
  if (currentDailyBudgetKwh === null || !Number.isFinite(currentDailyBudgetKwh)) return null;
  if (currentDailyBudgetKwh >= predictionKwh + residualQ90) {
    return { text: WEATHER_VERDICT_COVERS_WITH_ROOM, tone: 'ok' };
  }
  if (currentDailyBudgetKwh >= predictionKwh + residualQ80) {
    return { text: WEATHER_VERDICT_SHOULD_COVER, tone: 'ok' };
  }
  if (currentDailyBudgetKwh >= predictionKwh + residualQ50) {
    return {
      text: params.coldEveningSuspected === true
        ? WEATHER_VERDICT_MAY_BE_TIGHT_COLD_EVENING
        : WEATHER_VERDICT_MAY_BE_TIGHT,
      tone: 'warn',
    };
  }
  return { text: WEATHER_VERDICT_LIKELY_SHORT, tone: 'warn' };
};

// ── Detail view: summary card ──────────────────────────────────────────────

/** Ready-state headline — the whole feature in one breath. */
export const composeSummaryHeadline = (params: {
  baseLoadKwhPerDay: number;
  slopeKwhPerDegree: number;
  balancePointC: number;
}): string => (
  `Your home uses about ${formatDailyKwh(params.baseLoadKwhPerDay)} on a warm day, `
  + `and about ${Math.abs(params.slopeKwhPerDegree).toFixed(1)} kWh more for each degree below `
  + `${formatApproxTempC(params.balancePointC)}.`
);

/** S4 winter-only headline — anchored at 0 °C, no balance point claimed. */
export const composeWinterOnlyHeadline = (params: {
  kwhAtZeroC: number;
  slopeKwhPerDegree: number;
}): string => (
  `On a day around 0 °C your home uses about ${formatDailyKwh(params.kwhAtZeroC)}, `
  + `and about ${Math.abs(params.slopeKwhPerDegree).toFixed(1)} kWh more for each degree colder.`
);

/** S5 uncorrelated — a valid, honest outcome, not a failure. */
export const composeUncorrelatedSummary = (usableDays: number): string => (
  `Your usage doesn’t follow the weather. Across ${formatDays(usableDays)}, colder days don’t use `
  + 'noticeably more energy — normal for homes without electric heating.'
);

export const composeBasedOnDays = (usableDays: number): string => (
  `Based on ${formatDays(usableDays)} over the last year.`
);

/**
 * Yesterday vs typical-for-its-temperature. Deviation inside the typical band
 * (residual q10..q90) reads as "about what's typical"; outside it names the
 * signed difference. Today is never judged — it is incomplete.
 */
export const composeYesterdayLine = (params: {
  kwhTotal: number;
  tempMeanC: number;
  deviationKwh: number | null;
  typicalLowDeviation: number;
  typicalHighDeviation: number;
}): string => {
  const { kwhTotal, tempMeanC, deviationKwh, typicalLowDeviation, typicalHighDeviation } = params;
  const prefix = `Yesterday: ${formatDailyKwh(kwhTotal)} — `;
  const temp = formatTempC(tempMeanC);
  if (deviationKwh === null || (deviationKwh >= typicalLowDeviation && deviationKwh <= typicalHighDeviation)) {
    return `${prefix}about what’s typical for ${temp}.`;
  }
  const magnitude = formatDailyKwh(Math.abs(deviationKwh));
  return deviationKwh > 0
    ? `${prefix}${magnitude} more than typical for ${temp}.`
    : `${prefix}${magnitude} less than typical for ${temp}.`;
};

/** S6 drift subline (warn tone) — cause candidates plus a self-healing promise. */
export const composeDriftNotice = (deviationKwhPerDay: number): string => (
  `Recent days run about ${formatDailyKwh(Math.max(0, deviationKwhPerDay))}/day above what’s typical for the `
  + 'temperature. If something changed — a new device, guests, heating settings — the estimate will '
  + 'catch up over a few weeks.'
);

// ── Detail view: "Your home in numbers" ────────────────────────────────────

export const WEATHER_NUMBERS_TITLE = 'Your home in numbers';
export const WEATHER_ROW_WARM_DAY_USAGE = 'Warm-day usage';
export const WEATHER_ROW_PER_DEGREE = 'Each degree colder';
export const WEATHER_ROW_HEATING_BELOW = 'Heating kicks in below';
export const WEATHER_VALUE_NOT_CLEAR_YET = 'Not clear yet';
export const WEATHER_MORE_DETAIL = 'More detail';

export const formatWarmDayUsage = (baseLoadKwhPerDay: number): string => (
  `≈ ${formatDailyKwh(baseLoadKwhPerDay)}/day`
);

export const composeNumbersFootnote = (
  usableDays: number,
  backfilledDays: number,
  suppressedDaysExcluded = 0,
): string => {
  const base = backfilledDays > 0
    ? `Based on ${formatDays(usableDays)}, backfilled from your usage history.`
    : `Based on ${formatDays(usableDays)}.`;
  return suppressedDaysExcluded > 0
    ? `${base} ${formatDays(suppressedDaysExcluded)} left out — your budget limited them.`
    : base;
};

export const composeSlopeRange = (lowKwhPerDegree: number, highKwhPerDegree: number): string => (
  `Usually between +${lowKwhPerDegree.toFixed(1)} and +${highKwhPerDegree.toFixed(1)} kWh per degree.`
);

export const WEATHER_CURVATURE_NOTE = 'Usage rises faster on the coldest days — common for heat pumps.';

export const composeHeatLossDetail = (wPerK: number): string => (
  `Rough heat loss: ${formatHeatLossW(wPerK)} of indoor–outdoor difference. Treat as a ballpark — it `
  + 'assumes electric heating covers all heat loss; with a heat pump the true figure is higher.'
);

/** S4 supporting line: the cold half is trustworthy, the warm half is a promise. */
export const composeWinterOnlySupport = (warmestObservedC: number): string => (
  `PELS has only seen days below ${formatTempC(warmestObservedC)} so far. Cold-weather estimates are `
  + 'solid; warm-weather numbers will fill in as the season turns.'
);

// ── Detail view: scatter + coverage ────────────────────────────────────────

export const WEATHER_SCATTER_TITLE = 'Usage and outside temperature';
export const WEATHER_SCATTER_SUBTITLE = 'Each dot is one day from the last year.';
export const WEATHER_SCATTER_SUBTITLE_LEARNING = 'Each dot is one day. Estimates appear after about 21 days.';
export const WEATHER_LEGEND_DAY = 'One day';
export const WEATHER_LEGEND_ESTIMATE = 'Estimate';
export const WEATHER_LEGEND_TOMORROW = 'Tomorrow';

/** Axis-side micro-label for the balance tick (`≈13°`). */
export const composeBalanceTickLabel = (balancePointC: number): string => (
  `≈${signed(Math.round(balancePointC), String(Math.abs(Math.round(balancePointC))))}°`
);

export const composeBalanceTooltip = (balancePointC: number): string => (
  `Below about ${formatTempC(balancePointC)}, heating pushes usage up.`
);

export const composeTomorrowDotTooltip = (params: {
  tempMeanC: number;
  lowKwh: number;
  highKwh: number;
}): string => (
  `Tomorrow ≈ ${formatTempC(params.tempMeanC)} — expect ${formatKwhRange(params.lowKwh, params.highKwh)}.`
);

export const composeDayDotTooltip = (params: {
  dateKey: string;
  tempMeanC: number;
  kwhTotal: number;
  partial: boolean;
}): string => {
  const base = `${formatTooltipDate(params.dateKey)} · ${formatTempC(params.tempMeanC)} · `
    + `${formatDailyKwh(params.kwhTotal)}`;
  return params.partial ? `${base} · partial day` : base;
};

export const composeBinTooltip = (params: {
  tempBinC: number;
  kwhQ1: number;
  kwhQ3: number;
  count: number;
}): string => (
  `Around ${formatTempC(params.tempBinC)}: typically ${formatKwhRange(params.kwhQ1, params.kwhQ3)} `
  + `(${formatDays(params.count)})`
);

export const WEATHER_COVERAGE_LEGEND = 'Darker = more days measured.';

/**
 * Coverage caption from the 5 °C bins: the solid span plus at most one edge
 * sentence for the rougher side. Empty when no bin is solid yet — the band's
 * shades already tell that story.
 */
export const composeCoverageCaption = (bins: WeatherCoverageBin[]): string => {
  const solid = bins.filter((bin) => bin.sufficient);
  if (solid.length === 0) return '';
  const solidFromC = Math.min(...solid.map((bin) => bin.fromC));
  const solidToC = Math.max(...solid.map((bin) => bin.toC));
  const sentences = [`Solid from ${formatTempC(solidFromC)} to ${formatTempC(solidToC)}.`];
  const hasSparseCold = bins.some((bin) => !bin.sufficient && bin.toC <= solidFromC);
  const hasSparseWarm = bins.some((bin) => !bin.sufficient && bin.fromC >= solidToC);
  if (hasSparseCold) {
    sentences.push(`Few days colder than ${formatTempC(solidFromC)} — estimates there are rougher.`);
  } else if (hasSparseWarm) {
    sentences.push(`Few days warmer than ${formatTempC(solidToC)} — estimates there are rougher.`);
  }
  return sentences.join(' ');
};

// ── Detail view: device footer ─────────────────────────────────────────────

/**
 * Detail device footer: the outdoor (historical) temperature device + the MET
 * Norway forecast attribution. The forecast now comes from a direct MET fetch,
 * not a device, so the old "Forecast: <device>" half is the mandatory CC-BY
 * attribution line.
 */
/** Footer forecast half when MET is unavailable and the prediction leans on recent days. */
export const WEATHER_FOOTER_FORECAST_RECENT = 'Forecast: recent days';

/**
 * `forecastFromMet` gates the CC-BY MET credit so it is shown only when MET
 * data is actually displayed (never above a recent-days fallback).
 */
export const composeDeviceFooter = (
  settings: WeatherAdvisorSettingsEcho,
  outdoorReading: WeatherDeviceReading,
  forecastFromMet: boolean,
): string => {
  const forecast = forecastFromMet ? WEATHER_ATTRIBUTION_MET : WEATHER_FOOTER_FORECAST_RECENT;
  return `${composeFooterOutdoor(settings, outdoorReading)} · ${forecast}`;
};

const composeFooterOutdoor = (settings: WeatherAdvisorSettingsEcho, outdoorReading: WeatherDeviceReading): string => {
  if (settings.outdoorDeviceName !== null) return `Temperature: ${settings.outdoorDeviceName}`;
  if (outdoorReading.status === 'removed') return 'Temperature: removed from Homey';
  // A configured device whose name couldn't be read is "not responding", never
  // "not set" — the user must be able to tell a lost setting from a quiet device.
  return settings.outdoorDeviceId !== null ? 'Temperature: not responding' : 'Temperature: not set';
};

export const WEATHER_BUTTON_CHANGE_IN_SETTINGS = 'Change in Settings';

// ── States S1–S3 + error ───────────────────────────────────────────────────

export const WEATHER_SETUP_BODY = 'PELS can learn how outside temperature drives your daily usage, '
  + 'and predict tomorrow’s total. Pick the device that measures outdoor temperature to start.';
export const WEATHER_SETUP_BUTTON = 'Choose temperature device';
/**
 * Gentle nudge on the setup card, shown only when no daily budget is configured.
 * Names what the budget unlocks (the tomorrow verdict) rather than vaguely
 * grading the whole feature — prediction/numbers work without a budget.
 */
export const WEATHER_SETUP_BUDGET_HINT = 'Set a daily budget and PELS can tell you whether '
  + 'tomorrow fits inside it.';

export const WEATHER_BACKFILL_TITLE = 'Reading your history…';
export const WEATHER_BACKFILL_BODY = 'Matching the past year of your usage with past temperatures. '
  + 'This runs once and can take a few minutes the first time.';

export const WEATHER_LEARNING_TITLE = 'Learning your home';
/**
 * Warn note on the learning card when the configured outdoor device reads
 * unreadable. Conditional ("right now" / "if this keeps up") because the signal
 * is a single live read that may be a transient miss — it must not assert the
 * feature is broken on one failed read.
 */
// Names the actual control to fix (mirrors WEATHER_OUTDOOR_PICKER_LABEL — that
// const is declared later in this file, so the label is inlined here).
export const WEATHER_LEARNING_STUCK = 'PELS can’t read your outdoor device right now — if this '
  + 'keeps up, learning will stall. Check the Outdoor temperature device in Settings.';
/** The configured outdoor device is gone from Homey: no retry brings it back. */
export const WEATHER_OUTDOOR_REMOVED = 'This device was removed from Homey. '
  + 'Choose another outdoor temperature device so PELS can keep learning.';
/** One-time celebration when the first estimate becomes available. */
export const WEATHER_FIRST_ESTIMATE_TOAST = 'Weather insight is ready — here’s tomorrow’s outlook.';
export const composeLearningBody = (usableDays: number): string => (
  `PELS has ${formatDays(usableDays)} of usage and temperature so far. The first estimate appears `
  + 'after about 21 days.'
);

export const WEATHER_ERROR_TITLE = 'Weather insight isn’t available right now.';
export const WEATHER_ERROR_BODY = 'Couldn’t load the weather readout. PELS will try again the next '
  + 'time you open this page.';

// ── Settings section ───────────────────────────────────────────────────────
// The sub-page title comes from the panel hero (static); this section renders
// the master on/off switch, then (when on) the intro hint + the two pickers.

/**
 * Master switch row at the top of the sub-page. The page hero already names the
 * feature, so the supporting line carries the value proposition — what turning
 * it on actually does. Shown whether the feature is on or off (the switch is the
 * feature gate; off ⇒ only this row renders).
 */
export const WEATHER_ENABLE_LABEL = 'Weather insight';
export const WEATHER_ENABLE_SUPPORTING = 'Predict tomorrow’s usage from outside temperature.';
/**
 * Off-state pitch shown below the master switch — leads with the budget payoff
 * (the reason to turn it on) and names the next step, so the off page sells the
 * feature instead of reading as a bare toggle. Readable body copy, not a muted
 * hint. No daily budget configured is fine — the setup card nudges that later.
 */
export const WEATHER_DISABLED_PITCH = 'See whether tomorrow’s weather will fit inside your daily '
  + 'budget. Turn it on and pick your outdoor temperature device to start.';

export const WEATHER_SETTINGS_SECTION_HINT
  = 'PELS reads outdoor temperature from this sensor. Tomorrow’s forecast comes from MET Norway automatically.';

// ── Auto-apply suggested budget ────────────────────────────────────────────
// A switch on the sub-page (below the pickers) that lets the suggested daily
// budget set the daily budget automatically each day. Off by default.

export const WEATHER_AUTO_APPLY_LABEL = 'Apply the suggestion automatically';
// Names the COST, not just the action: it replaces a number the user set by hand.
export const WEATHER_AUTO_APPLY_SUPPORTING = 'Each day, PELS replaces your daily budget with the '
  + 'suggested value.';
/** Inert-state hint: names the control AND where to reach it, so it isn't a dead end. */
export const WEATHER_AUTO_APPLY_NEEDS_BUDGET = 'Enable the daily budget in Budget settings for this '
  + 'to take effect.';
/** Tomorrow-card status line, shown when auto-apply is on, explaining why the budget tracks the suggestion. */
export const WEATHER_AUTO_APPLY_STATUS = 'PELS sets your daily budget automatically each day.';

/** "Last applied: 44 kWh on 13 Jun." under the auto-apply switch. */
export const composeLastAutoApply = (dateKey: string, kwh: number): string => (
  `Last applied: ${formatDailyKwh(kwh)} on ${formatTooltipDate(dateKey)}.`
);

/** Shown when no Homey device exposes a temperature reading PELS can use. */
export const WEATHER_NO_TEMPERATURE_DEVICES = 'PELS found no temperature devices in Homey. Add a '
  + 'device that reports outdoor temperature on its main reading, then pick it here.';
export const WEATHER_OUTDOOR_PICKER_LABEL = 'Outdoor temperature device';
export const WEATHER_OUTDOOR_PICKER_HINT = 'Pick a device that reports the current outdoor '
  + 'temperature at your home.';
export const WEATHER_PICKER_NONE = 'No device';
/** A previously-selected device that is no longer in Homey (kept selectable so the setting isn't lost). */
export const WEATHER_PICKER_ORPHAN = 'Previously selected device (no longer available)';
/** A configured device shown before the device list has loaded (neutral, not "deleted"). */
export const WEATHER_PICKER_SELECTED_LOADING = 'Selected device';

// ── Picker live-validity lines ─────────────────────────────────────────────
// Shown under each picker so the user sees a chosen device actually works the
// instant they pick it, instead of waiting ~21 days for the first estimate.

export type WeatherReadingLine = { text: string; tone: 'ok' | 'warn' };

/** Live outdoor reading under the outdoor picker; null when no device is configured. */
export const composeOutdoorReadingLine = (reading: WeatherDeviceReading): WeatherReadingLine | null => {
  if (reading.status === 'no_device') return null;
  if (reading.status === 'reading') return { text: `Reading ${formatTempC(reading.tempC)} now`, tone: 'ok' };
  if (reading.status === 'removed') return { text: WEATHER_OUTDOOR_REMOVED, tone: 'warn' };
  // The remedy points at the actual failure mode (a non-temperature device, or
  // one reporting on a sub-capability) — and the warn line is self-contained
  // because the static hint is hidden once a device is selected.
  return {
    text: 'PELS can’t read a temperature from this device — pick one that reports temperature on its main reading.',
    tone: 'warn',
  };
};
