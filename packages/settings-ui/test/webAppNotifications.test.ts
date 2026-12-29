import { readWebPushSubscriptions } from '../../shared-domain/src/settings/webPushSubscriptions.ts';
import { RemoteHomeyError, type RemoteRequest } from '../src/remote/remoteHomeyClient.ts';
import type { StoredHomey } from '../src/remote/remoteConnection.ts';

// The web app's Notifications page for one Homey, against a fake Homey that
// holds the `web_push_subscriptions` setting and a browser whose push service
// and permission answer at once.

const HOMEY_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const CABIN_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const SETTING = '/api/manager/apps/app/com.barelysufficient.pels/setting/web_push_subscriptions';
const STORAGE_KEY = 'pels.webapp.push.v1';
const OTHER = 'other-install-0001';
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/synthetic';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

type Switch = HTMLElement & { selected: boolean; disabled: boolean };

const house: StoredHomey = {
  name: 'House', baseUrl: `https://${HOMEY_ID}.connect.athom.com`, homeyId: HOMEY_ID, token: 'u:s:t', localUrl: null,
};

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const point = new Uint8Array(65).fill(7);
point[0] = 4;
const subscriptionKeys = (endpoint = ENDPOINT) => ({
  endpoint,
  p256dh: b64url(point),
  auth: b64url(new Uint8Array(16).fill(9)),
  vapidPublicKey: `B${'A'.repeat(86)}`,
  vapidPrivateKey: 'C'.repeat(43),
});

const homeyHolding = (initial: unknown) => {
  let stored = initial;
  const request = vi.fn<RemoteRequest>(async (method, path, body) => {
    expect(path).toBe(SETTING);
    if (method === 'GET') {
      if (stored === undefined) throw new RemoteHomeyError('Not found', 404);
      return stored;
    }
    stored = (body as { value: unknown }).value;
    return undefined;
  });
  return { request, stored: () => stored, writes: () => request.mock.calls.filter(([method]) => method === 'PUT').length };
};

// A browser whose push service hands out a subscription at `endpoint`.
const pushBrowser = (options: { subscribed: boolean; endpoint?: string }) => {
  const endpoint = options.endpoint ?? ENDPOINT;
  let current: PushSubscription | null = null;
  const unsubscribe = vi.fn(async () => { current = null; return true; });
  const subscription = {
    endpoint,
    getKey: (name: string) => (name === 'p256dh' ? point.buffer : new Uint8Array(16).fill(9).buffer),
    unsubscribe,
  } as unknown as PushSubscription;
  if (options.subscribed) current = subscription;
  const registration = {
    pushManager: {
      getSubscription: async () => current,
      subscribe: vi.fn(async () => { current = subscription; return subscription; }),
    },
  };
  const register = vi.fn(async () => registration);
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', Object.assign(class {}, {
    permission: 'granted',
    requestPermission: vi.fn(async () => 'granted'),
  }));
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { register, ready: Promise.resolve(registration), getRegistration: async () => registration },
  });
  return { unsubscribe, register };
};

const mountPage = async (request: RemoteRequest) => {
  document.body.innerHTML = `
    <md-list-item id="notifications-nav-card" hidden></md-list-item>
    <div id="webapp-notifications-mount"></div>`;
  vi.resetModules();
  const { installWebAppNotifications } = await import('../src/remote/webAppNotifications.ts');
  installWebAppNotifications(window.localStorage, house, request);
  document.dispatchEvent(new CustomEvent('pels:tab-shown', { detail: { tabId: 'notifications' } }));
};

const toggle = (alert: string) => document.getElementById(`webapp-notifications-${alert}`) as Switch;
const flip = (alert: string, selected: boolean) => {
  const element = toggle(alert);
  element.selected = selected;
  element.dispatchEvent(new Event('change', { bubbles: true }));
};
const ready = async () => vi.waitFor(() => expect(toggle('capacity_shortfall').disabled).toBe(false));
const local = () => JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as
  { installId: string; syncedHomeyIds: string[]; entry: { endpoint: string } } | null;
const navCard = () => document.getElementById('notifications-nav-card') as HTMLElement;

