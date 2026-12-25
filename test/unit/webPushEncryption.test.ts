import { randomBytes } from 'node:crypto';
import { encryptWebPushPayload } from '../../lib/webPush/webPushEncryption';
import { VAPID_SUBJECT, vapidAuthorization } from '../../lib/webPush/vapid';
import { createTestSubscriber, decryptWebPush, verifyVapidAuthorization } from '../helpers/webPushSubscriber';

const b64 = (text: string) => Buffer.from(text.replace(/\s+/g, ''), 'base64url');

// RFC 8291 § 5 and Appendix A: the published example message.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  senderPrivate: b64('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
  receiverPublic: b64('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
  receiverPrivate: b64('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'),
  salt: b64('DGv6ra1nlYgDCS1FRnbzlw'),
  auth: b64('BTBZMqHH6r4Tts7J_aSIgg'),
  body: b64(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
    mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
    pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`),
};

describe('encryptWebPushPayload', () => {
  it('produces the RFC 8291 example message byte for byte', () => {
    const body = encryptWebPushPayload({
      plaintext: Buffer.from(RFC.plaintext, 'ascii'),
      subscriberPublicKey: RFC.receiverPublic,
      authSecret: RFC.auth,
      salt: RFC.salt,
      senderPrivateKey: RFC.senderPrivate,
    });
    expect(body.toString('base64url')).toBe(RFC.body.toString('base64url'));
    // 86-byte header, 41 plaintext bytes, the delimiter and the 16-byte tag.
    // (The RFC's example request states 145, one more than its own body.)
    expect(body).toHaveLength(144);
  });

  it('is read back by the subscriber with its own private key', () => {
    const subscriber = createTestSubscriber();
    const entry = subscriber.entry('https://fcm.googleapis.com/fcm/send/synthetic');
    const plaintext = Buffer.from(JSON.stringify({ title: 'Test', body: 'Ünïcode ✓' }), 'utf8');
    const body = encryptWebPushPayload({
      plaintext,
      subscriberPublicKey: Buffer.from(entry.p256dh, 'base64url'),
      authSecret: Buffer.from(entry.auth, 'base64url'),
      salt: randomBytes(16),
      senderPrivateKey: randomBytes(32),
    });
    expect(subscriber.decrypt(body)).toEqual(plaintext);
  });

  it('decrypts the RFC example with the independent reader too', () => {
    expect(decryptWebPush(RFC.body, RFC.receiverPrivate, RFC.auth).toString('ascii')).toBe(RFC.plaintext);
  });

  it('refuses keys and salts of the wrong size', () => {
    const base = {
      plaintext: Buffer.from('x'),
      subscriberPublicKey: RFC.receiverPublic,
      authSecret: RFC.auth,
      salt: RFC.salt,
      senderPrivateKey: RFC.senderPrivate,
    };
    expect(() => encryptWebPushPayload({ ...base, subscriberPublicKey: RFC.receiverPublic.subarray(1) })).toThrow();
    expect(() => encryptWebPushPayload({ ...base, authSecret: Buffer.alloc(8) })).toThrow();
    expect(() => encryptWebPushPayload({ ...base, salt: Buffer.alloc(15) })).toThrow();
    expect(() => encryptWebPushPayload({ ...base, senderPrivateKey: Buffer.alloc(31) })).toThrow();
    expect(() => encryptWebPushPayload({ ...base, plaintext: Buffer.alloc(5000) })).toThrow();
  });
});

describe('vapidAuthorization', () => {
  it('signs an ES256 token for the push service origin that verifies against the sent key', () => {
    const entry = createTestSubscriber().entry('https://web.push.apple.com/QGuQyavXutnMH');
    const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);
    const header = vapidAuthorization(entry, nowMs);
    const { claims, publicKey } = verifyVapidAuthorization(header);
    expect(publicKey).toBe(entry.vapidPublicKey);
    expect(claims).toEqual({
      aud: 'https://web.push.apple.com',
      exp: nowMs / 1000 + 12 * 60 * 60,
      sub: VAPID_SUBJECT,
    });
    expect(VAPID_SUBJECT).toBe('https://pels.barelysufficient.org/app/');
  });
});
