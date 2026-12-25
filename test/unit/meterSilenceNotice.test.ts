import { MeterSilenceMonitor } from '../../lib/power/meterSilence';
import { MeterSilenceNotice, type MeterSilenceAnnouncement } from '../../lib/power/meterSilenceNotice';
import { POWER_SAMPLE_STALE_SHED_TIMEOUT_MS } from '../../lib/power/sampleFreshness';
import type { PowerTrackerState } from '../../lib/power/trackerTypes';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import type { SilentMeterDirective } from '../../packages/contracts/src/meterOutage';
import { meterSilenceLimitReads } from '../helpers/meterSilenceLimitReads';

const T0 = Date.UTC(2026, 10, 22, 0, 36, 0);
const MINUTE = 60 * 1000;

const build = (options: { source?: 'homey_energy' | 'flow' | null; tracker?: () => PowerTrackerState } = {}) => {
  const state = { lastSampleAtMs: T0 as number | undefined, nowMs: T0, limitOn: true };
  const monitor = new MeterSilenceMonitor({
    homeId: MAIN_HOME_ID,
    nowMs: () => state.nowMs,
    structuredLog: () => ({ info: vi.fn(), warn: vi.fn() }),
    ...meterSilenceLimitReads(
      options.tracker ?? (() => ({ lastTimestamp: state.lastSampleAtMs })), () => state.limitOn,
    ),
  });
  const createNotification = vi.fn(async (_options: { excerpt: string }) => undefined);
  const onMeterSilenceAnnouncement = vi.fn((_announcement: MeterSilenceAnnouncement) => undefined);
  const laterListener = vi.fn((_announcement: MeterSilenceAnnouncement) => undefined);
  const notice = new MeterSilenceNotice({
    meterSilence: monitor,
    notifications: { createNotification },
    listeners: [{ onMeterSilenceAnnouncement }, { onMeterSilenceAnnouncement: laterListener }],
    readPowerSource: () => (options.source === undefined ? 'homey_energy' : options.source),
    nowMs: () => state.nowMs,
    logger: () => ({ info: vi.fn(), warn: vi.fn() }),
  });
  const runPass = (directive: SilentMeterDirective = 'shed') => {
    const owed = monitor.shedPassOwedFor();
    if (owed === null) throw new Error('no pass owed');
    monitor.noteShedPassCompleted(owed, directive);
  };
  const excerpts = () => createNotification.mock.calls.map(([call]) => call.excerpt);
  const told = () => onMeterSilenceAnnouncement.mock.calls.map(([announcement]) => announcement);
  return {
    state, monitor, notice, runPass, createNotification, excerpts, onMeterSilenceAnnouncement, told, laterListener,
  };
};

