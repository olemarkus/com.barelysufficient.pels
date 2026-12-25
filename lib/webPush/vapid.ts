import { createPrivateKey, sign } from 'node:crypto';
import type { WebPushSubscriptionEntry } from '../../packages/shared-domain/src/settings/webPushSubscriptions';

/**
 * Sender identification for Web Push (VAPID, RFC 8292): an ES256 JWT for the
 * push service's origin, signed with the key pair the subscription was made
 * with.
 *
 * The contact is the web app's own page, never an email address.
 */
export const VAPID_SUBJECT = 'https://pels.barelysufficient.org/app/';

/** Push services accept a token for at most 24 hours. */
const TOKEN_LIFETIME_SEC = 12 * 60 * 60;

const encodeJson = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

/** The `Authorization` header for a request to the entry's endpoint, signed with its key pair, from `nowMs`. */
export const vapidAuthorization = (
  entry: Pick<WebPushSubscriptionEntry, 'endpoint' | 'vapidPublicKey' | 'vapidPrivateKey'>,
  nowMs: number,
): string => {
  const point = Buffer.from(entry.vapidPublicKey, 'base64url');
  if (point.length !== 65 || point[0] !== 0x04) throw new Error('VAPID public key is not an uncompressed P-256 point');
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
      d: entry.vapidPrivateKey,
    },
    format: 'jwk',
  });
  const signingInput = [
    encodeJson({ typ: 'JWT', alg: 'ES256' }),
    encodeJson({
      aud: new URL(entry.endpoint).origin,
      exp: Math.floor(nowMs / 1000) + TOKEN_LIFETIME_SEC,
      sub: VAPID_SUBJECT,
    }),
  ].join('.');
  // JWS wants the raw r||s pair, not the DER encoding Node produces by default.
  const signature = sign('sha256', Buffer.from(signingInput, 'ascii'), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${signingInput}.${signature.toString('base64url')}, k=${entry.vapidPublicKey}`;
};
