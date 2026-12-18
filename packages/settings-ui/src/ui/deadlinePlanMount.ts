import { SmartTaskReadRetry } from './smartTaskReadRetry.ts';
import { DEFERRED_OBJECTIVE_ACTIVE_PLANS_UPDATED_EVENT } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { callApi, getHomeyClient } from './homey.ts';
import {
  fetchSmartTaskBootstrap,
  hasOrderedSmartTaskReport,
  SMART_TASK_LIVE_REPORT_UPDATED,
  withLatestSmartTaskReport,
} from './deferredObjectiveActivePlans.ts';
import { type SettingsUiBootstrap } from '../../../contracts/src/settingsUi/bootstrap.ts';
import { type SettingsUiDevicesPayload } from '../../../contracts/src/settingsUi/devices.ts';
import {
  SETTINGS_UI_DEVICES_PATH,
  SETTINGS_UI_PRICES_PATH,
} from '../../../contracts/src/settingsUi/paths.ts';
import { type SettingsUiPricesPayload } from '../../../contracts/src/settingsUi/prices.ts';
import {
  SMART_TASK_BANNER_LOAD_ERROR_PREFIX,
  SMART_TASK_HISTORY_EYEBROW,
  SMART_TASK_USAGE_RETURN_CONTEXT,
  SMART_TASK_USAGE_RETURN_LABEL,
} from '../../../shared-domain/src/smartTaskCopy/listCopy.ts';
import {
  fetchDeadlinePlanHistory,
  resolveBrowserTimeZone,
  type DeadlinePlanHistoryView,
} from './deadlinePlanHistoryFetch.ts';
import { normalizeDeferredObjectiveRoster, readCompleteSmartTaskRoster } from './deferredObjectiveRoster.ts';
import {
  resolveSmartTaskCarChargeLimitPercent,
  resolveSmartTaskGoalBounds,
} from '../../../shared-domain/src/smartTaskDeviceKind.ts';
import { resolveDeparturePreheatSupport } from '../../../shared-domain/src/departurePreheat.ts';
import { formatLocalHHMM } from '../../../shared-domain/src/smartTaskDeadlineFormat.ts';
import { isSteppedLoadSnapshot } from '../../../shared-domain/src/steppedLoadObservedState.ts';
import { getHomeyTimezone } from './homey.ts';
import {
  closeSmartTaskEditor,
  beginSmartTaskClear,
  dismissSmartTaskClear,
  getSmartTaskEditSnapshot,
  initSmartTaskEditController,
  openSmartTaskEditor,
  setSmartTaskEditPermission,
  setSmartTaskEditDepartureMode,
  setSmartTaskEditReadyBy,
  setSmartTaskEditTarget,
  submitSmartTaskUpdate,
  type SmartTaskEditContext,
  type SmartTaskEditSnapshot,
} from './smartTaskEdit.ts';
import {
  renderDeadlinePlan,
  type SmartTaskAfterTaskProps,
  type SmartTaskEditProps,
} from './views/DeadlinePlan.tsx';
import { dispatchOpenDeviceDetail } from './cardActivation.ts';
import { resolveAfterTaskLine } from './deviceStartRule.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { resolveDeadlinePlanLoadState, resolveRenderInput } from './deadlinePlan.ts';
import { logSettingsError, logSettingsWarn } from './logging.ts';
import type { MdButtonElement } from './dom.ts';
import { showUsageReturnLink } from './usageReturnLink.ts';
import { resolveObjectiveTargetValue } from '../../../shared-domain/src/deferredObjectiveValues.ts';

const describeError = (error: unknown): string => {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error.length > 0) return error;
  try { return JSON.stringify(error); } catch { return String(error); }
};

const buildBootErrorMessage = (error: unknown): string => (
  `${SMART_TASK_BANNER_LOAD_ERROR_PREFIX}${describeError(error)}`
);

const DEADLINE_PLAN_REFRESH_DEBOUNCE_MS = 200;

