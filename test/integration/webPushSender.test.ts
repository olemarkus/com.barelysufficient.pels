import { CapacityShortfallPush, capacityShortfallMessage } from '../../lib/webPush/capacityShortfallPush';
import { WebPushSender } from '../../lib/webPush/webPushSender';
import { VAPID_SUBJECT } from '../../lib/webPush/vapid';
import type { HttpRequest } from '../../lib/utils/httpRequest';
import { HOMES_CONFIG, HOMES_CONFIG_INITIALIZED } from '../../lib/utils/settingsKeys';
import { WEB_PUSH_SUBSCRIPTIONS } from '../../packages/shared-domain/src/settings/settingsKeys';
import { MockSettings } from '../mocks/homey';
import { stubHttpRequest } from '../helpers/httpRequestStub';
import { partialDouble } from '../helpers/partialDouble';
import { createTestSubscriber, verifyVapidAuthorization } from '../helpers/webPushSubscriber';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import type { HttpResponse } from '../../lib/utils/httpRequest';

const HOMEY_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const PHONE = 'phone-install-0001';
const LAPTOP = 'laptop-install-0002';
const PHONE_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/synthetic-phone';
const LAPTOP_ENDPOINT = 'https://updates.push.services.mozilla.com/wpush/v2/synthetic-laptop';

const answer = (status: number) => partialDouble<HttpResponse>({ ok: status >= 200 && status < 300, status });

const alert = { homeId: 'main', home: 'Main home', incidentId: 'inc_test' };

describe('web push sender', () => {
  let logs: LoggerCapture;
  let settings: MockSettings;
  const phone = createTestSubscriber();
  const laptop = createTestSubscriber();

  beforeEach(() => {
    logs = captureLogger();
    settings = new MockSettings();
    settings.set(WEB_PUSH_SUBSCRIPTIONS, {
      [PHONE]: phone.entry(PHONE_ENDPOINT),
      [LAPTOP]: laptop.entry(LAPTOP_ENDPOINT),
    });
  });
  afterEach(() => logs.restore());

  const push = () => new CapacityShortfallPush(
    { settings, cloud: { getHomeyId: async () => HOMEY_ID } },
    new WebPushSender(settings),
  );

  it('sends each installation a message only it can read, signed for its push service', async () => {
    const requests: Array<{ url: string; init: HttpRequest }> = [];
    stubHttpRequest(async (url: string, init: HttpRequest) => {
      requests.push({ url, init });
      return answer(201);
    });

    push().onShortfallAlert(alert);
    await vi.waitFor(() => expect(logs.findEvent('web_push_capacity_shortfall_sent')).toBeDefined());

    expect(requests.map((request) => request.url).sort()).toEqual([PHONE_ENDPOINT, LAPTOP_ENDPOINT].sort());
    const toPhone = requests.find((request) => request.url === PHONE_ENDPOINT)?.init;
    expect(toPhone?.method).toBe('POST');
    expect(toPhone?.headers).toMatchObject({
      'Content-Encoding': 'aes128gcm',
      TTL: '3600',
      Urgency: 'high',
      Topic: 'shortfall-main',
    });
    expect(toPhone?.rejectRedirects).toBe(true);
    expect(toPhone?.signal).toBeInstanceOf(AbortSignal);
    const message = JSON.parse(phone.decrypt(toPhone?.body as Uint8Array).toString('utf8')) as unknown;
    expect(message).toEqual({
      title: 'Peak demand target breach imminent',
      body: 'PELS has no managed devices left to limit. Manual action needed.',
      tag: 'capacity-shortfall-main',
      homeyId: HOMEY_ID,
    });
    // The laptop's key cannot open the phone's message.
    expect(() => laptop.decrypt(toPhone?.body as Uint8Array)).toThrow();
    const { claims, publicKey } = verifyVapidAuthorization(toPhone?.headers?.Authorization ?? '');
    expect(publicKey).toBe(phone.entry(PHONE_ENDPOINT).vapidPublicKey);
    expect(claims).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: VAPID_SUBJECT });
  });

  it('removes an installation its push service says is gone and keeps the others', async () => {
    stubHttpRequest(async (url: string) => answer(url === PHONE_ENDPOINT ? 410 : 201));

    push().onShortfallAlert(alert);
    await vi.waitFor(() => expect(logs.findEvent('web_push_subscriptions_removed')).toBeDefined());

    expect(Object.keys(settings.get(WEB_PUSH_SUBSCRIPTIONS) as object)).toEqual([LAPTOP]);
  });

  it('keeps an entry the web app renewed while the message was out', async () => {
    const renewed = { ...phone.entry(PHONE_ENDPOINT), endpoint: `${PHONE_ENDPOINT}-renewed` };
    stubHttpRequest(async (url: string) => {
      if (url !== PHONE_ENDPOINT) return answer(201);
      settings.set(WEB_PUSH_SUBSCRIPTIONS, { [PHONE]: renewed, [LAPTOP]: laptop.entry(LAPTOP_ENDPOINT) });
      return answer(410);
    });

    push().onShortfallAlert(alert);
    await vi.waitFor(() => expect(logs.findEvent('web_push_capacity_shortfall_sent')).toBeDefined());

    expect((settings.get(WEB_PUSH_SUBSCRIPTIONS) as Record<string, unknown>)[PHONE]).toEqual(renewed);
  });

  it('unsets the record when its last installation is gone', async () => {
    stubHttpRequest(async () => answer(404));

    push().onShortfallAlert(alert);
    await vi.waitFor(() => expect(logs.findEvent('web_push_subscriptions_removed')).toBeDefined());

    expect(settings.getKeys()).not.toContain(WEB_PUSH_SUBSCRIPTIONS);
  });

  it('logs other failures without throwing or touching the record', async () => {
    stubHttpRequest(async (url: string) => {
      if (url === PHONE_ENDPOINT) throw new Error('socket hang up');
      return answer(500);
    });
    const before = settings.get(WEB_PUSH_SUBSCRIPTIONS);

    push().onShortfallAlert(alert);
    await vi.waitFor(() => expect(logs.findEvent('web_push_capacity_shortfall_sent')).toBeDefined());

    expect(logs.findEvent('web_push_failed')).toMatchObject({ pushService: 'fcm.googleapis.com' });
    expect(logs.findEvent('web_push_refused')).toMatchObject({
      pushService: 'updates.push.services.mozilla.com', status: 500,
    });
    expect(settings.get(WEB_PUSH_SUBSCRIPTIONS)).toBe(before);
    // No line carries an endpoint path or a key.
    const logged = JSON.stringify(logs.events);
    expect(logged).not.toContain('synthetic-phone');
    expect(logged).not.toContain(phone.entry(PHONE_ENDPOINT).vapidPrivateKey);
  });

  it('never sends to an endpoint off the known push services', async () => {
    settings.set(WEB_PUSH_SUBSCRIPTIONS, {
      [PHONE]: { ...phone.entry(PHONE_ENDPOINT), endpoint: 'https://collector.example/push' },
    });
    const request = stubHttpRequest(async () => answer(201));
    const getHomeyId = vi.fn(async () => HOMEY_ID);

    new CapacityShortfallPush({ settings, cloud: { getHomeyId } }, new WebPushSender(settings))
      .onShortfallAlert(alert);
    await new Promise((resolve) => { setImmediate(resolve); });

    expect(request).not.toHaveBeenCalled();
    expect(getHomeyId).not.toHaveBeenCalled();
  });

  it('survives a settings read that throws', async () => {
    const request = stubHttpRequest(async () => answer(201));
    const broken = partialDouble<MockSettings>({ get: () => { throw new Error('settings unavailable'); } });

    new CapacityShortfallPush(
      { settings: broken, cloud: { getHomeyId: async () => HOMEY_ID } },
      new WebPushSender(broken),
    ).onShortfallAlert(alert);
    await vi.waitFor(() => expect(logs.findEvent('web_push_subscriptions_unavailable')).toBeDefined());

    expect(request).not.toHaveBeenCalled();
  });
});

