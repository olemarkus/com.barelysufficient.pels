import {
  CAPACITY_TARIFF_STATUS_CHANGED, getShownCapacityTariffStatus, isCapacityTariffStatusFresh,
} from './capacityTariffControls.ts';
import { formatOverviewPeakHoursTarget } from './capacityTariffCopy.ts';
import { currentMainPlan, isMainPriceOnly } from './operatingMode.ts';
import { classifyNorwayMonthlyCapacity } from './norwayMonthlyCapacityRead.ts';
import type { NorwayMonthlyCapacityRead } from '../../../contracts/src/norwayMonthlyCapacity.ts';
import { classifyPhaseLoad } from './phaseLoadRead.ts';
import type { SettingsUiPhaseLoad } from '../../../contracts/src/settingsUi/power.ts';
import './materialWeb.ts';
import {
  type SettingsUiDeferredObjectivePlanHistoryPayload,
} from '../../../contracts/src/deferredObjectivePlanHistory.ts';
import {
  SETTINGS_UI_PLAN_PATH,
  SETTINGS_UI_POWER_PATH,
} from '../../../contracts/src/settingsUi/paths.ts';
import { type SettingsUiPlanPayload } from '../../../contracts/src/settingsUi/plan.ts';
import { type SettingsUiPowerPayload } from '../../../contracts/src/settingsUi/power.ts';
import { type SettingsUiPricesPayload } from '../../../contracts/src/settingsUi/prices.ts';
import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { getApiReadModel, getHomeyTimezone } from './homey.ts';
import { readDeferredObjectiveHistory } from './deferredObjectiveHistoryRead.ts';
import { getHomeScope, readHomeMembership } from './homeScope.ts';
import { setSilentMeterPass } from './planMeasurementSignal.ts';
import { readAreaSimulationPosture, readOverviewPlan } from './overviewPlanRead.ts';
import { readOverviewDevices } from './overviewDevicesRead.ts';
import type { OverviewDeviceRowsRead, SettingsUiOverviewDevice } from './overviewDeviceRows.ts';
import { readUsagePower } from './usagePowerRead.ts';
import { getPricesReadModel } from './prices.ts';
import { renderPlanOverview } from './views/PlanOverview.tsx';
import { planNeedsLiveUpdates } from './planLiveData.ts';
import { buildOverviewDeviceRows } from './overviewDeviceRows.ts';
import { parsePlanSnapshot } from './planSnapshotParse.ts';
import { registerPlanSurfaceRenderer } from './planSurfaceRefresh.ts';
import { currentSmartTaskRoster, state } from './state.ts';
import { onSetupPathChange, readSetupMarket, readSetupPath, readSetupReview } from './setupPathFacts.ts';
import { readOverviewJobs, readOverviewSetupGuidance } from './overviewSetup.ts';
import type { DutchSetupNextStep } from './overviewHeroInput.ts';
import {
  resolveOverviewSmartTaskRow,
  type OverviewSmartTaskRow,
  type OverviewSmartTaskStatusInput,
} from './overviewSmartTaskRow.ts';
import { flattenPlanHistoryEntries, resolveMissStreakBadges } from '../../../shared-domain/src/deferredPlanHistory.ts';
import { resolveSmartTaskListStatus } from '../../../shared-domain/src/smartTaskCopy/listStatus.ts';
import { filterSevenDayWindowEntries } from './deferredPlanHistory7DayStrip.ts';
import { resolveBrowserTimeZone } from './deadlinePlanHistoryFetch.ts';
import type { OverviewDeferredObjectiveActivePlan } from '../../../contracts/src/deferredObjectiveActivePlans.ts';
import type { PlanSnapshot } from './planTypes.ts';
import { applyPlanRescueGate } from './starvationRescue.ts';
import { resolveEvCardStateLines } from './evCardStateLine.ts';
import type { SetupPathRead } from './setupPathFacts.ts';
import type { SolarNowInput } from './solarNow.ts';
import { resolveOverviewSmartTaskStatuses, type OverviewSmartTaskStatus } from './overviewSmartTaskStatus.ts';
import { followDeadlineHref } from './deadlineUrls.ts';
import { resolveOverviewMissedTask, type OverviewMissedTask } from './overviewMissedTask.ts';
import { dispatchOpenDeviceDetail } from './cardActivation.ts';
import { resolveOverviewControlWarnings } from './overviewControlWarnings.ts';

