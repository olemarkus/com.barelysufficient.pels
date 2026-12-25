import type {
  ContestedControl,
  ContestedSetting,
} from '../../packages/contracts/src/controlContest';
import { getLogger } from '../logging/logger';
import type {
  ControlCommandOwner, ControlCommandSent,
  ControlContestListener,
  ControlContestOccurrence,
  ControlContestReading,
  ControlContestRecording,
  ControlContestUpdate,
  ControlReported,
  ControlValue,
  PlannedControls,
  TemperatureCommandPurpose,
} from '../ports/controlContest';
import type { DeviceJournal } from '../ports/deviceJournal';
import { normalizeError } from '../utils/errorUtils';
import type { HomeId } from '../utils/settingsKeys';
import { CONTESTED_REASSERT_DELAYS_MS } from './commandRetrySchedule';

/**
 * How many rounds on one setting, within {@link CONTEST_WINDOW_MS}, make a
 * device contested. A person nudging a thermostat back once or twice an hour
 * is not a contest; a device, Flow, app or schedule that keeps moving a
 * setting is.
 */
export const CONTEST_THRESHOLD = 4;
export const CONTEST_WINDOW_MS = 60 * 60 * 1000;
/**
 * How long the settings UI shows a contest after its latest round. A schedule
 * that moves a thermostat every night stops being a running contest by
 * morning; the owner still needs to read what happened then.
 */
export const CONTEST_SHOWN_MS = 24 * 60 * 60 * 1000;
/** The rounds the journalled event carries, newest last. */
const CONTEST_EVENT_MAX_ROUNDS = 8;
const SETTINGS: readonly ContestedSetting[] = ['temperature', 'on_off', 'level', 'charging_phases', 'charging_current'];

/**
 * `homeId`: the home whose executor sent it latest. `contradiction`: the
 * device's latest own report of the setting, after PELS sent `value`, when it
 * was another value. `undone`: how many re-sends of `value` in a row the
 * device has reported away from, which picks the wait before the next one.
 */
type StandingCommand = ControlCommandOwner & {
  deviceId: string;
  value: ControlValue;
  sentAtMs: number;
  undone: number;
  temperaturePurpose?: TemperatureCommandPurpose;
  matchedBeforeContrary: boolean;
  contradiction?: { value: ControlValue; reportedAtMs: number };
};

/** A device's recent comfort resends can outlive a change of comfort target. */
type ComfortBackoff = { homeId: HomeId; lastAtMs: number; undone: number };

/** A device that kept the value this long has stopped contesting it: the wait starts over. */
const LONGEST_REASSERT_DELAY_MS = CONTESTED_REASSERT_DELAYS_MS[CONTESTED_REASSERT_DELAYS_MS.length - 1] ?? 0;

const reassertDelayMs = (undone: number): number => (
  CONTESTED_REASSERT_DELAYS_MS[Math.min(undone, CONTESTED_REASSERT_DELAYS_MS.length - 1)] ?? LONGEST_REASSERT_DELAY_MS
);
type ContestRound = {
  atMs: number;
  setting: ContestedSetting;
  commanded: ControlValue;
  observed: ControlValue;
};
/** One setting's latest contest: from the round that reached the threshold to its latest round. */
type Contest = {
  sinceMs: number;
  lastAtMs: number;
  count: number;
  commanded: ControlValue;
  observed: ControlValue;
};

const logger = getLogger('executor/control-contest');

const settingKey = (deviceId: string, setting: ContestedSetting): string => `${deviceId}\u0000${setting}`;

