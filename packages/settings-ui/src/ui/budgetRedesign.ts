import './materialWeb.ts';
import type { DailyBudgetUiPayload } from '../../../contracts/src/dailyBudgetTypes.ts';
import type { PowerLimitCeiling } from '../../../contracts/src/capacitySettings.ts';
import {
  CAPACITY_TARIFF_STATUS_CHANGED, getShownCapacityTariffStatus, isCapacityTariffStatusFresh,
} from './capacityTariffControls.ts';
import { resolveBudgetDayHours } from './budgetLimitSummary.ts';
import { getHomeyTimezone } from './homey.ts';
import { readPowerLimitFormSettings, readPowerLimitFormView } from './powerLimitControls.ts';
import { peekMainFuseForm } from './mainFuseControls.ts';
import { formatMainFuseSize } from './mainFuseKva.ts';
import { drawHiddenPage } from './hiddenPageDraw.ts';
import { nextPaint } from './utils.ts';
import { readMainFuseFormUnit } from './setupPathFacts.ts';
import { planningPowerCeiling } from '../../../shared-domain/src/settings/powerLimits.ts';
import { type CostDisplay } from './dailyBudgetCost.ts';
import {
  renderBudgetOverview,
  type BudgetAdjustData,
  type BudgetAdjustMainFuse,
  type BudgetLocalView,
  type BudgetOverviewProps,
} from './views/BudgetOverview.tsx';
import { type BudgetRedesignChartMode } from './budgetRedesignChart.ts';
import { type BudgetChartUnit } from './budgetRedesignChartData.ts';
import {
  applyBudgetAdjust,
  discardBudgetAdjust,
  getBudgetAdjustActivePayload,
  getBudgetAdjustCandidatePayload,
  getBudgetAdjustView,
  previewBudgetAdjust,
  setBudgetAdjustRenderer,
  updateBudgetAdjustField,
} from './budgetAdjustController.ts';
import { resolveAllocationWarning } from './dailyBudgetAllocationWarning.ts';
import { resolvePriceLevelChip } from '../../../shared-domain/src/priceLevelChips.ts';
import {
  getWeatherInsightView,
  setWeatherInsightRenderer,
} from './weatherInsight.ts';
import {
  isPriceReliable,
  resolveChartData,
  resolveComparisonChartMax,
  resolveComparisonDay,
  resolveConfidenceData,
  resolveEffectiveLocalView,
  resolveHeroData,
  UNREAD_BUDGET_HERO,
  resolvePlanPayload,
  resolveStatus,
  resolveViewPayload,
  type BudgetDayView,
} from './budgetRedesignResolvers.ts';
import { resolveExportPriceNowLine } from './budgetExportPriceLine.ts';
import type { CombinedPriceRow } from './combinedPrices.ts';
import { HOME_SCOPE_BUDGET_MAIN_ONLY_LINE } from './homeScopeCopy.ts';
import { areMeterAreasInUse, subscribeToHomeScope } from './homeScope.ts';

export type { BudgetDayView } from './budgetRedesignResolvers.ts';

type RenderState = {
  payload: DailyBudgetUiPayload | null;
  /** The budget read got no answer, so there is no payload to show. */
  readFailed: boolean;
  view: BudgetDayView;
  costDisplay: CostDisplay;
  priceLevel: string | null;
  // Normalized combined-price rows (dailyBudget.ts fetches them alongside the
  // budget payload) — read at render time for the current hour's export price
  // so the "Export price now" subline stays live across hour boundaries.
  priceRows: CombinedPriceRow[];
};

let currentBudgetLocalView: BudgetLocalView = 'plan';
// Where the Done button leads from the Adjust view. 'settings' when the user
// arrived via the Settings tab's "Daily budget" row; 'plan' for sessions
// started from the Budget page header (or the allocation-warning CTA).
let adjustReturnTarget: 'plan' | 'settings' = 'plan';
let currentChartMode: BudgetRedesignChartMode = 'progress';
// The kWh⇄kr toggle's requested unit. Persists across mode switches so a user
// who picked kr keeps it when returning to the progress chart; resolveChartData
// falls it back to energy whenever the cost view isn't available.
let currentChartUnit: BudgetChartUnit = 'energy';
let latestRenderState: RenderState = {
  payload: null,
  readFailed: false,
  view: 'today',
  costDisplay: { unit: 'kr', divisor: 100 },
  priceLevel: null,
  priceRows: [],
};