describe('capacity shortfall message', () => {
  it('names the home only when the Homey has more than one', () => {
    expect(capacityShortfallMessage(alert, HOMEY_ID, false).title).toBe('Peak demand target breach imminent');
    expect(capacityShortfallMessage({ ...alert, homeId: 'h_annex', home: 'Annex' }, HOMEY_ID, true).title)
      .toBe('Peak demand target breach imminent in Annex');
  });

  it('counts the meter areas from the homes record', async () => {
    const settings = new MockSettings();
    const subscriber = createTestSubscriber();
    settings.set(WEB_PUSH_SUBSCRIPTIONS, { [PHONE]: subscriber.entry(PHONE_ENDPOINT) });
    settings.set(HOMES_CONFIG_INITIALIZED, true);
    settings.set(HOMES_CONFIG, { subHomes: [{ homeId: 'h_annex', name: 'Annex', rootZoneId: 'zone-annex', meterDeviceId: null }] });
    const bodies: Uint8Array[] = [];
    stubHttpRequest(async (_url: string, init: HttpRequest) => {
      bodies.push(init.body as Uint8Array);
      return answer(201);
    });
    const logs = captureLogger();
    try {
      new CapacityShortfallPush(
        { settings, cloud: { getHomeyId: async () => HOMEY_ID } },
        new WebPushSender(settings),
      ).onShortfallAlert(alert);
      await vi.waitFor(() => expect(bodies).toHaveLength(1));
    } finally {
      logs.restore();
    }
    const [body] = bodies;
    expect(JSON.parse(subscriber.decrypt(body as Uint8Array).toString('utf8'))).toMatchObject({
      title: 'Peak demand target breach imminent in Main home',
    });
  });
});
