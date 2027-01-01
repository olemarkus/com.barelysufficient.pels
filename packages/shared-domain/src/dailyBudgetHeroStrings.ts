// Canonical wording for the Budget panel's hero "did we land?" / "what's left
// today?" decision sentences, plus the supporting headline labels and chart
// subtitles. The Budget page is the user's canonical "should I run loads now?"
// surface, so any runtime log that quotes the hero must pull from the same
// source — Rule 4 (UI text shared with logs) and `notes/ui-terminology.md`.
//
// The compose-* helpers take pre-formatted kWh / cost text from the caller
// (settings-ui owns `formatKWh` / `formatCost`) and return the final hero
// subline. Keeping the formatters out of shared-domain avoids dragging
// settings-ui-local utilities into a browser-safe package; the language and
// punctuation stay here.

// Status / view discriminants used by the resolvers below. Mirror the
// settings-ui aliases (`BudgetStatus`, `BudgetRedesignDayView`,
// `BudgetRedesignChartMode`, `DominantCause`) without importing them — the
// settings-ui types can `=` these to keep both sides in lockstep.
export type DailyBudgetHeroStatus = 'noPlan' | 'within' | 'tight' | 'over';
export type DailyBudgetHeroDayView = 'today' | 'tomorrow' | 'yesterday';
export type DailyBudgetHeroChartMode = 'progress' | 'hourlyPlan';
export type DailyBudgetHeroDominantCause = 'managed' | 'background';

// Finish-of-day decision sentences for the yesterday view (rendered as the
// hero decision line and the chart subtitle).
export const YESTERDAY_FINISHED_OVER_BUDGET = 'Yesterday finished over budget.';
export const YESTERDAY_FINISHED_WITHIN_BUDGET = 'Yesterday finished within budget.';
// Yesterday closed with no daily budget recorded for it (it ran without one, or
// closed before PELS kept each day's budget): the hero shows its usage alone.
export const YESTERDAY_NO_BUDGET_RECORDED = 'No daily budget was recorded for yesterday.';

// Finish-of-day chart-subtitle sentences for the yesterday view. Distinct from
// the decision-line strings above because the chart subtitle drops the leading
// time anchor ("Yesterday") — the chart title already establishes the day.
export const CHART_FINISHED_OVER_DAILY_BUDGET = 'Finished over the daily budget.';
export const CHART_FINISHED_WITHIN_BUDGET = 'Finished within budget.';

// Hero headline labels per day view. The today label is "Projected today"
// because the figure is a projection, not a used-so-far reading.
export const DAILY_BUDGET_HEADLINE_LABEL_BY_VIEW: Record<DailyBudgetHeroDayView, string> = {
  yesterday: "Yesterday's total",
  today: 'Projected today',
  tomorrow: 'Planned for tomorrow',
};

// Disabled / waiting comparison strings shown in place of the kWh comparison
// line when the budget feature is off or the payload has not arrived yet.
export const DAILY_BUDGET_DISABLED_WAITING = 'Waiting for daily budget data';
export const DAILY_BUDGET_DISABLED_OFF = 'Daily budget off';

// Shown when the budget could not be read, which says nothing about the plan itself.
export const DAILY_BUDGET_UNREAD = 'Daily budget couldn’t be read';
export const DAILY_BUDGET_UNREAD_RETRYING = 'PELS tries again shortly.';

// Hero delta-pill labels for the today / tomorrow comparison row. The
// `composeBudgetHeroOverBy` helper owns its own kWh formatting (one decimal)
// so the runtime logger can quote the exact pill label without re-importing
// the settings-ui-local `formatKWh`. Mirrors the `formatComparisonKWh` shape
// used in `budgetRedesignResolvers.ts`.
export const BUDGET_HERO_CLOSE_TO_BUDGET = 'Close to budget';
export const BUDGET_HERO_ON_BUDGET = 'On budget';
const formatBudgetHeroKWh = (value: number): string => (
  Number.isFinite(value) ? value.toFixed(1) : '--'
);
export const composeBudgetHeroOverBy = (kwh: number): string => (
  `Over by ${formatBudgetHeroKWh(kwh)} kWh`
);

