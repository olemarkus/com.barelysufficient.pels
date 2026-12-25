import type { WebPushAlertType } from '../../packages/shared-domain/src/settings/webPushSubscriptions';
import { readingAge } from '../../packages/shared-domain/src/powerReadingsBanner';
import { getLogger } from '../logging/logger';
import type { HomeyIdentityRuntime } from '../ports/homeyRuntime';
import type {
  MeterSilenceAnnouncement,
  MeterSilenceAnnouncementListener,
} from '../power/meterSilenceNotice';
import type { MeterSilencePass } from '../power/meterSilence';
import { normalizeError } from '../utils/errorUtils';
import type { WebPushMessage, WebPushSender } from './webPushSender';

const logger = getLogger('webPush/meter-silence');

const ALERT = 'meter_silence' satisfies WebPushAlertType;

// Short enough for a collapsed notification, which shows about twenty
// characters of the title. The first is the no-readings lead PELS uses
// elsewhere, for a silent meter and a frozen reading alike.
const STOPPED_TITLE = 'No new power readings';
const RESUMED_TITLE = 'Power readings back';

// The timeline notice's meaning, cut to what fits a phone notification; the
// remedy is on the no-readings banner the tap opens.
const stoppedLead = (pass: MeterSilencePass, silentForMs: number): string => (
  pass.cause === 'frozen_reading'
    ? `Your power reading has not changed for ${readingAge(silentForMs)} while your devices' readings did.`
    : `No new power reading for ${readingAge(silentForMs)}.`
);

const stoppedOutcome = (pass: MeterSilencePass): string => {
  if (pass.directive === 'hold') {
    return 'No limit is on, so PELS leaves your managed devices as they are, apart from solar-surplus loads.';
  }
  const until = pass.cause === 'frozen_reading' ? 'it changes' : 'one arrives';
  return `PELS has limited your managed devices until ${until}.`;
};

const RESUMED_BODY: Record<MeterSilencePass['directive'], string> = {
  shed: 'PELS is resuming your managed devices.',
  hold: 'PELS is planning your managed devices as usual.',
};

// A stopped message stays true until its return replaces it, under the same
// Topic at the push service; twelve hours carries either across a phone that
// was off overnight, and past that the banner in PELS says where readings
// stand.
const TTL_SECONDS = 12 * 60 * 60;

// One Topic for every message: an undelivered one is only ever replaced by
// news about the readings since.
const TOPIC = 'meter-silence';

/**
 * The notification for one announcement. The tag names the silence, so its
 * return replaces it on the phone, while a later outage arrives as a
 * notification of its own: one that replaced the earlier return under a shared
 * tag would show without an alert.
 */
export const meterSilenceMessage = (announcement: MeterSilenceAnnouncement, homeyId: string): WebPushMessage => {
  const { pass } = announcement;
  return {
    title: announcement.state === 'stopped' ? STOPPED_TITLE : RESUMED_TITLE,
    body: announcement.state === 'stopped'
      ? `${stoppedLead(pass, announcement.silentForMs)} ${stoppedOutcome(pass)}`
      : RESUMED_BODY[pass.directive],
    tag: `meter-silence-${pass.cause}-${pass.silentSinceMs}`,
    homeyId,
  };
};

/**
 * The installed web app's push for Main's meter outage: power readings stopped
 * and the fail-closed pass acted, and again when they return. It hears the
 * timeline notice's own decisions (`MeterSilenceAnnouncementListener`), so it
 * sends exactly when the notice decides to speak, once per announcement, and
 * works on its own afterwards: nothing it does reaches back into the notice.
 */
export class MeterSilencePush implements MeterSilenceAnnouncementListener {
  constructor(
    private readonly homey: Pick<HomeyIdentityRuntime, 'cloud'>,
    private readonly sender: WebPushSender,
  ) {}

  onMeterSilenceAnnouncement(announcement: MeterSilenceAnnouncement): void {
    void this.send(announcement).catch((error: unknown) => logger.warn({
      event: 'web_push_meter_silence_failed',
      state: announcement.state,
      err: normalizeError(error),
    }));
  }

  private async send(announcement: MeterSilenceAnnouncement): Promise<void> {
    if (Object.keys(this.sender.subscriptionsFor(ALERT)).length === 0) return;
    const homeyId = await this.homey.cloud.getHomeyId();
    await this.sender.send(meterSilenceMessage(announcement, homeyId), {
      alert: ALERT,
      ttlSeconds: TTL_SECONDS,
      topic: TOPIC,
    });
    logger.info({
      event: 'web_push_meter_silence_sent',
      state: announcement.state,
      cause: announcement.pass.cause,
      directive: announcement.pass.directive,
    });
  }
}
