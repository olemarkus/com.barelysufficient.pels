import { homeScopeMembership, getHomeIdForUiDevice } from './homeScopeMembership.ts';
import {
  DEVICE_HOME_ASSIGNMENTS,
  HOMES_CONFIG,
  MAIN_HOME_ID,
  MAIN_POWER_CONTROL_MODE,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import { SETTINGS_UI_HOMES_PATH } from '../../../contracts/src/settingsUiHomes.ts';
import { MAIN_HOME_NAME } from './homeScopeCopy.ts';
import { callApi, sleep } from './homey.ts';
import { readHomesEnvelope, type HomesEnvelope, type HomeScopeArea } from './homesEnvelope.ts';
import { acceptOperatingMode, readMainOperatingMode } from './operatingMode.ts';
import { logSettingsError } from './logging.ts';
import { state } from './state.ts';
import { renderHomeScopeBar, type HomeScopeOption } from './views/HomeScopeBar.tsx';

/**
 * The shell's global home scope: which part of the home (Main home, or one
 * configured meter area) the visible page is about.
 *
 * One owner for three things the rest of the UI reads rather than re-derives:
 * the meter-area roster served by `ui_homes`, the selected home, and the 48 px
 * scope bar that renders it. Consumers subscribe; they never own a selection of
 * their own (the per-home Limits editor used to, and that switcher retired into
 * this bar).
 *
 * Honesty rule: the bar renders ONLY on a page whose content is already
 * resolved against the selected home. A bar promising a scope the page does not
 * honour would be a lie, so `SCOPE_AWARE_PANELS` — not the roster alone — gates
 * visibility, and later train PRs add their panel id as each surface learns the
 * scope.
 */

/**
 * Panels whose content is resolved against the selected home today. Grow this
 * set in the PR that teaches a surface the scope, never ahead of it:
 * Devices/Modes and the explicit not-supported-yet states each land in their
 * own train PR. `usage` honours the scope through `readUsagePower` (its
 * history, hero, and charts resolve from the selected home's own tracker,
 * with an honest unavailable state). `overview` honours it through
 * `readOverviewPlan` + the scope-following `refreshPlan` in `planRedesign.ts`
 * (hero + device cards from the selected home's own plan/power, Main-only
 * elements omitted, honest unavailable notice).
 */
const SCOPE_AWARE_PANELS = new Set(['limits', 'usage', 'overview', 'modes']);

/**
 * Persisted selection. Namespaced under `pels.` so it cannot collide with other
 * Homey-shell consumers, and under `shell` because the scope belongs to the
 * whole WebView rather than one surface (the same convention as the smart-task
 * history device filter).
 */
const SCOPE_STORAGE_KEY = 'pels.shell.homeScope';

const SCOPE_BAR_MOUNT_ID = 'home-scope-bar';

export type { HomeScopeArea } from './homesEnvelope.ts';

export type HomeScopeState = {
  /** `main` or a meter-area id that the last fresh roster confirmed exists. */
  selectedHomeId: string;
  /** Read-only view: this module is the single owner of the roster. */
  areas: readonly HomeScopeArea[];
  /** Authoritative device ownership from the same roster generation. */
  membershipByDeviceId: Readonly<Record<string, string>>;
};

let areas: HomeScopeArea[] = [];
let lastRosterHealth: 'resolved' | 'unavailable' | undefined;
export const isHomeScopeHealthy = (): boolean => lastRosterHealth === 'resolved';
let selectedHomeId: string = MAIN_HOME_ID;
// Armed at boot, consumed by the session's first roster resolution: the
// persisted id is only ever a CANDIDATE. A stale id (its area deleted from
// another WebView, or by this one before a reload) must never resurrect a scope
// that has no home behind it.
let persistedCandidate: string | null = null;
// Whether the chip's home menu is showing. Owned here rather than inside the
// Preact view because Material closes its own menu (item activation, outside
// click, Escape) without telling Preact: as view state the rendered vdom would
// keep `open: true` against a closed element, and the next open would diff to a
// no-op. The view's `onMenuOpenChange` — fed by the element's own `closed`
// event — keeps this in step with reality.
let menuOpen = false;
let tabListenerBound = false;
// Monotonic refresh id. `homes_config` notifications and panel activations can
// start overlapping `ui_homes` reads, and they may settle out of order — an
// older answer landing last would resurrect a deleted area or drop a new one.
let rosterGeneration = 0;
const listeners = new Set<() => void>();
let listenerPublicationRevision = 0;

// localStorage may be unavailable inside the Homey iframe (privacy mode,
// sandboxed contexts, jsdom-less test envs). Both helpers swallow access errors
// so a missing/forbidden storage surface degrades to "no persistence" rather
// than crashing the shell.
const readPersistedScope = (): string | null => {
  try {
    const value = window.localStorage.getItem(SCOPE_STORAGE_KEY);
    if (typeof value !== 'string' || value.length === 0) return null;
    return value;
  } catch {
    return null;
  }
};

const writePersistedScope = (homeId: string): void => {
  try {
    if (homeId === MAIN_HOME_ID) {
      // Main is the default; storing it would only keep a value to invalidate.
      window.localStorage.removeItem(SCOPE_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(SCOPE_STORAGE_KEY, homeId);
  } catch {
    // Storage failures degrade to in-memory-only scope; the bar still reflects
    // the pick for the current session.
  }
};

export const getHomeScope = (): HomeScopeState => ({
  selectedHomeId, areas, membershipByDeviceId: homeScopeMembership.membershipByDeviceId,
});

/** The home the visible panel actually describes. Main-only panels ignore the retained area selection. */
export const getShownPanelHomeId = (): string => (
  SCOPE_AWARE_PANELS.has(state.activePanel) ? selectedHomeId : MAIN_HOME_ID
);

export { getHomeIdForUiDevice };

export type HomeMembershipRead =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | {
    state: 'resolved';
    membershipByDeviceId: Readonly<Record<string, string>>;
  };

/**
 * The last vouched-for device ownership snapshot. Consumers that make a
 * whole-home claim must wait for `resolved`; the empty boot defaults do not
 * mean that every device belongs to Main.
 */
export const readHomeMembership = (): HomeMembershipRead => (
  homeScopeMembership.state === 'resolved'
    ? { state: 'resolved', membershipByDeviceId: homeScopeMembership.membershipByDeviceId }
    : { state: homeScopeMembership.state }
);

/**
 * Whether at least one meter area is IN USE — the gate for the honest scope
 * lines and not-supported-yet notices (Budget's Main-home scope line, the
 * Smart tasks Main-only notice). Same predicate the home badges resolve
 * (`resolveHomeBadgeRead`).
 */
export const areMeterAreasInUse = (): boolean => areas.length > 0;

/** Register a consumer of the selected home. There is no unsubscribe: every
 * subscriber is a long-lived shell controller. */
export const subscribeToHomeScope = (listener: () => void): void => {
  listeners.add(listener);
};

// One failing subscriber must not silently strand the others: a throw here
// would otherwise abort the remaining listeners mid-notification, leaving those
// panels on a scope the shell has already moved off.
const notifyListeners = (): void => {
  listenerPublicationRevision += 1;
  listeners.forEach((listener) => {
    try {
      listener();
    } catch (caught) {
      void logSettingsError('Home scope listener failed', caught, 'homeScope');
    }
  });
};

const sameAreas = (left: readonly HomeScopeArea[], right: readonly HomeScopeArea[]): boolean => (
  left.length === right.length
  && left.every((area) => (
    right.some((candidate) => candidate.homeId === area.homeId && candidate.name === area.name)
  ))
);

const sameMembership = (
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean => {
  const leftDeviceIds = Object.keys(left);
  return leftDeviceIds.length === Object.keys(right).length
    && leftDeviceIds.every((deviceId) => (
      Object.prototype.hasOwnProperty.call(right, deviceId) && left[deviceId] === right[deviceId]
    ));
};

const buildOptions = (): HomeScopeOption[] => [
  { homeId: MAIN_HOME_ID, label: MAIN_HOME_NAME },
  ...areas.map((area) => ({ homeId: area.homeId, label: area.name })),
];

const renderScopeBar = (): void => {
  const mount = document.getElementById(SCOPE_BAR_MOUNT_ID);
  if (!mount) return;
  const visible = areas.length > 0 && SCOPE_AWARE_PANELS.has(state.activePanel);
  // The mount ships `hidden` (display:none) so an empty node never occupies a
  // `main.screen` grid row — a home with no meter areas keeps a shell layout
  // identical to a single-meter install. Only a real meter area un-hides it.
  mount.hidden = !visible;
  // Hiding the bar closes the menu's LOGICAL state too: the unmounting menu's
  // own `closed` echo is deliberately ignored (stale-echo guard), so without
  // this a picker left open while navigating away would remount already open
  // on the next scope-aware panel, popping over the page with no user action.
  if (!visible) menuOpen = false;
  renderHomeScopeBar(mount, {
    visible,
    options: buildOptions(),
    selectedHomeId,
    menuOpen,
    onMenuOpenChange: (open: boolean) => {
      if (menuOpen === open) return;
      menuOpen = open;
      renderScopeBar();
    },
    // Late-bound on purpose: the picker below is declared after this renderer.
    onSelectHome: (homeId: string) => {
      // Close first: `selectHomeScope` repaints, and the repaint must already
      // carry the closed state or the menu would linger over the new scope.
      menuOpen = false;
      selectHomeScope(homeId);
    },
  });
};

/**
 * Pick a home. Any id the current roster does not contain resolves to the Main
 * home, so a stale option can never leave the shell claiming a scope that has
 * no home behind it.
 */
export const selectHomeScope = (homeId: string): void => {
  const resolved = areas.some((area) => area.homeId === homeId) ? homeId : MAIN_HOME_ID;
  // An explicit pick disarms a still-pending persisted candidate and rewrites
  // the stored scope even when the id matches the current one: before the first
  // roster read, `selectedHomeId` is already Main while the previous session's
  // area sits armed in `persistedCandidate` — without this, a Main-only deep
  // link's explicit pick would be silently overridden moments later by the
  // roster reconcile adopting that stale candidate.
  persistedCandidate = null;
  writePersistedScope(resolved);
  if (resolved === selectedHomeId) {
    // Still repaint: a rejected pick must snap the select back to the scope
    // that is actually in force.
    renderScopeBar();
    return;
  }
  selectedHomeId = resolved;
  renderScopeBar();
  notifyListeners();
};

/**
 * Reconcile the selection against a roster that was just read successfully. A
 * failed read keeps the last-good scope (abandon-grace): blanking the shell on
 * a momentary SDK/network miss would drop the user's selected area mid-session.
 */
const reconcileSelection = (): void => {
  const candidate = persistedCandidate;
  if (candidate !== null) {
    persistedCandidate = null;
    if (areas.some((area) => area.homeId === candidate)) {
      selectedHomeId = candidate;
      return;
    }
    // The persisted area is gone; clear the key so it cannot be adopted by a
    // later session either.
    writePersistedScope(MAIN_HOME_ID);
  }
  if (selectedHomeId === MAIN_HOME_ID) return;
  if (areas.some((area) => area.homeId === selectedHomeId)) return;
  selectedHomeId = MAIN_HOME_ID;
  writePersistedScope(MAIN_HOME_ID);
};

const getHomesEnvelope = async () => readHomesEnvelope(await callApi<unknown>('GET', SETTINGS_UI_HOMES_PATH));

/** A fresh WebView's first request can race app startup. A newer refresh supersedes this retry. */
const loadHomesEnvelope = async (generation: number): Promise<HomesEnvelope | null> => {
  try {
    return await getHomesEnvelope();
  } catch (error) {
    if (generation !== rosterGeneration || lastRosterHealth !== undefined || readMainOperatingMode()) throw error;
    await sleep(200);
    if (generation !== rosterGeneration) return null;
    return getHomesEnvelope();
  }
};

const admitMembership = (read: HomesEnvelope['roster'] | undefined): boolean => {
  const previousState = homeScopeMembership.state;
  if (read?.status !== 'resolved') {
    if (previousState !== 'loading') return false;
    homeScopeMembership.state = 'unavailable';
    return true;
  }
  const previousAreas = areas;
  const previousMembership = homeScopeMembership.membershipByDeviceId;
  const previousSelectedHomeId = selectedHomeId;
  areas = read.areas;
  homeScopeMembership.membershipByDeviceId = read.membershipByDeviceId;
  homeScopeMembership.state = 'resolved';
  reconcileSelection();
  return previousState !== 'resolved' || previousSelectedHomeId !== selectedHomeId
    || !sameAreas(previousAreas, areas) || !sameMembership(previousMembership, read.membershipByDeviceId);
};

/**
 * Re-read the roster and publish a changed scope to the subscribers. Resolves
 * whether the subscribers heard a publication while it ran, from this refresh
 * or another: a panel activation that refreshes the roster first then has
 * nothing left to do for a visible panel, whose own subscription already ran
 * that panel's refresh.
 */
export const refreshHomeScope = async (): Promise<boolean> => {
  const publicationRevisionAtStart = listenerPublicationRevision;
  rosterGeneration += 1;
  const generation = rosterGeneration;
  let envelope: HomesEnvelope | null = null;
  try {
    envelope = await loadHomesEnvelope(generation);
    if (envelope?.roster.status !== 'resolved' && generation === rosterGeneration) {
      await logSettingsError('Unusable meter-area roster payload', undefined, 'homeScope');
    }
  } catch (caught) {
    await logSettingsError('Failed to load the meter-area roster', caught, 'homeScope');
  }
  // A newer refresh started while this one was in flight; its answer wins and
  // will paint. Applying this stale one could resurrect a just-deleted area.
  if (generation !== rosterGeneration) return listenerPublicationRevision !== publicationRevisionAtStart;
  publishRosterRead(envelope);
  return listenerPublicationRevision !== publicationRevisionAtStart;
};

/**
 * The session's first roster read, started before the shell is wired. It arms
 * the persisted pick itself, since `initHomeScope` runs later.
 */
export const loadHomeScopeAtStartup = (): Promise<boolean> => {
  persistedCandidate = readPersistedScope();
  return refreshHomeScope();
};

const publishRosterRead = (envelope: HomesEnvelope | null): void => {
  const read = envelope?.roster;
  const previousHealth = lastRosterHealth;
  if (read) lastRosterHealth = read.status;
  const modeChanged = envelope !== null && acceptOperatingMode(envelope.mode);
  const membershipChanged = admitMembership(read);
  renderScopeBar();
  if (modeChanged || previousHealth !== lastRosterHealth || membershipChanged) notifyListeners();
};

/**
 * Admit a `ui_homes` answer the Multiple meters section has just read, after
 * its own save or on opening, so one read serves both owners. It is the newest
 * roster, so a refresh still in flight gives way to it.
 */
export const acceptHomesRead = (payload: unknown): void => {
  rosterGeneration += 1;
  const envelope = readHomesEnvelope(payload);
  if (envelope?.roster.status !== 'resolved') {
    void logSettingsError('Unusable meter-area roster payload', undefined, 'homeScope');
  }
  publishRosterRead(envelope);
};

/** Refresh ownership and then publish the settled last-good scope to consumers. */
export const refreshHomeScopeAndNotify = async (): Promise<void> => {
  // Explicit refresh callers also use the notification as their completion
  // signal when the settled scope is unchanged or the adapter kept last-good
  // state after an unavailable read.
  if (!(await refreshHomeScope())) notifyListeners();
};

/**
 * Realtime `settings.set` hook. Roster and device-assignment changes refetch
 * `ui_homes` so the bar, ownership map, and every subscriber track them.
 * Deliberately NOT gated on
 * the shown panel: the common edit happens on the Multiple-meters panel, and
 * skipping the refetch there would let the next hop into a scope-aware page
 * paint the bar from a roster that still lists a just-deleted area. Roster edits
 * are rare, so one `ui_homes` GET per edit is the cheaper side of that trade.
 */
export const notifyHomeScopeSettingChanged = (key: string): void => {
  if (key !== HOMES_CONFIG && key !== DEVICE_HOME_ASSIGNMENTS && key !== MAIN_POWER_CONTROL_MODE) return;
  void refreshHomeScopeAndNotify()
    .catch((caught: unknown) => logSettingsError('Failed to refresh the home scope', caught, 'homeScope'));
};

/**
 * Boot wiring. Arms the persisted pick for this session's first roster
 * resolution, and repaints the bar whenever the shown panel changes — its
 * visibility depends on the panel as well as the roster. Registered after
 * `initTabHandlers` so `state.activePanel` is already updated for this event.
 */
export const initHomeScope = (): void => {
  persistedCandidate = readPersistedScope();
  if (!tabListenerBound) {
    tabListenerBound = true;
    document.addEventListener('pels:tab-shown', () => { renderScopeBar(); });
  }
  renderScopeBar();
};
