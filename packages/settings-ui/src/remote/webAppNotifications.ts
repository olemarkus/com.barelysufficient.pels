import {
  isSameWebPushEntry,
  type WebPushAlertType,
} from '../../../shared-domain/src/settings/webPushSubscriptions.ts';
import {
  renderWebAppNotifications,
  type WebAppNotificationsViewProps,
} from '../ui/views/WebAppNotificationsView.tsx';
import { offerAlertsNotificationSettings } from '../ui/alerts.ts';
import { showTab } from '../ui/tabNavigation.ts';
import type { StoredHomey } from './remoteConnection.ts';
import type { RemoteRequest } from './remoteHomeyClient.ts';
import {
  decideWebPushOffer,
  fromBase64Url,
  generateVapidKeys,
  keysFromSubscription,
  loadLocalWebPush,
  markSynced,
  newInstallId,
  putOnHomey,
  readBrowserFacts,
  readHomeyEntry,
  removeFromHomey,
  saveLocalWebPush,
  unsubscribeThisBrowser,
  withAlertChosen,
  type LocalWebPush,
} from './webPushSync.ts';

// The web app's Notifications page under Settings, for the Homey this build
// shows: one switch per alert, written to this Homey's entry in
// `web_push_subscriptions`. The browser side is shared: the first switch
// turned on, on any Homey, subscribes this browser; later ones reuse its
// subscription; the last one off on a Homey takes the entry off it, and the
// browser drops its subscription once no Homey holds an entry
// (`LocalWebPush.syncedHomeyIds`). The settings page inside Homey has no
// entry to it: only this build installs the page.

/** The Settings sub-page, as `SETTINGS_SUB_PANELS` names it. */
export const NOTIFICATIONS_PAGE = 'notifications';

// The service worker sits at the web app's root (`/app/sw.js`), one level
// above this build.
const SERVICE_WORKER_URL = '../sw.js';
const SERVICE_WORKER_SCOPE = '../';

const BLOCKED = 'Notifications are blocked for this site. Allow them in the browser\'s site settings, then turn '
  + 'this on again.';
const FAILED = 'This browser could not turn on notifications. Try again.';
const UNSUPPORTED = 'PELS cannot send notifications through this browser.';
const NOT_SAVED = 'The change did not reach this Homey. Try again.';
const NOT_READ = 'PELS could not read the notification choices for this Homey.';

const PROBLEMS = { blocked: BLOCKED, unsupported: UNSUPPORTED, failed: FAILED } as const;

type SubscribeOutcome = 'subscribed' | 'dismissed' | keyof typeof PROBLEMS;

const subscribeThisBrowser = async (
  storage: Storage | null,
  permission: Promise<NotificationPermission>,
): Promise<{ outcome: SubscribeOutcome; local: LocalWebPush | null }> => {
  const answer = await permission;
  if (answer === 'denied') return { outcome: 'blocked', local: null };
  if (answer !== 'granted') return { outcome: 'dismissed', local: null };
  const registration = await navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: SERVICE_WORKER_SCOPE });
  await navigator.serviceWorker.ready;
  const sender = await generateVapidKeys(crypto.subtle);
  // A subscription is tied to one sender key; an earlier one goes first.
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: fromBase64Url(sender.vapidPublicKey),
  });
  const entry = keysFromSubscription(subscription, sender);
  if (!entry) {
    await subscription.unsubscribe();
    return { outcome: 'unsupported', local: null };
  }
  const local: LocalWebPush = { installId: newInstallId(crypto), entry, syncedHomeyIds: [] };
  if (saveLocalWebPush(storage, local)) return { outcome: 'subscribed', local };
  await subscription.unsubscribe();
  return { outcome: 'failed', local: null };
};

// The browser can drop a subscription (permission revoked, site data cleared)
// or renew it under the same key; the record follows what the browser holds
// now.
const followBrowserSubscription = async (storage: Storage | null): Promise<LocalWebPush | null> => {
  const local = loadLocalWebPush(storage);
  if (!local) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription() ?? null;
  if (!subscription || Notification.permission !== 'granted') {
    saveLocalWebPush(storage, null);
    return null;
  }
  if (subscription.endpoint === local.entry.endpoint) return local;
  const entry = keysFromSubscription(subscription, local.entry);
  const renewed = entry ? { ...local, entry } : null;
  saveLocalWebPush(storage, renewed);
  return renewed;
};

