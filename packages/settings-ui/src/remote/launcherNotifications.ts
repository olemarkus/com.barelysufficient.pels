import '@material/web/switch/switch.js';
import type { StoredHomey } from './remoteConnection.ts';
import type { RemoteRequest } from './remoteHomeyClient.ts';
import {
  decideWebPushOffer,
  entryFromSubscription,
  fromBase64Url,
  generateVapidKeys,
  loadLocalWebPush,
  loadWebPushRecord,
  markOfferShown,
  markSynced,
  newInstallId,
  putOnHomey,
  readBrowserFacts,
  removeFromHomey,
  saveLocalWebPush,
  offersWebPush,
  stopsForWebPushOffer,
  type LocalWebPush,
} from './webPushSync.ts';

// The launcher's Notifications card: the switch that subscribes this browser
// to PELS's notifications and hands the subscription to every listed Homey
// whose PELS sends them. Where Safari offers push only to a web app on the
// Home Screen, the card says how to add it there instead.

// A launcher that is about to open a Homey waits this long for the hand-over.
// What has not landed by then is handed over on a later visit.
const SYNC_WAIT_MS = 5_000;

type MdSwitch = HTMLElement & { selected: boolean; disabled: boolean };

const BLOCKED = 'Notifications are blocked for this site. Allow them in the browser\'s site settings, then turn '
  + 'this on again.';
const FAILED = 'This browser could not turn on notifications. Try again.';
const UNSUPPORTED = 'PELS cannot send notifications through this browser.';

const PROBLEMS = { blocked: BLOCKED, unsupported: UNSUPPORTED, failed: FAILED } as const;

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/**
 * The card's id. The open app's bell links to the launcher with it as the
 * fragment, and published builds of every later PELS version keep that link,
 * so it stays as it is.
 */
export const NOTIFICATIONS_PANEL_ID = 'webapp-notifications-panel';

const within = <T>(promise: Promise<T>, ms: number): Promise<T> => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out')), ms);
  promise.then(
    (value) => { clearTimeout(timer); resolve(value); },
    (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))); },
  );
});

const nameList = (names: readonly string[]): string => (
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
);

// The browser can drop a subscription (permission revoked, site data cleared)
// or renew it under the same key; the record follows what the browser holds
// now. A renewed subscription has to be handed over again.
const followBrowserSubscription = async (storage: Storage | null): Promise<'unchanged' | 'renewed'> => {
  const local = loadLocalWebPush(storage);
  if (!local) return 'unchanged';
  const registration = await navigator.serviceWorker.getRegistration('./');
  const subscription = await registration?.pushManager.getSubscription() ?? null;
  if (!subscription || Notification.permission !== 'granted') {
    saveLocalWebPush(storage, null);
    return 'unchanged';
  }
  if (subscription.endpoint === local.entry.endpoint) return 'unchanged';
  const entry = entryFromSubscription(subscription, local.entry);
  saveLocalWebPush(storage, entry ? { installId: local.installId, entry, syncedHomeyIds: [] } : null);
  return entry ? 'renewed' : 'unchanged';
};

const subscribeThisBrowser = async (
  storage: Storage | null,
  permission: Promise<NotificationPermission>,
): Promise<'subscribed' | 'dismissed' | 'blocked' | 'unsupported' | 'failed'> => {
  const answer = await permission;
  if (answer === 'denied') return 'blocked';
  if (answer !== 'granted') return 'dismissed';
  const registration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
  await navigator.serviceWorker.ready;
  const keys = await generateVapidKeys(crypto.subtle);
  // A subscription is tied to one sender key; an earlier one goes first.
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: fromBase64Url(keys.vapidPublicKey),
  });
  const entry = entryFromSubscription(subscription, keys);
  if (!entry) {
    await subscription.unsubscribe();
    return 'unsupported';
  }
  const local: LocalWebPush = { installId: newInstallId(crypto), entry, syncedHomeyIds: [] };
  if (saveLocalWebPush(storage, local)) return 'subscribed';
  await subscription.unsubscribe();
  return 'failed';
};

const unsubscribeThisBrowser = async (storage: Storage | null): Promise<void> => {
  const registration = await navigator.serviceWorker.getRegistration('./');
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
  saveLocalWebPush(storage, null);
};

export type LauncherNotifications = {
  /** Shows the card for the listed Homeys, once the launcher knows them. */
  render: (homeys: readonly StoredHomey[]) => void;
  /** A Homey has answered its version read; hands this browser's subscription to it when its PELS sends. */
  onChecked: (homey: StoredHomey, webPush: boolean, request: RemoteRequest) => Promise<void>;
  /** A Homey is about to be removed from this browser: it stops sending here first. */
  onRemoving: (homey: StoredHomey, request: RemoteRequest) => Promise<void>;
  /** Whether the launcher stays on its list, this once, instead of opening this checked Homey. */
  stopsBeforeOpening: (homey: StoredHomey) => boolean;
};

/**
 * Scrolls the card into view and moves focus to it, when it is shown. The
 * browser's own move to the fragment finds the card hidden until the launcher
 * knows its Homeys, and focuses the page instead. The card itself takes focus,
 * so that move, when it comes later, lands on it too.
 */
export const revealNotificationsCard = (): void => {
  const panel = byId<HTMLElement>(NOTIFICATIONS_PANEL_ID);
  if (panel.hidden) return;
  panel.scrollIntoView({ block: 'start' });
  panel.focus({ preventScroll: true });
};