// Raw triple for the hero's "Solar now" subline; resolution (finiteness +
// staleness + materiality gates) happens in `resolveSolarNow` at render time
// so the line disappears on its own once the sample goes stale.
let cachedSolarNowInput: SolarNowInput | null = null;
let cachedPrices: SettingsUiPricesPayload | null = null;

// The newest-started read wins, per cached value. Several paths write the same
// value (a plan refresh, the status poll, a `prices_updated` refetch, a push),
// so a read stamps its start and may commit only if no read that started
// after it has committed already.
const createLatestReadOrder = () => {
  let started = 0;
  let committed = 0;
  return {
    start: (): number => {
      started += 1;
      return started;
    },
    commit: (stamp: number): boolean => {
      if (stamp < committed) return false;
      committed = stamp;
      return true;
    },
  };
};
const solarNowReads = createLatestReadOrder();
const priceReads = createLatestReadOrder();
// Miss-streak badges for the smart-task row, derived once per history fetch
// (same `/ui_deferred_objective_history` payload the Smart-tasks list reads)
// and kept null-tolerant: a failed read renders the row without the miss
// variant rather than blocking the overview. Pre-resolved here — not in
// `resolveSmartTaskRow` — because `doRender` can run on a 1 s live tick and
// re-flattening/sorting the whole archive per tick is avoidable work.
let cachedMissedTask: OverviewMissedTask | null = null;
let cachedMissStreaks: ReturnType<typeof resolveMissStreakBadges> = [];
let currentPlan: PlanSnapshot | null = null;
let liveTickInterval: ReturnType<typeof setInterval> | null = null;
let planSurface: HTMLElement | null = null;
// Painting a hidden Overview is pure cost: every `power_updated` push and the
// 1 s live tick would rebuild DOM nobody sees (`plan_updated` already skips a
// hidden Overview). While hidden, what the paint reads still updates; the
// paint it owes waits for the tab to open (`beginOverviewVisit`).
let paintOwedWhileHidden = false;
// The hero decides once per visit whether its Details start open. A visit starts
// with the first plan read after the tab opened: the plan painted at once can
// predate everything that happened while the tab was hidden.
let overviewVisit = 0;
let visitAwaitsPlan = false;

// No panel at all (a bare surface, as some specs mount it) counts as shown.
const isOverviewShown = (): boolean => {
  const panel = document.getElementById('overview-panel');
  return panel === null || !panel.classList.contains('hidden');
};

const stopLiveTick = (): void => {
  if (liveTickInterval === null) return;
  clearInterval(liveTickInterval);
  liveTickInterval = null;
};

const getPlanSurface = (): HTMLElement | null => (
  planSurface ??= document.getElementById('plan-redesign-surface')
);

const getPlanSnapshotFromPayload = (payload: SettingsUiPlanPayload | null | undefined): PlanSnapshot | null => (
  parsePlanSnapshot(payload?.plan)
);

// Whole-home only, deliberately: this reader collapses the payload to
// `PlanSnapshot | null`, so an `unavailable` scoped read would masquerade as
// "no plan committed yet". A selected meter area reads through
// `readOverviewPlan` (`overviewPlanRead.ts`), which discriminates
// `payload.homeScope` before any flat field is reachable.
const getPlanSnapshot = async (): Promise<PlanSnapshot | null> => (
  getPlanSnapshotFromPayload(await getApiReadModel<SettingsUiPlanPayload>(SETTINGS_UI_PLAN_PATH))
);

/**
 * Which home the COMMITTED render state (`currentPlan`,
 * `cachedSolarNowInput`) describes. One owner, three consequences in
 * `doRender`:
 *
 * - `area` + `read: 'unavailable'` renders the honest notice instead of the
 *   hero and cards — never fabricated numbers for a home the runtime could
 *   not serve;
 * - the smart-task row renders under Main only (smart tasks are a Main-home
 *   feature — locked multi-home decision, same as the daily budget);
 * - the hero's simulation context comes from the shown home's OWN flag
 *   (`simulating` for an area, `state.dryRun` for Main).
 */
type OverviewScope =
  | { kind: 'main' }
  | { kind: 'area'; homeId: string; read: 'pending' | 'served' | 'unavailable'; simulating: boolean };

let overviewScope: OverviewScope = { kind: 'main' };

