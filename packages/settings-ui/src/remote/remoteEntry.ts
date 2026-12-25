import { io } from 'socket.io-client';
import '../ui/materialWeb.ts';
import { boot } from '../ui/boot.ts';
import type { HomeySettingsClient } from '../ui/homey.ts';
import {
  findStoredHomey,
  learnLocalUrl,
  loadStoredHomeys,
  markLastHomey,
  pickBuildHomeyId,
  readBrowserStorage,
  type StoredHomey,
} from './remoteConnection.ts';
import {
  createRemoteEventHub,
  createRemoteHomeyClient,
  createRemoteRequest,
  prefetchRemoteBootstrap,
  type RemoteEventHub,
  type RemoteRequest,
} from './remoteHomeyClient.ts';
import { connectRemoteRealtime } from './remoteRealtime.ts';
import { createSettingsResync } from './remoteSettingsResync.ts';
import { readHomeyVersion } from './launchDecision.ts';
import { createBuildCheck } from './remoteBuildCheck.ts';
import { installWebAppNotifications } from './webAppNotifications.ts';
import { createAlertsBell } from './webAppAlertsBell.ts';
import {
  adoptCloudHost,
  chooseAddress,
  createRemoteTarget,
  takeHandedAddress,
  type RemoteTarget,
} from './remoteTarget.ts';

// One published build of the web app: the settings UI of exactly one PELS
// version, with the WebView's injected `Homey` replaced by a client that talks
// to Homey's Web API with the owner's API key. The launcher one level up owns
// the Homey list and picks this build for Homeys that run this version.

declare const __PELS_WEB_APP_VERSION__: string;

type WindowWithReady = Window & { onHomeyReady?: (homey: HomeySettingsClient) => void };

const LAUNCHER = '../';
const TAB_HOMEY_KEY = 'pels.webapp.tabHomey';

const fetchImpl = (input: string, init: RequestInit) => window.fetch(input, init);

const readTabHomeyId = (): string | null => {
  try {
    return window.sessionStorage.getItem(TAB_HOMEY_KEY);
  } catch {
    return null;
  }
};

const rememberTabHomey = (homeyId: string) => {
  try {
    window.sessionStorage.setItem(TAB_HOMEY_KEY, homeyId);
  } catch {
    // This tab falls back to the Homey opened last.
  }
};

// The Homey this page shows, with its Alerts bell and a way back to the list
// of Homeys, and a line for while Homey's cloud holds calls back.
const renderHomeyBar = (storage: Storage | null, homey: StoredHomey) => {
  const bar = document.createElement('div');
  bar.className = 'webapp-homey-bar';
  const name = document.createElement('span');
  name.className = 'webapp-homey-bar__name';
  name.textContent = homey.name;
  const actions = document.createElement('div');
  actions.className = 'webapp-homey-bar__actions';
  actions.append(createAlertsBell(storage, homey.homeyId));
  const switcher = document.createElement('md-text-button');
  switcher.setAttribute('href', `${LAUNCHER}?choose`);
  switcher.textContent = 'Your Homeys';
  actions.append(switcher);
  bar.append(name, actions);
  const busy = document.createElement('p');
  busy.className = 'webapp-homey-bar__busy';
  busy.textContent = 'Homey\'s cloud connection is busy. Trying again…';
  busy.hidden = true;
  document.body.prepend(bar, busy);
  return busy;
};

// The settings hub's "Open in a browser" leads here; inside the web app it
// has nothing to offer. The web app has a Notifications page of its own.
const fitSettingsToWebApp = (storage: Storage | null, homey: StoredHomey, request: RemoteRequest) => {
  document.getElementById('web-app-nav-card')?.remove();
  installWebAppNotifications(storage, homey, request);
};

