/**
 * The `web_push_subscriptions` setting: where PELS sends its push
 * notifications, one entry per installed web app.
 *
 * A browser holds one push subscription per installed web app, tied to one
 * sender key, while the web app talks to several Homeys. So the browser makes
 * the sender key pair itself and hands it, with the subscription, to every
 * Homey it knows: each entry is everything one Homey needs to send to that
 * installation. The web app writes its own entry on each Homey: from that
 * Homey's Notifications page, which also chooses its alerts, and the
 * launcher takes it off a Homey removed from the list
 * (`packages/settings-ui/src/remote/webPushSync.ts`); the runtime reads every
 * entry and removes one the push service says is gone (`lib/webPush/`).
 *
 * The record is keyed by an id each installation picks at random, so two
 * installations never touch each other's entry.
 *
 * Each entry says which alerts its installation wants (`alerts`). An entry
 * without the field was written before alerts could be chosen, when the peak
 * demand alert was the only one, and wants that alert only.
 *
 * Browser-safe: no Homey SDK types, no runtime imports.
 */

/**
 * An alert an installation can ask a Homey for: the peak demand target alert,
 * and the alert that power readings stopped (and returned). Every alert type,
 * in the order the web app lists them.
 */
export const WEB_PUSH_ALERT_TYPES = ['capacity_shortfall', 'meter_silence'] as const;

export type WebPushAlertType = typeof WEB_PUSH_ALERT_TYPES[number];

/** What an entry written before alerts could be chosen wants: the peak demand alert. */
const ALERTS_BEFORE_CHOICE: readonly WebPushAlertType[] = ['capacity_shortfall'];

// The known alert types a list names, in their listed order and once each; an
// unknown name is skipped, so a newer web app's choice still reads here. Null
// when the value is not a list of names.
const readWebPushAlertTypes = (raw: unknown): readonly WebPushAlertType[] | null => {
  if (!Array.isArray(raw) || !raw.every((name) => typeof name === 'string')) return null;
  return WEB_PUSH_ALERT_TYPES.filter((type) => raw.includes(type));
};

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
  /** The alerts this installation wants, known types only, in `WEB_PUSH_ALERT_TYPES` order. */
  alerts: readonly WebPushAlertType[];
};

type StoredKeys = Exclude<keyof WebPushSubscriptionEntry, 'alerts'>;

/** The subscription and key pair alone, as a browser keeps them for every Homey it hands them to. */
export type WebPushSubscriptionKeys = Pick<WebPushSubscriptionEntry, StoredKeys>;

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

const hasStoredKeys = (
  entry: Partial<Record<StoredKeys, unknown>>,
): entry is WebPushSubscriptionKeys => (
  typeof entry.endpoint === 'string' && isKnownPushServiceEndpoint(entry.endpoint)
  && typeof entry.p256dh === 'string' && UNCOMPRESSED_POINT.test(entry.p256dh)
  && typeof entry.auth === 'string' && AUTH_SECRET.test(entry.auth)
  && typeof entry.vapidPublicKey === 'string' && UNCOMPRESSED_POINT.test(entry.vapidPublicKey)
  && typeof entry.vapidPrivateKey === 'string' && PRIVATE_SCALAR.test(entry.vapidPrivateKey)
);

/**
 * An entry a Homey sends to, resolved: every field in its stored shape, the
 * endpoint on a known push service, and `alerts` either absent (the peak
 * demand alert only) or a list of names. Null for anything else.
 */
export const readWebPushEntry = (value: unknown): WebPushSubscriptionEntry | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entry = value as Partial<Record<keyof WebPushSubscriptionEntry, unknown>>;
  const alerts = entry.alerts === undefined ? ALERTS_BEFORE_CHOICE : readWebPushAlertTypes(entry.alerts);
  if (alerts === null || !hasStoredKeys(entry)) return null;
  return {
    endpoint: entry.endpoint,
    p256dh: entry.p256dh,
    auth: entry.auth,
    vapidPublicKey: entry.vapidPublicKey,
    vapidPrivateKey: entry.vapidPrivateKey,
    alerts,
  };
};

/** The subscription and key pair of an entry in its stored shape, or null; `alerts` is not read. */
export const readWebPushKeys = (value: unknown): WebPushSubscriptionKeys | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const entry = value as Partial<Record<StoredKeys, unknown>>;
  if (!hasStoredKeys(entry)) return null;
  const { endpoint, p256dh, auth, vapidPublicKey, vapidPrivateKey } = entry;
  return { endpoint, p256dh, auth, vapidPublicKey, vapidPrivateKey };
};

/** Whether two entries are the same subscription, keys and chosen alerts alike. */
export const isSameWebPushEntry = (left: WebPushSubscriptionEntry, right: WebPushSubscriptionEntry): boolean => (
  left.endpoint === right.endpoint && left.p256dh === right.p256dh && left.auth === right.auth
  && left.vapidPublicKey === right.vapidPublicKey && left.vapidPrivateKey === right.vapidPrivateKey
  && left.alerts.length === right.alerts.length && left.alerts.every((type) => right.alerts.includes(type))
);

/** Whether this installation wants the alert. */
export const wantsWebPushAlert = (entry: WebPushSubscriptionEntry, alert: WebPushAlertType): boolean => (
  entry.alerts.includes(alert)
);

/**
 * Read policy: each entry on its own. A malformed entry, one with an unusable
 * id, or one pointing anywhere but a known push service is dropped, and the
 * rest stand. An unknown alert name is skipped, not a reason to drop its
 * entry; past the bound, the oldest entries are the ones kept. Anything
 * but a record is no subscriptions.
 */
export const readWebPushSubscriptions = (raw: unknown): WebPushSubscriptions => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(([installId]) => isWebPushInstallId(installId))
    .map(([installId, value]) => [installId, readWebPushEntry(value)] as const)
    .filter((pair): pair is readonly [string, WebPushSubscriptionEntry] => pair[1] !== null)
    .slice(0, MAX_WEB_PUSH_SUBSCRIPTIONS);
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
  const resolved = readWebPushEntry(entry);
  if (!isWebPushInstallId(installId) || resolved === null) return null;
  const others = Object.entries(current).filter(([id]) => id !== installId);
  const kept = others.slice(Math.max(0, others.length - (MAX_WEB_PUSH_SUBSCRIPTIONS - 1)));
  return Object.fromEntries([...kept, [installId, resolved]]);
};

/** The record without the named installations' entries. */
export const withoutWebPushSubscriptions = (
  current: WebPushSubscriptions,
  installIds: ReadonlySet<string>,
): WebPushSubscriptions => Object.fromEntries(Object.entries(current).filter(([id]) => !installIds.has(id)));
