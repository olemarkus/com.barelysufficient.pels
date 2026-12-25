import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertsTimelineEntry } from '../../packages/contracts/src/alertsTimeline';
import type { ContestedSetting } from '../../packages/contracts/src/controlContest';
import { ALERTS_TIMELINE_WRITE_SPACING_MS, AlertsTimeline } from '../../lib/alerts/alertsTimeline';
import { createDeferredObjectiveEndedBus } from '../../lib/objectives/deferredObjectives/endedEventBus';
import type { DeferredObjectiveEndedEvent } from '../../lib/objectives/deferredObjectives/endedEventBus';
import { createCapacityShortfallAlertDispatch } from '../../lib/power/capacityShortfallAlertDispatch';
import type { MeterSilencePass } from '../../lib/power/meterSilence';
import type { ControlValue } from '../../lib/ports/controlContest';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import { ALERTS_TIMELINE, HOMES_CONFIG, HOMES_CONFIG_INITIALIZED } from '../../lib/utils/settingsKeys';
import { MockSettings } from '../mocks/homey';
import { controlContestsForTest } from '../helpers/controlContests';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';

const START_MS = Date.UTC(2026, 11, 20, 12, 0, 0);
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const pass: MeterSilencePass = { silentSinceMs: START_MS - 10 * MINUTE_MS, cause: 'no_samples', directive: 'shed' };

const rig = (settings = new MockSettings()) => {
  const timers = new TimerRegistry();
  const timeline = new AlertsTimeline(settings, timers);
  const stored = (): AlertsTimelineEntry[] => settings.get(ALERTS_TIMELINE) as AlertsTimelineEntry[];
  return { settings, timers, timeline, stored };
};

const missed = (historyId: string, endedAtMs: number): DeferredObjectiveEndedEvent => ({
  historyId, endedAtMs, deviceId: 'tank', deviceName: 'Water heater', outcome: 'missed',
  targetValue: 65, finalProgressValue: 58,
});