describe('the web app Notifications page', () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('subscribes on the first switch, rewrites on the second, and takes the entry off on the last off', async () => {
    const browser = pushBrowser({ subscribed: false });
    const other = { ...subscriptionKeys('https://updates.push.services.mozilla.com/wpush/v2/other'), alerts: ['meter_silence'] };
    const homey = homeyHolding({ [OTHER]: other });
    await mountPage(homey.request);
    await ready();
    expect(navCard().hidden).toBe(false);
    expect(toggle('capacity_shortfall').selected).toBe(false);
    expect(toggle('meter_silence').selected).toBe(false);

    flip('meter_silence', true);
    await vi.waitFor(() => expect(homey.writes()).toBe(1));
    expect(browser.register).toHaveBeenCalledWith('../sw.js', { scope: '../' });
    const { installId } = local() ?? { installId: '' };
    expect(readWebPushSubscriptions(homey.stored())[installId]?.alerts).toEqual(['meter_silence']);
    await vi.waitFor(() => expect(local()?.syncedHomeyIds).toEqual([HOMEY_ID]));

    await ready();
    flip('capacity_shortfall', true);
    await vi.waitFor(() => expect(homey.writes()).toBe(2));
    expect(readWebPushSubscriptions(homey.stored())[installId]?.alerts).toEqual(['capacity_shortfall', 'meter_silence']);
    expect(browser.register).toHaveBeenCalledTimes(1);

    await ready();
    flip('meter_silence', false);
    await vi.waitFor(() => expect(homey.writes()).toBe(3));
    expect(readWebPushSubscriptions(homey.stored())[installId]?.alerts).toEqual(['capacity_shortfall']);

    await ready();
    flip('capacity_shortfall', false);
    await vi.waitFor(() => expect(browser.unsubscribe).toHaveBeenCalled());
    // Another installation's entry on this Homey stays as it was.
    expect(homey.stored()).toEqual({ [OTHER]: other });
    expect(local()).toBeNull();
    expect(toggle('capacity_shortfall').selected).toBe(false);
  });

  it('keeps the browser subscribed while another Homey still holds an entry for it', async () => {
    const browser = pushBrowser({ subscribed: true });
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      installId: 'this-browser-0001', entry: subscriptionKeys(), syncedHomeyIds: [CABIN_ID, HOMEY_ID],
    }));
    const homey = homeyHolding({ 'this-browser-0001': { ...subscriptionKeys(), alerts: ['capacity_shortfall'] } });
    await mountPage(homey.request);
    await ready();
    expect(toggle('capacity_shortfall').selected).toBe(true);

    flip('capacity_shortfall', false);
    await vi.waitFor(() => expect(homey.stored()).toEqual({}));
    await vi.waitFor(() => expect(local()?.syncedHomeyIds).toEqual([CABIN_ID]));
    expect(browser.unsubscribe).not.toHaveBeenCalled();
  });

  it('writes this Homey\'s entry again for a subscription the browser renewed, keeping its alerts', async () => {
    pushBrowser({ subscribed: true, endpoint: `${ENDPOINT}-renewed` });
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      installId: 'this-browser-0001', entry: subscriptionKeys(), syncedHomeyIds: [HOMEY_ID],
    }));
    const homey = homeyHolding({ 'this-browser-0001': { ...subscriptionKeys(), alerts: ['meter_silence'] } });
    await mountPage(homey.request);
    await ready();

    expect(homey.writes()).toBe(1);
    expect(readWebPushSubscriptions(homey.stored())['this-browser-0001']).toMatchObject({
      endpoint: `${ENDPOINT}-renewed`,
      alerts: ['meter_silence'],
    });
    expect(local()?.entry.endpoint).toBe(`${ENDPOINT}-renewed`);
    expect(toggle('meter_silence').selected).toBe(true);
  });

  it('says so when the browser blocks notifications, and leaves the Homey alone', async () => {
    pushBrowser({ subscribed: false });
    vi.mocked(Notification.requestPermission).mockResolvedValue('denied');
    const homey = homeyHolding(undefined);
    await mountPage(homey.request);
    await ready();

    flip('capacity_shortfall', true);
    await vi.waitFor(() => expect(document.getElementById('webapp-notifications-problem')?.textContent)
      .toBe('Notifications are blocked for this site. Allow them in the browser\'s site settings, then turn this on again.'));
    expect(homey.writes()).toBe(0);
    expect(toggle('capacity_shortfall').selected).toBe(false);
  });

  it('shows the switch back where it was when this Homey refused the change', async () => {
    pushBrowser({ subscribed: true });
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      installId: 'this-browser-0001', entry: subscriptionKeys(), syncedHomeyIds: [HOMEY_ID],
    }));
    const homey = homeyHolding({ 'this-browser-0001': { ...subscriptionKeys(), alerts: ['capacity_shortfall'] } });
    await mountPage(homey.request);
    await ready();
    homey.request.mockImplementation(async (method) => {
      if (method === 'PUT') throw new RemoteHomeyError('Bad Gateway', 502);
      return { 'this-browser-0001': { ...subscriptionKeys(), alerts: ['capacity_shortfall'] } };
    });

    flip('meter_silence', true);
    await vi.waitFor(() => expect(document.getElementById('webapp-notifications-problem')?.textContent)
      .toBe('The change did not reach this Homey. Try again.'));
    expect(toggle('meter_silence').selected).toBe(false);
  });

  it('draws no switch until this Homey has answered, and offers another try when it could not be read', async () => {
    pushBrowser({ subscribed: true });
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      installId: 'this-browser-0001', entry: subscriptionKeys(), syncedHomeyIds: [HOMEY_ID],
    }));
    const homey = homeyHolding({ 'this-browser-0001': { ...subscriptionKeys(), alerts: ['meter_silence'] } });
    const answer = homey.request.getMockImplementation();
    homey.request.mockRejectedValue(new RemoteHomeyError('Bad Gateway', 502));
    await mountPage(homey.request);

    await vi.waitFor(() => expect(document.getElementById('webapp-notifications-problem')?.textContent)
      .toBe('PELS could not read the notification choices for this Homey.'));
    expect(document.getElementById('webapp-notifications-capacity_shortfall')).toBeNull();

    if (answer) homey.request.mockImplementation(answer);
    document.getElementById('webapp-notifications-retry')?.dispatchEvent(new Event('click'));
    await ready();
    expect(toggle('meter_silence').selected).toBe(true);
    expect(document.getElementById('webapp-notifications-problem')).toBeNull();
  });

  it('says how to add PELS to the Home Screen in an iPhone tab', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(IPHONE);
    await mountPage(homeyHolding(undefined).request);
    expect(navCard().hidden).toBe(false);
    expect(document.getElementById('webapp-notifications-home-screen')?.textContent).toContain('Add to Home Screen');
    expect(document.querySelector('md-switch')).toBeNull();
  });

  it('stays hidden where the browser cannot show notifications', async () => {
    await mountPage(homeyHolding(undefined).request);
    expect(navCard().hidden).toBe(true);
    expect(document.getElementById('webapp-notifications-mount')?.children).toHaveLength(0);
  });
});