// A selected meter area's OWN devices, from its `?homeId=` read.
//
// Main deliberately does NOT use this: its device list is the bare-URI one
// `state.latestDevices` already holds and every other surface shares, kept
// current by `refreshDevicesForUi` on this surface's own cadence. An area
// cannot borrow that list — it is Main's, and rendering it under the area's
// scope chip is the cross-home lie the scope bar promises not to tell.
// KEYED BY HOME, not a bare list. Switching area A -> B changes the scope and
// repaints before B's read lands, so an unkeyed cache would render A's devices
// under B's chip — the same cross-home lie the scoped read exists to prevent.
// A cache for a home that is not the one on screen is simply not used.
let scopedDevices: { homeId: string; devices: readonly SettingsUiOverviewDevice[] } | null = null;

// Resolve ownership before joining decisions. Main's bare device response also
// carries meter-area devices; absence from its plan says nothing about ownership.
// The existing roster/scoped-device owners retain their last-good reads.
const overviewDeviceRows = (): OverviewDeviceRowsRead => {
  if (overviewScope.kind === 'area') {
    if (scopedDevices?.homeId !== overviewScope.homeId) {
      return { state: overviewScope.read === 'pending' ? 'loading' : 'unavailable' };
    }
    return {
      state: 'resolved',
      rows: buildOverviewDeviceRows({ devices: scopedDevices.devices, plan: currentPlan }),
    };
  }
  if (state.devicesReadState !== 'resolved') return { state: state.devicesReadState };
  const membership = readHomeMembership();
  if (membership.state !== 'resolved') return { state: membership.state };
  const devices = state.latestDevices.filter((device) => (
    (membership.membershipByDeviceId[device.id] ?? MAIN_HOME_ID) === MAIN_HOME_ID
  ));
  return { state: 'resolved', rows: buildOverviewDeviceRows({ devices, plan: currentPlan }) };
};

const toSolarNowInput = (tracker: SettingsUiPowerPayload['tracker']): SolarNowInput | null => (
  tracker && typeof tracker === 'object'
    ? {
      lastPowerW: tracker.lastPowerW,
      lastGenerationW: tracker.lastGenerationW,
      lastTimestamp: tracker.lastTimestamp,
    }
    : null
);

type PlanPowerRead = {
  solarNowInput: SolarNowInput | null;
};

const readPowerForPlanRefresh = async (): Promise<PlanPowerRead> => {
  try {
    const payload = await getApiReadModel<SettingsUiPowerPayload>(SETTINGS_UI_POWER_PATH);
    cachedPhaseLoad = classifyPhaseLoad(payload?.phaseLoad);
    cachedMonthlyCapacity = classifyNorwayMonthlyCapacity(payload?.norwayMonthlyCapacity);
    return { solarNowInput: payload ? toSolarNowInput(payload.tracker) : null };
  } catch {
    return { solarNowInput: null };
  }
};

// Whether the static first-paint skeleton in `#plan-redesign-surface`
// (hero shimmer + the two `data-overview-cards-placeholder` card shims in
// index.html) has been cleared. Preact's first render into a non-empty
// container tries to ADOPT the existing nodes as its own tree, which used to
// strand the static `#plan-cards` + placeholder as ghost cards below the real
// device list. The clear happens on the FIRST render, whatever triggers it —
// never one from before the page has its plan and devices: those leave the
// static skeleton as it is.
let surfaceSkeletonCleared = false;
let cachedPhaseLoad: SettingsUiPhaseLoad = { state: 'none' };
let cachedMonthlyCapacity: NorwayMonthlyCapacityRead = { state: 'hidden' };

// True once a plan payload has been DELIVERED (`renderPlan` ran; the payload
// itself may legitimately be null, meaning the runtime has no plan yet).
// Gates the Overview empty-state copy — before the first delivery the
// surface shows the loading skeleton, not "No plan available yet…".
let planPayloadReceived = false;
// A plan read that failed ends the loading state too: the devices are then shown
// without decisions rather than behind a skeleton that never resolves.
let planReadFailed = false;

// Setup configures the Main home; a meter area has no path of its own, so
// there it is simply resolved-and-closed. `resolved: false` means the facts have
// not all arrived, which the view must not mistake for "setup is complete".
const resolveOverviewSetupPath = (): SetupPathRead => (
  overviewScope.kind === 'main' ? readSetupPath() : { state: 'complete' }
);

const priceOnlyOverview = (): boolean => overviewScope.kind === 'main' && isMainPriceOnly();
const phaseLoadForScope = (): SettingsUiPhaseLoad => (
  overviewScope.kind === 'main' && !isMainPriceOnly() ? cachedPhaseLoad : { state: 'none' }
);

const monthlyCapacityForScope = (): NorwayMonthlyCapacityRead => (
  overviewScope.kind === 'main' && !isMainPriceOnly() ? cachedMonthlyCapacity : { state: 'hidden' }
);