/**
 * The executor's record of settings that do not keep what PELS sets. It counts
 * what PELS measures and blames no one: Homey reports a value without saying
 * who set it, and never repeats a value a device already holds, so a device
 * that cannot hold the value, a Flow, an app and a schedule look the same.
 *
 * Per device and setting it keeps the command PELS stands behind:
 * - `controlReported`: the device's own report of the setting, which is never
 *   the echo of PELS's write (`lib/device/transport/ownCapabilityWrites.ts`).
 *   A report of another value after PELS sent the command contradicts it.
 * - `commandSent` with the value PELS stands behind, after a contradiction, is
 *   a round: PELS set it, the device reported another value, PELS set it again.
 *   A retry with no report in between is no round.
 * - `retainPlanned` drops a command the plan just built no longer asks for,
 *   or whose device left that home's plan, and `commandReleased` one whose
 *   command session ended: a device that moves while PELS is not holding it
 *   is not contesting anything.
 *
 * When one setting has {@link CONTEST_THRESHOLD} rounds within
 * {@link CONTEST_WINDOW_MS}, the device is contested, and the contest runs,
 * with the same start, until that setting's latest round is
 * {@link CONTEST_WINDOW_MS} old: a device that reports another value every 15
 * minutes keeps one contest running, rather than one that ends and starts
 * again as its first rounds age out. The settings UI reads the latest contest
 * for {@link CONTEST_SHOWN_MS} after its last round, so one that ran overnight
 * is still explained in the morning. The first time in a window it records
 * `device_control_contested` in the structured log and the device journal, so
 * the owner's event reports
 * (`lib/diagnostics/eventReportSchedule.ts`) can send a report while the
 * evidence is fresh. Every round that starts a contest or counts in one tells
 * its listener, with the values {@link contestedControl} serves from then on.
 *
 * PELS keeps setting the device, but does not fight whatever moves it back:
 * after the device reports away from a value, the executor waits
 * {@link reassertHoldUntilMs} before sending that value again, longer for each
 * re-send undone in a row (`CONTESTED_REASSERT_DELAYS_MS`). A turn-on is not
 * held here: the planner's failed-start back-off is its one wait, and the
 * binary axis asks this hold for a turn-off only. Recent comfort
 * resends carry their delay to a different comfort target after it too is
 * contradicted. Other commands start over when their target changes.
 *
 * One record serves every home; device ids are globally unique. Each
 * command carries the home that sent it, since a home's plan holds only its
 * own devices: a device absent from it is released only by the home that
 * sent its command.
 */
export class ControlContestRecord implements ControlContestRecording, ControlContestReading {
  private readonly commands = new Map<string, StandingCommand>();
  private readonly comfortBackoffs = new Map<string, ComfortBackoff>();
  private readonly rounds = new Map<string, ContestRound[]>();
  /**
   * Each setting's latest contest. It runs while its latest round is within
   * the window; a round after that counts towards a new one, which replaces it
   * once it reaches the threshold.
   */
  private readonly contests = new Map<string, Contest>();
  private readonly reportedAtMs = new Map<string, number>();

  constructor(
    private readonly journal: DeviceJournal,
    private readonly collectEvidence: (contest: ControlContestOccurrence) => void,
    /** Hears each contest started or extended, with the values `contestedControl` then serves. */
    private readonly listener: ControlContestListener,
  ) {}

  controlReported(report: ControlReported): void {
    const key = settingKey(report.deviceId, report.setting);
    const standing = this.commands.get(key);
    if (!standing || report.reportedAtMs < standing.sentAtMs) return;
    if (Object.is(report.value, standing.value)) {
      if (standing.temperaturePurpose && !standing.contradiction && !standing.matchedBeforeContrary) {
        this.commands.set(key, { ...standing, matchedBeforeContrary: true });
      }
      return;
    }
    // The wait runs from the first report of another value: a device that keeps
    // reporting it must not push the re-send back with every report.
    if (standing.contradiction) {
      this.commands.set(key, { ...standing, contradiction: { ...standing.contradiction, value: report.value } });
      return;
    }
    const kept = report.reportedAtMs - standing.sentAtMs >= LONGEST_REASSERT_DELAY_MS;
    if (kept && standing.temperaturePurpose === 'comfort') this.comfortBackoffs.delete(report.deviceId);
    this.commands.set(key, {
      ...standing,
      ...(kept ? { undone: 0 } : {}),
      contradiction: { value: report.value, reportedAtMs: report.reportedAtMs },
    });
  }

