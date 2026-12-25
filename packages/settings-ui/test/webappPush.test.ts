import { readWebPushSubscriptions } from '../../shared-domain/src/settings/webPushSubscriptions.ts';
import { RemoteHomeyError, type RemoteRequest } from '../src/remote/remoteHomeyClient.ts';
import {
  decideWebPushOffer,
  generateVapidKeys,
  loadLocalWebPush,
  loadWebPushRecord,
  markOfferShown,
  markSynced,
  putOnHomey,
  removeFromHomey,
  saveLocalWebPush,
  stopsForWebPushOffer,
  type LocalWebPush,
  type WebPushRecord,
} from '../src/remote/webPushSync.ts';

const SETTING = '/api/manager/apps/app/com.barelysufficient.pels/setting/web_push_subscriptions';
const POINT = `B${'A'.repeat(86)}`;
const entry = (endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic') => ({
  endpoint, p256dh: POINT, auth: 'D'.repeat(22), vapidPublicKey: POINT, vapidPrivateKey: 'C'.repeat(43),
});
const local = (): LocalWebPush => ({ installId: 'this-browser-0001', entry: entry(), syncedHomeyIds: [] });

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

describe('stopsForWebPushOffer', () => {
  const record = (overrides: Partial<WebPushRecord> = {}): WebPushRecord => ({
    subscription: null, offerShown: false, ...overrides,
  });

  it('stops once for a switch that is off while the Homey sends', () => {
    expect(stopsForWebPushOffer('notifications', record(), true)).toBe(true);
    expect(stopsForWebPushOffer('notifications', record({ offerShown: true }), true)).toBe(false);
  });

  it('does not stop for a Homey whose PELS does not send, or with notifications already on', () => {
    expect(stopsForWebPushOffer('notifications', record(), false)).toBe(false);
    expect(stopsForWebPushOffer('notifications', record({ subscription: local() }), true)).toBe(false);
  });

  it('stops once for the Home Screen hint, whatever the Homey answered', () => {
    expect(stopsForWebPushOffer('add-to-home-screen', record(), false)).toBe(true);
    expect(stopsForWebPushOffer('add-to-home-screen', record({ offerShown: true }), false)).toBe(false);
  });

  it('never stops where the card is not shown', () => {
    expect(stopsForWebPushOffer('none', record(), true)).toBe(false);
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
      ...local(), entry: entry('https://collector.example/push'),
    }));
    expect(loadLocalWebPush(window.localStorage)).toBeNull();
  });

  it('reads a record written before the offer was recorded as not shown', () => {
    window.localStorage.setItem('pels.webapp.push.v1', JSON.stringify(local()));
    expect(loadWebPushRecord(window.localStorage)).toEqual({ subscription: local(), offerShown: false });
  });

  it('keeps the offer recorded through turning notifications on and off', () => {
    markOfferShown(window.localStorage);
    expect(loadWebPushRecord(window.localStorage)).toEqual({ subscription: null, offerShown: true });
    saveLocalWebPush(window.localStorage, local());
    markSynced(window.localStorage, 'aaaaaaaaaaaaaaaaaaaaaaaa', true);
    expect(loadWebPushRecord(window.localStorage)).toEqual({
      subscription: { ...local(), syncedHomeyIds: ['aaaaaaaaaaaaaaaaaaaaaaaa'] },
      offerShown: true,
    });
    saveLocalWebPush(window.localStorage, null);
    expect(loadWebPushRecord(window.localStorage)).toEqual({ subscription: null, offerShown: true });
  });

  it('keeps the offer recorded beside a subscription no Homey would send to', () => {
    window.localStorage.setItem('pels.webapp.push.v1', JSON.stringify({
      ...local(), entry: entry('https://collector.example/push'), offerShown: true,
    }));
    expect(loadWebPushRecord(window.localStorage)).toEqual({ subscription: null, offerShown: true });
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
    const other = entry('https://updates.push.services.mozilla.com/wpush/v2/other');
    const homey = homeyHolding({ 'other-install-0001': other });
    await putOnHomey(homey.request, local());
    expect(readWebPushSubscriptions(homey.stored())).toEqual({
      'other-install-0001': other,
      'this-browser-0001': entry(),
    });
  });

  it('writes to a Homey that has no record yet, and not again when it already holds the entry', async () => {
    const homey = homeyHolding(undefined);
    await putOnHomey(homey.request, local());
    await putOnHomey(homey.request, local());
    expect(homey.request.mock.calls.map(([method]) => method)).toEqual(['GET', 'PUT', 'GET']);
  });

  it('takes only this browser\'s entry off', async () => {
    const other = entry('https://updates.push.services.mozilla.com/wpush/v2/other');
    const homey = homeyHolding({ 'other-install-0001': other, 'this-browser-0001': entry() });
    await removeFromHomey(homey.request, 'this-browser-0001');
    expect(homey.stored()).toEqual({ 'other-install-0001': other });
  });

  it('makes a key pair the setting accepts', async () => {
    const keys = await generateVapidKeys(globalThis.crypto.subtle);
    expect(keys.vapidPublicKey).toMatch(/^B[A-Za-z0-9_-]{86}$/);
    expect(keys.vapidPrivateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
