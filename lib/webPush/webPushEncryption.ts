import { createCipheriv, createECDH, hkdfSync } from 'node:crypto';

/**
 * Message encryption for Web Push, `aes128gcm` (RFC 8291 over RFC 8188).
 *
 * Pure: the salt and the sender's one-time key are inputs, so a message is
 * fully determined by what it is given. The sender draws both at random for
 * every message (`webPushSender.ts`).
 */

/** One record carries the whole message, so the record size only has to exceed it. */
const RECORD_SIZE = 4096;
const UNCOMPRESSED_POINT_BYTES = 65;
const AUTH_SECRET_BYTES = 16;
const SALT_BYTES = 16;
const PRIVATE_KEY_BYTES = 32;
// The last record's padding delimiter (RFC 8188 § 2).
const LAST_RECORD_DELIMITER = 0x02;

/** Largest plaintext one record holds: the record less the delimiter and the 16-byte tag. */
export const MAX_WEB_PUSH_PLAINTEXT_BYTES = RECORD_SIZE - 1 - 16;

export type WebPushEncryptionInput = {
  plaintext: Uint8Array;
  /** The subscriber's P-256 public key (`p256dh`), uncompressed. */
  subscriberPublicKey: Uint8Array;
  /** The subscriber's authentication secret (`auth`). */
  authSecret: Uint8Array;
  /** 16 random bytes, new for every message. */
  salt: Uint8Array;
  /** The sender's one-time P-256 private key, new for every message. */
  senderPrivateKey: Uint8Array;
};

const hkdf = (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Buffer => (
  Buffer.from(hkdfSync('sha256', ikm, salt, info, length))
);

const label = (text: string): Buffer => Buffer.concat([Buffer.from(text, 'ascii'), Buffer.from([0])]);

/** The request body: the RFC 8188 header (salt, record size, sender key) and one encrypted record. */
export const encryptWebPushPayload = (input: WebPushEncryptionInput): Buffer<ArrayBuffer> => {
  if (input.subscriberPublicKey.length !== UNCOMPRESSED_POINT_BYTES || input.subscriberPublicKey[0] !== 0x04) {
    throw new Error('subscriber key is not an uncompressed P-256 point');
  }
  if (input.authSecret.length !== AUTH_SECRET_BYTES) throw new Error('auth secret is not 16 bytes');
  if (input.salt.length !== SALT_BYTES) throw new Error('salt is not 16 bytes');
  if (input.senderPrivateKey.length !== PRIVATE_KEY_BYTES) throw new Error('sender key is not 32 bytes');
  if (input.plaintext.length > MAX_WEB_PUSH_PLAINTEXT_BYTES) throw new Error('message does not fit one record');

  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(input.senderPrivateKey);
  const senderPublicKey = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(input.subscriberPublicKey);

  // RFC 8291 § 3.4: the authentication secret and both public keys go into
  // the key the message is encrypted under.
  const keyInfo = Buffer.concat([label('WebPush: info'), input.subscriberPublicKey, senderPublicKey]);
  const ikm = hkdf(input.authSecret, sharedSecret, keyInfo, 32);
  const contentKey = hkdf(input.salt, ikm, label('Content-Encoding: aes128gcm'), 16);
  const nonce = hkdf(input.salt, ikm, label('Content-Encoding: nonce'), 12);

  const cipher = createCipheriv('aes-128-gcm', contentKey, nonce);
  const record = Buffer.concat([
    cipher.update(Buffer.concat([input.plaintext, Buffer.from([LAST_RECORD_DELIMITER])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const header = Buffer.alloc(SALT_BYTES + 4 + 1);
  header.set(input.salt, 0);
  header.writeUInt32BE(RECORD_SIZE, SALT_BYTES);
  header.writeUInt8(senderPublicKey.length, SALT_BYTES + 4);
  return Buffer.concat([header, senderPublicKey, record]);
};