describe('MeterSilenceNotice', () => {
  it('says nothing while the meter is silent but the fail-closed pass has not run', async () => {
    const { state, notice, createNotification } = build();
    state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS + MINUTE;
    await notice.check();
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('announces the outage once when the pass has limited the devices, and its end once', async () => {
    const { state, notice, runPass, excerpts } = build();
    state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    runPass();
    await notice.check();
    await notice.check();
    expect(excerpts()).toEqual([
      'PELS has had no new power reading for 10 min and has limited your managed devices to stay within '
        + 'your limits. They resume when a new reading arrives. Check that the selected whole-home meter is '
        + 'available in Homey Energy and its reading is changing.',
    ]);

    state.lastSampleAtMs = state.nowMs + MINUTE;
    state.nowMs += MINUTE;
    await notice.check();
    await notice.check();
    expect(excerpts()).toHaveLength(2);
    expect(excerpts()[1]).toBe('PELS has new power readings again and is resuming your managed devices.');
  });

  it('tells the owner of a pass whose readings returned before the next check, then of their return', async () => {
    const { state, notice, runPass, excerpts } = build();
    state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    runPass();
    // A reading arrives 5 s after the pass, before the notice's next 30 s check.
    state.nowMs += 5000;
    state.lastSampleAtMs = state.nowMs;
    for (let tick = 0; tick < 4; tick += 1) {
      await notice.check();
      state.nowMs += 30_000;
      state.lastSampleAtMs = state.nowMs;
    }
    expect(excerpts()).toEqual([
      expect.stringMatching(/^PELS has had no new power reading for 10 min and has limited your managed devices/),
      'PELS has new power readings again and is resuming your managed devices.',
    ]);
  });

  it('sends no all-clear while a new silence is under way and owed its pass', async () => {
    const { state, notice, runPass, excerpts } = build();
    state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    runPass();
    await notice.check();
    // One stale reading arrives: the first silence ends, a new one is already past the timeout.
    state.lastSampleAtMs = T0 + 1000;
    state.nowMs += 2 * POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    await notice.check();
    expect(excerpts()).toHaveLength(1);
  });

  it('names the Flow remedy for a Flow source and no remedy when the source cannot be read', async () => {
    const flow = build({ source: 'flow' });
    flow.state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    flow.runPass();
    await flow.notice.check();
    expect(flow.excerpts()[0]).toMatch(/Check the Flow that runs Report power usage/);

    const unknown = build({ source: null });
    unknown.state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    unknown.runPass();
    await unknown.notice.check();
    expect(unknown.excerpts()[0]).toMatch(/They resume when a new reading arrives\.$/);
  });

  it('announces a later outage again', async () => {
    const { state, notice, runPass, excerpts } = build();
    state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    runPass();
    await notice.check();
    state.lastSampleAtMs = state.nowMs;
    await notice.check();
    state.nowMs += POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    runPass();
    await notice.check();
    expect(excerpts()).toHaveLength(3);
    expect(excerpts()[2]).toMatch(/^PELS has had no new power reading/);
  });

  it('retries a notice Homey refused', async () => {
    const { state, notice, runPass, createNotification } = build();
    state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    runPass();
    createNotification.mockRejectedValueOnce(new Error('timeline unavailable'));
    await notice.check();
    await notice.check();
    expect(createNotification).toHaveBeenCalledTimes(2);
  });

  it('says why PELS stopped trusting a reading that froze under moving load', async () => {
    const frozenSinceMs = T0 - 5 * MINUTE;
    const nowMs = T0 + 2 * POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
    const tracker = (): PowerTrackerState => ({
      lastTimestamp: nowMs - 1000,
      lastPowerW: 1362,
      heldReading: {
        powerW: 1362,
        sinceMs: frozenSinceMs,
        atMs: nowMs - 1000,
        baseline: { totalW: 500, loadKey: 1 },
        contradictedAtMs: T0,
      },
    } as PowerTrackerState);
    const { state, notice, runPass, excerpts } = build({ tracker });
    state.nowMs = nowMs;
    runPass();
    await notice.check();
    expect(excerpts()[0]).toMatch(
      /^Your power reading has not changed for 25 min while your devices' own readings did, so PELS no longer trusts it/,
    );
  });

  describe('in a home with no limit on (owner ruling 2026-11-28)', () => {
    it('says the devices were left as they are, and that planning is back to usual afterwards', async () => {
      const { state, notice, runPass, excerpts } = build();
      state.limitOn = false;
      state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
      runPass('hold');
      await notice.check();
      expect(excerpts()).toEqual([
        'PELS has had no new power reading for 10 min. No limit is on, so PELS leaves your managed devices as '
          + 'they are, apart from solar-surplus loads, until a new reading arrives. Check that the selected whole-home meter is available in '
          + 'Homey Energy and its reading is changing.',
      ]);

      state.lastSampleAtMs = state.nowMs + MINUTE;
      state.nowMs += MINUTE;
      await notice.check();
      expect(excerpts()[1]).toBe('PELS has new power readings again and is planning your managed devices as usual.');
    });

    it('announces the shed when a limit is turned on during the hold, with no false all-clear between', async () => {
      const { state, notice, runPass, excerpts } = build();
      state.limitOn = false;
      state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
      runPass('hold');
      await notice.check();

      // The limit is on: the hold no longer counts, and the shed is owed.
      state.limitOn = true;
      await notice.check();
      expect(excerpts()).toHaveLength(1);

      runPass('shed');
      await notice.check();
      expect(excerpts()).toHaveLength(2);
      expect(excerpts()[1]).toMatch(/^PELS has had no new power reading for 10 min and has limited your managed devices/);
    });
  });
  describe('its listener', () => {
    it('hears that readings stopped and that they returned, once each', async () => {
      const { state, notice, runPass, told } = build();
      state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
      runPass();
      await notice.check();
      await notice.check();
      state.lastSampleAtMs = state.nowMs + MINUTE;
      state.nowMs += MINUTE;
      await notice.check();
      await notice.check();
      const pass = { silentSinceMs: T0, cause: 'no_samples', directive: 'shed' };
      expect(told()).toEqual([
        { state: 'stopped', pass, silentForMs: POWER_SAMPLE_STALE_SHED_TIMEOUT_MS },
        { state: 'resumed', pass },
      ]);
    });

    it('is not told again when Homey refused the timeline write and the notice retries it', async () => {
      const { state, notice, runPass, createNotification, told } = build();
      state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
      runPass();
      createNotification.mockRejectedValueOnce(new Error('timeline unavailable'));
      await notice.check();
      state.nowMs += 30_000;
      await notice.check();
      expect(createNotification).toHaveBeenCalledTimes(2);
      expect(told().map((announcement) => announcement.state)).toEqual(['stopped']);

      state.lastSampleAtMs = state.nowMs;
      createNotification.mockRejectedValueOnce(new Error('timeline unavailable'));
      await notice.check();
      await notice.check();
      expect(createNotification).toHaveBeenCalledTimes(4);
      expect(told().map((announcement) => announcement.state)).toEqual(['stopped', 'resumed']);
    });

    it('hears nothing before the fail-closed pass has run', async () => {
      const { state, notice, told } = build();
      state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS + MINUTE;
      await notice.check();
      expect(told()).toEqual([]);
    });

    it('hears a hold, then the shed of the same silence once a limit is on', async () => {
      const { state, notice, runPass, told } = build();
      state.limitOn = false;
      state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
      runPass('hold');
      await notice.check();
      state.limitOn = true;
      await notice.check();
      runPass('shed');
      await notice.check();
      expect(told().map((announcement) => [announcement.state, announcement.pass.directive])).toEqual([
        ['stopped', 'hold'],
        ['stopped', 'shed'],
      ]);
    });

    it('cannot disturb the timeline notice or the next listener when it throws', async () => {
      const { state, notice, runPass, onMeterSilenceAnnouncement, excerpts, laterListener } = build();
      onMeterSilenceAnnouncement.mockImplementation(() => {
        throw new Error('listener broke');
      });
      state.nowMs = T0 + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
      runPass();
      await notice.check();
      state.lastSampleAtMs = state.nowMs;
      await notice.check();
      expect(excerpts()).toHaveLength(2);
      expect(laterListener.mock.calls.map(([announcement]) => announcement.state)).toEqual(['stopped', 'resumed']);
    });
  });
});
