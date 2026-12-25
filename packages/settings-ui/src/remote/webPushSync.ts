// The web app's push notifications, on the browser side.
//
// A browser holds one push subscription per installed web app, tied to one
// sender key, and the web app talks to several Homeys. So this browser makes
// the sender key pair itself and hands it, with the subscription, to each
// Homey it knows, through the `web_push_subscriptions` setting
// (`shared-domain/src/settings/webPushSubscriptions.ts`). Each PELS then sends
// its own notifications (`lib/webPush/`); no server sits in between.

import { WEB_PUSH_SUBSCRIPTIONS } from '../../../shared-domain/src/settings/settingsKeys.ts';
import {
  isWebPushEntry,
  isWebPushInstallId,
  readWebPushSubscriptions,
  withWebPushSubscription,
  withoutWebPushSubscriptions,
  type WebPushSubscriptionEntry,
} from '../../../shared-domain/src/settings/webPushSubscriptions.ts';
import { RemoteHomeyError, settingPath, type RemoteRequest } from './remoteHomeyClient.ts';

// This browser's side of it, beside the Homey list (`pels.webapp.homeys.v1`)
// rather than in it: that record is copied into phone codes, and these keys
// belong to this browser alone.
const STORAGE_KEY = 'pels.webapp.push.v1';

/** What this browser handed its Homeys, and which Homeys hold it. */
export type LocalWebPush = {
  installId: string;
  entry: WebPushSubscriptionEntry;
  /** The Homeys whose PELS holds `entry` as it is now. */
  syncedHomeyIds: string[];
};

const isLocalWebPush = (value: unknown): value is LocalWebPush => {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<Record<keyof LocalWebPush, unknown>>;
  if (typeof record.installId !== 'string' || !Array.isArray(record.syncedHomeyIds)) return false;
  if (!record.syncedHomeyIds.every((id) => typeof id === 'string')) return false;
  // The same test a Homey applies, so this browser never keeps what no Homey would send to.
  return isWebPushInstallId(record.installId) && isWebPushEntry(record.entry);
};

/**
 * The whole record: this browser's subscription, when it has one, and whether
 * the launcher has shown the Notifications card's offer here. The offer is
 * shown while there is no subscription, so it is kept beside it, not in it.
 */
export type WebPushRecord = {
  subscription: LocalWebPush | null;
  offerShown: boolean;
};

export const loadWebPushRecord = (storage: Storage | null): WebPushRecord => {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    const offerShown = typeof parsed === 'object' && parsed !== null
      && (parsed as { offerShown?: unknown }).offerShown === true;
    if (!isLocalWebPush(parsed)) return { subscription: null, offerShown };
    const { installId, entry, syncedHomeyIds } = parsed;
    return { subscription: { installId, entry, syncedHomeyIds }, offerShown };
  } catch {
    return { subscription: null, offerShown: false };
  }
};

const saveWebPushRecord = (storage: Storage | null, record: WebPushRecord): boolean => {
  try {
    if (!storage) return false;
    if (!record.subscription && !record.offerShown) storage.removeItem(STORAGE_KEY);
    else storage.setItem(STORAGE_KEY, JSON.stringify({ ...record.subscription, offerShown: record.offerShown }));
    return true;
  } catch {
    return false;
  }
};

export const loadLocalWebPush = (storage: Storage | null): LocalWebPush | null => (
  loadWebPushRecord(storage).subscription
);

/** Replaces the subscription, or forgets it with null; the offer stays recorded as it is. */
export const saveLocalWebPush = (storage: Storage | null, value: LocalWebPush | null): boolean => (
  saveWebPushRecord(storage, { ...loadWebPushRecord(storage), subscription: value })
);

/** Records that the launcher has shown the Notifications card's offer in this browser. */
export const markOfferShown = (storage: Storage | null): void => {
  const current = loadWebPushRecord(storage);
  if (!current.offerShown) saveWebPushRecord(storage, { ...current, offerShown: true });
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
 * The entry for a subscription the browser made with these keys; null when the
 * browser left out its keys or its push service is not one PELS sends to.
 */
export const entryFromSubscription = (
  subscription: PushSubscription,
  keys: { vapidPublicKey: string; vapidPrivateKey: string },
): WebPushSubscriptionEntry | null => {
  const p256dh = subscription.getKey('p256dh');
  const auth = subscription.getKey('auth');
  if (!p256dh || !auth) return null;
  const entry = { endpoint: subscription.endpoint, p256dh: toBase64Url(p256dh), auth: toBase64Url(auth), ...keys };
  return isWebPushEntry(entry) ? entry : null;
};

// An unwritten setting reads as null, or as 404 on some Homeys.
const readHomeySubscriptions = async (request: RemoteRequest) => {
  try {
    return readWebPushSubscriptions(await request('GET', settingPath(WEB_PUSH_SUBSCRIPTIONS)));
  } catch (error) {
    if (error instanceof RemoteHomeyError && error.status === 404) return {};
    throw error;
  }
};

const sameEntry = (left: WebPushSubscriptionEntry | undefined, right: WebPushSubscriptionEntry): boolean => (
  left !== undefined && (Object.keys(right) as (keyof WebPushSubscriptionEntry)[])
    .every((field) => left[field] === right[field])
);

/**
 * Puts this installation's entry on one Homey, leaving every other
 * installation's entry as it is. Throws when the Homey could not be read or
 * written; the caller tries again on a later visit.
 */
export const putOnHomey = async (request: RemoteRequest, local: LocalWebPush): Promise<void> => {
  const current = await readHomeySubscriptions(request);
  if (sameEntry(current[local.installId], local.entry)) return;
  const next = withWebPushSubscription(current, local.installId, local.entry);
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
 * Screen, and in a tab exposes no push support at all, so there the launcher
 * says how to add it instead.
 */
export const decideWebPushOffer = (facts: BrowserFacts): WebPushOffer => {
  if (facts.hasServiceWorker && facts.hasPushManager && facts.hasNotification) return 'notifications';
  if (!facts.standalone && isAppleTouchDevice(facts.userAgent, facts.maxTouchPoints)) return 'add-to-home-screen';
  return 'none';
};

/**
 * Whether the Notifications card offers this browser something to act on: the
 * Home Screen hint, or the switch, off, while a Homey answered that its PELS
 * sends. A card that only asks for a PELS update, or notifications already on,
 * offers nothing.
 */
export const offersWebPush = (offer: WebPushOffer, record: WebPushRecord, homeySends: boolean): boolean => (
  offer === 'add-to-home-screen' || (offer === 'notifications' && record.subscription === null && homeySends)
);

/**
 * Whether the launcher, about to open a Homey, stays on its list instead, so
 * the Notifications card is seen: once per browser, while the card offers
 * something for the Homey it was about to open.
 */
export const stopsForWebPushOffer = (offer: WebPushOffer, record: WebPushRecord, homeySends: boolean): boolean => (
  !record.offerShown && offersWebPush(offer, record, homeySends)
);

export const readBrowserFacts = (): BrowserFacts => ({
  hasServiceWorker: 'serviceWorker' in navigator,
  hasPushManager: 'PushManager' in window,
  hasNotification: 'Notification' in window,
  userAgent: navigator.userAgent,
  maxTouchPoints: navigator.maxTouchPoints ?? 0,
  standalone: (navigator as Navigator & { standalone?: boolean }).standalone === true
    || window.matchMedia?.('(display-mode: standalone)').matches === true,
});
