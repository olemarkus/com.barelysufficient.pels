import {
  resetMockHomey,
  MockDevice,
  MockDriver,
  setMockDrivers,
} from '../mocks/homey';
import { createApp, cleanupApps, getStoredPowerTrackerForTests } from '../utils/appTestUtils';
import {
  getUtcDayOfWeek,
  aggregateAndPruneHistory,
  bookPowerSample,
  HOURLY_RETENTION_DAYS,
  recordPowerSample,
  type PowerTrackerState,
} from '../../lib/power/tracker';
import {
  getHourBucketKey,
  truncateToUtcHour,
} from '../../lib/utils/hourBuckets';
import {
  getDateKeyInTimeZone,
  getZonedParts,
} from '../../packages/shared-domain/src/utils/dateUtils';

// Use fake timers to control throttling, but keep real Date behavior
vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'] });

describe('power tracker integration', () => {
  beforeEach(() => {
    resetMockHomey();
    setMockDrivers({
      driverA: new MockDriver('driverA', [new MockDevice('dev-1', 'Heater', ['onoff'])]),
    });
    vi.clearAllTimers();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
  });

  it('accumulates kWh from W samples correctly', async () => {
    const app = createApp();
    await app.onInit();

    // Use current time to avoid aggregation pruning (data older than 30 days is aggregated)
    const now = Date.now();
    const start = now - (now % (60 * 60 * 1000)); // Align to hour boundary
    // 1 kW for 30 minutes => 0.5 kWh
    await app['powerSamplePipeline'].recordPowerSample(1000, start);
    await app['powerSamplePipeline'].recordPowerSample(1000, start + 30 * 60 * 1000);

    const bucketKey = getHourBucketKey(start);
    vi.advanceTimersByTime(60000);
    const state = getStoredPowerTrackerForTests();
    expect(state).not.toBeNull();
    expect(state?.buckets?.[bucketKey]).toBeCloseTo(0.5, 3);
  });


  it('aggregates old hourly data into daily totals', async () => {
    const app = createApp();
    await app.onInit();

    // Create data that is 35 days old (older than 30-day hourly retention)
    const now = Date.now();
    const oldTimestamp = now - (35 * 24 * 60 * 60 * 1000); // 35 days ago
    const oldHourStart = truncateToUtcHour(oldTimestamp);
    const oldBucketKey = new Date(oldHourStart).toISOString();
    // Mock Homey reports Europe/Oslo, so the runtime now keys dailyTotals and
    // hourlyAverages by the local calendar date / hour, not by UTC.
    const oldDateKey = getDateKeyInTimeZone(new Date(oldHourStart), 'Europe/Oslo');

    // Manually set old data in powerTracker
    app.mainTracker.adopt({
      buckets: {
        [oldBucketKey]: 1.5, // 1.5 kWh
      },
      dailyTotals: {},
      hourlyAverages: {},
    });

    // Call prunePowerTrackerHistory which triggers aggregation
    app.mainTracker.prune();

    const state = getStoredPowerTrackerForTests();
    expect(state).not.toBeNull();

    // Old hourly bucket should be removed
    expect(state?.buckets?.[oldBucketKey]).toBeUndefined();

    // Should be aggregated into daily totals
    expect(state?.dailyTotals?.[oldDateKey]).toBeCloseTo(1.5, 3);

    // Should be in hourly averages pattern. Weekday is derived from the local date key
    // (date-label weekday is identical whether we parse it as UTC or local midnight).
    // Hour-of-day comes from the Homey-local hour the sample actually fell in.
    const date = new Date(oldHourStart);
    const localHour = getZonedParts(date, 'Europe/Oslo').hour;
    const localDayOfWeek = new Date(`${oldDateKey}T00:00:00.000Z`).getUTCDay();
    const patternKey = `${localDayOfWeek}_${localHour}`;
    void getUtcDayOfWeek;
    expect(state?.hourlyAverages?.[patternKey]).toBeDefined();
    expect(state?.hourlyAverages?.[patternKey].sum).toBeCloseTo(1.5, 3);
    expect(state?.hourlyAverages?.[patternKey].count).toBe(1);
  });

  it('keeps recent hourly data without aggregation', async () => {
    const app = createApp();
    await app.onInit();

    // Create data that is 5 days old (within 30-day retention)
    const now = Date.now();
    const recentTimestamp = now - (5 * 24 * 60 * 60 * 1000); // 5 days ago
    const recentHourStart = truncateToUtcHour(recentTimestamp);
    const recentBucketKey = new Date(recentHourStart).toISOString();

    app.mainTracker.adopt({
      buckets: {
        [recentBucketKey]: 2.0,
      },
      dailyTotals: {},
      hourlyAverages: {},
    });

    // Pruning shouldn't affect recent buckets
    app.mainTracker.prune();

    const state = getStoredPowerTrackerForTests();
    expect(state).not.toBeNull();

    // Recent hourly bucket should still exist
    expect(state?.buckets?.[recentBucketKey]).toBeCloseTo(2.0, 3);
  });

  it('resets sampling when lastTimestamp looks like seconds', async () => {
    const state = {
      lastTimestamp: 1700000000,
      lastPowerW: 500,
      buckets: {},
    };
    const saveState = vi.fn();
    const rebuildPlanFromCache = vi.fn();
    const nowMs = 1700000000000;

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 1000,
      nowMs,

      rebuildPlanFromCache,
      saveState,
    });

    expect(saveState).toHaveBeenCalledTimes(1);
    const saved = saveState.mock.calls[0][0];
    expect(saved.lastTimestamp).toBe(nowMs);
    expect(saved.lastPowerW).toBe(1000);
    expect(saved.buckets).toEqual({});
    expect(rebuildPlanFromCache).toHaveBeenCalledTimes(1);
  });

  it('splits energy across hour boundary when samples are delayed', async () => {
    const state = {};
    const saveState = (nextState: PowerTrackerState) => Object.assign(state, nextState);
    const rebuildPlanFromCache = vi.fn();
    const start = Date.UTC(2025, 0, 1, 0, 50, 0);

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 3600,
      nowMs: start,

      rebuildPlanFromCache,
      saveState,
    });

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 3600,
      nowMs: start + 20 * 60 * 1000,

      rebuildPlanFromCache,
      saveState,
    });

    const bucket0 = new Date(Date.UTC(2025, 0, 1, 0, 0, 0)).toISOString();
    const bucket1 = new Date(Date.UTC(2025, 0, 1, 1, 0, 0)).toISOString();
    const snapshot = state as PowerTrackerState & Record<string, unknown>;
    expect(snapshot.buckets?.[bucket0]).toBeCloseTo(0.6, 3);
    expect(snapshot.buckets?.[bucket1]).toBeCloseTo(0.6, 3);
  });

  it('splits net-import energy across quarter-hour boundaries', async () => {
    const state: PowerTrackerState = {};
    const saveState = (nextState: PowerTrackerState) => Object.assign(state, nextState);
    const rebuildPlanFromCache = vi.fn();
    const start = Date.UTC(2025, 0, 1, 0, 10);

    for (const minutes of [0, 10, 20]) {
      await recordPowerSample({
        managedDraw: { totalW: 0, loadKey: 0 },
        generationSegments: [],
        timeZone: 'UTC',
        state,
        currentPowerW: 3_600,
        nowMs: start + minutes * 60 * 1000,
        rebuildPlanFromCache,
        saveState,
      });
    }

    expect(state.capacityMonthlyPeak).toEqual({ monthKey: '2025-01', peakKw: expect.closeTo(3.6, 6) });
    expect(state.capacityQuarter).toEqual({
      startMs: Date.UTC(2025, 0, 1, 0, 30),
      energyKWh: 0,
      trackedMs: 0,
    });
  });

  describe('the month peak across a gap in the readings', () => {
    const MINUTE_MS = 60 * 1000;
    const START_MS = Date.UTC(2025, 0, 1, 12, 0);
    const SPIKE_MS = START_MS + 37 * MINUTE_MS;
    const book = (state: PowerTrackerState, currentPowerW: number, nowMs: number) => (
      bookPowerSample({
        managedDraw: { totalW: 0, loadKey: 0 }, generationSegments: [], timeZone: 'UTC', state, currentPowerW, nowMs,
      })
    );
    /** A steady 2 kW home read every minute, whose readings stop on an 11 kW spike for `gapMinutes`. */
    const afterGap = (gapMinutes: number): PowerTrackerState => {
      let state: PowerTrackerState = {};
      for (let atMs = START_MS; atMs < SPIKE_MS; atMs += MINUTE_MS) state = book(state, 2_000, atMs);
      return book(book(state, 11_000, SPIKE_MS), 2_000, SPIKE_MS + gapMinutes * MINUTE_MS);
    };

    it.each([12, 20, 40, 300])('is not raised by a spike the readings stopped on for %s minutes', (gapMinutes) => {
      let state = afterGap(gapMinutes);
      for (let minute = 1; minute <= 15; minute += 1) {
        state = book(state, 2_000, SPIKE_MS + (gapMinutes + minute) * MINUTE_MS);
      }
      expect(state.capacityMonthlyPeak?.peakKw).toBeCloseTo(2, 6);
    });

    it('holds the last reading across a shorter wait', () => {
      // 7 minutes at 2 kW, then 8 held at 11 kW.
      expect(afterGap(11).capacityMonthlyPeak?.peakKw).toBeCloseTo((7 * 2 + 8 * 11) / 15, 6);
    });

    it('keeps the held energy and coverage of the active quarter for control', () => {
      // The gap ends 5 minutes into the 13:00 quarter.
      const { capacityQuarter } = afterGap(28);
      expect(capacityQuarter).toMatchObject({
        startMs: START_MS + 60 * MINUTE_MS, trackedMs: 5 * MINUTE_MS, spansSilentGap: true,
      });
      expect(capacityQuarter?.energyKWh).toBeCloseTo(11 * (5 / 60), 6);
    });

    it('counts full quarters again after the gap', () => {
      let state = afterGap(28);
      for (let minute = 1; minute <= 25; minute += 1) {
        state = book(state, 5_000, SPIKE_MS + (28 + minute) * MINUTE_MS);
      }
      expect(state.capacityMonthlyPeak?.peakKw).toBeCloseTo(5, 6);
    });
  });

  it('tracks controlled and uncontrolled buckets when provided', async () => {
    const state = {};
    const saveState = (nextState: PowerTrackerState) => Object.assign(state, nextState);
    const rebuildPlanFromCache = vi.fn();
    const start = Date.UTC(2025, 0, 1, 0, 0, 0);

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 1000,
      controlledPowerW: 600,
      nowMs: start,

      rebuildPlanFromCache,
      saveState,
    });

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 1000,
      controlledPowerW: 600,
      nowMs: start + 30 * 60 * 1000,

      rebuildPlanFromCache,
      saveState,
    });

    const bucketKey = new Date(Date.UTC(2025, 0, 1, 0, 0, 0)).toISOString();
    const snapshot = state as PowerTrackerState & Record<string, unknown>;
    expect(snapshot.controlledBuckets?.[bucketKey]).toBeCloseTo(0.3, 3);
    expect(snapshot.uncontrolledBuckets?.[bucketKey]).toBeCloseTo(0.2, 3);
  });

  it('tracks exempt buckets when provided', async () => {
    const state = {};
    const saveState = (nextState: PowerTrackerState) => Object.assign(state, nextState);
    const rebuildPlanFromCache = vi.fn();
    const start = Date.UTC(2025, 0, 1, 0, 0, 0);

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 1000,
      exemptPowerW: 400,
      nowMs: start,

      rebuildPlanFromCache,
      saveState,
    });

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 1000,
      exemptPowerW: 400,
      nowMs: start + 30 * 60 * 1000,

      rebuildPlanFromCache,
      saveState,
    });

    const bucketKey = new Date(Date.UTC(2025, 0, 1, 0, 0, 0)).toISOString();
    const snapshot = state as PowerTrackerState & Record<string, unknown>;
    expect(snapshot.exemptBuckets?.[bucketKey]).toBeCloseTo(0.2, 3);
  });

  it('tracks per-device measured buckets when provided on both samples', async () => {
    const state = {};
    const saveState = (nextState: PowerTrackerState) => Object.assign(state, nextState);
    const rebuildPlanFromCache = vi.fn();
    const start = Date.UTC(2025, 0, 1, 0, 0, 0);

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 2000,
      currentDevicePowerWById: { heater: 1200, ev: 0 },
      nowMs: start,

      rebuildPlanFromCache,
      saveState,
    });

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 2000,
      currentDevicePowerWById: { heater: 1200, ev: 0 },
      nowMs: start + 30 * 60 * 1000,

      rebuildPlanFromCache,
      saveState,
    });

    const bucketKey = new Date(Date.UTC(2025, 0, 1, 0, 0, 0)).toISOString();
    const snapshot = state as PowerTrackerState & Record<string, unknown>;
    expect(snapshot.deviceBuckets?.heater[bucketKey]).toBeCloseTo(0.6, 3);
    expect(snapshot.deviceBuckets?.ev[bucketKey]).toBe(0);
    expect(snapshot.lastDevicePowerWById).toEqual({ heater: 1200, ev: 0 });
  });

  it('splits per-device measured buckets across hour boundaries', async () => {
    const state = {};
    const saveState = (nextState: PowerTrackerState) => Object.assign(state, nextState);
    const rebuildPlanFromCache = vi.fn();
    const start = Date.UTC(2025, 0, 1, 0, 50, 0);

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 2000,
      currentDevicePowerWById: { heater: 1800 },
      nowMs: start,

      rebuildPlanFromCache,
      saveState,
    });

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 2000,
      currentDevicePowerWById: { heater: 1800 },
      nowMs: start + 20 * 60 * 1000,

      rebuildPlanFromCache,
      saveState,
    });

    const bucket0 = new Date(Date.UTC(2025, 0, 1, 0, 0, 0)).toISOString();
    const bucket1 = new Date(Date.UTC(2025, 0, 1, 1, 0, 0)).toISOString();
    const snapshot = state as PowerTrackerState & Record<string, unknown>;
    expect(snapshot.deviceBuckets?.heater[bucket0]).toBeCloseTo(0.3, 3);
    expect(snapshot.deviceBuckets?.heater[bucket1]).toBeCloseTo(0.3, 3);
  });

  it('does not infer per-device buckets when current measured evidence is missing', async () => {
    const state = {};
    const saveState = (nextState: PowerTrackerState) => Object.assign(state, nextState);
    const rebuildPlanFromCache = vi.fn();
    const start = Date.UTC(2025, 0, 1, 0, 0, 0);

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 2000,
      currentDevicePowerWById: { heater: 1200 },
      nowMs: start,

      rebuildPlanFromCache,
      saveState,
    });

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 2000,
      currentDevicePowerWById: {},
      nowMs: start + 30 * 60 * 1000,

      rebuildPlanFromCache,
      saveState,
    });

    const snapshot = state as PowerTrackerState & Record<string, unknown>;
    expect(snapshot.deviceBuckets?.heater).toBeUndefined();
    expect(snapshot.lastDevicePowerWById).toEqual({});
  });

  it('omits per-device buckets when no measured device energy is retained', async () => {
    const state = {};
    const saveState = (nextState: PowerTrackerState) => Object.assign(state, nextState);
    const rebuildPlanFromCache = vi.fn();
    const start = Date.UTC(2025, 0, 1, 0, 0, 0);

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 2000,
      nowMs: start,

      rebuildPlanFromCache,
      saveState,
    });

    await recordPowerSample({
      managedDraw: { totalW: 0, loadKey: 0 },
      generationSegments: [],
      timeZone: 'UTC',
      state,
      currentPowerW: 2000,
      nowMs: start + 30 * 60 * 1000,

      rebuildPlanFromCache,
      saveState,
    });

    expect((state as Record<string, unknown>).deviceBuckets).toBeUndefined();
  });

  it('prunes old per-device measured buckets', () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2025, 1, 15, 0, 0, 0);
      vi.setSystemTime(now);
      const freshBucket = new Date(now - 2 * 60 * 60 * 1000).toISOString();
      const staleBucket = new Date(now - 40 * 24 * 60 * 60 * 1000).toISOString();

      const pruned = aggregateAndPruneHistory({
        buckets: { [freshBucket]: 1 },
        deviceBuckets: {
          heater: { [freshBucket]: 0.5, [staleBucket]: 1.2 },
          ev: { [staleBucket]: 2 },
        },
        lastDevicePowerWById: { heater: 1200, ev: 0 },
      }, 'UTC');

      expect(pruned.deviceBuckets).toEqual({ heater: { [freshBucket]: 0.5 } });
      expect(pruned.lastDevicePowerWById).toEqual({ heater: 1200, ev: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a boundary day once per weekday/hour slot across two prune runs', () => {
    vi.useFakeTimers();
    try {
      // A single calendar day whose hours age out of the hourly window across
      // two prune runs must contribute count +1 (not +2) per weekday/hour slot. The
      // old dense 0..23 loop incremented every slot's count on every run, inflating the
      // divisor with zero-sum entries and biasing typical-day averages low.
      const dayStart = Date.UTC(2025, 0, 6, 0, 0, 0); // Monday
      const hour = (h: number) => new Date(dayStart + h * 60 * 60 * 1000).toISOString();
      const thirtyDaysMs = HOURLY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
      const dayOfWeek = new Date('2025-01-06T00:00:00.000Z').getUTCDay();

      // Run 1: only hours 0 and 1 have aged past the retention threshold.
      vi.setSystemTime(dayStart + 2 * 60 * 60 * 1000 + thirtyDaysMs);
      const firstRun = aggregateAndPruneHistory({
        buckets: { [hour(0)]: 1, [hour(1)]: 2, [hour(2)]: 3, [hour(3)]: 4 },
        dailyTotals: {},
        hourlyAverages: {},
      }, 'UTC');

      expect(firstRun.hourlyAverages![`${dayOfWeek}_0`]).toEqual({ sum: 1, count: 1 });
      expect(firstRun.hourlyAverages![`${dayOfWeek}_1`]).toEqual({ sum: 2, count: 1 });
      // Hours not yet aged out must not have a count contribution yet.
      expect(firstRun.hourlyAverages![`${dayOfWeek}_2`]).toBeUndefined();

      // Run 2: clock advances so hours 2 and 3 now age out too, fed the persisted state.
      vi.setSystemTime(dayStart + 4 * 60 * 60 * 1000 + thirtyDaysMs);
      const secondRun = aggregateAndPruneHistory({
        buckets: firstRun.buckets,
        dailyTotals: firstRun.dailyTotals,
        hourlyAverages: firstRun.hourlyAverages,
      }, 'UTC');

      // Each hour slot contributed exactly once total — no zero-sum double counting.
      expect(secondRun.hourlyAverages![`${dayOfWeek}_0`]).toEqual({ sum: 1, count: 1 });
      expect(secondRun.hourlyAverages![`${dayOfWeek}_1`]).toEqual({ sum: 2, count: 1 });
      expect(secondRun.hourlyAverages![`${dayOfWeek}_2`]).toEqual({ sum: 3, count: 1 });
      expect(secondRun.hourlyAverages![`${dayOfWeek}_3`]).toEqual({ sum: 4, count: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits per-device buckets when pruning removes every device bucket', () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2025, 1, 15, 0, 0, 0);
      vi.setSystemTime(now);
      const staleBucket = new Date(now - 40 * 24 * 60 * 60 * 1000).toISOString();

      const pruned = aggregateAndPruneHistory({
        buckets: {},
        deviceBuckets: {
          heater: { [staleBucket]: 1.2 },
          ev: { [staleBucket]: 2 },
        },
      }, 'UTC');

      expect(pruned.deviceBuckets).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