const resolveOverviewTaskRows = (now: number) => {
  if (overviewScope.kind !== 'main') {
    return { smartTaskStatuses: [], missedTask: null, smartTaskRow: null };
  }
  const roster = currentSmartTaskRoster();
  const smartTaskStatuses = roster ? resolveOverviewSmartTaskStatuses(
    roster, state.deferredObjectiveActivePlans, state.latestDevices, cachedPrices, now,
  ) : [];
  const missedTask = cachedMissedTask && now < cachedMissedTask.expiresAtMs ? cachedMissedTask : null;
  const detailedTaskIds = new Set(smartTaskStatuses.map((status) => status.deviceId));
  const smartTaskRow = resolveSmartTaskRow(resolveRowStatuses(now, detailedTaskIds), missedTask);
  return { smartTaskStatuses, missedTask, smartTaskRow };
};

const isDutchMainPlanWithoutLimit = (): boolean => {
  const market = readSetupMarket();
  return overviewScope.kind === 'main' && currentPlan?.meta !== undefined
    && 'softLimitKw' in currentPlan.meta && currentPlan.meta.softLimitKw === null
    && market.state === 'resolved' && market.country === 'NL';
};

const readDutchSetupNextStep = (setup: SetupPathRead): DutchSetupNextStep | undefined => {
  if (!isDutchMainPlanWithoutLimit()) return undefined;
  if (setup.state === 'open') return 'setup';
  if (setup.state !== 'complete') return 'none';

  const guidance = readOverviewSetupGuidance();
  // While simulating the recommendations banner offers the actual button.
  if (guidance.kind === 'goals' && !state.dryRun) return 'goals';
  if (guidance.kind !== 'no-actions') return 'none';
  const hasPhases = cachedPhaseLoad.state === 'phases' || cachedPhaseLoad.phasesRecognised === true;
  return hasPhases && readSetupReview()?.offersMainFuse ? 'fuse' : 'none';
};

const readOverviewPeakHoursTarget = (nowMs: number): string | undefined => {
  const meta = currentPlan?.meta;
  if (overviewScope.kind !== 'main' || !meta?.powerIsMeasured || meta.capacitySoftLimitKw === null
    || !isCapacityTariffStatusFresh()) return undefined;
  const tariff = getShownCapacityTariffStatus();
  return tariff?.kind === 'peakHours'
    ? formatOverviewPeakHoursTarget(
      tariff, meta.hardCapLimitKw, meta.configuredHardCapLimitKw, nowMs, getHomeyTimezone(),
    )
    : undefined;
};

const isOverviewLoading = (devices: OverviewDeviceRowsRead): boolean => (
  devices.state === 'loading' || !(planPayloadReceived || planReadFailed)
);

const doRender = () => {
  const surface = getPlanSurface();
  if (!surface) return;
  if (!isOverviewShown()) {
    paintOwedWhileHidden = true;
    stopLiveTick();
    return;
  }
  paintOwedWhileHidden = false;
  const devices = overviewDeviceRows();
  const loading = isOverviewLoading(devices);
  // The static skeleton already says so.
  if (loading && !surfaceSkeletonCleared) return;
  if (!surfaceSkeletonCleared) {
    surface.replaceChildren();
    surfaceSkeletonCleared = true;
  }
  if (overviewScope.kind === 'main') currentPlan = currentMainPlan(currentPlan);
  const now = Date.now();
  const setup = resolveOverviewSetupPath();
  const dutchSetupNextStep = readDutchSetupNextStep(setup);
  const smartTaskRows = resolveOverviewTaskRows(now);
  renderPlanOverview(surface, {
    // Membership and order come from the DEVICE list; the decision comes from
    // the plan. Resolved here so the view stays props-in.
    devices,
    controlWarnings: resolveOverviewControlWarnings(devices),
    plan: currentPlan,
    loading,
    planResolved: planPayloadReceived,
    priceOnly: priceOnlyOverview(),
    scopeUnavailable: overviewScope.kind === 'area' && overviewScope.read === 'unavailable',
    prices: cachedPrices,
    solarNowInput: cachedSolarNowInput,
    // Smart tasks are a Main-home feature (locked multi-home decision):
    // under a meter area the row is OMITTED as not-applicable — rendering
    // Main's task states under the area's name would break the scope bar's
    // honesty claim.
    // The slim summary covers tasks without a detailed status above it.
    // A recent miss remains visible alongside the current tasks.
    ...smartTaskRows,
    onSmartTaskAction: activateSmartTaskStatus,
    phaseLoad: phaseLoadForScope(),
    monthlyCapacity: monthlyCapacityForScope(),
    // Same Main-only rule as the smart-task row above.
    evStateLines: overviewScope.kind === 'main' ? resolveEvCardStateLines(now) : new Map(),
    setupPath: setup,
    // Activity records the Main home only; under a meter area it would answer
    // for the wrong home, so the link is omitted there.
    activityLink: overviewScope.kind === 'main',
    context: {
      ...(dutchSetupNextStep === undefined ? {} : { dutchSetupNextStep }),
      dryRun: overviewScope.kind === 'main' ? state.dryRun : overviewScope.simulating,
      peakHoursTarget: readOverviewPeakHoursTarget(now),
      // Main-only, like the smart-task row: price and task settings are the Main home's.
      jobs: overviewScope.kind === 'main' ? readOverviewJobs(now, setup) : { state: 'uncounted' },
    },
    visit: overviewVisit,
    nowMs: now,
  });
  const needsLive = planNeedsLiveUpdates(currentPlan, now);
  if (needsLive && liveTickInterval === null) {
    liveTickInterval = setInterval(doRender, 1000);
  } else if (!needsLive) {
    stopLiveTick();
  }
};