export const installWebAppNotifications = (
  storage: Storage | null,
  homey: StoredHomey,
  request: RemoteRequest,
): void => {
  const offer = decideWebPushOffer(readBrowserFacts());
  const mount = document.getElementById('webapp-notifications-mount');
  const navCard = document.getElementById('notifications-nav-card');
  if (offer === 'none' || !mount || !navCard) return;
  navCard.hidden = false;
  offerAlertsNotificationSettings(() => showTab(NOTIFICATIONS_PAGE));
  if (offer === 'add-to-home-screen') {
    renderWebAppNotifications(mount, { kind: 'add-to-home-screen' });
    return;
  }

  let chosen: readonly WebPushAlertType[] | null = null;
  let busy = false;
  let problem: string | null = null;

  const show = () => {
    const props: WebAppNotificationsViewProps = {
      kind: 'switches',
      homeyName: homey.name,
      chosen,
      busy,
      problem,
      onChange: (alert, selected) => change(alert, selected),
      onRetry: () => open(),
    };
    renderWebAppNotifications(mount, props);
  };

  // What this Homey holds for this browser. An entry made with a subscription
  // the browser has since renewed is written again, with its alerts.
  const refresh = async (): Promise<void> => {
    const local = await followBrowserSubscription(storage);
    if (!local) {
      chosen = [];
      return;
    }
    const held = await readHomeyEntry(request, local.installId);
    markSynced(storage, homey.homeyId, held !== null);
    const current = held ? { ...local.entry, alerts: held.alerts } : null;
    if (held && current && !isSameWebPushEntry(held, current)) await putOnHomey(request, local.installId, current);
    chosen = held?.alerts ?? [];
  };

  const write = async (local: LocalWebPush, alerts: readonly WebPushAlertType[]): Promise<void> => {
    try {
      if (alerts.length > 0) {
        await putOnHomey(request, local.installId, { ...local.entry, alerts });
        markSynced(storage, homey.homeyId, true);
      } else {
        await removeFromHomey(request, local.installId);
        markSynced(storage, homey.homeyId, false);
      }
    } catch {
      problem = NOT_SAVED;
      return;
    }
    chosen = alerts;
    if (alerts.length === 0 && loadLocalWebPush(storage)?.syncedHomeyIds.length === 0) {
      // This Homey's entry is already gone, so the change is done whether or
      // not the browser lets go of its subscription.
      await unsubscribeThisBrowser(storage).catch(() => undefined);
    }
  };

  const apply = async (
    alert: WebPushAlertType,
    alerts: readonly WebPushAlertType[],
    permission: Promise<NotificationPermission> | null,
  ): Promise<void> => {
    const local = loadLocalWebPush(storage);
    if (local) {
      await write(local, alerts);
      return;
    }
    if (!permission) return;
    const subscribed = await subscribeThisBrowser(storage, permission);
    if (subscribed.local) await write(subscribed.local, [alert]);
    else if (subscribed.outcome !== 'dismissed' && subscribed.outcome !== 'subscribed') {
      problem = PROBLEMS[subscribed.outcome];
    }
  };

  function change(alert: WebPushAlertType, selected: boolean): void {
    if (busy || chosen === null) return;
    const previous = chosen;
    // Asked straight from the tap: browsers grant the prompt only to a user gesture.
    const permission = selected && !loadLocalWebPush(storage) ? Notification.requestPermission() : null;
    busy = true;
    problem = null;
    chosen = withAlertChosen(previous, alert, selected);
    const next = chosen;
    show();
    chosen = previous;
    void apply(alert, next, permission)
      .catch(() => {
        problem = FAILED;
      })
      .finally(() => {
        busy = false;
        show();
      });
  }

  function open(): void {
    chosen = null;
    problem = null;
    show();
    void refresh()
      .catch(() => {
        chosen = null;
        problem = NOT_READ;
      })
      .finally(show);
  }

  document.addEventListener('pels:tab-shown', (event) => {
    if ((event as CustomEvent<{ tabId?: unknown }>).detail?.tabId === NOTIFICATIONS_PAGE) open();
  });
  show();
};
