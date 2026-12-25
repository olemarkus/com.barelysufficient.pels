import {
  MAX_WEB_PUSH_SUBSCRIPTIONS,
  isKnownPushServiceEndpoint,
  readWebPushSubscriptions,
  withWebPushSubscription,
  withoutWebPushSubscriptions,
  type WebPushSubscriptionEntry,
} from '../../packages/shared-domain/src/settings/webPushSubscriptions';

// Synthetic key material in the stored shapes (base64url, unpadded).
const POINT = `B${'A'.repeat(86)}`;
const SCALAR = 'C'.repeat(43);
const AUTH = 'D'.repeat(22);

const entry = (endpoint = 'https://fcm.googleapis.com/fcm/send/synthetic'): WebPushSubscriptionEntry => ({
  endpoint, p256dh: POINT, auth: AUTH, vapidPublicKey: POINT, vapidPrivateKey: SCALAR, alerts: ['capacity_shortfall'],
});

// An entry as installations wrote it before alerts could be chosen.
const unchosen = (endpoint?: string) => {
  const { alerts: _alerts, ...stored } = entry(endpoint);
  return stored;
};

const installId = (n: number) => `install-${String(n).padStart(8, '0')}`;

describe('isKnownPushServiceEndpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://wns2-db5p.notify.windows.com/w/?token=abc',
  ])('accepts %s', (endpoint) => {
    expect(isKnownPushServiceEndpoint(endpoint)).toBe(true);
  });

  it.each([
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://user:pass@fcm.googleapis.com/fcm/send/abc',
    'https://evil.example/fcm.googleapis.com',
    'https://fcm.googleapis.com.evil.example/abc',
    'https://push.apple.com/abc',
    'https://evilpush.apple.com/abc',
    'https://192.168.1.10/abc',
    'not a url',
    `https://fcm.googleapis.com/${'a'.repeat(1100)}`,
  ])('refuses %s', (endpoint) => {
    expect(isKnownPushServiceEndpoint(endpoint)).toBe(false);
  });
});

describe('readWebPushSubscriptions', () => {
  it('reads anything but a record as no subscriptions', () => {
    expect(readWebPushSubscriptions(null)).toEqual({});
    expect(readWebPushSubscriptions('x')).toEqual({});
    expect(readWebPushSubscriptions([entry()])).toEqual({});
  });

  it('drops each malformed entry on its own and keeps the rest', () => {
    const read = readWebPushSubscriptions({
      [installId(1)]: entry(),
      [installId(2)]: { ...entry(), endpoint: 'https://collector.example/push' },
      [installId(3)]: { ...entry(), p256dh: 'short' },
      [installId(4)]: { ...entry(), auth: 42 },
      short: entry(),
      [installId(5)]: { ...entry(), extra: 'dropped' },
    });
    expect(read).toEqual({ [installId(1)]: entry(), [installId(5)]: entry() });
  });

  it('reads an entry without chosen alerts as wanting the peak demand alert only', () => {
    expect(readWebPushSubscriptions({ [installId(1)]: unchosen() })).toEqual({ [installId(1)]: entry() });
  });

  it('keeps the alerts an entry chose, skipping names it does not know', () => {
    expect(readWebPushSubscriptions({
      [installId(1)]: { ...entry(), alerts: ['meter_silence', 'a_later_alert', 'capacity_shortfall', 'meter_silence'] },
      [installId(2)]: { ...entry(), alerts: ['a_later_alert'] },
    })).toEqual({
      [installId(1)]: { ...entry(), alerts: ['capacity_shortfall', 'meter_silence'] },
      [installId(2)]: { ...entry(), alerts: [] },
    });
  });

  it('drops an entry whose alerts are not a list of names', () => {
    expect(readWebPushSubscriptions({
      [installId(1)]: { ...entry(), alerts: 'meter_silence' },
      [installId(2)]: { ...entry(), alerts: [1] },
      [installId(3)]: entry(),
    })).toEqual({ [installId(3)]: entry() });
  });

  it('keeps at most the bound, oldest first', () => {
    const raw = Object.fromEntries(Array.from({ length: MAX_WEB_PUSH_SUBSCRIPTIONS + 2 }, (_, n) => [installId(n), entry()]));
    expect(Object.keys(readWebPushSubscriptions(raw))).toEqual(
      Array.from({ length: MAX_WEB_PUSH_SUBSCRIPTIONS }, (_, n) => installId(n)),
    );
  });
});

describe('withWebPushSubscription', () => {
  it('replaces this installation\'s entry and leaves the others alone', () => {
    const other = entry('https://updates.push.services.mozilla.com/wpush/v2/other');
    const next = withWebPushSubscription({ [installId(1)]: other, [installId(2)]: entry() }, installId(2), {
      ...entry(), endpoint: 'https://fcm.googleapis.com/fcm/send/renewed',
    });
    expect(next).toEqual({
      [installId(1)]: other,
      [installId(2)]: { ...entry(), endpoint: 'https://fcm.googleapis.com/fcm/send/renewed' },
    });
  });

  it('displaces the oldest entry once the record is full', () => {
    const full = Object.fromEntries(Array.from({ length: MAX_WEB_PUSH_SUBSCRIPTIONS }, (_, n) => [installId(n), entry()]));
    const next = withWebPushSubscription(full, installId(99), entry());
    expect(Object.keys(next ?? {})).toHaveLength(MAX_WEB_PUSH_SUBSCRIPTIONS);
    expect(next).not.toHaveProperty(installId(0));
    expect(next).toHaveProperty(installId(99));
  });

  it('refuses an entry no Homey would send to', () => {
    expect(withWebPushSubscription({}, installId(1), entry('https://collector.example/push'))).toBeNull();
    expect(withWebPushSubscription({}, 'x', entry())).toBeNull();
  });

  it('removes only the named installations', () => {
    expect(withoutWebPushSubscriptions(
      { [installId(1)]: entry(), [installId(2)]: entry() },
      new Set([installId(1)]),
    )).toEqual({ [installId(2)]: entry() });
  });
});
