import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from 'node:crypto';
import type {
  WebPushAlertType,
  WebPushSubscriptionEntry,
} from '../../packages/shared-domain/src/settings/webPushSubscriptions';

/** An entry as the setting stores it: without `alerts` when written before alerts could be chosen. */
export type StoredWebPushEntry = Omit<WebPushSubscriptionEntry, 'alerts'> & { alerts?: readonly WebPushAlertType[] };

/**
 * The receiving end of a Web Push message, as a browser would be: a
 * subscriber key pair and auth secret, an independent RFC 8291 decryption
 * and an RFC 8292 token check. Synthetic keys, made for each test.
 */
export type TestSubscriber = {
  /** This subscriber's entry; with no alerts given, as written before alerts could be chosen. */
  entry: (endpoint: string, alerts?: readonly WebPushAlertType[]) => StoredWebPushEntry;
  decrypt: (body: Uint8Array) => Buffer;
};

const newKeyPair = () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const scalar = ecdh.getPrivateKey();
  return { ecdh, publicKey: ecdh.getPublicKey(), privateKey: Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]) };
};

const label = (text: string) => Buffer.concat([Buffer.from(text, 'ascii'), Buffer.from([0])]);

/** Decrypts an `aes128gcm` body with the subscriber's private key and auth secret. */
export const decryptWebPush = (body: Uint8Array, subscriberPrivateKey: Uint8Array, authSecret: Uint8Array): Buffer => {
  const data = Buffer.from(body);
  const salt = data.subarray(0, 16);
  const recordSize = data.readUInt32BE(16);
  const keyLength = data.readUInt8(20);
  const senderPublicKey = data.subarray(21, 21 + keyLength);
  const record = data.subarray(21 + keyLength);
  if (record.length > recordSize) throw new Error('record larger than the stated record size');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(subscriberPrivateKey);
  const shared = ecdh.computeSecret(senderPublicKey);
  const keyInfo = Buffer.concat([label('WebPush: info'), ecdh.getPublicKey(), senderPublicKey]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, label('Content-Encoding: aes128gcm'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, label('Content-Encoding: nonce'), 12));
  const decipher = createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  const delimiter = padded.lastIndexOf(0x02);
  if (delimiter < 0 || padded.subarray(delimiter + 1).some((byte) => byte !== 0)) throw new Error('bad padding');
  return padded.subarray(0, delimiter);
};

export const createTestSubscriber = (): TestSubscriber => {
  const subscriber = newKeyPair();
  const vapid = newKeyPair();
  const auth = Buffer.from('synthetic-auth!!', 'ascii');
  return {
    entry: (endpoint, alerts) => ({
      endpoint,
      p256dh: subscriber.publicKey.toString('base64url'),
      auth: auth.toString('base64url'),
      vapidPublicKey: vapid.publicKey.toString('base64url'),
      vapidPrivateKey: vapid.privateKey.toString('base64url'),
      ...(alerts ? { alerts } : {}),
    }),
    decrypt: (body) => decryptWebPush(body, subscriber.privateKey, auth),
  };
};

/**
 * Checks a `vapid t=..., k=...` header the way a push service does: the
 * ES256 signature against `k`, and returns the token's claims.
 */
export const verifyVapidAuthorization = (header: string): { claims: Record<string, unknown>; publicKey: string } => {
  const match = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(header);
  if (!match) throw new Error(`not a VAPID header: ${header}`);
  const [, token = '', publicKey = ''] = match;
  const [headerPart = '', claimsPart = '', signature = ''] = token.split('.');
  const point = Buffer.from(publicKey, 'base64url');
  const key = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    },
    format: 'jwk',
  });
  const ok = verify(
    'sha256',
    Buffer.from(`${headerPart}.${claimsPart}`, 'ascii'),
    { key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url'),
  );
  if (!ok) throw new Error('VAPID signature does not verify');
  const jwtHeader = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as Record<string, unknown>;
  if (jwtHeader.alg !== 'ES256' || jwtHeader.typ !== 'JWT') throw new Error('unexpected JWT header');
  return { claims: JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8')) as Record<string, unknown>, publicKey };
};
