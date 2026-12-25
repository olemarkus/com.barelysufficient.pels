import {
  readWebPushSubscriptions,
  type WebPushAlertType,
} from '../../shared-domain/src/settings/webPushSubscriptions.ts';
import { RemoteHomeyError, type RemoteRequest } from '../src/remote/remoteHomeyClient.ts';
import {
  decideWebPushOffer,
  generateVapidKeys,
  loadLocalWebPush,
  markSynced,
  putOnHomey,
  readHomeyEntry,
  removeFromHomey,
  saveLocalWebPush,
  withAlertChosen,
  type LocalWebPush,
} from '../src/remote/webPushSync.ts';

const SETTING = '/api/manager/apps/app/com.barelysufficient.pels/setting/web_push_subscriptions';
const POINT = `B${'A'.repeat(86)}`;
const keys = (endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic') => ({
  endpoint, p256dh: POINT, auth: 'D'.repeat(22), vapidPublicKey: POINT, vapidPrivateKey: 'C'.repeat(43),
});
const entry = (
  endpoint?: string,
  alerts: readonly WebPushAlertType[] = ['capacity_shortfall'],
) => ({ ...keys(endpoint), alerts });
const local = (): LocalWebPush => ({ installId: 'this-browser-0001', entry: keys(), syncedHomeyIds: [] });

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) '
  + 'Version/18.2 Mobile/15E148 Safari/604.1';
const IPAD_AS_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) '
  + 'Version/18.2 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';

const facts = (overrides: Partial<Parameters<typeof decideWebPushOffer>[0]>) => ({
  hasServiceWorker: false,
  hasPushManager: false,
  hasNotification: false,
  userAgent: ANDROID,
  maxTouchPoints: 0,
  standalone: false,
  ...overrides,
});

describe('decideWebPushOffer', () => {
  it('offers notifications wherever the browser supports push, tab or installed', () => {
    const push = { hasServiceWorker: true, hasPushManager: true, hasNotification: true };
    expect(decideWebPushOffer(facts(push))).toBe('notifications');
    expect(decideWebPushOffer(facts({ ...push, standalone: true }))).toBe('notifications');
    expect(decideWebPushOffer(facts({ ...push, userAgent: IPHONE, standalone: true, maxTouchPoints: 5 })))
      .toBe('notifications');
  });

  it('points an iPhone or iPad tab at the Home Screen', () => {
    expect(decideWebPushOffer(facts({ userAgent: IPHONE, maxTouchPoints: 5 }))).toBe('add-to-home-screen');
    expect(decideWebPushOffer(facts({ userAgent: IPAD_AS_MAC, maxTouchPoints: 5 }))).toBe('add-to-home-screen');
    expect(decideWebPushOffer(facts({ hasServiceWorker: true, userAgent: IPHONE, maxTouchPoints: 5 })))
      .toBe('add-to-home-screen');
  });

  it('offers nothing where push is missing for another reason', () => {
    // A Mac has no touch screen; an installed iPhone app without push is an older iOS.
    expect(decideWebPushOffer(facts({ userAgent: IPAD_AS_MAC, maxTouchPoints: 0 }))).toBe('none');
    expect(decideWebPushOffer(facts({ userAgent: IPHONE, maxTouchPoints: 5, standalone: true }))).toBe('none');
    expect(decideWebPushOffer(facts({}))).toBe('none');
  });
});