  commandSent(sent: ControlCommandSent): boolean {
    const key = settingKey(sent.deviceId, sent.setting);
    const standing = this.commands.get(key);
    const contradiction = standing?.contradiction;
    const sameValue = standing !== undefined && Object.is(standing.value, sent.value)
      && (standing.setting === 'charging_current' || (sent.setting !== 'charging_current'
        && standing.homeId === sent.homeId));
    const reasserted = sameValue && contradiction !== undefined;
    const undone = sameValue ? standing.undone + Number(reasserted) : 0;
    if (reasserted) this.recordReassertion(sent, standing, contradiction, undone);
    const owner: ControlCommandOwner = sent.setting === 'charging_current'
      ? { setting: sent.setting } : { setting: sent.setting, homeId: sent.homeId };
    this.commands.set(key, {
      ...owner, deviceId: sent.deviceId, value: sent.value,
      sentAtMs: sent.atMs, undone, matchedBeforeContrary: false,
      ...(sent.temperaturePurpose ? { temperaturePurpose: sent.temperaturePurpose } : {}),
    });
    return reasserted;
  }

  private recordReassertion(
    sent: ControlCommandSent, prior: StandingCommand, contrary: NonNullable<StandingCommand['contradiction']>,
    undone: number,
  ): void {
    if (sent.temperaturePurpose === 'comfort' && prior.temperaturePurpose === 'comfort'
      && sent.setting !== 'charging_current') {
      const recent = this.readComfortBackoff(sent.deviceId, sent.homeId, contrary.reportedAtMs);
      this.comfortBackoffs.set(sent.deviceId, {
        homeId: sent.homeId, lastAtMs: sent.atMs, undone: Math.max(undone, recent + 1),
      });
    }
    if (sent.temperaturePurpose) {
      logger.info({
        event: 'temperature_target_reasserted',
        deviceId: sent.deviceId,
        purpose: sent.temperaturePurpose,
        commanded: sent.value,
        observed: contrary.value,
        previousSentAtMs: prior.sentAtMs,
        firstContraryDelayMs: contrary.reportedAtMs - prior.sentAtMs,
        matchedBeforeContrary: prior.matchedBeforeContrary,
      });
    }
    this.noteRound(sent, contrary.value);
  }

  private readComfortBackoff(deviceId: string, homeId: HomeId, atMs: number): number {
    const backoff = this.comfortBackoffs.get(deviceId);
    return backoff?.homeId === homeId && atMs - backoff.lastAtMs < CONTEST_WINDOW_MS ? backoff.undone : 0;
  }

  reassertHoldUntilMs(
    deviceId: string, setting: ContestedSetting, value: ControlValue, temperaturePurpose?: TemperatureCommandPurpose,
  ): number | undefined {
    const standing = this.commands.get(settingKey(deviceId, setting));
    const contradiction = standing?.contradiction;
    if (!standing || !contradiction || !Object.is(standing.value, value)) return undefined;
    // The same-value wait follows the actual write across purposes. Only a
    // comfort resend can also use the history from other comfort targets.
    const recent = standing.temperaturePurpose === 'comfort' && temperaturePurpose === 'comfort'
      && standing.setting !== 'charging_current'
      ? this.readComfortBackoff(deviceId, standing.homeId, contradiction.reportedAtMs) : 0;
    return contradiction.reportedAtMs + reassertDelayMs(Math.max(standing.undone, recent));
  }

  commandReleased(deviceId: string, setting: ContestedSetting): void {
    this.commands.delete(settingKey(deviceId, setting));
    if (setting === 'temperature') this.comfortBackoffs.delete(deviceId);
  }

  retainPlanned(homeId: HomeId, planned: ReadonlyMap<string, PlannedControls>): void {
    for (const [deviceId, backoff] of this.comfortBackoffs) {
      const controls = planned.get(deviceId);
      const released = backoff.homeId === homeId ? controls?.temperature == null : controls !== undefined;
      if (released) this.comfortBackoffs.delete(deviceId);
    }
    for (const [key, standing] of this.commands) {
      if (standing.setting === 'charging_current') continue;
      const controls = planned.get(standing.deviceId);
      const released = controls === undefined
        ? standing.homeId === homeId
        : !Object.is(standing.value, controls[standing.setting]);
      const comfortTransferred = standing.temperaturePurpose === 'comfort'
        && controls !== undefined && standing.homeId !== homeId;
      if (released || comfortTransferred) this.commands.delete(key);
    }
  }

