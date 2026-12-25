// The web app's service worker, at `/app/sw.js` with scope `/app/`: it only
// shows the notifications a Homey's PELS sends (`lib/webPush/`) and opens the
// web app when one is tapped. It has no fetch handler and caches nothing, so
// every page still loads from the network as before.

import { HOMEY_ID_PATTERN } from './homeyAddress.ts';

// The worker's global scope, as far as this file uses it. The settings UI
// compiles against the DOM library, which does not describe a worker.
type WindowClient = { url: string; focus: () => Promise<unknown> };
type ExtendableEvent = Event & { waitUntil: (promise: Promise<unknown>) => void };
type PushEvent = ExtendableEvent & { data: { json: () => unknown } | null };
type NotificationEvent = ExtendableEvent & { notification: Notification };
type WorkerScope = {
  registration: { showNotification: (title: string, options: NotificationOptions) => Promise<void> };
  clients: {
    matchAll: (options: { type: 'window'; includeUncontrolled: boolean }) => Promise<WindowClient[]>;
    openWindow: (url: string) => Promise<unknown>;
  };
  location: Location;
  addEventListener: (type: string, listener: (event: never) => void) => void;
};

const worker = self as unknown as WorkerScope;

const ICON = new URL('webapp-icons/icon-192.png', worker.location.href).href;
const LAUNCHER = new URL('./', worker.location.href).href;

type Shown = { title: string; body: string; tag: string; homeyId: string | null };

// A message from PELS is always shown, even one this worker cannot read:
// a push that shows nothing counts against the web app in the browser.
const readMessage = (event: PushEvent): Shown => {
  let raw: unknown;
  try {
    raw = event.data?.json() ?? null;
  } catch {
    raw = null;
  }
  const message = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const text = (value: unknown, fallback: string) => (typeof value === 'string' && value ? value : fallback);
  const homeyId = typeof message.homeyId === 'string' && HOMEY_ID_PATTERN.test(message.homeyId)
    ? message.homeyId
    : null;
  return {
    title: text(message.title, 'PELS'),
    body: text(message.body, 'Open PELS to see what happened.'),
    tag: text(message.tag, 'pels'),
    homeyId,
  };
};

worker.addEventListener('push', (event: PushEvent) => {
  const message = readMessage(event);
  event.waitUntil(worker.registration.showNotification(message.title, {
    body: message.body,
    icon: ICON,
    badge: ICON,
    tag: message.tag,
    data: { homeyId: message.homeyId },
  }));
});

const openTarget = (homeyId: string | null): string => (
  homeyId ? `${LAUNCHER}?open=${encodeURIComponent(homeyId)}` : LAUNCHER
);

// Opens the web app on the Homey that sent the message. `openWindow` is the
// call browsers allow from a notification click, and it lands on the right
// Homey whatever is open. Bringing an open window forward comes second: it
// can show another Homey, and a browser may come forward without switching to
// it. It is still better than nothing when the browser refuses a new window.
const openOrFocus = async (homeyId: string | null): Promise<void> => {
  try {
    await worker.clients.openWindow(openTarget(homeyId));
  } catch {
    const windows = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true });
    await windows.find((client) => client.url.startsWith(LAUNCHER))?.focus();
  }
};

worker.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  const data = event.notification.data as { homeyId?: unknown } | null;
  const homeyId = typeof data?.homeyId === 'string' && HOMEY_ID_PATTERN.test(data.homeyId) ? data.homeyId : null;
  event.waitUntil(openOrFocus(homeyId));
});
