import { createLearnedPowerPeakState } from '../../lib/device/learnedPowerPeakState';
import {
  createLearnedPowerPeakRepository,
  type LearnedPowerPeakRepository,
} from '../../lib/device/learnedPowerPeakStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import {
  PEAK_WINDOW_MS,
  PEAK_REANCHOR_INTERVAL_MS,
  type LearnedPeaksByDeviceId,
} from '../../lib/device/devicePowerPeak';
import { onTestFinished } from 'vitest';
import { captureLogger } from '../utils/loggerCapture';
import { testLogger } from '../utils/testLogger';

const NOW = Date.UTC(2026, 7, 9, 12, 0, 0);

const rowCount = (db: UserdataDatabase): number => (
  (db.prepare('SELECT COUNT(*) AS n FROM device_power_peaks').get() as { n: number }).n
);

/**
 * The write-through layer for the learned peaks, over the real repository on an
 * in-memory userdata database. The peak POLICY is unit-tested in
 * `devicePowerPeak.test.ts`; what is under test here is when a peak reaches the
 * store, and when it must not.
 */
describe('learned power peak persistence', () => {
  let db: UserdataDatabase;
  let repository: LearnedPowerPeakRepository;
  let store: LearnedPowerPeakRepository;
  let peaks: LearnedPeaksByDeviceId;
  let timers: TimerRegistry;
  const deviceControl = { savedDevicePowerSources: {} as Record<string, string | null> };

  const buildState = (getStore: () => LearnedPowerPeakRepository = () => store) => (
    createLearnedPowerPeakState({
      getStructuredLogger: () => testLogger,
      getStore,
      getPeaks: () => peaks,
      deviceControl,
      timers,
    })
  );

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    db = openUserdataDatabase(IN_MEMORY_DATABASE);
    repository = createLearnedPowerPeakRepository(db);
    store = repository;
    peaks = {};
    deviceControl.savedDevicePowerSources = {};
    timers = new TimerRegistry();
  });

  afterEach(() => {
    timers.clearAll();
    db.close();
    vi.useRealTimers();
  });

  it('adopts the stored peaks at boot', () => {
    repository.write({ heater: { kw: 2, observedAtMs: NOW - 1000 } });
    const state = buildState();

    state.load();

    expect(peaks).toEqual({ heater: { kw: 2, observedAtMs: NOW - 1000 } });
  });

  it('retains peaks by source across reload and retires ambiguous external legacy rows', () => {
    repository.write({
      legacySocket: { kw: 6.598, observedAtMs: NOW },
      legacyNative: { kw: 1.5, observedAtMs: NOW },
      heater: { kw: 2.874, observedAtMs: NOW, sourceDeviceId: 'socket-b' },
    });
    deviceControl.savedDevicePowerSources = { legacySocket: 'socket-a', heater: 'socket-b' };
    buildState().load();

    const expected = {
      legacyNative: { kw: 1.5, observedAtMs: NOW },
      heater: { kw: 2.874, observedAtMs: NOW, sourceDeviceId: 'socket-b' },
    };
    expect(peaks).toEqual(expected);
    expect(repository.read()).toEqual(expected);
  });

  it('keeps the in-process peak from the assigned meter when a delayed load holds an old source', () => {
    repository.write({ heater: { kw: 6.598, observedAtMs: NOW, sourceDeviceId: 'socket-a' } });
    peaks.heater = { kw: 2.874, observedAtMs: NOW, sourceDeviceId: 'socket-b' };
    deviceControl.savedDevicePowerSources = { heater: 'socket-b' };
    buildState().persist();

    expect(repository.read()).toEqual({ heater: { kw: 2.874, observedAtMs: NOW, sourceDeviceId: 'socket-b' } });
  });

  it('saves an imported peak and lets live learning win if it already has a peak from this meter', () => {
    const state = buildState();
    deviceControl.savedDevicePowerSources = { heater: 'socket-b' };
    const imported = { kw: 2.874, observedAtMs: NOW - 5000, sourceDeviceId: 'socket-b' };
    expect(state.saveFromHistory('heater', imported)).toBe('imported');
    expect(repository.read()).toEqual({ heater: imported });
    const live = { ...imported, kw: 3.1, observedAtMs: NOW };
    peaks.heater = live;
    state.persist();
    expect(state.saveFromHistory('heater', { ...imported, kw: 6.598 })).toBe('already_learned');
    expect(repository.read()).toEqual({ heater: live });
  });

  it('does not write a cleared peak again with the next one, and clears nothing while the store is unread', () => {
    repository.write({ gone: { kw: 2, observedAtMs: NOW - 1000 }, heater: { kw: 1, observedAtMs: NOW - 1000 } });
    let readable = false;
    const state = buildState(() => ({
      ...store,
      read: () => { if (!readable) throw new Error('unreadable'); return store.read(); },
    }));
    expect(state.dataHolder.deviceIds()).toBeNull();
    expect(state.dataHolder.clear(new Set(['gone']))).toBe(false);

    readable = true;
    expect(state.dataHolder.clear(new Set(['gone']))).toBe(true);
    peaks.heater = { kw: 3, observedAtMs: NOW };
    state.persist();

    expect(repository.read()).toEqual({ heater: { kw: 3, observedAtMs: NOW } });
  });

  it('drops an obsolete peak at info and quarantines only damaged rows at error', () => {
    const insert = db.prepare('INSERT INTO device_power_peaks (device_id, peak_json) VALUES (?, ?)');
    const valid = { kw: 25, observedAtMs: NOW };
    insert.run('heater', JSON.stringify({ kw: 88, observedAtMs: NOW }));
    insert.run('missing-time', JSON.stringify({ kw: 88 }));
    insert.run('bad-json', '{');
    insert.run('charger', JSON.stringify(valid));
    const capture = captureLogger();
    onTestFinished(() => capture.restore());

    expect(repository.read()).toEqual({ charger: valid });
    expect(rowCount(db)).toBe(1);
    expect(capture.findEvents('device_power_peak_dropped')).toMatchObject([
      { level: 30, deviceId: 'heater', kw: 88, reason: 'above_plausible_ceiling' },
    ]);
    expect(capture.findEvents('userdata_row_quarantined')).toMatchObject([
      { level: 50, table: 'device_power_peaks', key: 'bad-json' },
      { level: 50, table: 'device_power_peaks', key: 'missing-time' },
    ]);
  });

  it('writes nothing over a store the boot read could not see, and merges once a read lands', () => {
    // The cold-boot data-loss shape: the in-memory record is empty too, so a
    // write would make the store hold exactly that and delete every stored row.
    repository.write({ heater: { kw: 2, observedAtMs: NOW - 1000 } });
    let readable = false;
    const flaky: LearnedPowerPeakRepository = {
      ...store,
      read: () => {
        if (!readable) throw new Error('transient read failure');
        return repository.read();
      },
    };
    const state = buildState(() => flaky);

    state.load();
    expect(peaks).toEqual({});
    peaks.charger = { kw: 7, observedAtMs: NOW };
    state.persist();
    expect(repository.read()).toEqual({ heater: { kw: 2, observedAtMs: NOW - 1000 } });

    readable = true;
    peaks.charger = { kw: 7.5, observedAtMs: NOW };
    state.persist();

    // Neither side is discarded: the heater was never observed this run, the
    // charger was only observed this run.
    expect(repository.read()).toEqual({
      heater: { kw: 2, observedAtMs: NOW - 1000 },
      charger: { kw: 7.5, observedAtMs: NOW },
    });
  });

  it('writes every change through, with nothing held back for a restart to lose', () => {
    const state = buildState();
    state.load();

    peaks.heater = { kw: 2, observedAtMs: NOW };
    state.persist();
    expect(repository.read()).toEqual({ heater: { kw: 2, observedAtMs: NOW } });

    peaks.heater = { kw: 3, observedAtMs: NOW + 10_000 };
    state.persist();
    expect(repository.read()).toEqual({ heater: { kw: 3, observedAtMs: NOW + 10_000 } });
  });

  it('re-anchors a steady device in the store, not only in memory', () => {
    // The policy moves a matched anchor at most once per re-anchor interval, so
    // that is the step replayed here.
    const state = buildState();
    state.load();
    peaks.heater = { kw: 2, observedAtMs: NOW };
    state.persist();

    vi.setSystemTime(NOW + PEAK_REANCHOR_INTERVAL_MS);
    peaks.heater = { kw: 2, observedAtMs: NOW + PEAK_REANCHOR_INTERVAL_MS };
    state.persist();

    expect(repository.read()).toEqual({ heater: { kw: 2, observedAtMs: NOW + PEAK_REANCHOR_INTERVAL_MS } });
  });

  it('carries a peak whose write threw into the next write', () => {
    let failWrite = true;
    const flaky: LearnedPowerPeakRepository = {
      ...store,
      write: (next) => {
        if (failWrite) throw new Error('transient write failure');
        repository.write(next);
      },
    };
    const state = buildState(() => flaky);
    state.load();

    peaks.heater = { kw: 2, observedAtMs: NOW };
    state.persist();
    expect(repository.read()).toEqual({});

    failWrite = false;
    peaks.charger = { kw: 7, observedAtMs: NOW };
    state.persist();

    expect(repository.read()).toEqual({
      heater: { kw: 2, observedAtMs: NOW },
      charger: { kw: 7, observedAtMs: NOW },
    });
  });

  it('drops a peak whose window has closed from the store on the way out', () => {
    const state = buildState();
    state.load();
    peaks.stale = { kw: 1, observedAtMs: NOW - PEAK_WINDOW_MS - 1 };
    peaks.heater = { kw: 2, observedAtMs: NOW };

    state.persist();

    expect(repository.read()).toEqual({ heater: { kw: 2, observedAtMs: NOW } });
  });

  it('learns a lone switch-off at once when the home meter fell by about the device reading', () => {
    const state = buildState();
    state.load();

    state.learnFromWitnessedSwitchOff({ deviceId: 'charger', decidedAtMs: NOW, fallKw: 10.6, deviceDrawBeforeKw: 11 }, 'charger');

    expect(peaks.charger).toEqual({ kw: 11, observedAtMs: NOW, sourceDeviceId: 'charger' });
    expect(repository.read()).toMatchObject({ charger: { kw: 11, observedAtMs: NOW } });
  });

  it('leaves the reading to the ranking when the fall disagrees with it, or the device has none', () => {
    const state = buildState();
    state.load();

    state.learnFromWitnessedSwitchOff({ deviceId: 'charger', decidedAtMs: NOW, fallKw: 4, deviceDrawBeforeKw: 11 }, 'charger');
    state.learnFromWitnessedSwitchOff({ deviceId: 'heater', decidedAtMs: NOW, fallKw: 2 }, 'heater');

    expect(peaks).toEqual({});
    expect(repository.read()).toEqual({});
  });

  it('rewrites only the device whose peak moved', () => {
    const state = buildState();
    state.load();
    peaks.heater = { kw: 2, observedAtMs: NOW };
    peaks.charger = { kw: 7, observedAtMs: NOW };
    state.persist();
    const changesBefore = (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;

    peaks.heater = { kw: 2.5, observedAtMs: NOW + 1000 };
    state.persist();

    expect((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n - changesBefore).toBe(1);
    expect(rowCount(db)).toBe(2);
  });
});