describe('the local record', () => {
  beforeEach(() => window.localStorage.clear());

  it('keeps what this browser handed out and which Homeys hold it', () => {
    expect(saveLocalWebPush(window.localStorage, local())).toBe(true);
    markSynced(window.localStorage, 'aaaaaaaaaaaaaaaaaaaaaaaa', true);
    expect(loadLocalWebPush(window.localStorage)?.syncedHomeyIds).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaa']);
    markSynced(window.localStorage, 'aaaaaaaaaaaaaaaaaaaaaaaa', false);
    expect(loadLocalWebPush(window.localStorage)?.syncedHomeyIds).toEqual([]);
  });

  it('drops a record no Homey would send to', () => {
    window.localStorage.setItem('pels.webapp.push.v1', JSON.stringify({
      ...local(), entry: keys('https://collector.example/push'),
    }));
    expect(loadLocalWebPush(window.localStorage)).toBeNull();
  });

  it('reads a record an earlier web app wrote, ignoring what it no longer uses', () => {
    window.localStorage.setItem('pels.webapp.push.v1', JSON.stringify({
      ...local(), entry: entry(), syncedHomeyIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'], offerShown: true,
    }));
    expect(loadLocalWebPush(window.localStorage)).toEqual({ ...local(), syncedHomeyIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'] });
    window.localStorage.setItem('pels.webapp.push.v1', JSON.stringify({ offerShown: true }));
    expect(loadLocalWebPush(window.localStorage)).toBeNull();
  });
});

describe('handing the subscription to a Homey', () => {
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
    return { request, stored: () => stored };
  };

  it('adds this browser\'s entry next to another installation\'s', async () => {
    const other = entry('https://updates.push.services.mozilla.com/wpush/v2/other', ['meter_silence']);
    const homey = homeyHolding({ 'other-install-0001': other });
    await putOnHomey(homey.request, 'this-browser-0001', entry());
    expect(readWebPushSubscriptions(homey.stored())).toEqual({
      'other-install-0001': other,
      'this-browser-0001': entry(),
    });
  });

  it('writes to a Homey that has no record yet, and not again when it already holds the entry', async () => {
    const homey = homeyHolding(undefined);
    await putOnHomey(homey.request, 'this-browser-0001', entry());
    await putOnHomey(homey.request, 'this-browser-0001', entry());
    expect(homey.request.mock.calls.map(([method]) => method)).toEqual(['GET', 'PUT', 'GET']);
  });

  it('writes again for other alerts, and not when only their order differs', async () => {
    const homey = homeyHolding({ 'this-browser-0001': keys() });
    await putOnHomey(homey.request, 'this-browser-0001', entry(undefined, ['capacity_shortfall', 'meter_silence']));
    await expect(readHomeyEntry(homey.request, 'this-browser-0001')).resolves
      .toEqual(entry(undefined, ['capacity_shortfall', 'meter_silence']));
    await putOnHomey(homey.request, 'this-browser-0001', entry(undefined, ['meter_silence', 'capacity_shortfall']));
    expect(homey.request.mock.calls.map(([method]) => method)).toEqual(['GET', 'PUT', 'GET', 'GET']);
  });

  it('reads an entry written before alerts could be chosen as the peak demand alert, and none as null', async () => {
    const homey = homeyHolding({ 'this-browser-0001': keys() });
    await expect(readHomeyEntry(homey.request, 'this-browser-0001')).resolves.toEqual(entry());
    await expect(readHomeyEntry(homeyHolding(undefined).request, 'this-browser-0001')).resolves.toBeNull();
  });

  it('takes only this browser\'s entry off', async () => {
    const other = entry('https://updates.push.services.mozilla.com/wpush/v2/other');
    const homey = homeyHolding({ 'other-install-0001': other, 'this-browser-0001': entry() });
    await removeFromHomey(homey.request, 'this-browser-0001');
    expect(homey.stored()).toEqual({ 'other-install-0001': other });
  });

  it('makes a key pair the setting accepts', async () => {
    const pair = await generateVapidKeys(globalThis.crypto.subtle);
    expect(pair.vapidPublicKey).toMatch(/^B[A-Za-z0-9_-]{86}$/);
    expect(pair.vapidPrivateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('withAlertChosen', () => {
  it('switches one alert, keeping the listed order', () => {
    expect(withAlertChosen(['meter_silence'], 'capacity_shortfall', true)).toEqual(['capacity_shortfall', 'meter_silence']);
    expect(withAlertChosen(['capacity_shortfall', 'meter_silence'], 'capacity_shortfall', false)).toEqual(['meter_silence']);
    expect(withAlertChosen(['meter_silence'], 'meter_silence', false)).toEqual([]);
  });
});
