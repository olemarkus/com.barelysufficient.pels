import type { WebPushAlertType } from '../../packages/shared-domain/src/settings/webPushSubscriptions';
import { createHomesStore } from '../home/homeRegistryStore';
import { getLogger } from '../logging/logger';
import type { HomeyIdentityRuntime } from '../ports/homeyRuntime';
import type {
  CapacityShortfallAlert,
  CapacityShortfallAlertListener,
} from '../power/capacityShortfallAlertDispatch';
import { normalizeError } from '../utils/errorUtils';
import { MAIN_HOME_ID, type HomeId } from '../utils/settingsKeys';
import type { WebPushMessage, WebPushSender } from './webPushSender';

const logger = getLogger('webPush/capacity-shortfall');

const ALERT = 'capacity_shortfall' satisfies WebPushAlertType;

// The wording of the `capacity_shortfall` Flow card, which fires at the same
// decision. The title is the short half: a collapsed notification shows about
// twenty characters of it.
const TITLE = 'Manual action needed';
const BREACH = 'Peak demand target breach imminent';
const NOTHING_LEFT = 'PELS has no managed devices left to limit.';

// A breach is about the capacity period under way; a message held past an
// hour would describe one that is over.
const TTL_SECONDS = 60 * 60;

// One topic per home, so a phone that was offline gets each home's latest
// alert rather than only the last home's. A topic is at most 32 base64url
// characters; a home id that does not fit shares one.
const TOPIC_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const topicFor = (homeId: HomeId): string => {
  const topic = `shortfall-${homeId}`;
  return TOPIC_PATTERN.test(topic) ? topic : 'shortfall';
};

/**
 * The notification for one home's alert. The body names the home when the
 * Homey has more than one; the title stays whole in a collapsed notification.
 */
export const capacityShortfallMessage = (
  alert: CapacityShortfallAlert,
  homeyId: string,
  namesHome: boolean,
): WebPushMessage => ({
  title: TITLE,
  body: namesHome ? `${BREACH} in ${alert.home}. ${NOTHING_LEFT}` : `${BREACH}. ${NOTHING_LEFT}`,
  tag: `capacity-shortfall-${alert.homeId}`,
  homeyId,
});

/**
 * The installed web app's push for a hard-cap alert: PELS has run out of
 * managed load to turn down in a home. It hears the immediate alert lane's
 * decision (`CapacityShortfallAlertListener`), so it sends once per incident,
 * exactly when the `capacity_shortfall` Flow card fires, and works on its own
 * afterwards: nothing it does reaches back into the lane.
 */
export class CapacityShortfallPush implements CapacityShortfallAlertListener {
  constructor(
    private readonly homey: HomeyIdentityRuntime,
    private readonly sender: WebPushSender,
  ) {}

  onShortfallAlert(alert: CapacityShortfallAlert): void {
    void this.send(alert).catch((error: unknown) => logger.warn({
      event: 'web_push_capacity_shortfall_failed',
      homeId: alert.homeId,
      incidentId: alert.incidentId,
      err: normalizeError(error),
    }));
  }

  private async send(alert: CapacityShortfallAlert): Promise<void> {
    if (Object.keys(this.sender.subscriptionsFor(ALERT)).length === 0) return;
    const homeyId = await this.homey.cloud.getHomeyId();
    const message = capacityShortfallMessage(alert, homeyId, this.hasSeveralHomes(alert.homeId));
    await this.sender.send(message, { alert: ALERT, ttlSeconds: TTL_SECONDS, topic: topicFor(alert.homeId) });
    logger.info({ event: 'web_push_capacity_shortfall_sent', homeId: alert.homeId, incidentId: alert.incidentId });
  }

  // An alert from a meter area means there are several. For Main, a homes
  // record that cannot be read names the home too: naming it is never wrong.
  private hasSeveralHomes(homeId: HomeId): boolean {
    if (homeId !== MAIN_HOME_ID) return true;
    const homes = createHomesStore(this.homey.settings).read();
    if (homes.state === 'unwritten') return false;
    return homes.state === 'suspect' || homes.value.subHomes.length > 0;
  }
}