// How the deadline-plan view closes; `closeView` in `deadlinePlanRouter.ts`
// reads these.
export type DeadlinePlanCloseOptions = {
  // Optional override for which shell tab to land on after the deadline-plan
  // view closes. Defaults to 'deadlines'. Used by the cannot-finish recourse
  // action row so e.g. "Open Budget" closes the plan and lands the user on
  // the Budget tab in a single click — without a race against the popstate
  // handler, which would have re-shown the Smart-tasks tab: the prior "close
  // then showTab(target)" flow lost that race.
  fallbackTab?: string;
  // Optional callback fired after the close path has settled (popstate has
  // fired on the history-back branch, or synchronously on the replaceState
  // branch). The history-detail "Review device" recourse uses this to open
  // the device-detail overlay, deferring the `open-device-detail` dispatch
  // until *after* the view has unmounted — dispatching synchronously raced
  // popstate and only worked by luck of the overlay's z-index. See the
  // recourse dispatcher below.
  onSettled?: () => void;
};

// Set by `deadlinePlanRouter.ts` so the close button can return to whichever
// tab the user came from (almost always Smart tasks). Kept as a module-local
// instead of a parameter on `mountDeadlinePlan` so the close button stays bound
// across the SPA's lifetime even when the deadline-plan view is re-mounted.
let onCloseDeadlinePlan: (options?: DeadlinePlanCloseOptions) => void = () => {};

export const setDeadlinePlanCloseHandler = (
  handler: (options?: DeadlinePlanCloseOptions) => void,
): void => {
  onCloseDeadlinePlan = handler;
};

const initDeadlinePlanClose = (): void => {
  const button = document.querySelector<MdButtonElement>('[data-deadline-plan-close]');
  if (!button || button.dataset.deadlinePlanCloseBound === 'true') return;
  button.dataset.deadlinePlanCloseBound = 'true';
  button.addEventListener('click', () => onCloseDeadlinePlan());
};

// Delegated click handler for the cannot-finish hero's recourse action row.
// The button carries `data-deadline-recourse-tab="<tabId>"`; clicking it
// closes the deadline-plan view (history-back / replace-state, shell-nav
// restore) and lands on the requested shell tab — Budget for the daily-cap
// cause, Overview for device-side ones. The close handler honours the
// `fallbackTab` option so a single user click flows through the router in
// one pass; the prior "close then showTab" sequence raced popstate and
// lost the target on the history-back path. Bound once on the document so
// we don't need to re-bind after each render of the deadline-plan view.
//
// When the button also carries `data-deadline-recourse-device-id="<id>"`
// (history-detail "Review device" recourse), dispatch the
// `open-device-detail` custom event *after* the close path has settled so
// the device-settings overlay opens in a single click without racing the
// router's popstate. Owner walk 2026-05-17 flagged the prior dead-end
// button; the prior fix dispatched synchronously and only worked by luck of
// z-index ordering. The overlay layers on top of any tab, so landing on
// Overview first keeps the back-stack sensible if the user dismisses the
// overlay.
let recourseHandlerBound = false;
const initDeadlinePlanRecourseDispatcher = (): void => {
  if (recourseHandlerBound) return;
  recourseHandlerBound = true;
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const trigger = event.target.closest<HTMLElement>('[data-deadline-recourse-tab]');
    if (!trigger) return;
    const targetTab = trigger.dataset.deadlineRecourseTab;
    if (!targetTab) return;
    event.preventDefault();
    const deviceId = trigger.dataset.deadlineRecourseDeviceId;
    const onSettled = (deviceId !== undefined && deviceId.length > 0)
      ? () => dispatchOpenDeviceDetail(deviceId, 'top')
      : undefined;
    // The `data-deadline-recourse-device-id` attribute is always written by the
    // JSX producer (`deviceId ?? ''`), so an empty string can legitimately
    // appear when the recourse has no deep-link by design (e.g. the
    // budget-exhausted "Lower daily budget" / "Open Settings" branches that
    // never carry a deviceId). Log the fallback when an `overview`-
    // targeted recourse — which would otherwise open the device-settings
    // overlay — falls back to tab-only landing because the upstream snapshot
    // didn't yield a deviceId. `targetTab === 'overview'` is the only tab
    // today whose recourse carries a deviceId (see `overviewDeviceRecourse` in
    // `pendingHero.ts` and `MISSED_HISTORY_RECOURSE_SHORTFALL` in
    // `missedHistoryRecourse.ts`), so
    // gating on it keeps the warn focused on real degradations instead of
    // firing on every "Open Budget" click.
    if (targetTab === 'overview' && deviceId === '') {
      void logSettingsWarn(
        'Smart-task overview recourse clicked with empty deviceId; degrading to tab-only landing',
        undefined,
        'deadlinePlanRecourseDispatcher',
      );
    }
    onCloseDeadlinePlan({ fallbackTab: targetTab, onSettled });
  });
};