describe('AlertsTimeline', () => {
  let logs: LoggerCapture;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(START_MS);
    logs = captureLogger();
  });

  afterEach(() => {
    logs.restore();
    vi.useRealTimers();
  });

  it('writes the first alert at once and keeps the list newest first', async () => {
    const { timeline, stored } = rig();

    timeline.onMeterSilenceAnnouncement({ state: 'stopped', pass, silentForMs: 10 * MINUTE_MS });
    await vi.advanceTimersByTimeAsync(0);
    expect(stored()).toEqual([{
      id: `readings-stopped:no_samples:${pass.silentSinceMs}:shed`,
      kind: 'readings_stopped', atMs: START_MS, cause: 'no_samples', directive: 'shed', silentForMs: 10 * MINUTE_MS,
    }]);

    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    timeline.onMeterSilenceAnnouncement({ state: 'resumed', pass });
    await vi.advanceTimersByTimeAsync(0);
    expect(stored().map((entry) => entry.kind)).toEqual(['readings_back', 'readings_stopped']);
    expect(stored()[0]).toMatchObject({ atMs: START_MS + 5 * MINUTE_MS, cause: 'no_samples', directive: 'shed' });
  });

  it('rides a burst on one write spaced after the last', async () => {
    const { settings, timeline } = rig();
    const set = vi.spyOn(settings, 'set');

    timeline.onSmartTaskEnded(missed('run-1', START_MS));
    await vi.advanceTimersByTimeAsync(0);
    timeline.onSmartTaskEnded(missed('run-2', START_MS));
    timeline.onSmartTaskEnded(missed('run-3', START_MS));
    await vi.advanceTimersByTimeAsync(ALERTS_TIMELINE_WRITE_SPACING_MS - 1);
    expect(set).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(set).toHaveBeenCalledTimes(2);
    expect((settings.get(ALERTS_TIMELINE) as AlertsTimelineEntry[]).map((entry) => entry.id))
      .toEqual(['task-missed:run-3', 'task-missed:run-2', 'task-missed:run-1']);
  });

  it('drops rows older than seven days and keeps at most 50', async () => {
    const { timeline, stored } = rig();
    timeline.onSmartTaskEnded(missed('old', START_MS - 8 * DAY_MS));
    for (let index = 0; index < 55; index += 1) timeline.onSmartTaskEnded(missed(`run-${index}`, START_MS - index));
    await vi.advanceTimersByTimeAsync(0);

    expect(stored()).toHaveLength(50);
    expect(stored()[0]?.id).toBe('task-missed:run-0');
    expect(stored().some((entry) => entry.id === 'task-missed:old')).toBe(false);
  });

  it('waits no longer than the spacing when the wall clock is set back after a write', async () => {
    const { settings, timeline } = rig();
    const set = vi.spyOn(settings, 'set');
    timeline.onSmartTaskEnded(missed('run-1', START_MS));
    await vi.advanceTimersByTimeAsync(0);
    expect(set).toHaveBeenCalledTimes(1);

    vi.setSystemTime(START_MS - 60 * MINUTE_MS);
    timeline.onSmartTaskEnded(missed('run-2', START_MS - 60 * MINUTE_MS));
    await vi.advanceTimersByTimeAsync(ALERTS_TIMELINE_WRITE_SPACING_MS);
    expect(set).toHaveBeenCalledTimes(2);
  });

  it('writes no row later than now, so a time ahead of the clock cannot stay on top', async () => {
    const settings = new MockSettings();
    settings.set(ALERTS_TIMELINE, [{ ...missedEntry('stored-ahead'), atMs: START_MS + DAY_MS }]);
    const { timeline, stored } = rig(settings);

    timeline.onSmartTaskEnded(missed('ahead', START_MS + DAY_MS));
    await vi.advanceTimersByTimeAsync(0);
    expect(stored().map((entry) => entry.atMs)).toEqual([START_MS, START_MS]);

    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    timeline.onSmartTaskEnded(missed('later', START_MS + MINUTE_MS));
    await vi.advanceTimersByTimeAsync(0);
    expect(stored()[0]?.id).toBe('task-missed:later');
  });

  it('reads back what it wrote after a restart and drops stored rows that do not read as alerts', async () => {
    const first = rig();
    first.timeline.onSmartTaskEnded(missed('run-1', START_MS - MINUTE_MS));
    await vi.advanceTimersByTimeAsync(0);
    first.settings.set(ALERTS_TIMELINE, [
      ...first.stored(),
      { id: 'broken', kind: 'control_contest', atMs: START_MS },
      { id: 'unknown', kind: 'weather', atMs: START_MS },
      'not a row',
    ]);

    const restarted = rig(first.settings);
    restarted.timeline.onSmartTaskEnded(missed('run-2', START_MS));
    await vi.advanceTimersByTimeAsync(0);

    expect(restarted.stored().map((entry) => entry.id)).toEqual(['task-missed:run-2', 'task-missed:run-1']);
    expect(logs.findEvents('alerts_timeline_entries_dropped')).toEqual([expect.objectContaining({ count: 3 })]);
  });

  it('never replaces a stored list it cannot read, and writes once it reads again', async () => {
    const settings = new MockSettings();
    settings.set(ALERTS_TIMELINE, [missedEntry('kept')]);
    const { timeline, stored } = rig(settings);
    const get = vi.spyOn(settings, 'get').mockImplementation(() => { throw new Error('unavailable'); });
    const set = vi.spyOn(settings, 'set');

    timeline.onSmartTaskEnded(missed('new', START_MS));
    await vi.advanceTimersByTimeAsync(0);
    expect(set).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3 * 30_000);
    expect(set).not.toHaveBeenCalled();
    // One warning for the spell, however many retries find the same.
    expect(logs.findEvents('alerts_timeline_read_unavailable')).toHaveLength(1);

    get.mockRestore();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stored().map((entry) => entry.id)).toEqual(['task-missed:new', 'kept']);
    expect(logs.findEvents('alerts_timeline_read_recovered')).toHaveLength(1);
  });

  it('writes what waits at shutdown', () => {
    const { timeline, stored } = rig();
    timeline.onSmartTaskEnded(missed('run-1', START_MS));
    timeline.flush();
    expect(stored().map((entry) => entry.id)).toEqual(['task-missed:run-1']);
  });

  it('records a missed smart task only', async () => {
    const { timeline, stored } = rig();
    const bus = createDeferredObjectiveEndedBus();
    timeline.followSmartTaskEndings(bus);

    for (const outcome of ['succeeded', 'device_idle', 'abandoned'] as const) {
      bus.publish({ ...missed(`run-${outcome}`, START_MS), outcome });
    }
    bus.publish(missed('run-missed', START_MS - MINUTE_MS));
    await vi.advanceTimersByTimeAsync(0);

    expect(stored()).toEqual([{
      id: 'task-missed:run-missed', kind: 'smart_task_missed', atMs: START_MS - MINUTE_MS,
      deviceId: 'tank', deviceName: 'Water heater', historyId: 'run-missed',
    }]);
  });

  describe('peak demand alert', () => {
    const candidate = { incidentId: 'inc_1', deficitKw: 0.4, detectedAtMs: START_MS };

    const dispatchFor = (timeline: AlertsTimeline, homeId: string, home: string) => createCapacityShortfallAlertDispatch({
      homeId,
      timers: new TimerRegistry(),
      immediateTimerKey: 'immediate',
      sustainedTimerKey: 'sustained',
      isDiscarded: () => false,
      isTemporarilyFenced: () => false,
      isConditionActive: () => true,
      getHomeDisplayName: () => home,
      flow: { getTriggerCard: () => ({ trigger: vi.fn(async () => undefined) }) },
      alertListeners: [timeline],
    });

    it('writes one row per incident, whatever became of the push', async () => {
      const { timeline, stored } = rig();
      const dispatch = dispatchFor(timeline, 'main', 'Main home');

      dispatch.onCandidate(candidate);
      dispatch.onCandidate(candidate);
      await vi.advanceTimersByTimeAsync(0);
      dispatch.onIncidentCleared();
      dispatch.onCandidate({ ...candidate, incidentId: 'inc_2' });
      await vi.advanceTimersByTimeAsync(ALERTS_TIMELINE_WRITE_SPACING_MS);

      expect(stored()).toEqual([
        expect.objectContaining({ id: 'peak:main:inc_2' }),
        {
          id: 'peak:main:inc_1', kind: 'peak_demand_breach', atMs: START_MS,
          homeId: 'main', homeName: 'Main home', namesHome: false,
        },
      ]);
    });

    it('names the home when the Homey has meter areas, as the push does', async () => {
      const settings = new MockSettings();
      settings.set(HOMES_CONFIG_INITIALIZED, true);
      settings.set(HOMES_CONFIG, {
        subHomes: [{ homeId: 'garage', name: 'Garage', rootZoneId: 'zone-garage', meterDeviceId: null }],
      });
      const { timeline, stored } = rig(settings);

      dispatchFor(timeline, 'main', 'Main home').onCandidate(candidate);
      dispatchFor(timeline, 'garage', 'Garage').onCandidate({ ...candidate, incidentId: 'inc_g' });
      await vi.advanceTimersByTimeAsync(0);

      expect(stored().map((entry) => entry.kind === 'peak_demand_breach' && entry.namesHome)).toEqual([true, true]);
    });
  });

  describe('conflicting control', () => {
    const DEVICE = 'boiler';
    const sent = (atMs: number, value: ControlValue, setting: ContestedSetting = 'temperature') => (
      { homeId: 'main', deviceId: DEVICE, deviceName: 'Bathroom floor', setting, value, atMs }
    );
    const reported = (reportedAtMs: number, value: ControlValue, setting: ContestedSetting = 'temperature') => (
      { deviceId: DEVICE, setting, value, reportedAtMs }
    );

    it('writes the contest when it starts and updates its one row with each round', async () => {
      const { timeline, stored } = rig();
      const { contests } = controlContestsForTest(undefined, timeline);
      const round = (index: number) => {
        const atMs = START_MS + index * 10 * MINUTE_MS;
        vi.setSystemTime(atMs);
        contests.controlReported(reported(atMs - MINUTE_MS, 19));
        contests.commandSent(sent(atMs, 22));
      };
      contests.commandSent(sent(START_MS, 22));
      for (let index = 1; index <= 3; index += 1) round(index);
      await vi.advanceTimersByTimeAsync(0);
      expect(stored()).toBeNull();

      round(4);
      await vi.advanceTimersByTimeAsync(0);
      const sinceMs = START_MS + 10 * MINUTE_MS;
      expect(stored()).toEqual([{
        id: `contest:${DEVICE}:temperature:${sinceMs}`, kind: 'control_contest', atMs: START_MS + 40 * MINUTE_MS,
        deviceId: DEVICE, deviceName: 'Bathroom floor', setting: 'temperature', sinceMs, count: 4,
        commanded: 22, observed: 19,
      }]);
      expect(contests.contestedControl(DEVICE, START_MS + 40 * MINUTE_MS)).toMatchObject({ sinceMs, count: 4 });

      round(5);
      round(6);
      await vi.advanceTimersByTimeAsync(ALERTS_TIMELINE_WRITE_SPACING_MS);
      expect(stored()).toEqual([expect.objectContaining({
        id: `contest:${DEVICE}:temperature:${sinceMs}`, count: 6, atMs: START_MS + 60 * MINUTE_MS,
      })]);
      // The row holds what the device's warning reads: its latest round is the row's time.
      const { lastAtMs, ...served } = contests.contestedControl(DEVICE, START_MS + 60 * MINUTE_MS) ?? { lastAtMs: 0 };
      expect(stored()[0]).toMatchObject({ ...served, atMs: lastAtMs });
    });
  });
});

function missedEntry(id: string): AlertsTimelineEntry {
  return {
    id, kind: 'smart_task_missed', atMs: START_MS - MINUTE_MS, deviceId: 'tank', deviceName: 'Water heater',
    historyId: id,
  };
}