  /**
   * The device's contest to show at `nowMs`: of its settings' latest contests
   * whose last round is under {@link CONTEST_SHOWN_MS} old, the one with the
   * latest round, with that round's values.
   */
  contestedControl(deviceId: string, nowMs: number): ContestedControl | undefined {
    let contested: ContestedControl | undefined;
    for (const setting of SETTINGS) {
      const contest = this.contests.get(settingKey(deviceId, setting));
      if (!contest || nowMs - contest.lastAtMs >= CONTEST_SHOWN_MS) continue;
      if (contested && contested.lastAtMs >= contest.lastAtMs) continue;
      contested = { setting, ...contest };
    }
    return contested;
  }

  private tellListener(update: ControlContestUpdate): void {
    try {
      this.listener.onContestUpdated(update);
    } catch (error) {
      logger.warn({
        event: 'control_contest_listener_failed', deviceId: update.deviceId, setting: update.setting,
        err: normalizeError(error),
      });
    }
  }

  private roundsWithin(deviceId: string, setting: ContestedSetting, nowMs: number): ContestRound[] {
    return (this.rounds.get(settingKey(deviceId, setting)) ?? [])
      .filter((round) => nowMs - round.atMs < CONTEST_WINDOW_MS);
  }

  private noteRound(sent: ControlCommandSent, observed: ControlValue): void {
    const round: ContestRound = { atMs: sent.atMs, setting: sent.setting, commanded: sent.value, observed };
    const key = settingKey(sent.deviceId, sent.setting);
    const earlier = this.roundsWithin(sent.deviceId, sent.setting, sent.atMs);
    const rounds = [...earlier, round];
    this.rounds.set(key, rounds);
    // `rounds` ends with `round`, so its head is always present.
    const firstAtMs = (rounds[0] ?? round).atMs;
    const latest = this.contests.get(key);
    const values = { lastAtMs: round.atMs, commanded: round.commanded, observed: round.observed };
    let contest: Contest | undefined;
    if (latest && round.atMs - latest.lastAtMs < CONTEST_WINDOW_MS) {
      contest = { ...latest, ...values, count: latest.count + 1 };
    } else if (rounds.length >= CONTEST_THRESHOLD) {
      contest = { sinceMs: firstAtMs, count: rounds.length, ...values };
    }
    if (contest) {
      this.contests.set(key, contest);
      this.tellListener({ ...contest, setting: sent.setting, deviceId: sent.deviceId, deviceName: sent.deviceName });
    }
    if (rounds.length < CONTEST_THRESHOLD) return;
    const lastAtMs = this.reportedAtMs.get(sent.deviceId);
    if (lastAtMs !== undefined && sent.atMs - lastAtMs < CONTEST_WINDOW_MS) return;
    this.reportedAtMs.set(sent.deviceId, sent.atMs);
    const event = {
      component: 'executor',
      event: 'device_control_contested',
      deviceId: sent.deviceId,
      deviceName: sent.deviceName,
      setting: sent.setting,
      commanded: round.commanded,
      observed: round.observed,
      windowMs: CONTEST_WINDOW_MS,
      count: rounds.length,
      firstAtMs,
      lastAtMs: sent.atMs,
      rounds: rounds.slice(-CONTEST_EVENT_MAX_ROUNDS),
    };
    logger.info(event);
    this.journal.record([sent.deviceId], event);
    try {
      this.collectEvidence(event);
    } catch (error) {
      logger.warn({
        event: 'control_contest_evidence_dispatch_failed', deviceId: sent.deviceId, setting: sent.setting,
        err: normalizeError(error),
      });
    }
  }
}