const activateSmartTaskStatus = (action: OverviewSmartTaskStatus['action']): void => {
  if ('href' in action) followDeadlineHref(action.href);
  else if (action.deviceId) dispatchOpenDeviceDetail(action.deviceId, 'top');
  // Other destinations use the shell's existing data-settings-target delegate.
};

/**
 * Opening the tab pays the paint a hidden Overview deferred, before the
 * activation refresh lands with anything newer, and starts a new visit once it
 * does. Called by tab navigation.
 */
export const beginOverviewVisit = (): void => {
  visitAwaitsPlan = true;
  if (paintOwedWhileHidden) doRender();
};

const commitPlan = (plan: PlanSnapshot | null, scope: OverviewScope) => {
  overviewScope = scope;
  currentPlan = plan;
  planPayloadReceived = true;
  if (visitAwaitsPlan) {
    visitAwaitsPlan = false;
    overviewVisit += 1;
  }
  doRender();
};

/**
 * MAIN-stream entry point — the realtime `plan_updated` push and the Main
 * plan refresh, both of which only ever carry the MAIN home's plan
 * (`plan_updated` is deliberately never widened to sub-homes).
 *
 * THE bare-URI-prime guard (multi-home): that push also re-seeds the bare
 * `/ui_plan` cache entry with Main's payload. While a meter area is the
 * selected scope this paint must be DROPPED — Main's device set rendered
 * under the area's name would be the exact lie the scope bar promises not to
 * tell. The area keeps reading through its `?homeId=` URI (the prime cannot
 * reach it) and its own freshness rides the `plan_status_published` push,
 * routed in `settingsChangeRouter.ts`. The guard also drops
 * a stale Main read that resolves after the user switched scope mid-flight.
 */
export const renderPlan = (candidate: PlanSnapshot | null) => {
  if (getHomeScope().selectedHomeId !== MAIN_HOME_ID) return;
  // Main's plan feeds its no-readings warning the consequence line:
  // an unmeasured cycle draws no hero, so the banner is where the page says
  // why every managed device below reads `Limited`, or is left as it is.
  const plan = currentMainPlan(candidate);
  const meta = plan?.meta;
  setSilentMeterPass(meta?.powerIsMeasured === false ? meta.silentMeterDirective ?? null : null);
  // A committed plan (a `plan_updated` push included) supersedes the plan of
  // any refresh still reading an older one, so that refresh can never paint
  // it, or its rescue gate, back over this one.
  planCommitGeneration += 1;
  // The rescue chip's gate rides the plan it is drawn with.
  applyPlanRescueGate(plan?.rescuableDeviceIds ?? []);
  commitPlan(plan, { kind: 'main' });
};

/**
 * Blank the surface back to the loading skeleton for a just-picked scope.
 * Called by the scope subscription BEFORE the new home's read resolves, so
 * the previous home's numbers never sit under the new home's name — a wrong
 * home's data labelled with the new one is worse than a moment of skeleton.
 */
export const resetPlanSurfaceForScopeChange = (): void => {
  const { selectedHomeId } = getHomeScope();
  overviewScope = selectedHomeId === MAIN_HOME_ID
    ? { kind: 'main' }
    : { kind: 'area', homeId: selectedHomeId, read: 'pending', simulating: false };
  currentPlan = null;
  planPayloadReceived = false;
  planReadFailed = false;
  solarNowReads.commit(solarNowReads.start());
  cachedSolarNowInput = null;
  doRender();
};

