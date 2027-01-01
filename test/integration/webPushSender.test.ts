import { CapacityShortfallPush, capacityShortfallMessage } from '../../lib/webPush/capacityShortfallPush';
import { MeterSilencePush, meterSilenceMessage } from '../../lib/webPush/meterSilencePush';
import type { MeterSilenceAnnouncement } from '../../lib/power/meterSilenceNotice';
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
      title: 'Manual action needed',
      body: 'Peak demand target breach imminent. PELS has no managed devices left to limit.',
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
    expect(settings.get(WEB_PUSH_SUBSCRIPTIONS)).toEqual(before);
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
    expect(capacityShortfallMessage(alert, HOMEY_ID, false)).toMatchObject({
      title: 'Manual action needed',
      body: 'Peak demand target breach imminent. PELS has no managed devices left to limit.',
    });
    expect(capacityShortfallMessage({ ...alert, homeId: 'h_annex', home: 'Annex' }, HOMEY_ID, true)).toMatchObject({
      title: 'Manual action needed',
      body: 'Peak demand target breach imminent in Annex. PELS has no managed devices left to limit.',
    });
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
      body: 'Peak demand target breach imminent in Main home. PELS has no managed devices left to limit.',
    });
  });
});

describe('alerts per installation', () => {
  const TABLET = 'tablet-install-0003';
  const TABLET_ENDPOINT = 'https://web.push.apple.com/synthetic-tablet';
  const phone = createTestSubscriber();
  const laptop = createTestSubscriber();
  const tablet = createTestSubscriber();
  let logs: LoggerCapture;
  let settings: MockSettings;
  let requests: Array<{ url: string; init: HttpRequest }>;

  beforeEach(() => {
    logs = captureLogger();
    settings = new MockSettings();
    // The phone was subscribed before alerts could be chosen; the laptop
    // wants power reading alerts only; the tablet wants both.
    settings.set(WEB_PUSH_SUBSCRIPTIONS, {
      [PHONE]: phone.entry(PHONE_ENDPOINT),
      [LAPTOP]: laptop.entry(LAPTOP_ENDPOINT, ['meter_silence']),
      [TABLET]: tablet.entry(TABLET_ENDPOINT, ['capacity_shortfall', 'meter_silence', 'a_later_alert' as never]),
    });
    requests = [];
    stubHttpRequest(async (url: string, init: HttpRequest) => {
      requests.push({ url, init });
      return answer(201);
    });
  });
  afterEach(() => logs.restore());

  const homey = () => ({ settings, cloud: { getHomeyId: async () => HOMEY_ID } });
  const stopped: MeterSilenceAnnouncement = {
    state: 'stopped',
    pass: { silentSinceMs: 1_800_000_000_000, cause: 'no_samples', directive: 'shed' },
    silentForMs: 10 * 60 * 1000,
  };

  it('sends the peak demand alert to installations that want it, including one that never chose', async () => {
    new CapacityShortfallPush(homey(), new WebPushSender(settings)).onShortfallAlert(alert);
    await vi.waitFor(() => expect(logs.findEvent('web_push_capacity_shortfall_sent')).toBeDefined());
    expect(requests.map((request) => request.url).sort()).toEqual([PHONE_ENDPOINT, TABLET_ENDPOINT].sort());
  });

  it('sends the power reading alert only to installations that chose it', async () => {
    new MeterSilencePush(homey(), new WebPushSender(settings)).onMeterSilenceAnnouncement(stopped);
    await vi.waitFor(() => expect(logs.findEvent('web_push_meter_silence_sent')).toBeDefined());

    expect(requests.map((request) => request.url).sort()).toEqual([LAPTOP_ENDPOINT, TABLET_ENDPOINT].sort());
    const toLaptop = requests.find((request) => request.url === LAPTOP_ENDPOINT)?.init;
    expect(toLaptop?.headers).toMatchObject({ TTL: '43200', Topic: 'meter-silence', Urgency: 'high' });
    expect(JSON.parse(laptop.decrypt(toLaptop?.body as Uint8Array).toString('utf8'))).toEqual({
      title: 'No new power readings',
      body: 'No new power reading for 10 min. PELS has limited your managed devices until one arrives.',
      tag: 'meter-silence-no_samples-1800000000000',
      homeyId: HOMEY_ID,
    });
  });

  it('asks Homey for nothing when no installation wants the alert', async () => {
    settings.set(WEB_PUSH_SUBSCRIPTIONS, { [PHONE]: phone.entry(PHONE_ENDPOINT) });
    const getHomeyId = vi.fn(async () => HOMEY_ID);
    new MeterSilencePush({ cloud: { getHomeyId } }, new WebPushSender(settings)).onMeterSilenceAnnouncement(stopped);
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(getHomeyId).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it('keeps every other installation\'s choice when it removes one that is gone', async () => {
    stubHttpRequest(async (url: string) => answer(url === PHONE_ENDPOINT ? 410 : 201));
    new CapacityShortfallPush(homey(), new WebPushSender(settings)).onShortfallAlert(alert);
    await vi.waitFor(() => expect(logs.findEvent('web_push_subscriptions_removed')).toBeDefined());
    const kept = settings.get(WEB_PUSH_SUBSCRIPTIONS) as Record<string, { alerts: unknown }>;
    expect(Object.keys(kept)).toEqual([LAPTOP, TABLET]);
    expect(kept[LAPTOP]?.alerts).toEqual(['meter_silence']);
    expect(kept[TABLET]?.alerts).toEqual(['capacity_shortfall', 'meter_silence']);
  });
});

describe('power reading messages', () => {
  const pass = { silentSinceMs: 1_800_000_000_000, cause: 'no_samples', directive: 'shed' } as const;
  const message = (announcement: MeterSilenceAnnouncement) => meterSilenceMessage(announcement, HOMEY_ID);
  const TEN_MIN = 10 * 60 * 1000;

  it.each([
    ['no new reading, devices limited', pass,
      'No new power reading for 10 min. PELS has limited your managed devices until one arrives.'],
    ['a frozen reading, devices limited', { ...pass, cause: 'frozen_reading' },
      'Your power reading has not changed for 10 min while your devices\' readings did. PELS has limited your managed devices until it changes.'],
    ['no new reading, no limit on', { ...pass, directive: 'hold' },
      'No new power reading for 10 min. No limit is on, so PELS leaves your managed devices as they are, apart from solar-surplus loads.'],
    ['a frozen reading, no limit on', { ...pass, cause: 'frozen_reading', directive: 'hold' },
      'Your power reading has not changed for 10 min while your devices\' readings did. No limit is on, so PELS leaves your managed devices as they are, apart from solar-surplus loads.'],
  ] as const)('says what happened when readings stop: %s', (_case, stoppedPass, body) => {
    expect(message({ state: 'stopped', pass: stoppedPass, silentForMs: TEN_MIN })).toMatchObject({
      title: 'No new power readings',
      body,
    });
  });

  it('says readings are back under the stopped message\'s tag', () => {
    const stopped = message({ state: 'stopped', pass, silentForMs: TEN_MIN });
    expect(message({ state: 'resumed', pass })).toEqual({
      title: 'Power readings back',
      body: 'PELS is resuming your managed devices.',
      tag: stopped.tag,
      homeyId: HOMEY_ID,
    });
    expect(message({ state: 'resumed', pass: { ...pass, directive: 'hold' } }).body)
      .toBe('PELS is planning your managed devices as usual.');
  });

  it('gives a later outage a notification of its own', () => {
    const first = message({ state: 'stopped', pass, silentForMs: TEN_MIN });
    const later = message({ state: 'stopped', pass: { ...pass, silentSinceMs: pass.silentSinceMs + TEN_MIN }, silentForMs: TEN_MIN });
    expect(later.tag).not.toBe(first.tag);
  });

  it('keeps each title short enough for a collapsed notification', () => {
    expect(message({ state: 'stopped', pass, silentForMs: TEN_MIN }).title.length).toBeLessThanOrEqual(21);
    expect(message({ state: 'resumed', pass }).title.length).toBeLessThanOrEqual(21);
  });
});