export const createLauncherNotifications = (
  storage: Storage | null,
  requestFor: (homey: StoredHomey) => Promise<RemoteRequest>,
): LauncherNotifications => {
  const panel = byId<HTMLElement>(NOTIFICATIONS_PANEL_ID);
  const row = byId<HTMLElement>('webapp-notifications-row');
  const toggle = byId<MdSwitch>('webapp-notifications-switch');
  const status = byId<HTMLElement>('webapp-notifications-status');
  const homeScreenHint = byId<HTMLElement>('webapp-notifications-home-screen');
  const offer = decideWebPushOffer(readBrowserFacts());

  let homeys: readonly StoredHomey[] = [];
  // What each Homey said at its last check: whether its PELS sends notifications.
  const sends = new Map<string, boolean>();
  const requests = new Map<string, RemoteRequest>();
  let problem: string | null = null;
  let busy = false;
  // Whether the launcher is showing its list rather than opening a Homey
  // straight away. Only then is each Homey asked whether it still holds this
  // browser's entry: a reinstalled PELS, or one whose record dropped the
  // entry, would otherwise stop sending for good.
  let listShown = false;

  const showStatus = () => {
    const local = loadLocalWebPush(storage);
    const outdated = homeys.filter((homey) => sends.get(homey.homeyId) === false).map((homey) => homey.name);
    // Nothing to turn on while every listed Homey says its PELS does not send.
    const allOutdated = homeys.length > 0 && outdated.length === homeys.length;
    // Mid-change the switch shows where the owner moved it.
    if (!busy) toggle.selected = local !== null;
    toggle.disabled = busy || (local === null && allOutdated);
    const update = outdated.length > 0 && (local !== null || allOutdated)
      ? `Update PELS on ${nameList(outdated)} to get ${outdated.length === 1 ? 'its' : 'their'} alerts here.`
      : null;
    const line = problem ?? update;
    status.textContent = line ?? '';
    status.hidden = line === null;
  };

  // Once the card is in front of the owner with something to act on, a later
  // start opens the Homey straight away again.
  const recordOfferShown = () => {
    if (panel.hidden) return;
    const homeySends = homeys.some((homey) => sends.get(homey.homeyId) === true);
    if (offersWebPush(offer, loadWebPushRecord(storage), homeySends)) markOfferShown(storage);
  };

  const handOver = async (homey: StoredHomey, request: RemoteRequest): Promise<void> => {
    const local = loadLocalWebPush(storage);
    if (!local || (!listShown && local.syncedHomeyIds.includes(homey.homeyId))) return;
    try {
      await within(putOnHomey(request, local), SYNC_WAIT_MS);
      markSynced(storage, homey.homeyId, true);
    } catch {
      // Tried again the next time the launcher reaches this Homey.
    }
  };

  const handOverToAll = async (): Promise<void> => {
    await Promise.all(homeys
      .filter((homey) => sends.get(homey.homeyId) === true)
      .map(async (homey) => handOver(homey, requests.get(homey.homeyId) ?? await requestFor(homey))));
  };

  const reconcile = async (): Promise<void> => {
    if (await followBrowserSubscription(storage) === 'renewed') await handOverToAll();
  };

  const subscribe = async (permission: Promise<NotificationPermission>): Promise<void> => {
    const outcome = await subscribeThisBrowser(storage, permission);
    if (outcome === 'subscribed') await handOverToAll();
    else if (outcome !== 'dismissed') problem = PROBLEMS[outcome];
  };

  // Each Homey reached now stops sending; one that is not answers the push
  // service with the subscription gone and removes it on its own.
  const unsubscribe = async (): Promise<void> => {
    const local = loadLocalWebPush(storage);
    if (local) {
      await Promise.all(homeys
        .filter((homey) => local.syncedHomeyIds.includes(homey.homeyId) || sends.get(homey.homeyId) === true)
        .map(async (homey) => {
          const request = requests.get(homey.homeyId) ?? await requestFor(homey);
          await within(removeFromHomey(request, local.installId), SYNC_WAIT_MS).catch(() => undefined);
        }));
    }
    await unsubscribeThisBrowser(storage);
  };

  toggle.addEventListener('change', () => {
    if (busy) return;
    const turningOn = toggle.selected;
    problem = null;
    busy = true;
    // Asked straight from the tap: browsers grant the prompt only to a user gesture.
    const permission = turningOn ? Notification.requestPermission() : null;
    showStatus();
    void (permission ? subscribe(permission) : unsubscribe())
      .catch(() => {
        problem = FAILED;
      })
      .finally(() => {
        busy = false;
        showStatus();
      });
  });

  if (offer === 'notifications') {
    void reconcile().catch(() => undefined).finally(showStatus);
  }

  return {
    render: (listed) => {
      homeys = listed;
      listShown = true;
      // The Home Screen hint is for a phone with nothing listed yet, too.
      panel.hidden = offer === 'none' || (offer === 'notifications' && listed.length === 0);
      row.hidden = offer !== 'notifications';
      homeScreenHint.hidden = offer !== 'add-to-home-screen';
      if (offer === 'notifications') showStatus();
      else status.hidden = true;
      recordOfferShown();
    },
    onChecked: async (homey, webPush, request) => {
      sends.set(homey.homeyId, webPush);
      requests.set(homey.homeyId, request);
      if (webPush) await handOver(homey, request);
      if (offer === 'notifications' && !panel.hidden) showStatus();
      recordOfferShown();
    },
    onRemoving: async (homey, request) => {
      const local = loadLocalWebPush(storage);
      sends.delete(homey.homeyId);
      if (!local || !local.syncedHomeyIds.includes(homey.homeyId)) return;
      await within(removeFromHomey(request, local.installId), SYNC_WAIT_MS).catch(() => undefined);
      markSynced(storage, homey.homeyId, false);
    },
    stopsBeforeOpening: (homey) => (
      stopsForWebPushOffer(offer, loadWebPushRecord(storage), sends.get(homey.homeyId) === true)
    ),
  };
};