/**
 * Activation-path twin of the scope subscription's reset (`uiRefreshTasks.ts`):
 * that subscriber only fires while the Overview is VISIBLE, so a home picked
 * while the panel was hidden leaves the previous home's committed render
 * behind. The Overview activation hook calls this AFTER the roster settles (a
 * persisted pick or a deleted-area reconcile can move the selection again) and
 * BEFORE the scoped refresh, so the stale home's hero/cards never sit under
 * the new home's scope bar while the reads are in flight. No-op when the
 * committed state already describes the selected home — an ordinary reopen
 * keeps its instant repaint instead of flashing the skeleton.
 */
export const resetPlanSurfaceIfScopeChanged = (): void => {
  const renderedHomeId = overviewScope.kind === 'main' ? MAIN_HOME_ID : overviewScope.homeId;
  if (renderedHomeId === getHomeScope().selectedHomeId) return;
  resetPlanSurfaceForScopeChange();
};

// Expose the render to controllers via the leaf refresh module, so they can
// refresh after a write without importing this orchestrator (avoids a
// view → controller → orchestrator cycle). See planSurfaceRefresh.ts.
registerPlanSurfaceRenderer(doRender);
// A setup fact landing (first reading, a saved hard cap, a managed device)
// changes which step leads, and none of those arrive as a plan push.
onSetupPathChange(doRender);
document.addEventListener(CAPACITY_TARIFF_STATUS_CHANGED, doRender);
document.addEventListener('pels:recommendations-updated', doRender);

// Repaint on Main's meter sample. The push brings none of the hero's figures
// (the plan and the power read do), but the paint also retires a "Solar now"
// line whose reading has gone stale. An area's Overview has its own reads.
export const updatePlanPower = (): void => {
  if (getHomeScope().selectedHomeId !== MAIN_HOME_ID) return;
  doRender();
};

// The status poll's power read, between the plan refreshes that otherwise
// carry the hero's "Solar now" triple: every `power_updated` push is
// status-only, so the tracker arrives through this read. A read that starts
// after it (a plan refresh's or the next poll's) is newer and wins.
export const refreshPlanPower = async (): Promise<void> => {
  if (getHomeScope().selectedHomeId !== MAIN_HOME_ID) return;
  const stamp = solarNowReads.start();
  let payload: SettingsUiPowerPayload | null;
  try {
    payload = await getApiReadModel<SettingsUiPowerPayload>(SETTINGS_UI_POWER_PATH);
  } catch {
    // A failed poll keeps the line the last good read drew.
    return;
  }
  if (getHomeScope().selectedHomeId !== MAIN_HOME_ID) return;
  if (!solarNowReads.commit(stamp)) return;
  cachedSolarNowInput = payload ? toSolarNowInput(payload.tracker) : null;
  cachedPhaseLoad = classifyPhaseLoad(payload?.phaseLoad);
  cachedMonthlyCapacity = classifyNorwayMonthlyCapacity(payload?.norwayMonthlyCapacity);
  doRender();
};

const readPricesForPlanRefresh = async (): Promise<SettingsUiPricesPayload | null> => {
  try {
    return await getPricesReadModel();
  } catch {
    return null;
  }
};

// Fire-and-forget history refresh: the row's miss-streak variant is optional
// context, so a slow or retrying `/ui_deferred_objective_history` read must
// never delay the main Overview refresh (plan/power/prices). Uncached read
// (the same contract the Smart-tasks list uses), sharing only an in-flight
// recommendation read; completed history responses are never cached. Last-wins
// guarded so an older slow read can't overwrite a fresher one; repaints when
// the badges land.
// A streak changes only when a run ends, so the history is read when the
// Overview opens, when a task's active plan changes, and on the Overview's
// slow safety-net refresh, not on every plan refresh. Main only: the row is a
// Main-home surface the area render omits.
let historyRefreshSequence = 0;
export const refreshPlanHistory = (): void => {
  if (getHomeScope().selectedHomeId !== MAIN_HOME_ID) return;
  historyRefreshSequence += 1;
  const sequence = historyRefreshSequence;
  void (async () => {
    let payload: SettingsUiDeferredObjectivePlanHistoryPayload | null;
    try {
      payload = await readDeferredObjectiveHistory('overview');
    } catch {
      payload = null;
    }
    if (sequence !== historyRefreshSequence) return;
    // A live alert reads the strip's window: misses from weeks ago are history,
    // not something to act on now.
    const entries = flattenPlanHistoryEntries(payload);
    const now = Date.now();
    cachedMissedTask = resolveOverviewMissedTask(entries, now);
    cachedMissStreaks = resolveMissStreakBadges(
      filterSevenDayWindowEntries(entries, now, resolveBrowserTimeZone()),
    );
    doRender();
  })();
};