export const updateBudgetPriceLevel = (priceLevel: string | null): void => {
  if (latestRenderState.priceLevel === priceLevel) return;
  latestRenderState = { ...latestRenderState, priceLevel };
  doRender();
};

// Entry point for the Settings tab's "Daily budget" row: open the Adjust
// view directly and route Done back to the Settings panel.
export const openBudgetAdjustFromSettings = (): void => {
  currentBudgetLocalView = 'adjust';
  adjustReturnTarget = 'settings';
  doRender();
};

// Injected by boot (budgetRedesign cannot import realtime's showTab — the
// realtime → dailyBudget → budgetRedesign import chain would turn circular).
// Routing through showTab keeps the leave path uniform: discard, referrer
// reset, and the unsaved-changes toast all live in discardBudgetAdjustOnLeave.
let settingsNavigator: () => void = () => {};

export const setBudgetAdjustSettingsNavigator = (navigate: () => void): void => {
  settingsNavigator = navigate;
};

// Usage-tab navigator for the over-budget hero recourse ("Open Usage") —
// injected by boot for the same circular-import reason as the settings
// navigator above.
let usageNavigator: () => void = () => {};

export const setBudgetUsageNavigator = (navigate: () => void): void => {
  usageNavigator = navigate;
};

// Called when the budget panel is left (tab bar or Done-to-Settings) so a
// stale 'settings' referrer doesn't survive into the next Adjust session.
// A settings-initiated session also ends entirely: the next direct visit to
// the Budget tab should land on the plan view, not a leftover Adjust view.
// A genuine Budget-tab tap while a settings-referred Daily-budget editor is
// showing (opened via the budget-adjust deep-link, which keeps the Settings
// indicator lit and the budget panel borrowed for the editor) must land on the
// normal Budget overview — not keep the adjust sub-view and its "back to
// Settings" exit under a now-Budget-lit tab. `showTab('budget')` alone can't do
// this: `discardBudgetAdjustOnLeave` early-returns for nextTabId 'budget'. So
// the tab-bar click handler calls this first to discard any draft and snap the
// local view back to plan. Returns whether a dirty draft was discarded so the
// caller can surface the same notice a sibling tab-bar exit shows. No-op (and
// returns false) when the current session isn't a settings-referred editor —
// in particular the deep-link's own `openBudgetAdjustFromSettings()` +
// `showTab('budget')` path never routes through here, so the editor still opens.
export const dismissSettingsAdjustOnBudgetTab = (): boolean => {
  if (currentBudgetLocalView !== 'adjust' || adjustReturnTarget !== 'settings') return false;
  const wasDirty = getBudgetAdjustView().status !== 'clean';
  discardBudgetAdjust();
  currentBudgetLocalView = 'plan';
  adjustReturnTarget = 'plan';
  doRender();
  return wasDirty;
};

export const resetBudgetAdjustReturnTarget = (): void => {
  if (adjustReturnTarget === 'settings') {
    currentBudgetLocalView = 'plan';
    adjustReturnTarget = 'plan';
    doRender();
  }
};
let budgetSurface: HTMLElement | null = null;

const getBudgetSurface = (): HTMLElement | null => (
  budgetSurface ??= document.getElementById('budget-redesign-surface')
);

const resolveFormPlanningCeiling = (): PowerLimitCeiling | null => {
  // A fuse switched on without a usable size leaves the form unable to answer.
  const mainFuse = peekMainFuseForm();
  const settings = mainFuse === null ? null : readPowerLimitFormSettings(mainFuse);
  return settings === null ? null : planningPowerCeiling(settings);
};

// The switch decides the row, as for the other limits: a fuse switched on without
// a usable size still shows, with its size unknown.
const resolveAdjustMainFuse = (): BudgetAdjustMainFuse => {
  const fuse = peekMainFuseForm();
  if (fuse === null) return { kind: 'on', size: null };
  return fuse.kind === 'off' ? fuse : { kind: 'on', size: formatMainFuseSize(fuse, readMainFuseFormUnit()) };
};

const resolveAdjustLimits = (): Pick<
  BudgetAdjustData, 'powerLimitForm' | 'planningCeiling' | 'mainFuse' | 'scheduledDailyCeiling' | 'dayHours'
