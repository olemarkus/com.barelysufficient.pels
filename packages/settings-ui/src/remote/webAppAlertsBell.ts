import { ALERTS_PAGE, ALERTS_READ_EVENT, type AlertsReadDetail } from '../ui/alerts.ts';
import { showTab } from '../ui/tabNavigation.ts';

// The web app's bell in the Homey bar: it opens this Homey's Alerts page, and
// a dot on it says the newest alert is later than the newest one this browser
// saw when it last opened Alerts for this Homey. Both times are the Homey's
// own row times, so the browser's clock never enters the comparison. No count,
// and nothing about whether a situation is still going on.

const SEEN_KEY = 'pels.webapp.alertsSeen.v1';

const SVG_NS = 'http://www.w3.org/2000/svg';
const BELL_PATH = 'M12 22c1.1 0 2-.9 2-2h-4c0 1.1.89 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67'
  + '-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z';

type SeenByHomey = Record<string, number>;

const readSeenByHomey = (storage: Storage | null): SeenByHomey => {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(SEEN_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]),
    ));
  } catch {
    return {};
  }
};

/** The newest alert time this browser saw on this Homey's Alerts page, or `null` before the first visit. */
const readAlertsSeen = (storage: Storage | null, homeyId: string): number | null => (
  readSeenByHomey(storage)[homeyId] ?? null
);

const writeAlertsSeen = (storage: Storage | null, homeyId: string, atMs: number): void => {
  try {
    storage?.setItem(SEEN_KEY, JSON.stringify({ ...readSeenByHomey(storage), [homeyId]: atMs }));
  } catch {
    // The dot shows again on the next start; nothing else depends on it.
  }
};

// The list is in view while its panel is: a Smart task history page opened
// from a row hides it without a shell tab change.
const alertsListShown = (): boolean => (
  document.querySelector(`[data-panel="${ALERTS_PAGE}"]`)?.classList.contains('hidden') === false
);

/** Whether the bell shows its dot: an alert newer than the newest one seen. */
const hasUnseenAlert = (newestAtMs: number | null, seenAtMs: number | null): boolean => (
  newestAtMs !== null && (seenAtMs === null || newestAtMs > seenAtMs)
);

export const createAlertsBell = (storage: Storage | null, homeyId: string): HTMLElement => {
  const bell = document.createElement('md-icon-button');
  bell.className = 'webapp-homey-bar__alerts';
  bell.setAttribute('aria-label', 'Alerts');
  bell.addEventListener('click', () => showTab(ALERTS_PAGE));
  const icon = document.createElementNS(SVG_NS, 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', BELL_PATH);
  path.setAttribute('fill', 'currentColor');
  icon.append(path);
  const dot = document.createElement('span');
  dot.className = 'webapp-homey-bar__alerts-dot';
  dot.setAttribute('aria-hidden', 'true');
  dot.hidden = true;
  // The dot sits beside the button, not in it: the button's own slot holds
  // only its icon.
  const wrap = document.createElement('span');
  wrap.className = 'webapp-homey-bar__alerts-wrap';
  bell.append(icon);
  wrap.append(bell, dot);

  let newestAtMs: number | null = null;
  const update = () => {
    if (alertsListShown() && newestAtMs !== null) writeAlertsSeen(storage, homeyId, newestAtMs);
    const unseen = hasUnseenAlert(newestAtMs, readAlertsSeen(storage, homeyId));
    dot.hidden = !unseen;
    bell.setAttribute('aria-label', unseen ? 'Alerts, new alert' : 'Alerts');
  };
  document.addEventListener(ALERTS_READ_EVENT, (event) => {
    newestAtMs = (event as CustomEvent<AlertsReadDetail>).detail.newestAtMs;
    update();
  });
  document.addEventListener('pels:tab-shown', update);
  return wrap;
};