// Daily-history chart budget-context stems (Usage tab readout + tooltip).
// They live here, next to the hero's over/within-budget language, so the
// over-budget vocabulary has one home — the chart context, the hero pill and
// any runtime log that quotes either stay in lockstep. Both reuse the hero's
// one-decimal kWh formatting.
export const composeKWhOverBudget = (kwh: number): string => (
  `${formatBudgetHeroKWh(kwh)} kWh over budget`
);
export const composeWithinBudgetOf = (budgetKWh: number): string => (
  `Within budget of ${formatBudgetHeroKWh(budgetKWh)} kWh`
);

// Price-shaping tagline shown beneath the hero comparison when the feature is
// on. The "no prices" variant only differs in the parenthetical disclaimer.
export const BUDGET_HERO_USING_CHEAPER_HOURS = 'Using cheaper hours';
export const BUDGET_HERO_USING_CHEAPER_HOURS_NO_PRICES = 'Using cheaper hours (price data unavailable)';

// Canonical words for the two sides of a usage attribution split. One home
// so the Usage chart legend, the Budget hourly-plan chart legend, and the
// Budget hero split-bar labels cannot drift apart (`notes/ui-terminology.md`
// pins the vocabulary: Managed / Background — never controlled/uncontrolled).
export const SPLIT_MANAGED_LABEL = 'Managed';
export const SPLIT_BACKGROUND_LABEL = 'Background';
// The measured remainder the split can't attribute to either side (sampling
// gaps, meter drift). It renders as a neutral third stack segment on the
// Usage chart (off-legend by design) and is NAMED only in the tapped readout
// so the visible ink is never unexplained. Decision recorded in
// `notes/ui-terminology.md` § usage readouts — "Other", not "unattributed"
// (jargon) and not a bare subtraction the user must do themselves.
export const SPLIT_OTHER_LABEL = 'Other';

// Today-view split labels that name managed vs background kWh totals,
// rendered beside the swatches under the Budget hero's stacked split bar.
// One decimal matches the settings-ui `formatKWh(value, 1)` precision used
// for the day's other hero figures.
const formatSplitKWh = (value: number): string => (
  Number.isFinite(value) ? `${value.toFixed(1)} kWh` : '-- kWh'
);
export const composeManagedSplitLabel = (managedKWh: number): string => (
  `${SPLIT_MANAGED_LABEL} ${formatSplitKWh(managedKWh)}`
);
export const composeBackgroundSplitLabel = (backgroundKWh: number): string => (
  `${SPLIT_BACKGROUND_LABEL} ${formatSplitKWh(backgroundKWh)}`
);
// Prefix for a split whose gross attribution exceeds the measured net total
// (self-consumed solar) — shared with the Usage readout's convention.
export const BUDGET_SPLIT_BEFORE_SOLAR_PREFIX = 'Before solar:';

// Prosumer subline: the current hour's export price — what the home is paid
// (or, when negative, pays) for exported power right now. The caller formats
// the price text through its `CostDisplay {unit, divisor}` (e.g. `0.34 kr/kWh`)
// so a raw øre value is never rendered as kr. Rendered only when an export
// price exists for the current hour; see `notes/ui-terminology.md`
// § "Solar and export price vocabulary".
export const composeExportPriceNow = (priceText: string): string => (
  `Export price now: ${priceText}`
);

// Today-view budget-status templates. Caller passes the formatted kWh
// quantity (e.g. `"1.2 kWh"`); shared-domain owns the surrounding language.
export const composeBudgetUsedOver = (remainingFormatted: string): string => (
  `${remainingFormatted} over budget already used`
);
// Consumption framing for the under-budget today view. The hero's delta chip
// ("N kWh to spare") is the single answer to "how much is left"; this subline
// names USED so far — a distinct quantity — rather than restating the
// remainder, so exactly one number on the card answers "how much is left"
// (`notes/ui-terminology.md` legibility item). Caller passes the formatted
// used-so-far kWh (`dailyBudgetKWh − remainingKWh`).
export const composeBudgetUsedSoFar = (usedFormatted: string): string => (
  `${usedFormatted} used so far today`
);

// Headline-row estimated-cost figure for the today view (e.g. `≈ 6.50 kr`).
// Promoted out of the usage subline (2026-07 Budget-hero clarity pass) so the
// money projection gets the same billing the kWh comparison has — parity with
// the Budget-and-Price widget's `Projected today … · … kr` headline. The `≈`
// prefix is the canonical money-estimate marker (`notes/ui-terminology.md`
// § Solar vocabulary: money figures are always prefixed `≈`); the time window
// is carried by the row's `Projected today` eyebrow.
export const composeEstimatedCostHeadline = (costFormatted: string): string => (
  `≈ ${costFormatted}`
);