const formatRowTime = (ms: number): string => (
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
);

// Per-task status inputs for the Overview smart-task row, derived from the
// SAME state the device cards read (`state.deferredObjectiveActivePlans` +
// `state.deferredObjectiveSettings`) via the SAME `resolveSmartTaskListStatus`
// the Smart-tasks list card uses — one status vocabulary, two surfaces.
const toRowStatus = (
  deviceId: string,
  plan: OverviewDeferredObjectiveActivePlan,
  nowMs: number,
): OverviewSmartTaskStatusInput => {
  const planDevice = currentPlan?.devices?.find((dev) => dev.id === deviceId);
  return {
    deviceName: planDevice?.name ?? plan.deviceName ?? deviceId,
    statusId: resolveSmartTaskListStatus(plan, nowMs),
    // The status derives from the recorded PLAN, so the ETA is the plan's own
    // deadline: after a deadline edit the settings blob reloads before the
    // recorder replans, and mixing the fresh settings deadline with the old
    // plan's status would pair a wrong time with the verdict.
    deadlineAtMs: plan.deadlineAtMs,
  };
};

const resolveRowStatuses = (nowMs: number, detailedTaskIds: ReadonlySet<string>): OverviewSmartTaskStatusInput[] => {
  const plans = state.deferredObjectiveActivePlans?.plansByDeviceId ?? {};
  const roster = currentSmartTaskRoster();
  const statuses: OverviewSmartTaskStatusInput[] = [];
  for (const [deviceId, plan] of Object.entries(plans)) {
    if (detailedTaskIds.has(deviceId)) continue;
    const objective = roster?.objectivesByDeviceId[deviceId];
    if (!objective?.enabled) continue;
    if (!Number.isFinite(objective.deadlineAtMs) || objective.deadlineAtMs <= nowMs) continue;
    statuses.push(toRowStatus(deviceId, plan, nowMs));
  }
  return statuses;
};

const resolveSmartTaskRow = (
  statuses: readonly OverviewSmartTaskStatusInput[],
  missedTask: OverviewMissedTask | null,
): OverviewSmartTaskRow | null => (
  resolveOverviewSmartTaskRow(
    statuses,
    missedTask === null ? cachedMissStreaks
      : cachedMissStreaks.filter((badge) => badge.deviceId !== missedTask.deviceId),
    formatRowTime,
  )
);

// Refreshes the overview hero's price-dependent state (e.g. the "Cheapest hour
// ahead …" anticipation subline) when the runtime broadcasts `prices_updated`.
// The plan snapshot itself is not re-fetched — only the cached prices are
// refreshed and the surface is re-rendered against the current plan.
export const updatePlanPrices = async (): Promise<void> => {
  const stamp = priceReads.start();
  const prices = await readPricesForPlanRefresh();
  if (!priceReads.commit(stamp)) return;
  cachedPrices = prices;
  doRender();
};

// The scoped power read shared with the Usage surface (`readUsagePower`
// follows the same selected home), wrapped so a transport failure degrades to
// "no status" — the hero then falls back to the plan meta's own freshness
// fields, matching the Main path's `readPowerForPlanRefresh` catch.
const readScopedPowerForPlanRefresh = async (): Promise<PlanPowerRead> => {
  try {
    const read = await readUsagePower();
    if (read.state !== 'served') return { solarNowInput: null };
    cachedPhaseLoad = classifyPhaseLoad(read.payload.phaseLoad);
    return {
      solarNowInput: toSolarNowInput(read.payload.tracker),
    };
  } catch {
    return { solarNowInput: null };
  }
};

// Monotonic run id covering BOTH `refreshPlan` branches (Main and area).
// Same-scope refreshes overlap freely — the Overview activation hook and a
// settings event both start one, and the home-id check cannot tell them apart
// — and a Main → area → Main round trip returns the scope to Main before an
// older Main refresh settles, so the identity check alone would admit its
// stale overwrite of a newer Main commit. Every refresh start bumps the one
// counter; only the newest-started refresh may commit (the `rosterGeneration`
// precedent in `homeScope.ts`).
let planRefreshGeneration = 0;
// Counts Main plan commits (`renderPlan`). A push carries the plan alone, so
// it supersedes an in-flight Main refresh's plan but not the prices and power
// that refresh read: those follow their own read order above.
let planCommitGeneration = 0;

