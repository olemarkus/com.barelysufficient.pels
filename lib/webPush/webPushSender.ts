import { createECDH, randomBytes } from 'node:crypto';
import {
  readWebPushSubscriptions,
  wantsWebPushAlert,
  withoutWebPushSubscriptions,
  type WebPushAlertType,
  type WebPushSubscriptionEntry,
  type WebPushSubscriptions,
} from '../../packages/shared-domain/src/settings/webPushSubscriptions';
import { WEB_PUSH_SUBSCRIPTIONS } from '../../packages/shared-domain/src/settings/settingsKeys';
import { getLogger } from '../logging/logger';
import type { SettingsPort } from '../ports/homeyRuntime';
import { normalizeError } from '../utils/errorUtils';
import { httpRequest } from '../utils/httpRequest';
import { encryptWebPushPayload } from './webPushEncryption';
import { vapidAuthorization } from './vapid';

const logger = getLogger('webPush/sender');

/** A push service that has not answered by then is given up on. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * What the installed web app's service worker shows: a notification with this
 * title and body, replacing an earlier one with the same tag, that opens this
 * Homey when tapped.
 */
export type WebPushMessage = {
  title: string;
  body: string;
  tag: string;
  homeyId: string;
};

export type WebPushDelivery = {
  /** Which alert this is: only the installations that want it get the message. */
  alert: WebPushAlertType;
  /** How long the push service keeps an undelivered message, in seconds. */
  ttlSeconds: number;
  /** An undelivered message with the same topic is replaced by this one; base64url, at most 32 characters. */
  topic: string;
};

// The push service no longer has this subscription (RFC 8030 § 7.3).
const isGone = (status: number): boolean => status === 404 || status === 410;

const pushServiceHost = (endpoint: string): string => new URL(endpoint).hostname;

// A fresh sender key for each message. The scalar can come back shorter than
// 32 bytes when it has leading zero bytes, so it is padded to its full width.
const oneTimePrivateKey = (): Buffer => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const scalar = ecdh.getPrivateKey();
  return Buffer.concat([Buffer.alloc(32 - scalar.length), scalar]);
};

/**
 * Sends the installed web app's notifications from this Homey, to each
 * installation listed in `web_push_subscriptions` that wants the alert.
 *
 * The setting is read at each send, so an installation added or removed in
 * the web app applies to the next message. An entry the push service says is
 * gone is removed. Every other failure is logged and goes no further: a
 * notification never decides anything, so nothing waits on it.
 */
export class WebPushSender {
  constructor(private readonly settings: SettingsPort) {}

  /** The installations listed now that want the alert; none when the setting cannot be read. */
  subscriptionsFor(alert: WebPushAlertType): WebPushSubscriptions {
    let listed: WebPushSubscriptions;
    try {
      listed = readWebPushSubscriptions(this.settings.get(WEB_PUSH_SUBSCRIPTIONS));
    } catch (error) {
      logger.warn({ event: 'web_push_subscriptions_unavailable', err: normalizeError(error) });
      return {};
    }
    return Object.fromEntries(Object.entries(listed).filter(([, entry]) => wantsWebPushAlert(entry, alert)));
  }

  async send(message: WebPushMessage, delivery: WebPushDelivery): Promise<void> {
    const subscriptions = Object.entries(this.subscriptionsFor(delivery.alert));
    if (subscriptions.length === 0) return;
    const plaintext = Buffer.from(JSON.stringify(message), 'utf8');
    const outcomes = await Promise.all(subscriptions.map(async ([installId, entry]) => (
      { installId, endpoint: entry.endpoint, gone: await this.sendOne(entry, plaintext, delivery) }
    )));
    const gone = new Map(outcomes
      .filter((outcome) => outcome.gone)
      .map((outcome) => [outcome.installId, outcome.endpoint]));
    if (gone.size > 0) this.remove(gone);
  }

  // True when the push service says this subscription no longer exists.
  private async sendOne(entry: WebPushSubscriptionEntry, plaintext: Buffer, delivery: WebPushDelivery) {
    const host = pushServiceHost(entry.endpoint);
    try {
      const body = encryptWebPushPayload({
        plaintext,
        subscriberPublicKey: Buffer.from(entry.p256dh, 'base64url'),
        authSecret: Buffer.from(entry.auth, 'base64url'),
        salt: randomBytes(16),
        senderPrivateKey: oneTimePrivateKey(),
      });
      const response = await httpRequest(entry.endpoint, {
        method: 'POST',
        headers: {
          Authorization: vapidAuthorization(entry, Date.now()),
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(delivery.ttlSeconds),
          Urgency: 'high',
          Topic: delivery.topic,
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        rejectRedirects: true,
        maxBodyBytes: 4096,
      });
      if (response.ok) {
        logger.info({ event: 'web_push_sent', pushService: host, status: response.status });
        return false;
      }
      logger.warn({
        event: isGone(response.status) ? 'web_push_subscription_gone' : 'web_push_refused',
        pushService: host,
        status: response.status,
      });
      return isGone(response.status);
    } catch (error) {
      logger.warn({ event: 'web_push_failed', pushService: host, err: normalizeError(error) });
      return false;
    }
  }

  // Read again before writing: the web app may have changed the record while
  // the messages were out, and an entry it renewed under the same id since
  // stays. A record that cannot be read is left as it is.
  private remove(goneEndpoints: ReadonlyMap<string, string>): void {
    try {
      const raw = this.settings.get(WEB_PUSH_SUBSCRIPTIONS);
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return;
      const current = readWebPushSubscriptions(raw);
      const installIds = new Set([...goneEndpoints]
        .filter(([installId, endpoint]) => current[installId]?.endpoint === endpoint)
        .map(([installId]) => installId));
      if (installIds.size === 0) return;
      const remaining = withoutWebPushSubscriptions(current, installIds);
      if (Object.keys(remaining).length === 0) this.settings.unset(WEB_PUSH_SUBSCRIPTIONS);
      else this.settings.set(WEB_PUSH_SUBSCRIPTIONS, remaining);
      logger.info({ event: 'web_push_subscriptions_removed', removed: installIds.size });
    } catch (error) {
      logger.warn({ event: 'web_push_subscriptions_remove_failed', err: normalizeError(error) });
    }
  }
}