// Tooltip on the headline cost figure: it is the END-OF-DAY estimate, and on
// days where the projected cost lands near the used-so-far kWh figure below
// it, the scope needs naming.
export const BUDGET_ESTIMATED_COST_TOOLTIP = 'Estimated cost for the whole day';

// Today-tone decision line. Silent on `within`; otherwise names the dominant
// cause so the user knows whether to look at background load or managed
// devices.
export const resolveTodayLine = (
  status: DailyBudgetHeroStatus,
  cause: DailyBudgetHeroDominantCause,
): string | null => {
  if (status === 'within') return null;
  if (status === 'tight') {
    return cause === 'background'
      ? 'Close to budget — driven by background usage.'
      : 'PELS is shaping flexible use to stay within budget.';
  }
  // The over-budget states carry a one-tap recourse button (Open Usage /
  // Adjust budget — `resolveHeroRecourse`), so the sentence states the cause
  // and lets the button own the remedy. The old "— check device priorities"
  // tail pointed at a lever the button doesn't land on.
  return cause === 'background'
    ? 'Background usage is higher than expected today.'
    : 'Managed devices used more than expected today.';
};

// Chart titles for the progress / hourly-plan toggle. Both labels are used
// twice in settings-ui: once as the chart card heading (driven by
// `resolveChartData` in `budgetRedesignResolvers.ts`) and once as the
// ToggleGroup option labels in `BudgetOverview.tsx`. Lifting them keeps the
// two call sites — and any runtime log quoting the chart heading — in lockstep.
export const BUDGET_CHART_TITLE_HOURLY_PLAN = 'Hourly plan';
export const BUDGET_CHART_TITLE_PROGRESS = 'Progress';

// Plan-confidence band labels rendered in the hero confidence card and the
// expanded confidence detail rows. The label values are also part of
// `BudgetConfidenceData['label']`, so re-exporting them as constants lets the
// settings-ui type narrow to a literal union built from the shared-domain
// source instead of duplicating the spellings.
export const BUDGET_CONFIDENCE_LABEL_HIGH = 'High';
export const BUDGET_CONFIDENCE_LABEL_MEDIUM = 'Medium';
export const BUDGET_CONFIDENCE_LABEL_LOW = 'Low';
export type BudgetConfidenceLabel =
  | typeof BUDGET_CONFIDENCE_LABEL_HIGH
  | typeof BUDGET_CONFIDENCE_LABEL_MEDIUM
  | typeof BUDGET_CONFIDENCE_LABEL_LOW;

// Adjust-vs-active comparison labels shown above the side-by-side budget
// charts. Both strings preserve the original em-dash continuation so a runtime
// logger can quote them verbatim. The "tomorrow" form is selected when both
// payloads have reliable tomorrow prices (see `resolveComparisonDay`); the
// "today" form is the fallback.
export const BUDGET_COMPARISON_SHOWING_TOMORROW = 'Showing tomorrow’s plan — tomorrow’s prices are in.';
export const BUDGET_COMPARISON_SHOWING_TODAY = 'Showing today’s plan — tomorrow’s prices not yet available.';

// Allocation-warning banner action label. Rendered as the `MdTextButton`
// inside `AllocationWarningBanner` (`BudgetOverview.tsx`); lifted so the same
// wording can be referenced from runtime logs without duplicating the literal.
export const BUDGET_ADJUST_BUDGET_BUTTON = 'Adjust budget';

// Over-budget hero recourse labels (2026-07 Budget-hero clarity pass): the
// over-budget decision line gains exactly ONE action per dominant cause —
// failure renders with a one-tap recourse, never just restated
// (`notes/personas.md` § Failing). Background-driven overshoot routes to the
// Usage tab (see WHAT used the energy); managed-driven overshoot routes to
// the Adjust view (the budget/flexibility levers), reusing the
// `Adjust budget` wording above.
export const BUDGET_HERO_RECOURSE_OPEN_USAGE = 'Open Usage';
export const BUDGET_HERO_RECOURSE_ADJUST = BUDGET_ADJUST_BUDGET_BUTTON;