// One meter area's Overview refresh: that area's own scoped plan/power reads,
// discriminated before any flat field, plus its own simulation flag. Prices
// stay global — the price horizon is the whole home's (and the whole
// market's), so the anticipation subline renders under any scope.
const refreshAreaPlan = async (homeId: string): Promise<void> => {
  planRefreshGeneration += 1;
  const generation = planRefreshGeneration;
  const solarNowStamp = solarNowReads.start();
  const priceStamp = priceReads.start();
  const [planRead, devicesRead, power, prices, simulating] = await Promise.all([
    readOverviewPlan(),
    readOverviewDevices(),
    readScopedPowerForPlanRefresh(),
    readPricesForPlanRefresh(),
    readAreaSimulationPosture(homeId),
  ]);
  // Last-wins, two axes: the generation drops an older refresh (the scope
  // check alone admits a same-area overlap — the home id has not changed),
  // and the scope check drops a slow read for a scope the user has already
  // left (the mirror of `renderPlan`'s Main-stream guard).
  if (generation !== planRefreshGeneration) return;
  if (getHomeScope().selectedHomeId !== homeId) return;
  if (priceReads.commit(priceStamp)) cachedPrices = prices;
  const solarNowCommits = solarNowReads.commit(solarNowStamp);
  if (planRead.state === 'unavailable') {
    // The empty shape carries NO information about this home: render the
    // honest notice, never `plan: null` dressed as "no plan committed yet".
    if (solarNowCommits) cachedSolarNowInput = null;
    commitPlan(null, { kind: 'area', homeId, read: 'unavailable', simulating });
    return;
  }
  if (solarNowCommits) cachedSolarNowInput = power.solarNowInput;
  // An `unavailable` device read is a NO-OP, not an empty list. The two
  // channels fail independently, and a transient device-read failure is no
  // evidence about the home's devices — blanking the cards on it would strip a
  // rendered surface back to nothing and, with the plan still served, claim
  // this area manages no devices. The last good list for THIS home carries
  // forward (root AGENTS.md: a transient external failure is a no-op).
  if (devicesRead.state === 'served') {
    scopedDevices = { homeId, devices: devicesRead.payload.devices };
  }
  // The reader already resolved the payload to a snapshot: a `served` plan is
  // either a valid snapshot or a genuine "no plan committed yet". Re-parsing
  // here would re-validate a typed invariant the producer owns.
  commitPlan(planRead.payload.plan, { kind: 'area', homeId, read: 'served', simulating });
};

export const refreshPlan = async () => {
  const { selectedHomeId } = getHomeScope();
  if (selectedHomeId !== MAIN_HOME_ID) {
    await refreshAreaPlan(selectedHomeId);
    return;
  }
  planRefreshGeneration += 1;
  const generation = planRefreshGeneration;
  const committedAtStart = planCommitGeneration;
  const solarNowStamp = solarNowReads.start();
  const priceStamp = priceReads.start();
  const [plan, power, prices] = await Promise.all([
    getPlanSnapshot(),
    readPowerForPlanRefresh(),
    readPricesForPlanRefresh(),
  ]).catch((error: unknown) => {
    if (generation === planRefreshGeneration) {
      planReadFailed = true;
      doRender();
    }
    throw error;
  });
  // Last-wins, two axes (the area branch's mirror). The generation drops an
  // older Main refresh that a scope round trip (Main → area → Main) or a
  // same-scope overlap would otherwise let overwrite a newer commit — the
  // identity check below passes for both. The scope check drops a Main read
  // that resolves after the user switched to an area mid-flight, cache writes
  // included — `renderPlan`'s guard alone would leave Main's power status
  // cached for the area's next live-tick repaint.
  if (generation !== planRefreshGeneration) return;
  if (getHomeScope().selectedHomeId !== MAIN_HOME_ID) return;
  if (solarNowReads.commit(solarNowStamp)) cachedSolarNowInput = power.solarNowInput;
  if (priceReads.commit(priceStamp)) cachedPrices = prices;
  // A push committed a newer plan while this refresh read: keep that plan and
  // repaint it with the prices and power read here.
  if (committedAtStart !== planCommitGeneration) {
    doRender();
    return;
  }
  renderPlan(plan);
};

export type { PlanSnapshot };