// Delegated click handler for the smart-task history-detail Usage cross-link.
// The anchor carries `data-deadline-usage-link="<deviceId>"` and is intercepted
// here so the SPA closes the deadline-plan view and lands on the Usage tab in
// a single transition — same close-with-fallback flow as the recourse buttons.
// Usage is household-scoped today, so this also arms an explicit return link
// before leaving the Smart-task detail instead of implying a device filter.
let usageLinkHandlerBound = false;
const initDeadlinePlanUsageLinkDispatcher = (): void => {
  if (usageLinkHandlerBound) return;
  usageLinkHandlerBound = true;
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    if (event.defaultPrevented || (event as MouseEvent).button !== 0) return;
    if ((event as MouseEvent).metaKey || (event as MouseEvent).ctrlKey
      || (event as MouseEvent).shiftKey || (event as MouseEvent).altKey) return;
    const trigger = event.target.closest<HTMLElement>('[data-deadline-usage-link]');
    if (!trigger) return;
    event.preventDefault();
    const currentUrl = new URL(window.location.href);
    showUsageReturnLink({
      href: `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`,
      label: trigger.dataset.deadlineUsageReturnLabel ?? SMART_TASK_USAGE_RETURN_LABEL,
      context: trigger.dataset.deadlineUsageReturnContext ?? SMART_TASK_USAGE_RETURN_CONTEXT,
    });
    onCloseDeadlinePlan({ fallbackTab: 'usage' });
  });
};

export type DeadlinePlanBoot = {
  bootstrap: SettingsUiBootstrap;
  devicesPayload: SettingsUiDevicesPayload;
  prices: SettingsUiPricesPayload;
};

// Parallel fan-out: bootstrap (carries deferred-objective plans + power
// tracker), devices, and prices. Running prices in the same batch as
// bootstrap/devices avoids the serial round-trip that previously kept the
// page on "Loading deadline plan" much longer than necessary.
const fetchPricesOrNull = (): Promise<SettingsUiPricesPayload | null> => (
  callApi<SettingsUiPricesPayload>('GET', SETTINGS_UI_PRICES_PATH).catch(() => null)
);

const fetchDeadlinePlanBoot = async (): Promise<DeadlinePlanBoot> => {
  const [bootstrap, devicesPayload, prices] = await Promise.all([
    fetchSmartTaskBootstrap(),
    callApi<SettingsUiDevicesPayload>('GET', SETTINGS_UI_DEVICES_PATH),
    fetchPricesOrNull(),
  ]);
  return { bootstrap, devicesPayload, prices: prices ?? bootstrap.prices };
};

export const isDeadlinePlanPage = (): boolean => activeMount !== null;

// History-detail route does not need bootstrap/devices/prices — rendering a
// finalized plan reads only from the persisted history entry. Fetch history
// alone so a bookmarked link still works when the live endpoints fail.
const mountHistoryDetail = async (
  surface: HTMLElement,
  deviceId: string | null,
  historyId: string,
  timeZone: string,
  isStale: () => boolean,
): Promise<void> => {
  // Swap to the loading state synchronously so the "Try again" button is
  // removed before the new fetch starts. Without this, fast double-clicks
  // would queue duplicate fetches (and duplicate logSettingsError calls).
  renderDeadlinePlan(surface, { status: 'loading' }, deviceId);
  let history: DeadlinePlanHistoryView;
  try {
    history = await fetchDeadlinePlanHistory(deviceId, timeZone, true);
  } catch (error) {
    if (isStale()) return;
    await logSettingsError(
      'Failed to load smart task history detail',
      error,
      'mountHistoryDetail',
    );
    renderDeadlinePlan(surface, {
      status: 'error',
      message: buildBootErrorMessage(error),
      // Re-enter through `mountDeadlinePlan` so the retry gets a fresh
      // generation / `isStale` guard instead of inheriting this call's
      // closures and potentially racing the new fetch.
      onRetry: () => { void mountDeadlinePlan(); },
    }, deviceId);
    return;
  }
  if (isStale()) return;
  const entry = history.entries.find((candidate) => candidate.id === historyId);
  if (!entry) {
    renderDeadlinePlan(surface, { status: 'history-missing', history }, deviceId);
    return;
  }
  renderDeadlinePlan(surface, {
    status: 'history-detail',
    entry,
    timeZone: history.timeZone,
    history,
  }, deviceId);
};

