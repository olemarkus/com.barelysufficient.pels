// The web app's push notifications, on the browser side.
//
// A browser holds one push subscription per installed web app, tied to one
// sender key, and the web app talks to several Homeys. So this browser makes
// the sender key pair itself and hands it, with the subscription, to each
// Homey whose alerts the owner turns on, through the `web_push_subscriptions`
// setting (`shared-domain/src/settings/webPushSubscriptions.ts`). Each Homey's
// entry carries the alerts chosen for that Homey, on its Notifications page
// (`webAppNotifications.ts`). Each PELS then sends its own notifications
// (`lib/webPush/`); no server sits in between.

import { WEB_PUSH_SUBSCRIPTIONS } from '../../../shared-domain/src/settings/settingsKeys.ts';
import {
  isSameWebPushEntry,
  isWebPushInstallId,
  readWebPushKeys,
  readWebPushSubscriptions,
  WEB_PUSH_ALERT_TYPES,
  withWebPushSubscription,
  withoutWebPushSubscriptions,
  type WebPushAlertType,
  type WebPushSubscriptionEntry,
  type WebPushSubscriptionKeys,
} from '../../../shared-domain/src/settings/webPushSubscriptions.ts';
import { RemoteHomeyError, settingPath, type RemoteRequest } from './remoteHomeyClient.ts';

// This browser's side of it, beside the Homey list (`pels.webapp.homeys.v1`)
// rather than in it: that record is copied into phone codes, and these keys
// belong to this browser alone.
const STORAGE_KEY = 'pels.webapp.push.v1';

/** What this browser hands its Homeys, and which Homeys hold it. */
export type LocalWebPush = {
  installId: string;
  /** The subscription and sender key pair; each Homey's entry adds the alerts chosen for it. */
  entry: WebPushSubscriptionKeys;
  /**
   * The Homeys that hold an entry for this browser, as far as it knows. The
   * browser stays subscribed while one does.
   */
  syncedHomeyIds: string[];
};

// A record from an earlier web app may carry other fields (an `offerShown`
// flag, alerts in its entry); they are not read.
const readLocalWebPush = (value: unknown): LocalWebPush | null => {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Partial<Record<keyof LocalWebPush, unknown>>;
  if (typeof record.installId !== 'string' || !Array.isArray(record.syncedHomeyIds)) return null;
  const { installId, syncedHomeyIds } = record;
  if (!syncedHomeyIds.every((id): id is string => typeof id === 'string')) return null;
  // The same read a Homey applies, so this browser never keeps what no Homey would send to.
  const entry = readWebPushKeys(record.entry);
  return isWebPushInstallId(installId) && entry ? { installId, entry, syncedHomeyIds } : null;
};

export const loadLocalWebPush = (storage: Storage | null): LocalWebPush | null => {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    return readLocalWebPush(raw ? JSON.parse(raw) : null);
  } catch {
    return null;
  }
};

