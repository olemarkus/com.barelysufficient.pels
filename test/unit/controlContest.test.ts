import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ContestedSetting } from '../../packages/contracts/src/controlContest';
import type { ControlValue } from '../../lib/ports/controlContest';
import { CONTEST_SHOWN_MS } from '../../lib/executor/controlContest';
import { controlContestsForTest } from '../helpers/controlContests';
import { captureLogger } from '../utils/loggerCapture';

const MINUTE_MS = 60_000;
const DEVICE = 'mill';

const sent = (atMs: number, value: ControlValue, setting: ContestedSetting = 'temperature') => (
  { homeId: 'main', deviceId: DEVICE, deviceName: 'Gang nede ovn', setting, value, atMs }
);
const reported = (reportedAtMs: number, value: ControlValue, setting: ContestedSetting = 'temperature') => (
  { deviceId: DEVICE, setting, value, reportedAtMs }
);
const comfort = (atMs: number, value: number) => ({
  ...sent(atMs, value), setting: 'temperature' as const, temperaturePurpose: 'comfort' as const,
});
const temperaturePlan = (temperature: number | null) => new Map([
  [DEVICE, { temperature, on_off: null, level: null, charging_phases: null }],
]);

/** PELS sets 5 °C; then `moves` times the device reports `drifted` and PELS sets 5 °C again. */
const contestRounds = (moves: number, drifted: ControlValue = 22, everyMs = 10 * MINUTE_MS) => {
  const record = controlContestsForTest();
  record.contests.commandSent(sent(0, 5));
  for (let round = 1; round <= moves; round += 1) {
    record.contests.controlReported(reported(round * everyMs - MINUTE_MS, drifted));
    record.contests.commandSent(sent(round * everyMs, 5));
  }
  return record;
};