// Active mount tracks the deviceId + historyId the panel is currently
// showing, plus the latest boot/history payloads. The runtime-refresh
// subscription (bound once on first mount) reads from this so re-renders
// stay aligned with the current URL even after the user navigates to a
// different smart task without a full page reload.
type ActiveMount = {
  surface: HTMLElement;
  deviceId: string | null;
  historyId: string | null;
  timeZone: string;
  lastBoot: DeadlinePlanBoot | null;
  lastHistory: DeadlinePlanHistoryView | undefined;
};
let activeMount: ActiveMount | null = null;
let runtimeRefreshBound = false;
const detailReadRetry = new SmartTaskReadRetry();

// Build the edit-lane props for the current mount, or undefined when the page
// has no editable task (no deviceId, no boot yet, or the device's objective
// entry is absent/disabled). The DRAFT never lives here — it sits in the
// module-scope `smartTaskEdit.ts` controller so the full-root re-render this
// mount runs on every runtime refresh (which can even flip the load state
// `ready` → `pending` mid-edit) repaints the open editor from controller state
// instead of unmounting a component-local draft. Baselines are captured at
// open time inside `onOpen`, so later boot refreshes rebuild these props
// without touching what the user is typing.
const buildSmartTaskEditContext = (m: ActiveMount): SmartTaskEditContext | undefined => {
  const { deviceId, lastBoot } = m;
  if (deviceId === null || !lastBoot) return undefined;
  const roster = readCompleteSmartTaskRoster(withLatestSmartTaskReport(lastBoot.bootstrap).deferredObjectives);
  if (!roster) return undefined;
  const entry = roster.objectivesByDeviceId[deviceId];
  if (!entry?.enabled) return undefined;
  // No device in the payload (deleted, or a transient read gap) → no editor:
  // the goal bounds would be generic fallbacks and a save would only bounce
  // off the server's device_not_found gate anyway.
  const device = lastBoot.devicesPayload.devices.find((candidate) => candidate.id === deviceId);
  if (!device) return undefined;
  const bounds = resolveSmartTaskGoalBounds(device, entry.kind);
  const baselineTarget = resolveObjectiveTargetValue(entry);
  const carChargeLimitPercent = resolveSmartTaskCarChargeLimitPercent(device);
  // Prefill renders the task's absolute deadline back to the same Homey-local
  // HH:mm the write path will resolve it from, so an untouched ready-by field
  // round-trips to the same moment (browser-timezone math never enters).
  const baselineReadyBy = formatLocalHHMM(entry.deadlineAtMs, getHomeyTimezone());
  return {
    deviceId,
    deviceName: formatDisplayDeviceName(device.name),
    kind: entry.kind,
    unit: bounds.unit,
    min: bounds.min,
    max: bounds.max,
    step: bounds.step,
    baselineReadyBy,
    baselineTarget,
    baselineGoalRevision: roster.goalRevisionsByDeviceId?.[deviceId],
    ...(entry.kind === 'ev_soc' ? { departure: {
      baselineMode: entry.departureMode ?? 'ordinary',
      supportsPreheat: resolveDeparturePreheatSupport(device).kind === 'supported',
    } } : {}),
    baselineDeadlineAtMs: entry.deadlineAtMs,
    // The task's CURRENT permissions, as plain granted/not-granted. The editor
    // only ever expresses that much; the server keeps an existing `'at_risk'`
    // mode when a toggle is left on, so this coarser view can never silently
    // promote a conditional grant into an unconditional one.
    baselinePermissions: {
      exemptFromBudget: entry.rescue?.exemptFromBudget !== undefined,
      limitLowerPriorityDevices: entry.rescue?.limitLowerPriorityDevices !== undefined,
      pauseLowerPriorityDevices: entry.rescue?.pauseLowerPriorityDevices !== undefined,
    },
    // Mirrors `AppSmartTaskApi.deviceSupportsLimitLowerPriority` so the toggle is
    // offered exactly where the server would keep the grant (preview ≡ persist).
    // Boost has no meaning on a binary device — no higher step to promote to —
    // so the permission would be dropped as inert.
    supportsLimitLowerPriority: device.controlModel === 'stepped_load' && isSteppedLoadSnapshot(device),
    ...(carChargeLimitPercent === undefined ? {} : { carChargeLimitPercent }),
  };
};