// Armed-discard escape hatch in the Budget page header (2026-07 clarity
// pass): while the Done toggle is armed ("Tap again to discard") the header
// also offers the non-destructive exit, so the two-step confirm never reads
// as discard-or-nothing.
export const BUDGET_ADJUST_KEEP_EDITING_BUTTON = 'Keep editing';

// No-plan decision lines shown in place of the today/tomorrow/yesterday hero
// decision sentence when the day payload is missing or the planner has not
// produced anything yet. Split per (budget-enabled × view) discriminant so the
// resolver below stays a pure router. The `..._ENABLE_FOR_*` forms surface
// when the daily-budget feature is off and the user needs to be nudged to
// enable it.
export const BUDGET_NO_PLAN_TOMORROW_WAITING
  = "Tomorrow's plan is not available yet. Check electricity prices if it does not appear shortly.";
export const BUDGET_NO_PLAN_YESTERDAY_WAITING = 'Yesterday history is not available yet.';
export const BUDGET_NO_PLAN_TODAY_PREPARING = 'PELS is preparing the daily plan. Check again shortly.';
export const BUDGET_NO_PLAN_ENABLE_FOR_TOMORROW = 'Enable daily budget to plan tomorrow.';
export const BUDGET_NO_PLAN_ENABLE_FOR_TODAY = 'Enable daily budget to build a daily plan.';

// Resolver for the no-plan decision line. The view × budgetEnabled matrix
// produces five distinct sentences (see constants above); the consumer just
// passes its discriminants and gets the finished string back so a runtime log
// can quote the same wording without re-implementing the branch tree.
export const resolveNoPlanLine = (
  view: DailyBudgetHeroDayView,
  budgetEnabled: boolean,
): string => {
  if (budgetEnabled && view === 'tomorrow') return BUDGET_NO_PLAN_TOMORROW_WAITING;
  if (budgetEnabled && view === 'yesterday') return BUDGET_NO_PLAN_YESTERDAY_WAITING;
  if (budgetEnabled) return BUDGET_NO_PLAN_TODAY_PREPARING;
  if (view === 'tomorrow') return BUDGET_NO_PLAN_ENABLE_FOR_TOMORROW;
  return BUDGET_NO_PLAN_ENABLE_FOR_TODAY;
};

// Tomorrow-view decision line. Two variants depending on whether the planner
// could shape spend toward cheaper hours: the shaped form names the price
// signal, the fallback only announces readiness. The resolver below routes on
// `priceShapingActive` (consumer combines `isPriceReliable(payload)` with
// `payload.budget.priceShapingEnabled`) so the producer owns the wording and
// any runtime log can reuse the helper without recomputing the predicate.
export const BUDGET_TOMORROW_PRICE_SHAPED = 'Most planned use is shifted toward cheaper hours.';
export const BUDGET_TOMORROW_PLAN_READY = "Tomorrow's budget plan is ready.";
export const resolveTomorrowLine = (priceShapingActive: boolean): string => (
  priceShapingActive ? BUDGET_TOMORROW_PRICE_SHAPED : BUDGET_TOMORROW_PLAN_READY
);

// Chart subtitle for the progress / hourly-plan charts. Mirrors the
// `resolveDecisionLine` taxonomy but with chart-specific phrasing that drops
// the time anchor (the chart title already names the day).
export const resolveChartSubtitle = (
  view: DailyBudgetHeroDayView,
  mode: DailyBudgetHeroChartMode,
  status: DailyBudgetHeroStatus,
  priceReliable: boolean,
  priceShapingEnabled: boolean,
): string => {
  if (mode === 'hourlyPlan') {
    if (priceReliable && priceShapingEnabled) return 'Budget follows cheaper hours.';
    if (priceShapingEnabled) return 'Cheaper-hour context needs price data.';
    return 'Shows how the budget is distributed through the day.';
  }
  if (view === 'yesterday') {
    return status === 'over' ? CHART_FINISHED_OVER_DAILY_BUDGET : CHART_FINISHED_WITHIN_BUDGET;
  }
  if (view === 'tomorrow') return 'Shows the budget pace for the day.';
  if (status === 'over') return 'Projected to finish over budget.';
  if (status === 'tight') return 'On track — close to today\'s budget.';
  return 'On track to finish under budget.';
};