describe('ControlContestRecord', () => {
  it('answers whether a sent command re-asserts a value the device reported away from', () => {
    const { contests } = controlContestsForTest();
    expect(contests.commandSent(sent(0, 5))).toBe(false);
    expect(contests.commandSent(sent(MINUTE_MS, 5))).toBe(false);
    contests.controlReported(reported(2 * MINUTE_MS, 22));
    expect(contests.commandSent(sent(3 * MINUTE_MS, 5))).toBe(true);
    contests.controlReported(reported(4 * MINUTE_MS, 22));
    expect(contests.commandSent(sent(5 * MINUTE_MS, 7))).toBe(false);
  });

  it('waits longer before each re-send the device undoes in a row', () => {
    const { contests } = controlContestsForTest();
    contests.commandSent(sent(0, 5));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 5)).toBeUndefined();
    let atMs = 0;
    for (const waitMs of [30_000, 2 * MINUTE_MS, 5 * MINUTE_MS, 15 * MINUTE_MS, 15 * MINUTE_MS]) {
      contests.controlReported(reported(atMs + 1_000, 22));
      expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 5)).toBe(atMs + 1_000 + waitMs);
      // Another value is a new decision, never held.
      expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 7)).toBeUndefined();
      atMs += 1_000 + waitMs;
      contests.commandSent(sent(atMs, 5));
      expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 5)).toBeUndefined();
    }
  });

  it('times the wait from the first report of another value, however often the device repeats it', () => {
    const { contests } = controlContestsForTest();
    contests.commandSent(sent(0, 5));
    contests.controlReported(reported(1_000, 22));
    contests.controlReported(reported(11_000, 22));
    contests.controlReported(reported(21_000, 23));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 5)).toBe(1_000 + 30_000);
  });

  it('starts the wait over when the device keeps the value for the longest wait, or the plan asks for another', () => {
    const { contests } = controlContestsForTest();
    contests.commandSent(sent(0, 5));
    contests.controlReported(reported(1_000, 22));
    contests.commandSent(sent(MINUTE_MS, 5));
    contests.controlReported(reported(MINUTE_MS + 1_000, 22));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 5)).toBe(MINUTE_MS + 1_000 + 2 * MINUTE_MS);

    contests.commandSent(sent(4 * MINUTE_MS, 5));
    contests.controlReported(reported(19 * MINUTE_MS, 22));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 5)).toBe(19 * MINUTE_MS + 30_000);

    contests.commandSent(sent(20 * MINUTE_MS, 7));
    contests.controlReported(reported(20 * MINUTE_MS + 1_000, 22));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 7)).toBe(20 * MINUTE_MS + 1_000 + 30_000);
  });

  it('carries recent comfort pacing across targets after each new target is contradicted', () => {
    const { contests } = controlContestsForTest();
    contests.commandSent(comfort(0, 20));
    contests.controlReported(reported(1_000, 18));
    expect(contests.commandSent(comfort(MINUTE_MS, 20))).toBe(true);

    contests.retainPlanned('main', temperaturePlan(21));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 21, 'comfort')).toBeUndefined();
    expect(contests.commandSent(comfort(2 * MINUTE_MS, 21))).toBe(false);
    contests.controlReported(reported(2 * MINUTE_MS + 1_000, 18));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 21, 'comfort')).toBe(4 * MINUTE_MS + 1_000);
    expect(contests.commandSent(comfort(5 * MINUTE_MS, 21))).toBe(true);

    contests.retainPlanned('main', temperaturePlan(20));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 20, 'comfort')).toBeUndefined();
    contests.commandSent(comfort(6 * MINUTE_MS, 20));
    contests.controlReported(reported(6 * MINUTE_MS + 1_000, 18));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 20, 'comfort')).toBe(11 * MINUTE_MS + 1_000);
  });

  it.each(['limit', 'restore', 'task_release', 'plan'] as const)(
    'keeps the existing same-value backoff for a %s without importing other comfort resends',
    (temperaturePurpose) => {
      const { contests } = controlContestsForTest();
      contests.commandSent(comfort(0, 20));
      contests.controlReported(reported(1_000, 18));
      contests.commandSent(comfort(MINUTE_MS, 20));
      contests.retainPlanned('main', temperaturePlan(21));
      contests.commandSent(comfort(2 * MINUTE_MS, 21));
      contests.controlReported(reported(2 * MINUTE_MS + 1_000, 18));
      expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 21, 'comfort')).toBe(4 * MINUTE_MS + 1_000);
      expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 21, temperaturePurpose)).toBe(2 * MINUTE_MS + 31_000);
      expect(contests.commandSent({ ...comfort(3 * MINUTE_MS, 21), temperaturePurpose })).toBe(true);
      contests.controlReported(reported(3 * MINUTE_MS + 1_000, 18));
      expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', 21, temperaturePurpose)).toBe(5 * MINUTE_MS + 1_000);
    },
  );

  it.each(['removal', 'transfer', 'release', 'expiry'] as const)('starts comfort pacing over after %s', (end) => {
    const { contests } = controlContestsForTest();
    contests.commandSent(comfort(0, 20));
    contests.controlReported(reported(1_000, 18));
    contests.commandSent(comfort(MINUTE_MS, 20));
    contests.controlReported(reported(MINUTE_MS + 1_000, 18));
    const homeId = end === 'transfer' ? 'area' : 'main';
    const sentAtMs = (end === 'expiry' ? 63 : 2) * MINUTE_MS;
    if (end === 'removal') contests.retainPlanned('main', new Map());
    if (end === 'release') contests.retainPlanned('main', temperaturePlan(null));
    const target = end === 'transfer' ? 20 : 21;
    contests.retainPlanned(homeId, temperaturePlan(target));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', target, 'comfort')).toBeUndefined();
    contests.commandSent({ ...comfort(sentAtMs, target), homeId });
    contests.controlReported(reported(sentAtMs + 1_000, 18));
    expect(contests.reassertHoldUntilMs(DEVICE, 'temperature', target, 'comfort')).toBe(sentAtMs + 31_000);
  });

  it('records each temperature resend with its purpose and evidence from the prior write', () => {
    const logs = captureLogger('info', []);
    onTestFinished(logs.restore);
    const { contests } = controlContestsForTest();
    const limit = (atMs: number) => ({ ...comfort(atMs, 10), temperaturePurpose: 'limit' as const });
    contests.commandSent(limit(0));
    contests.commandSent(limit(1_000));
    contests.controlReported(reported(500, 10));
    contests.controlReported(reported(2_000, 10));
    contests.controlReported(reported(3_000, 12));
    contests.controlReported(reported(4_000, 13));
    contests.commandSent(limit(MINUTE_MS));
    contests.controlReported(reported(MINUTE_MS + 1_000, 12));
    contests.controlReported(reported(MINUTE_MS + 2_000, 10));
    contests.commandSent(limit(4 * MINUTE_MS));
    expect(logs.findEvents('temperature_target_reasserted')).toMatchObject([
      {
        deviceId: DEVICE, purpose: 'limit', commanded: 10, observed: 13,
        previousSentAtMs: 1_000, firstContraryDelayMs: 2_000, matchedBeforeContrary: true,
      },
      {
        deviceId: DEVICE, purpose: 'limit', commanded: 10, observed: 12,
        previousSentAtMs: MINUTE_MS, firstContraryDelayMs: 1_000, matchedBeforeContrary: false,
      },
    ]);
  });

  it('counts a setting the device keeps reporting away from four times in an hour, and reports it once', () => {
    const { contests, journalled } = contestRounds(5);
    expect(contests.contestedControl(DEVICE, 50 * MINUTE_MS)).toEqual({
      setting: 'temperature', commanded: 5, observed: 22, count: 5, sinceMs: 10 * MINUTE_MS, lastAtMs: 50 * MINUTE_MS,
    });
    expect(journalled).toHaveLength(1);
    expect(journalled[0]).toEqual({
      deviceIds: [DEVICE],
      event: expect.objectContaining({
        event: 'device_control_contested', deviceId: DEVICE, deviceName: 'Gang nede ovn', setting: 'temperature',
        commanded: 5, observed: 22, count: 4, firstAtMs: 10 * MINUTE_MS,
      }),
    });
  });

  it('keeps the original contest and dispatches evidence once when the collector throws', () => {
    const collectEvidence = vi.fn(() => { throw new Error('collector unavailable'); });
    const { contests, journalled } = controlContestsForTest(collectEvidence);
    contests.commandSent(sent(0, 5));
    for (let round = 1; round <= 5; round += 1) {
      contests.controlReported(reported(round * MINUTE_MS - 1_000, 22));
      contests.commandSent(sent(round * MINUTE_MS, 5));
    }
    expect(journalled).toHaveLength(1);
    expect(collectEvidence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: DEVICE, setting: 'temperature', firstAtMs: MINUTE_MS, lastAtMs: 4 * MINUTE_MS,
    }));
    expect(contests.contestedControl(DEVICE, 5 * MINUTE_MS)).toMatchObject({ count: 5 });
  });

  it('counts a device that never takes the value as the rounds it reports another value', () => {
    // A thermostat whose minimum is 7 °C: after every write of 5 °C it reports 7 °C again.
    const { contests } = controlContestsForTest();
    contests.commandSent(sent(0, 5));
    for (let retry = 1; retry <= 4; retry += 1) {
      contests.controlReported(reported(retry * 10 * MINUTE_MS - MINUTE_MS, 7));
      contests.commandSent(sent(retry * 10 * MINUTE_MS, 5));
    }
    expect(contests.contestedControl(DEVICE, 40 * MINUTE_MS)).toEqual({
      setting: 'temperature', commanded: 5, observed: 7, count: 4, sinceMs: 10 * MINUTE_MS, lastAtMs: 40 * MINUTE_MS,
    });
  });

  it('never counts a retry with no report from the device in between', () => {
    const { contests, journalled } = controlContestsForTest();
    contests.commandSent(sent(0, 5));
    for (let retry = 1; retry <= 12; retry += 1) contests.commandSent(sent(retry * 15 * MINUTE_MS, 5));
    expect(contests.contestedControl(DEVICE, 3 * 60 * MINUTE_MS)).toBeUndefined();
    expect(journalled).toEqual([]);
  });

  it('counts a report only once, for the send after it', () => {
    const { contests } = contestRounds(3);
    contests.commandSent(sent(40 * MINUTE_MS, 5));
    contests.commandSent(sent(42 * MINUTE_MS, 5));
    contests.commandSent(sent(47 * MINUTE_MS, 5));
    expect(contests.contestedControl(DEVICE, 47 * MINUTE_MS)).toBeUndefined();
  });

  it('takes no contradiction from a report of the value PELS set, or one from before PELS set it', () => {
    const { contests } = contestRounds(3);
    contests.controlReported(reported(39 * MINUTE_MS, 5));
    contests.commandSent(sent(40 * MINUTE_MS, 5));
    contests.controlReported(reported(39 * MINUTE_MS, 22));
    contests.commandSent(sent(41 * MINUTE_MS, 5));
    expect(contests.contestedControl(DEVICE, 41 * MINUTE_MS)).toBeUndefined();
  });

  it('keeps the latest report when the device reports more than once between sends', () => {
    const { contests } = contestRounds(3);
    contests.controlReported(reported(38 * MINUTE_MS, 22));
    contests.controlReported(reported(39 * MINUTE_MS, 24));
    contests.commandSent(sent(40 * MINUTE_MS, 5));
    expect(contests.contestedControl(DEVICE, 40 * MINUTE_MS)).toMatchObject({ observed: 24, count: 4 });
  });

  it('counts on/off rounds with the value the device reported', () => {
    const { contests } = controlContestsForTest();
    contests.commandSent(sent(0, false, 'on_off'));
    for (let round = 1; round <= 4; round += 1) {
      contests.controlReported(reported(round * MINUTE_MS - 1_000, true, 'on_off'));
      contests.commandSent(sent(round * MINUTE_MS, false, 'on_off'));
    }
    expect(contests.contestedControl(DEVICE, 4 * MINUTE_MS)).toEqual({
      setting: 'on_off', commanded: false, observed: true, count: 4, sinceMs: MINUTE_MS, lastAtMs: 4 * MINUTE_MS,
    });
  });

  it('is no round when PELS sends another value', () => {
    const { contests } = contestRounds(3);
    contests.controlReported(reported(39 * MINUTE_MS, 22));
    contests.commandSent(sent(40 * MINUTE_MS, 6));
    expect(contests.contestedControl(DEVICE, 40 * MINUTE_MS)).toBeUndefined();
  });

  it('forgets a command the plan no longer asks for, so asking again is a new command', () => {
    const { contests } = contestRounds(3);
    contests.retainPlanned('main', new Map([[DEVICE, { temperature: 21, on_off: null, level: null, charging_phases: null }]]));
    contests.controlReported(reported(34 * MINUTE_MS, 22));
    contests.commandSent(sent(35 * MINUTE_MS, 5));
    expect(contests.contestedControl(DEVICE, 35 * MINUTE_MS)).toBeUndefined();
  });

  it('keeps the command the plan still asks for', () => {
    const { contests } = contestRounds(3);
    contests.retainPlanned('main', new Map([[DEVICE, { temperature: 5, on_off: null, level: null, charging_phases: null }]]));
    contests.controlReported(reported(34 * MINUTE_MS, 22));
    contests.commandSent(sent(35 * MINUTE_MS, 5));
    expect(contests.contestedControl(DEVICE, 35 * MINUTE_MS)?.count).toBe(4);
  });

  it('forgets the commands of a device that left its home\'s plan, and only that home\'s', () => {
    const { contests } = contestRounds(3);
    // A meter area's device, which the Main home's plan never holds.
    const annex = (atMs: number) => ({ ...sent(atMs, 5), homeId: 'area', deviceId: 'annex' });
    contests.commandSent(annex(0));
    for (let round = 1; round <= 3; round += 1) {
      contests.controlReported({ ...reported(round * 10 * MINUTE_MS - MINUTE_MS, 22), deviceId: 'annex' });
      contests.commandSent(annex(round * 10 * MINUTE_MS));
    }

    // Main's plan no longer holds the heater (its owner stopped managing it).
    contests.controlReported(reported(39 * MINUTE_MS, 22));
    contests.controlReported({ ...reported(39 * MINUTE_MS, 22), deviceId: 'annex' });
    contests.retainPlanned('main', new Map());
    contests.commandSent(sent(40 * MINUTE_MS, 5));
    contests.commandSent(annex(40 * MINUTE_MS));
    expect(contests.contestedControl(DEVICE, 40 * MINUTE_MS)).toBeUndefined();
    expect(contests.contestedControl('annex', 40 * MINUTE_MS)?.count).toBe(4);
  });

  it('forgets a command whose session ended', () => {
    const { contests } = controlContestsForTest();
    contests.commandSent(sent(0, 'max', 'level'));
    contests.commandReleased(DEVICE, 'level');
    for (let round = 1; round <= 4; round += 1) {
      contests.controlReported(reported(round * MINUTE_MS - 1_000, 'low', 'level'));
      contests.commandSent(sent(round * MINUTE_MS, 'max', 'level'));
    }
    // The first send after the release is a new command, so four cycles make three rounds.
    expect(contests.contestedControl(DEVICE, 4 * MINUTE_MS)).toBeUndefined();
  });

  it('shows a contest for a day after its latest round', () => {
    // Rounds at 15, 30, 45 and 60 minutes, then the device keeps PELS's value.
    const { contests } = contestRounds(4, 22, 15 * MINUTE_MS);
    const contest = {
      setting: 'temperature', commanded: 5, observed: 22, count: 4, sinceMs: 15 * MINUTE_MS, lastAtMs: 60 * MINUTE_MS,
    };
    expect(contests.contestedControl(DEVICE, 60 * MINUTE_MS)).toEqual(contest);
    expect(contests.contestedControl(DEVICE, 60 * MINUTE_MS + CONTEST_SHOWN_MS - 1)).toEqual(contest);
    expect(contests.contestedControl(DEVICE, 60 * MINUTE_MS + CONTEST_SHOWN_MS)).toBeUndefined();
  });

  it('still explains in the morning a night schedule PELS set back every 18 minutes', () => {
    // A schedule sets the thermostat back from 23:00 to 06:48; PELS sets it again each time.
    const NIGHT_MS = 23 * 60 * MINUTE_MS;
    const { contests } = controlContestsForTest();
    contests.commandSent(sent(NIGHT_MS - MINUTE_MS, 24));
    let lastAtMs = 0;
    for (let atMs = NIGHT_MS; atMs <= NIGHT_MS + (7 * 60 + 48) * MINUTE_MS; atMs += 18 * MINUTE_MS) {
      contests.controlReported(reported(atMs, 21));
      lastAtMs = atMs + 20_000;
      contests.commandSent(sent(lastAtMs, 24));
    }
    // 09:00 the next morning.
    expect(contests.contestedControl(DEVICE, NIGHT_MS + 10 * 60 * MINUTE_MS)).toEqual({
      setting: 'temperature', commanded: 24, observed: 21, count: 27, sinceMs: NIGHT_MS + 20_000, lastAtMs,
    });
  });

  it('keeps the last contest shown while rounds below the threshold follow it, and replaces it with a new one', () => {
    const { contests } = contestRounds(4, 22, 15 * MINUTE_MS);
    // Two hours later, two rounds: too few for a contest of their own.
    const later = 3 * 60 * MINUTE_MS;
    for (let round = 0; round < 2; round += 1) {
      contests.controlReported(reported(later + round * 10 * MINUTE_MS, 23));
      contests.commandSent(sent(later + round * 10 * MINUTE_MS + 1_000, 5));
    }
    expect(contests.contestedControl(DEVICE, later + 20 * MINUTE_MS))
      .toMatchObject({ observed: 22, count: 4, sinceMs: 15 * MINUTE_MS, lastAtMs: 60 * MINUTE_MS });
    for (let round = 2; round < 4; round += 1) {
      contests.controlReported(reported(later + round * 10 * MINUTE_MS, 23));
      contests.commandSent(sent(later + round * 10 * MINUTE_MS + 1_000, 5));
    }
    expect(contests.contestedControl(DEVICE, later + 40 * MINUTE_MS))
      .toMatchObject({ observed: 23, count: 4, sinceMs: later + 1_000, lastAtMs: later + 30 * MINUTE_MS + 1_000 });
  });

  it.each([15, 16])('keeps one contest, shown throughout, for a device that reports another value every %i minutes', (
    minutes,
  ) => {
    // A round about every 15 minutes keeps 3 or 4 in the hour: at exactly 15,
    // the first round is exactly an hour old when the fifth lands.
    const everyMs = minutes * MINUTE_MS;
    const { contests } = controlContestsForTest();
    contests.commandSent(sent(0, 5));
    const shownSinceMs = new Set<number | undefined>();
    for (let round = 1; round <= 12; round += 1) {
      for (let atMs = (round - 1) * everyMs; round > 4 && atMs < round * everyMs; atMs += MINUTE_MS) {
        shownSinceMs.add(contests.contestedControl(DEVICE, atMs)?.sinceMs);
      }
      contests.controlReported(reported(round * everyMs - MINUTE_MS, 7));
      contests.commandSent(sent(round * everyMs, 5));
    }
    // Shown at every minute from the fourth round on, with one start, so a dismissal sticks.
    expect([...shownSinceMs]).toEqual([everyMs]);
  });

  it('counts each setting on its own', () => {
    const { contests } = controlContestsForTest();
    contests.commandSent(sent(0, 5));
    contests.commandSent(sent(0, false, 'on_off'));
    for (let round = 1; round <= 2; round += 1) {
      contests.controlReported(reported(round * MINUTE_MS - 1_000, 22));
      contests.commandSent(sent(round * MINUTE_MS, 5));
      contests.controlReported(reported(round * MINUTE_MS - 1_000, true, 'on_off'));
      contests.commandSent(sent(round * MINUTE_MS, false, 'on_off'));
    }
    expect(contests.contestedControl(DEVICE, 3 * MINUTE_MS)).toBeUndefined();
  });
});