// Whether an open editor still belongs to the device's live task. A Flow, the
// widget or another window can replace the task on the same device while the
// editor sits open; its draft and baselines describe the old task, and a save
// would write them over the new one. Kind, target and ready-by identify the
// task (entries carry no run id). Permissions are left out on purpose: a Flow
// granting one mid-edit must not close the editor (the save keeps it anyway).
// The owner's own save is exempt, so a refresh landing before its response
// doesn't close the editor ahead of the success that closes it.
export const snapshotMatchesTask = (snapshot: SmartTaskEditSnapshot, context: SmartTaskEditContext): boolean => (
  snapshot.context.deviceId === context.deviceId
  && (snapshot.busy === 'saving' || (
    snapshot.context.kind === context.kind
    && snapshot.context.baselineTarget === context.baselineTarget
    && snapshot.context.departure?.baselineMode === context.departure?.baselineMode
    && snapshot.context.baselineDeadlineAtMs === context.baselineDeadlineAtMs
  ))
);

const buildSmartTaskEditProps = (
  m: ActiveMount,
  mode: SmartTaskEditProps['mode'],
): SmartTaskEditProps | undefined => {
  const context = buildSmartTaskEditContext(m);
  if (!context) return undefined;
  const snapshot = getSmartTaskEditSnapshot();
  const source = m.deviceId !== null && m.lastBoot
    ? normalizeDeferredObjectiveRoster(withLatestSmartTaskReport(m.lastBoot.bootstrap).deferredObjectives)
      .objectivesByDeviceId[m.deviceId]?.scheduleSource
    : undefined;
  return {
    mode,
    ...(source ? { sourceSchedule: source } : {}),
    // An open editor for a DIFFERENT device (SPA navigation between tasks), or
    // for a task since replaced on this one, must not leak into this page — it
    // renders as closed here, and the next open replaces it.
    snapshot: snapshot !== null && snapshotMatchesTask(snapshot, context) ? snapshot : null,
    onOpen: () => openSmartTaskEditor(context),
    onClose: closeSmartTaskEditor,
    onReadyByInput: setSmartTaskEditReadyBy,
    onTargetInput: setSmartTaskEditTarget,
    onPermissionToggle: setSmartTaskEditPermission,
    onDepartureModeChange: setSmartTaskEditDepartureMode,
    onSave: () => { void submitSmartTaskUpdate(); },
    onClear: () => { void beginSmartTaskClear(context); },
    onDismissClear: dismissSmartTaskClear,
  };
};

// Who starts the device once the task is done, from the device's own settings
// (`deviceStartRule.ts`). "Change" opens the device page over this one, on
// Power-limit control, so closing it comes back here.
const buildSmartTaskAfterTaskProps = (m: ActiveMount): SmartTaskAfterTaskProps | undefined => {
  const { deviceId, lastBoot } = m;
  if (deviceId === null || !lastBoot) return undefined;
  const device = lastBoot.devicesPayload.devices.find((candidate) => candidate.id === deviceId);
  if (!device) return undefined;
  const line = resolveAfterTaskLine(device);
  if (line === null) return undefined;
  return { line, onChange: () => dispatchOpenDeviceDetail(deviceId, 'power-limit') };
};