const start = async () => {
  const storage = readBrowserStorage();
  const fragmentHomeyId = new URLSearchParams(window.location.hash.slice(1)).get('homey');
  const homeyId = pickBuildHomeyId(fragmentHomeyId, readTabHomeyId(), loadStoredHomeys(storage));
  const homey = homeyId ? findStoredHomey(storage, homeyId) : null;
  if (!homey) {
    window.location.replace(`${LAUNCHER}?choose`);
    return;
  }
  const target = createRemoteTarget(homey, takeHandedAddress(homey) ?? await chooseAddress(homey, fetchImpl));
  // The bar goes up before the first call, so a wait on the cloud shows from
  // the start; a build that sends the owner back to the launcher leaves at once.
  const busyLine = renderHomeyBar(storage, homey);
  const request = createRemoteRequest(target, fetchImpl, (busy) => {
    busyLine.hidden = !busy;
  });
  const prefetch = prefetchRemoteBootstrap(request);
  // Only this build's own version opens here. A Homey that did not answer
  // still opens, to the UI's own connection errors and retries; anything else
  // (PELS updated since, removed, stopped, or the key deleted) goes back to the
  // launcher, which keeps this Homey selected.
  const read = await readHomeyVersion(request, homey.homeyId);
  if (read.state === 'key-refused') {
    window.location.replace(`${LAUNCHER}?reauth=${encodeURIComponent(homey.homeyId)}`);
    return;
  }
  const opens = read.state === 'unreachable'
    || (read.state === 'version' && read.version === __PELS_WEB_APP_VERSION__);
  if (!opens) {
    window.location.replace(`${LAUNCHER}?open=${encodeURIComponent(homey.homeyId)}`);
    return;
  }
  if (read.state === 'version') {
    learnLocalUrl(storage, homey.homeyId, read.localUrl);
    // For the next start: this page stays on the address it checked.
    if (read.cloudHost) void adoptCloudHost(storage, homey, read.cloudHost, fetchImpl);
  }
  markLastHomey(storage, homey.homeyId);
  rememberTabHomey(homey.homeyId);
  fitSettingsToWebApp(storage, homey, request);

  const events = createRemoteEventHub();
  (window as WindowWithReady).onHomeyReady?.(
    createRemoteHomeyClient(
      prefetch.request,
      events,
      // A Homey that did not answer opens to the UI's own connection errors;
      // until it answers, the browser's zone is the only one known.
      read.state === 'version' ? read.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone,
    ),
  );
  const bootComplete = boot();
  // Catch up settings after the bootstrap has been consumed and UI listeners
  // are ready, without adding another read to the initial loading path.
  followRealtime(target, events, createSettingsResync(
    request,
    events.dispatch,
    bootComplete.then(() => prefetch.bootstrap),
  ), followPelsVersion(request, homey.homeyId));
  await bootComplete;
};

// How often a shown page asks again which PELS version the Homey runs: one
// small call, well inside the cloud relay's limit.
const BUILD_CHECK_MS = 120_000;

// An open page outlives PELS updates; once the Homey runs another version this
// build goes back to the launcher, which opens the matching one.
const followPelsVersion = (request: RemoteRequest, homeyId: string) => {
  const buildCheck = createBuildCheck(
    () => readHomeyVersion(request, homeyId),
    __PELS_WEB_APP_VERSION__,
    (outcome) => window.location.replace(outcome === 'reauth'
      ? `${LAUNCHER}?reauth=${encodeURIComponent(homeyId)}`
      : `${LAUNCHER}?open=${encodeURIComponent(homeyId)}`),
  );
  const shown = () => document.visibilityState === 'visible';
  document.addEventListener('visibilitychange', () => {
    if (shown()) buildCheck.onVisible();
  });
  window.setInterval(() => {
    if (shown()) buildCheck.onVisible();
  }, BUILD_CHECK_MS);
  return buildCheck;
};

// How often the page catches up on its own while Homey's live events are not
// arriving: a few calls, well inside the cloud relay's limit.
const OFFLINE_CATCH_UP_MS = 30_000;

// Homey's live events, from wherever the page's calls go. Leaving the home
// network moves the calls to the cloud; the socket follows, and the settings
// catch-up after it reconnects covers the gap.
const followRealtime = (
  target: RemoteTarget,
  events: RemoteEventHub,
  resync: ReturnType<typeof createSettingsResync>,
  buildCheck: ReturnType<typeof createBuildCheck>,
) => {
  const connectRealtime = () => connectRemoteRealtime(
    target.connection(),
    (baseUrl) => io(baseUrl, { transports: ['websocket'], autoConnect: false }),
    (event, data) => {
      if ((event === 'settings.set' || event === 'settings.unset') && typeof data === 'string') {
        resync.onSettingsEvent(data);
      }
      events.dispatch(event, data);
    },
    (status) => {
      // Exposed for debugging and tests.
      document.documentElement.dataset.webappRealtime = status;
      resync.onStatus(status);
      buildCheck.onStatus(status);
    },
  );
  let closeRealtime = connectRealtime();
  // The first tick takes the copy later ticks compare with, so the page's
  // initial loading path gains no read.
  window.setInterval(() => resync.onOfflineTick(), OFFLINE_CATCH_UP_MS);
  target.onMove(() => {
    closeRealtime();
    closeRealtime = connectRealtime();
  });
};

void start();
