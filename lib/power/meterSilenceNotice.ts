import {
  readingAge,
  resolveStoppedReadingsHint,
  type BannerPowerSource,
} from '../../packages/shared-domain/src/powerReadingsBanner';
import type { Logger as PinoLogger } from '../logging/logger';
import type { NotificationsPort } from '../ports/homeyRuntime';
import { normalizeError } from '../utils/errorUtils';
import { isSamePass, type MeterSilencePass, type MeterSilenceMonitor } from './meterSilence';

/**
 * One of the notice's announcements: readings stopped and the fail-closed
 * pass acted (`silentForMs` is the silence's age when the notice decided to
 * say so), or readings for that pass returned.
 */
export type MeterSilenceAnnouncement =
  | { state: 'stopped'; pass: MeterSilencePass; silentForMs: number }
  | { state: 'resumed'; pass: MeterSilencePass };

/**
 * Told about each announcement once, at the notice's decision to make it,
 * whatever became of the timeline write: a write retried on a later check
 * tells it nothing new. It must return at once and never throw: the timeline
 * notice and the silence policy may not wait on it or hear of its failures.
 */
export type MeterSilenceAnnouncementListener = {
  onMeterSilenceAnnouncement(announcement: MeterSilenceAnnouncement): void;
};

export type MeterSilenceNoticeDeps = {
  meterSilence: MeterSilenceMonitor;
  notifications: NotificationsPort;
  /** Each hears each announcement once (`MeterSilenceAnnouncementListener`), in order. */
  listeners: readonly MeterSilenceAnnouncementListener[];
  /** The running power source, or `null` when the setting cannot be read: the notice then names no remedy. */
  readPowerSource: () => BannerPowerSource | null;
  nowMs: () => number;
  logger: () => Pick<PinoLogger, 'info' | 'warn'>;
};

const LIMITED_LEAD = 'has limited your managed devices to stay within your limits.';

const describeShed = (pass: MeterSilencePass, ageMs: number): string => (
  pass.cause === 'frozen_reading'
    ? `Your power reading has not changed for ${readingAge(ageMs)} while your devices' own readings did, `
      + `so PELS no longer trusts it and ${LIMITED_LEAD} They resume when the reading changes.`
    : `PELS has had no new power reading for ${readingAge(ageMs)} and ${LIMITED_LEAD} `
      + 'They resume when a new reading arrives.'
);

// No limit relies on the meter, so nothing was limited (owner ruling 2026-11-28).
const HELD_LEAD = 'No limit is on, so PELS leaves your managed devices as they are, apart from solar-surplus loads,';

const describeHold = (pass: MeterSilencePass, ageMs: number): string => (
  pass.cause === 'frozen_reading'
    ? `Your power reading has not changed for ${readingAge(ageMs)} while your devices' own readings did, `
      + `so PELS no longer trusts it. ${HELD_LEAD} until the reading changes.`
    : `PELS has had no new power reading for ${readingAge(ageMs)}. ${HELD_LEAD} until a new reading arrives.`
);

const describeStopped = (pass: MeterSilencePass, ageMs: number): string => (
  pass.directive === 'shed' ? describeShed(pass, ageMs) : describeHold(pass, ageMs)
);

const RESUMED_TEXT: Record<MeterSilencePass['directive'], string> = {
  shed: 'PELS has new power readings again and is resuming your managed devices.',
  hold: 'PELS has new power readings again and is planning your managed devices as usual.',
};

/**
 * Tells the owner on Homey's timeline when a meter outage has made PELS limit
 * every managed device, and again when readings return (owner ruling
 * 2026-11-22: the no-readings banner stays the one surface inside settings;
 * the timeline carries this one alert so an owner who is not looking at PELS
 * learns why their devices went off).
 *
 * Driven by the silence policy's completed pass (`MeterSilenceMonitor.lastPass`),
 * so it speaks exactly when the fail-closed pass has run: once per pass, never
 * in Simulation mode (the pass never latches there), and never for a gap that
 * ends before the pass. A pass whose readings return before the next check is
 * still announced, and its return follows on the check after. A hold whose
 * silence is owed the shed (a limit turned on before it was announced) is not
 * announced: the shed's own notice follows.
 * The memory of what was sent lives in this process: an outage that spans a
 * restart is announced again once the restarted app's own pass runs.
 * Its listeners hear the same two decisions, once each, even when the
 * timeline write fails and is retried.
 */
export class MeterSilenceNotice {
  /** The latest pass the owner was told about. */
  private announced: MeterSilencePass | null = null;

  /** Whether the owner still has to be told that readings for `announced` are back. */
  private resumeOwed = false;

  private inFlight = false;

  /** The latest announcement the listener heard, so a retried write is not told again. */
  private told: { state: MeterSilenceAnnouncement['state']; pass: MeterSilencePass } | null = null;

  constructor(private readonly deps: MeterSilenceNoticeDeps) {}

  async check(): Promise<void> {
    if (this.inFlight) return;
    const { meterSilence } = this.deps;
    const pass = meterSilence.lastPass();
    if (pass === null) return;
    const underWay = meterSilence.isUnderWay(pass);
    if (!isSamePass(this.announced, pass)) {
      if (underWay && meterSilence.shedPassOwedFor() !== null) return;
      const silentForMs = this.deps.nowMs() - pass.silentSinceMs;
      this.tell({ state: 'stopped', pass, silentForMs });
      await this.send(describeStopped(pass, silentForMs), pass);
      return;
    }
    // Still silent (a hold whose shed is now owed included), or a new silence
    // already owes its pass: readings have not returned.
    if (!this.resumeOwed || underWay || meterSilence.shedPassOwedFor() !== null) return;
    this.tell({ state: 'resumed', pass });
    await this.send(RESUMED_TEXT[pass.directive], null);
  }

  private tell(announcement: MeterSilenceAnnouncement): void {
    const { told } = this;
    if (told !== null && told.state === announcement.state && isSamePass(told.pass, announcement.pass)) return;
    this.told = { state: announcement.state, pass: announcement.pass };
    for (const listener of this.deps.listeners) {
      try {
        listener.onMeterSilenceAnnouncement(announcement);
      } catch (error) {
        this.deps.logger().warn({ event: 'meter_silence_listener_failed', err: normalizeError(error) });
      }
    }
  }

  private async send(lead: string, silence: MeterSilencePass | null): Promise<void> {
    const source = silence === null ? null : this.deps.readPowerSource();
    const excerpt = source === null ? lead : `${lead} ${resolveStoppedReadingsHint(source)}`;
    this.inFlight = true;
    try {
      await this.deps.notifications.createNotification({ excerpt });
      if (silence !== null) this.announced = silence;
      this.resumeOwed = silence !== null;
      this.deps.logger().info({
        event: silence === null ? 'meter_silence_resumed_notice_sent' : 'meter_silence_notice_sent',
        ...(silence ?? {}),
      });
    } catch (error) {
      // Left unannounced, so the next check tries again.
      this.deps.logger().warn({ event: 'meter_silence_notice_failed', err: normalizeError(error) });
    } finally {
      this.inFlight = false;
    }
  }
}