/** Replaces the record, or forgets it with null. */
export const saveLocalWebPush = (storage: Storage | null, value: LocalWebPush | null): boolean => {
  try {
    if (!storage) return false;
    if (!value) storage.removeItem(STORAGE_KEY);
    else storage.setItem(STORAGE_KEY, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
};

export const markSynced = (storage: Storage | null, homeyId: string, synced: boolean): void => {
  const current = loadLocalWebPush(storage);
  if (!current) return;
  const others = current.syncedHomeyIds.filter((id) => id !== homeyId);
  saveLocalWebPush(storage, { ...current, syncedHomeyIds: synced ? [...others, homeyId] : others });
};

const toBase64Url = (bytes: ArrayBuffer | Uint8Array): string => {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

/** A new sender key pair, as the setting stores it. */
export const generateVapidKeys = async (
  subtle: SubtleCrypto,
): Promise<{ vapidPublicKey: string; vapidPrivateKey: string }> => {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const publicKey = await subtle.exportKey('raw', pair.publicKey);
  const privateKey = await subtle.exportKey('jwk', pair.privateKey);
  if (typeof privateKey.d !== 'string') throw new Error('The browser did not export the private key');
  return { vapidPublicKey: toBase64Url(publicKey), vapidPrivateKey: privateKey.d };
};

/** A random id for this installation's entry: 16 bytes, base64url. */
export const newInstallId = (random: Crypto): string => toBase64Url(random.getRandomValues(new Uint8Array(16)));

/**
 * The keys for a subscription the browser made with this sender key pair;
 * null when the browser left out its keys or its push service is not one PELS
 * sends to.
 */
export const keysFromSubscription = (
  subscription: PushSubscription,
  sender: Pick<WebPushSubscriptionKeys, 'vapidPublicKey' | 'vapidPrivateKey'>,
): WebPushSubscriptionKeys | null => {
  const p256dh = subscription.getKey('p256dh');
  const auth = subscription.getKey('auth');
  if (!p256dh || !auth) return null;
  return readWebPushKeys({
    endpoint: subscription.endpoint,
    p256dh: toBase64Url(p256dh),
    auth: toBase64Url(auth),
    vapidPublicKey: sender.vapidPublicKey,
    vapidPrivateKey: sender.vapidPrivateKey,
  });
};

/** This browser's alerts with one switched on or off, in their listed order. */
export const withAlertChosen = (
  alerts: readonly WebPushAlertType[],
  alert: WebPushAlertType,
  chosen: boolean,
): WebPushAlertType[] => WEB_PUSH_ALERT_TYPES.filter((type) => (type === alert ? chosen : alerts.includes(type)));

// An unwritten setting reads as null, or as 404 on some Homeys.
const readHomeySubscriptions = async (request: RemoteRequest) => {
  try {
    return readWebPushSubscriptions(await request('GET', settingPath(WEB_PUSH_SUBSCRIPTIONS)));
  } catch (error) {
    if (error instanceof RemoteHomeyError && error.status === 404) return {};
    throw error;
  }
};

/** This installation's entry on one Homey, or null when it holds none. Throws when the Homey could not be read. */
export const readHomeyEntry = async (
  request: RemoteRequest,
  installId: string,
): Promise<WebPushSubscriptionEntry | null> => (await readHomeySubscriptions(request))[installId] ?? null;

/**
 * Puts this installation's entry on one Homey, leaving every other
 * installation's entry as it is. Throws when the Homey could not be read or
 * written.
 */
export const putOnHomey = async (
  request: RemoteRequest,
  installId: string,
  entry: WebPushSubscriptionEntry,
): Promise<void> => {
  const current = await readHomeySubscriptions(request);
  const held = current[installId];
  if (held && isSameWebPushEntry(held, entry)) return;
  const next = withWebPushSubscription(current, installId, entry);
  if (!next) throw new Error('This subscription is not one PELS can send to');
  await request('PUT', settingPath(WEB_PUSH_SUBSCRIPTIONS), { value: next });
};

/** Takes this installation's entry off one Homey. Throws when the Homey could not be read or written. */
export const removeFromHomey = async (request: RemoteRequest, installId: string): Promise<void> => {
  const current = await readHomeySubscriptions(request);
  if (!(installId in current)) return;
  await request('PUT', settingPath(WEB_PUSH_SUBSCRIPTIONS), {
    value: withoutWebPushSubscriptions(current, new Set([installId])),
  });
};

/**
 * Drops the browser's subscription and its record. The service worker stays
 * registered; it shows nothing without a subscription.
 */
export const unsubscribeThisBrowser = async (storage: Storage | null): Promise<void> => {
  const registration = await navigator.serviceWorker.getRegistration();
  await (await registration?.pushManager.getSubscription())?.unsubscribe();
  saveLocalWebPush(storage, null);
};

// A Homey that has not answered by then keeps the entry; its next alert finds
// the subscription gone (or, while another Homey keeps it, still sends).
const REMOVE_WAIT_MS = 5_000;

const within = <T>(promise: Promise<T>, ms: number): Promise<T> => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('timed out')), ms);
  promise.then(
    (value) => { clearTimeout(timer); resolve(value); },
    (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))); },
  );
});

/**
 * A Homey is about to be removed from this browser: it stops sending here
 * first, and when no Homey holds an entry any more, the browser drops its
 * subscription.
 */
export const forgetHomey = async (storage: Storage | null, request: RemoteRequest, homeyId: string): Promise<void> => {
  const local = loadLocalWebPush(storage);
  if (!local || !local.syncedHomeyIds.includes(homeyId)) return;
  await within(removeFromHomey(request, local.installId), REMOVE_WAIT_MS).catch(() => undefined);
  markSynced(storage, homeyId, false);
  if (loadLocalWebPush(storage)?.syncedHomeyIds.length === 0) await unsubscribeThisBrowser(storage);
};

/** What this browser offers: notifications, a hint to add PELS to the Home Screen first, or nothing. */
export type WebPushOffer = 'notifications' | 'add-to-home-screen' | 'none';

type BrowserFacts = {
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
  userAgent: string;
  maxTouchPoints: number;
  /** `navigator.standalone` (Safari) or `display-mode: standalone`. */
  standalone: boolean;
};

// iPadOS reports itself as a Mac; only the touch screen tells them apart.
const isAppleTouchDevice = (userAgent: string, maxTouchPoints: number): boolean => (
  /\b(iPhone|iPad|iPod)\b/.test(userAgent) || (/\bMacintosh\b/.test(userAgent) && maxTouchPoints > 1)
);

/**
 * Safari on iPhone and iPad offers push only to a web app added to the Home
 * Screen, and in a tab exposes no push support at all, so there the
 * Notifications page says how to add it instead.
 */
export const decideWebPushOffer = (facts: BrowserFacts): WebPushOffer => {
  if (facts.hasServiceWorker && facts.hasPushManager && facts.hasNotification) return 'notifications';
  if (!facts.standalone && isAppleTouchDevice(facts.userAgent, facts.maxTouchPoints)) return 'add-to-home-screen';
  return 'none';
};

export const readBrowserFacts = (): BrowserFacts => ({
  hasServiceWorker: 'serviceWorker' in navigator,
  hasPushManager: 'PushManager' in window,
  hasNotification: 'Notification' in window,
  userAgent: navigator.userAgent,
  maxTouchPoints: navigator.maxTouchPoints ?? 0,
  standalone: (navigator as Navigator & { standalone?: boolean }).standalone === true
    || window.matchMedia?.('(display-mode: standalone)').matches === true,
});