> => {
  const form = readPowerLimitFormView();
  const tariff = getShownCapacityTariffStatus();
  const tariffActive = tariff?.kind === 'peakHours' && form?.capacityEnabled === true;
  const selectedDay = resolveViewPayload(latestRenderState.payload, latestRenderState.view);
  const tariffReadFresh = isCapacityTariffStatusFresh();
  return {
    powerLimitForm: tariffActive ? { ...form, limitKw: tariffReadFresh ? tariff.currentLimitKw : null } : form,
    planningCeiling: tariffActive ? null : resolveFormPlanningCeiling(),
    mainFuse: resolveAdjustMainFuse(),
    dayHours: resolveBudgetDayHours(latestRenderState.view, Date.now(), getHomeyTimezone()),
    ...(tariffActive && {
      scheduledDailyCeiling: tariffReadFresh ? selectedDay?.state.allocationPressure?.powerLimitCeiling ?? null : null,
    }),
  };
};

const resolveAdjustData = (): BudgetAdjustData => {
  const view = getBudgetAdjustView();
  const { costDisplay } = latestRenderState;
  const showComparison = view.status === 'pending';
  const activePayload = showComparison ? getBudgetAdjustActivePayload() : null;
  const candidatePayload = showComparison ? getBudgetAdjustCandidatePayload() : null;
  const { dayView, activeDay, candidateDay, label } = resolveComparisonDay(activePayload, candidatePayload);
  const sharedMax = Math.max(resolveComparisonChartMax(activeDay), resolveComparisonChartMax(candidateDay));
  const priceReliable = isPriceReliable(activeDay) && isPriceReliable(candidateDay);
  return {
    draft: view.draft,
    active: view.active,
    candidate: view.candidate,
    activeChart: activeDay
      ? { payload: activeDay, view: dayView, costDisplay, priceReliable, dataMaxOverride: sharedMax }
      : null,
    candidateChart: candidateDay
      ? { payload: candidateDay, view: dayView, costDisplay, priceReliable, dataMaxOverride: sharedMax }
      : null,
    comparisonDayView: dayView,
    comparisonDayLabel: label,
    comparisonShowPrice: priceReliable,
    status: view.status,
    busy: view.busy,
    // The Limits form's current values, saved or not: the card shows them value
    // by value, and the recommended maximum needs all of them valid.
    ...resolveAdjustLimits(),
  };
};

let externalOnDayChange: (v: BudgetDayView) => void = () => {};

const buildProps = (): BudgetOverviewProps => {
  const { payload, view, costDisplay } = latestRenderState;
  const viewPayload = resolveViewPayload(payload, view);
  const status = resolveStatus(viewPayload, view);
  const adjust = resolveAdjustData();
  // The persisted enabled flag — not the per-day payload — is the source
  // of truth for whether the feature is on. The selected day's payload
  // may be transiently null (e.g. tomorrowKey not yet seeded) even when
  // the feature is enabled.
  const budgetEnabled = adjust.active.enabled;
  const planPayload = resolvePlanPayload(viewPayload, budgetEnabled);
  const weatherInsight = getWeatherInsightView();
  const effectiveLocalView = resolveEffectiveLocalView(
    budgetEnabled,
    currentBudgetLocalView,
    weatherInsight?.readout != null,
  );
  return {
    localView: effectiveLocalView,
    view,
    hero: budgetEnabled && latestRenderState.readFailed ? UNREAD_BUDGET_HERO : resolveHeroData(
      viewPayload,
      view,
      costDisplay,
      status,
      budgetEnabled,
      resolveExportPriceNowLine(latestRenderState.priceRows, Date.now(), costDisplay),
    ),
    chart: resolveChartData(
      planPayload,
      view,
      currentChartMode,
      status,
      costDisplay,
      currentChartUnit,
      // The hourly price curve follows the planning price (`budgetPrice ??
      // total`) for a prosumer; the rows carry the per-hour `budgetPrice`.
      latestRenderState.priceRows,
    ),
    confidence: resolveConfidenceData(planPayload, view, status),
    adjust,
    allocationWarning: view === 'today' ? resolveAllocationWarning(planPayload) : null,
    priceLevelChip: resolvePriceLevelChip(latestRenderState.priceLevel),
    weatherInsight,
    // Honest scope line (multi-home locked decision 3): once meter areas are
    // in use, the page says the daily budget is the Main home's. Resolved at
    // render time from the shell's roster; the tab-activation refresh and the
    // roster-change re-render below keep it current.
    mainHomeScopeLine: areMeterAreasInUse() ? HOME_SCOPE_BUDGET_MAIN_ONLY_LINE : null,
    adjustReturnTarget,
    onShowUsage: () => {
      usageNavigator();
    },
    onReturnToSettings: () => {
      // The header has already confirmed any discard (two-step button), so
      // drop the draft before navigating — discardBudgetAdjustOnLeave then
      // sees a clean draft and stays silent instead of toasting the user
      // for an action they explicitly confirmed.
      discardBudgetAdjust();
      settingsNavigator();
    },
    onLocalViewChange: (v) => {
      if (currentBudgetLocalView === 'adjust' && v !== 'adjust') discardBudgetAdjust();
      // Header-initiated Adjust sessions always return to the plan view.
      if (v === 'adjust') adjustReturnTarget = 'plan';
      currentBudgetLocalView = v;
      doRender();
    },
    onDayChange: externalOnDayChange,
    onChartModeChange: (v) => { currentChartMode = v; doRender(); },
    onChartUnitChange: (v) => { currentChartUnit = v; doRender(); },
    onAdjustFieldChange: (patch) => updateBudgetAdjustField(patch),
    onPreview: () => { void previewBudgetAdjust(); },
    onApply: () => { void applyBudgetAdjust(); },
    onDiscard: () => { discardBudgetAdjust(); },
  };
};