const renderActiveMount = (): void => {
  const m = activeMount;
  if (!m || !m.lastBoot) return;
  const bootstrap = withLatestSmartTaskReport(m.lastBoot.bootstrap);
  if (bootstrap.deferredObjectives === null) {
    renderDeadlinePlan(m.surface, {
      status: 'error',
      message: buildBootErrorMessage(new Error('Current Smart tasks are unavailable. Try again.')),
      onRetry: () => { void mountDeadlinePlan(); },
    }, m.deviceId);
    return;
  }
  const renderInput = resolveRenderInput({
    bootstrap,
    deviceId: m.deviceId,
    devices: m.lastBoot.devicesPayload.devices,
    prices: m.lastBoot.prices,
  });
  // No display currency is threaded into the past-run history here: each
  // recorded entry carries its own `costDisplay` and the shared-domain
  // formatters scale + label from that (legacy entries fall back to the
  // recording-era øre/kr default), so the archived figure survives a later
  // price-scheme/currency switch. The live hero still resolves its own display
  // inside `resolveRenderInput`.
  const loadState = resolveDeadlinePlanLoadState(renderInput, m.lastHistory);
  if (loadState.status === 'ready' || loadState.status === 'pending' || loadState.status === 'unavailable') {
    const mode = loadState.status === 'pending'
      ? loadState.pending.actionMode
      : 'edit_and_clear';
    loadState.edit = buildSmartTaskEditProps(m, mode);
    loadState.afterTask = buildSmartTaskAfterTaskProps(m);
  }
  renderDeadlinePlan(m.surface, loadState, m.deviceId);
};

// One-shot chrome bindings shared by every (re-)mount: close button, the
// delegated recourse/usage-link dispatchers, and the smart-task edit
// controller. The edit controller repaints through the same full-root render
// the runtime refresh uses, and a committed clear closes the page (the route
// now points at an absent task). Each callee guards its own idempotence.
// "Change" on the after-task card opens the device page over this one; repaint
// when it closes, so the card states the settings the owner may have changed.
let deviceDetailCloseBound = false;
const initDeviceDetailCloseRepaint = (): void => {
  if (deviceDetailCloseBound) return;
  deviceDetailCloseBound = true;
  document.addEventListener('device-detail-closed', renderActiveMount);
};

const initDeadlinePlanChrome = (): void => {
  initDeadlinePlanClose();
  initDeadlinePlanRecourseDispatcher();
  initDeadlinePlanUsageLinkDispatcher();
  initDeviceDetailCloseRepaint();
  initSmartTaskEditController({
    render: renderActiveMount,
    requestClose: () => onCloseDeadlinePlan(),
    // Full re-boot (fresh generation + fetch) so the task-ended path repaints
    // from live data instead of the cached boot that still holds the task.
    refreshBoot: () => { void mountDeadlinePlan(); },
  });
};

const openEditorFromRoute = (): void => {
  const m = activeMount;
  if (!m) return;
  // Consume the one-shot intent so a later boot refresh does not reopen a
  // saved or discarded draft.
  const url = new URL(window.location.href);
  url.searchParams.delete('edit');
  window.history.replaceState(window.history.state, '', url);
  const context = buildSmartTaskEditContext(m);
  if (context) openSmartTaskEditor(context);
};

export const mountDeadlinePlan = async (): Promise<void> => {
  detailReadRetry.reset();
  await loadDeadlinePlan();
};

