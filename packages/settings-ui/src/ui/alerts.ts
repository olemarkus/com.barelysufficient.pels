import type { AlertsTimelineEntry } from '../../../contracts/src/alertsTimeline.ts';
import { parseAlertsTimeline, retainAlerts } from '../../../shared-domain/src/alertsTimeline.ts';
import { ALERTS_TIMELINE, MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { alertRowCopy, alertsHubLine, formatAlertTime } from './alertsCopy.ts';
import { dispatchOpenDeviceDetail } from './cardActivation.ts';
import { buildDeadlineHistoryHref, followDeadlineHref } from './deadlineUrls.ts';
import { getHomeyTimezone, getSetting } from './homey.ts';
import { areMeterAreasInUse, getHomeScope, selectHomeScope, subscribeToHomeScope } from './homeScope.ts';
import { logSettingsError } from './logging.ts';
import { state } from './state.ts';
import { renderAlertsView, type AlertsViewRow } from './views/AlertsView.tsx';

/** The Settings sub-page, as `SETTINGS_SUB_PANELS` names it. */
export const ALERTS_PAGE = 'alerts';

/**
 * Sent on `document` each time the list is read, with the newest row's time
 * (`null` with no rows), so the web app's bell can show whether anything is
 * newer than what this browser last opened.
 */
export const ALERTS_READ_EVENT = 'pels:alerts-read';
export type AlertsReadDetail = { newestAtMs: number | null };

/**
 * Where the page leads: injected by boot, because the shell's navigation
 * modules import this one and importing them back would be circular.
 */
export type AlertsNavigation = {
  back: () => void;
  openPanel: (panelId: string) => void;
};

let navigation: AlertsNavigation | null = null;
let openNotificationSettings: (() => void) | null = null;
let entries: AlertsTimelineEntry[] = [];
let readSequence = 0;

/** The web app's Notifications page, offered from the top of Alerts where that page exists. */
export const offerAlertsNotificationSettings = (open: () => void): void => {
  openNotificationSettings = open;
  paint();
};

const deviceListed = (deviceId: string): boolean => state.latestDevices.some((device) => device.id === deviceId);

const homeListed = (homeId: string): boolean => (
  homeId === MAIN_HOME_ID || getHomeScope().areas.some((area) => area.homeId === homeId)
);

// A row whose device or home is gone still reads; it only leads nowhere.
const openOverview = (nav: AlertsNavigation, homeId: string) => () => {
  selectHomeScope(homeId);
  nav.openPanel('overview');
};

const rowTarget = (entry: AlertsTimelineEntry, nav: AlertsNavigation): (() => void) | null => {
  switch (entry.kind) {
    case 'peak_demand_breach':
      return homeListed(entry.homeId) ? openOverview(nav, entry.homeId) : null;
    case 'readings_stopped':
    case 'readings_back':
      return openOverview(nav, MAIN_HOME_ID);
    case 'control_contest':
      // Where the conflicting-control recommendation's `Open device` lands.
      return deviceListed(entry.deviceId) ? () => dispatchOpenDeviceDetail(entry.deviceId, 'control-contest') : null;
    case 'smart_task_missed':
      return deviceListed(entry.deviceId)
        ? () => followDeadlineHref(buildDeadlineHistoryHref(entry.deviceId, entry.historyId))
        : null;
    default:
      return null;
  }
};

const shownEntries = (nowMs: number): AlertsTimelineEntry[] => retainAlerts(entries, nowMs);

function paint(): void {
  const nowMs = Date.now();
  const timeZone = getHomeyTimezone();
  const shown = shownEntries(nowMs);
  const hubLine = document.getElementById('alerts-nav-description');
  if (hubLine) hubLine.textContent = alertsHubLine(shown[0]?.atMs ?? null, nowMs, timeZone);
  const surface = document.getElementById('alerts-root');
  if (!surface || !navigation) return;
  const nav = navigation;
  const rows: AlertsViewRow[] = shown.map((entry) => ({
    id: entry.id,
    copy: alertRowCopy(entry),
    time: formatAlertTime(entry.atMs, nowMs, timeZone),
    onOpen: rowTarget(entry, nav),
  }));
  renderAlertsView(surface, {
    rows,
    mainOnlyReadings: areMeterAreasInUse(),
    onBack: nav.back,
    onOpenNotificationSettings: openNotificationSettings,
  });
}

/** Reads the list the runtime keeps (`alerts_timeline`) and paints the page and its hub row. */
export const refreshAlerts = async (): Promise<void> => {
  const sequence = ++readSequence;
  try {
    const parsed = parseAlertsTimeline(await getSetting(ALERTS_TIMELINE));
    if (sequence !== readSequence) return;
    entries = parsed?.entries ?? [];
  } catch (error) {
    if (sequence === readSequence) await logSettingsError('Failed to read alerts', error, 'alerts');
    return;
  }
  paint();
  const detail: AlertsReadDetail = { newestAtMs: shownEntries(Date.now())[0]?.atMs ?? null };
  document.dispatchEvent(new CustomEvent<AlertsReadDetail>(ALERTS_READ_EVENT, { detail }));
};

/** The runtime wrote the list: read it again. */
export const reloadAlertsIfChanged = (key: string): void => {
  if (key === ALERTS_TIMELINE) void refreshAlerts();
};

export const initAlerts = (nav: AlertsNavigation): void => {
  navigation = nav;
  // Whether a row leads anywhere follows the device list and the meter areas.
  document.addEventListener('devices-updated', paint);
  subscribeToHomeScope(paint);
  // A row's time reads against today, so the hub row is worded again when shown.
  document.addEventListener('pels:tab-shown', (event) => {
    if ((event as CustomEvent<{ tabId?: unknown }>).detail?.tabId === 'settings') paint();
  });
  void refreshAlerts();
};
