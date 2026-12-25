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

// An open web app window is brought forward as it is; otherwise the web app
// opens on the Homey that sent the message. Pages are never controlled by this
// worker (it has no fetch handler), so the search includes uncontrolled ones.
const focusOrOpen = async (homeyId: string | null): Promise<void> => {
  const windows = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const open = windows.find((client) => client.url.startsWith(LAUNCHER));
  if (open) {
    await open.focus();
    return;
  }
  await worker.clients.openWindow(openTarget(homeyId));
};

worker.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  const data = event.notification.data as { homeyId?: unknown } | null;
  const homeyId = typeof data?.homeyId === 'string' && HOMEY_ID_PATTERN.test(data.homeyId) ? data.homeyId : null;
  event.waitUntil(focusOrOpen(homeyId));
});