const loadDeadlinePlan = async (): Promise<void> => {
  const surface = document.getElementById('deadline-plan-root');
  if (!surface) return;

  // Pin the app-bar chrome title to the shared smart-task vocabulary constant so
  // the visible title can't drift from the aria-label / usage-return / log
  // strings that already compose from `SMART_TASK_HISTORY_EYEBROW`. The static
  // `index.html` literal is only the first-paint value.
  const titleEl = document.getElementById('deadline-plan-title');
  if (titleEl) titleEl.textContent = SMART_TASK_HISTORY_EYEBROW;

  const params = new URLSearchParams(window.location.search);
  const deviceId = params.get('deviceId');
  const historyId = params.get('historyId');
  const timeZone = resolveBrowserTimeZone();
  const mount: ActiveMount = {
    surface, deviceId, historyId, timeZone, lastBoot: null, lastHistory: undefined,
  };
  activeMount = mount;
  const isStale = (): boolean => activeMount !== mount;

  initDeadlinePlanChrome();
  // Bind runtime refresh once per SPA session, *before* any awaitable work,
  // so a failed first boot does not leave the rest of the session without
  // event-driven refresh. The handler reads `activeMount` at fire time so
  // subscribing this early is harmless when no view is open.
  if (!runtimeRefreshBound) {
    runtimeRefreshBound = subscribeToRuntimeRefresh();
  }
  renderDeadlinePlan(surface, { status: 'loading' }, deviceId);

  if (historyId !== null) {
    await mountHistoryDetail(surface, deviceId, historyId, timeZone, isStale);
    return;
  }

  try {
    const boot = await fetchDeadlinePlanBoot();
    if (isStale()) return;
    mount.lastBoot = boot;
    detailReadRetry.reset();
  } catch (error) {
    if (!isStale()) await showBootFailure(mount, error);
    return;
  }
  renderActiveMount();
  if (params.get('edit') === '1' && !isStale()) openEditorFromRoute();

  void fetchDeadlinePlanHistory(deviceId, timeZone).then((history) => {
    if (isStale()) return;
    mount.lastHistory = history;
    renderActiveMount();
  });
};

async function showBootFailure(mount: ActiveMount, error: unknown): Promise<void> {
  await logSettingsError('Failed to load smart task boot data', error, 'mountDeadlinePlan');
  if (activeMount !== mount) return;
  renderDeadlinePlan(mount.surface, {
    status: 'error',
    message: buildBootErrorMessage(error),
    onRetry: () => { void mountDeadlinePlan(); },
  }, mount.deviceId);
  detailReadRetry.afterFailure(() => {
    if (activeMount === mount) void loadDeadlinePlan();
  });
}

export const unmountDeadlinePlan = (): void => {
  detailReadRetry.reset();
  activeMount = null;
  // Leaving the page discards any in-progress edit draft — returning later
  // re-opens against fresh baselines instead of a stale capture.
  closeSmartTaskEditor();
};

// Resubscribe to runtime change events so the panel reflects new plan
// revisions and device updates without a manual reload. Reads the current
// active mount on each tick so re-renders track URL changes after the SPA
// navigates between deadline-plan deep links.
// Returns true iff event subscriptions were installed; lets the caller hold
// off on flipping the `runtimeRefreshBound` latch until the Homey client is
// actually available, so a transient early-mount with no SDK does not silence
// later refreshes for the whole session.
const subscribeToRuntimeRefresh = (): boolean => {
  const homey = getHomeyClient();
  if (!homey || typeof homey.on !== 'function') return false;
  let refreshing = false;
  let refreshQueued = false;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  const refresh = async (): Promise<void> => {
    if (refreshing) {
      refreshQueued = true;
      return;
    }
    const mount = activeMount;
    if (!mount?.lastBoot || mount.historyId !== null) return;
    refreshing = true;
    try {
      const next = await fetchDeadlinePlanBoot();
      if (activeMount !== mount) return;
      mount.lastBoot = next;
      renderActiveMount();
    } catch (error) {
      await logSettingsError(
        'Background refresh of smart task failed',
        error,
        'mountDeadlinePlan.refresh',
      );
    } finally {
      refreshing = false;
      if (refreshQueued && isDeadlinePlanPage()) {
        refreshQueued = false;
        scheduleRefresh();
      }
    }
  };
  const scheduleRefresh = (): void => {
    if (!isDeadlinePlanPage()) return;
    refreshQueued = true;
    if (refreshTimer !== null) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (!isDeadlinePlanPage()) {
        refreshQueued = false;
        return;
      }
      refreshQueued = false;
      void refresh();
    }, DEADLINE_PLAN_REFRESH_DEBOUNCE_MS);
  };
  document.addEventListener(SMART_TASK_LIVE_REPORT_UPDATED, renderActiveMount);
  homey.on(DEFERRED_OBJECTIVE_ACTIVE_PLANS_UPDATED_EVENT, () => {
    if (!hasOrderedSmartTaskReport()) scheduleRefresh();
  });
  homey.on('plan_updated', scheduleRefresh);
  homey.on('devices_updated', scheduleRefresh);
  homey.on('prices_updated', scheduleRefresh);
  return true;
};