// The static first-paint skeleton in `#budget-redesign-surface` (index.html):
// a shimmer stack plus a visually hidden "Loading budget…". Preact's first
// render into a non-empty container adopts or strands those nodes, which left
// the loading text in the DOM for good on the short Daily-budget-off tree, so
// the first render clears them (same pattern as the Overview surface).
// `aria-busy` stays until the budget read resolves, on or off.
let surfaceSkeletonCleared = false;
let budgetReadResolved = false;
// A hidden Budget page is not drawn on every change: `prepareBudget` draws it once
// after startup, and a later change is drawn when it opens.
let drawOwed = false;

export const doRender = () => {
  const surface = getBudgetSurface();
  if (!surface) return;
  drawOwed = surface.closest('#budget-panel.hidden') !== null;
  if (!drawOwed) drawBudget(surface);
};

const drawBudget = (surface: HTMLElement): void => {
  if (!surfaceSkeletonCleared) {
    surface.replaceChildren();
    surfaceSkeletonCleared = true;
  }
  if (budgetReadResolved) {
    surface.removeAttribute('aria-busy');
    surface.removeAttribute('data-budget-skeleton');
  }
  renderBudgetOverview(surface, buildProps());
};

/** Draws a hidden Budget page from the state it holds, so it opens at once. */
export const prepareBudget = async (): Promise<void> => {
  const surface = getBudgetSurface();
  const panel = surface?.closest<HTMLElement>('#budget-panel');
  if (!surface || !panel || !drawOwed) return;
  await drawHiddenPage(panel, () => {
    drawOwed = false;
    drawBudget(surface);
  });
};

document.addEventListener('pels:tab-shown', () => {
  if (!drawOwed) return;
  // The first draw takes a moment: the tap shows the page's skeleton meanwhile.
  if (surfaceSkeletonCleared) doRender();
  else void nextPaint().then(doRender);
});
setBudgetAdjustRenderer(() => doRender());
document.addEventListener(CAPACITY_TARIFF_STATUS_CHANGED, () => {
  if (currentBudgetLocalView === 'adjust') doRender();
});
// Weather-insight data lands asynchronously (budget-tab fetch, settings.set
// round-trips); re-render the Budget surface whenever the controller updates.
setWeatherInsightRenderer(() => doRender());
// The Main-home scope line's only input is the shell's roster (an area added or
// removed from the Multiple-meters panel, or a second WebView).
subscribeToHomeScope(() => doRender());

// Entry point for the `budget-weather` virtual settings-target (boot.ts):
// open the Budget tab directly on the Weather insight detail view. If the
// readout isn't loaded yet, resolveEffectiveLocalView snaps to plan until the
// tab-activation fetch lands and re-renders.
export const openBudgetWeatherView = (): void => {
  currentBudgetLocalView = 'weather';
  doRender();
};

// Back from the Weather insight route to the Budget page's own route.
export const showBudgetPlanView = (): void => {
  currentBudgetLocalView = 'plan';
  doRender();
};

export const renderBudgetRedesign = (
  payload: DailyBudgetUiPayload | null,
  view: BudgetDayView,
  costDisplay: CostDisplay,
  priceRows: CombinedPriceRow[] = [],
  readFailed = false,
) => {
  latestRenderState = { ...latestRenderState, payload, readFailed, view, costDisplay, priceRows };
  budgetReadResolved = true;
  doRender();
};

export const initBudgetRedesignHandlers = (onDaySelect: (view: BudgetDayView) => void) => {
  externalOnDayChange = onDaySelect;
  doRender();
};