describe('a learned-peaks boot read that failed', () => {
  let db: UserdataDatabase;
  let peaks: LearnedPeaksByDeviceId;
  let timers: TimerRegistry;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    db = openUserdataDatabase(IN_MEMORY_DATABASE);
    peaks = {};
    timers = new TimerRegistry();
  });

  afterEach(() => {
    timers.clearAll();
    db.close();
    vi.useRealTimers();
  });

  it('is retried within the minute, and the peaks of the devices that are off reach the ladder', () => {
    const repository = createLearnedPowerPeakRepository(db);
    repository.write({ heater: { kw: 2, observedAtMs: NOW - 1000 } });
    const reads = { fail: true };
    const store: LearnedPowerPeakRepository = {
      ...repository,
      read: () => {
        if (reads.fail) throw new Error('transient read failure');
        return repository.read();
      },
    };
    createLearnedPowerPeakState({
      getStructuredLogger: () => testLogger,
      getStore: () => store,
      getPeaks: () => peaks,
      deviceControl: { savedDevicePowerSources: {} },
      timers,
    }).load();
    expect(peaks).toEqual({});

    vi.advanceTimersByTime(60_000);
    expect(peaks).toEqual({});
    reads.fail = false;
    vi.advanceTimersByTime(60_000);

    expect(peaks).toEqual({ heater: { kw: 2, observedAtMs: NOW - 1000 } });
    expect(timers.has('learnedPeakReadRetry')).toBe(false);
  });
});
