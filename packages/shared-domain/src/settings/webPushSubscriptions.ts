/**
 * The `web_push_subscriptions` setting: where PELS sends its push
 * notifications, one entry per installed web app.
 *
 * A browser holds one push subscription per installed web app, tied to one
 * sender key, while the web app talks to several Homeys. So the browser makes
 * the sender key pair itself and hands it, with the subscription, to every
 * Homey it knows: each entry is everything one Homey needs to send to that
 * installation. The web app's launcher writes its own entry
 * (`packages/settings-ui/src/remote/webPushSync.ts`); the runtime reads every
 * entry and removes one the push service says is gone (`lib/webPush/`).
 *
 * The record is keyed by an id each installation picks at random, so two
 * installations never touch each other's entry.
 *
 * Browser-safe: no Homey SDK types, no runtime imports.
 */

/** One installation's subscription and the key pair it signs with. All keys base64url, unpadded. */
export type WebPushSubscriptionEntry = {
  /** The push service URL the browser handed out (`PushSubscription.endpoint`). */
  endpoint: string;
  /** The browser's P-256 public key, 65 bytes uncompressed. */
  p256dh: string;
  /** The browser's 16-byte authentication secret. */
  auth: string;
  /** The sender's P-256 public key, 65 bytes uncompressed: the subscription's `applicationServerKey`. */
  vapidPublicKey: string;
  /** The sender's P-256 private key, 32 bytes. */
  vapidPrivateKey: string;
};

export type WebPushSubscriptions = Readonly<Record<string, WebPushSubscriptionEntry>>;

/**
 * Every settings write ships the whole settings object to Homey, so the record
 * stays small: an entry is under 1 kB, and an owner has few installed web apps.
 */
export const MAX_WEB_PUSH_SUBSCRIPTIONS = 8;

const INSTALL_ID = /^[A-Za-z0-9_-]{16,64}$/;
// Base64url, unpadded: 65 bytes are 87 characters, an uncompressed point starts
// with 0x04 ('B'), 32 bytes are 43 characters and 16 bytes are 22.
const UNCOMPRESSED_POINT = /^B[A-Za-z0-9_-]{86}$/;
const PRIVATE_SCALAR = /^[A-Za-z0-9_-]{43}$/;
const AUTH_SECRET = /^[A-Za-z0-9_-]{22}$/;
const MAX_ENDPOINT_LENGTH = 1024;

// The push services browsers subscribe through. Only these are sent to, so the
// setting cannot point a Homey at any other host.
const PUSH_SERVICE_HOSTS = ['fcm.googleapis.com'];
const PUSH_SERVICE_DOMAINS = ['.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'];

export const isWebPushInstallId = (value: string): boolean => INSTALL_ID.test(value);

/** An `https:` URL on a known push service, with no port or credentials. */
export const isKnownPushServiceEndpoint = (endpoint: string): boolean => {
  if (endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase();
  return PUSH_SERVICE_HOSTS.includes(host)
    || PUSH_SERVICE_DOMAINS.some((domain) => host.endsWith(domain) && host.length > domain.length);
};

/** An entry a Homey sends to: every field in its stored shape and the endpoint on a known push service. */
export const isWebPushEntry = (value: unknown): value is WebPushSubscriptionEntry => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entry = value as Partial<Record<keyof WebPushSubscriptionEntry, unknown>>;
  return typeof entry.endpoint === 'string' && isKnownPushServiceEndpoint(entry.endpoint)
    && typeof entry.p256dh === 'string' && UNCOMPRESSED_POINT.test(entry.p256dh)
    && typeof entry.auth === 'string' && AUTH_SECRET.test(entry.auth)
    && typeof entry.vapidPublicKey === 'string' && UNCOMPRESSED_POINT.test(entry.vapidPublicKey)
    && typeof entry.vapidPrivateKey === 'string' && PRIVATE_SCALAR.test(entry.vapidPrivateKey);
};

const entryOf = (entry: WebPushSubscriptionEntry): WebPushSubscriptionEntry => ({
  endpoint: entry.endpoint,
  p256dh: entry.p256dh,
  auth: entry.auth,
  vapidPublicKey: entry.vapidPublicKey,
  vapidPrivateKey: entry.vapidPrivateKey,
});

/**
 * Read policy: each entry on its own. A malformed entry, one with an unusable
 * id, or one pointing anywhere but a known push service is dropped, and the
 * rest stand; past the bound, the oldest entries are the ones kept. Anything
 * but a record is no subscriptions.
 */
export const readWebPushSubscriptions = (raw: unknown): WebPushSubscriptions => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter((pair): pair is [string, WebPushSubscriptionEntry] => (
      isWebPushInstallId(pair[0]) && isWebPushEntry(pair[1])
    ))
    .slice(0, MAX_WEB_PUSH_SUBSCRIPTIONS)
    .map(([installId, entry]) => [installId, entryOf(entry)] as const);
  return Object.fromEntries(entries);
};

/**
 * Write policy: this installation's entry, replacing its previous one. A new
 * installation past the bound displaces the oldest entry. Refuses an entry the
 * reader would drop, so a write never stores what no Homey would send to.
 */
export const withWebPushSubscription = (
  current: WebPushSubscriptions,
  installId: string,
  entry: WebPushSubscriptionEntry,
): WebPushSubscriptions | null => {
  if (!isWebPushInstallId(installId) || !isWebPushEntry(entry)) return null;
  const others = Object.entries(current).filter(([id]) => id !== installId);
  const kept = others.slice(Math.max(0, others.length - (MAX_WEB_PUSH_SUBSCRIPTIONS - 1)));
  return Object.fromEntries([...kept, [installId, entryOf(entry)]]);
};

/** The record without the named installations' entries. */
export const withoutWebPushSubscriptions = (
  current: WebPushSubscriptions,
  installIds: ReadonlySet<string>,
): WebPushSubscriptions => Object.fromEntries(Object.entries(current).filter(([id]) => !installIds.has(id)));
