import { computeDynamicSoftLimit, computeShortfallThreshold } from '../../lib/plan/planBudget';
import { getHourBucketKey } from '../../lib/utils/hourBuckets';

describe('shortfall threshold', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses hard cap budget, not soft margin budget', () => {
    const nowMs = Date.UTC(2025, 0, 15, 12, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);

    const bucketKey = getHourBucketKey(nowMs);
    const threshold = computeShortfallThreshold(
      { limitKw: 10, marginKw: 2, periodMinutes: 60 },
      { buckets: { [bucketKey]: 0 } },
      nowMs,
    );

    // At the start of the hour with no usage, threshold should match hard cap.
    expect(threshold).toBeCloseTo(10, 6);
  });

  it('tracks remaining hourly hard-cap energy budget', () => {
    const nowMs = Date.UTC(2025, 0, 15, 12, 30, 0);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);

    const bucketKey = getHourBucketKey(nowMs);
    const threshold = computeShortfallThreshold(
      { limitKw: 10, marginKw: 2, periodMinutes: 60 },
      { buckets: { [bucketKey]: 4 } },
      nowMs,
    );

    // With 4 kWh already used and 30 minutes left:
    // remaining = 10 - 4 = 6 kWh, threshold = 6 / 0.5h = 12 kW.
    expect(threshold).toBeCloseTo(12, 6);
  });

  it('never falls below the quarter pace in the last seconds of a 15-minute period', () => {
    const settings = { limitKw: 10, marginKw: 0.2, periodMinutes: 15 as const };
    const quarterStartMs = Date.UTC(2025, 0, 15, 12, 0);
    const drainStart = { drawKw: 0, minutesRemaining: 10 };
    for (const secondsLeft of [10, 4]) {
      const nowMs = quarterStartMs + 15 * 60_000 - secondsLeft * 1000;
      const tracker = {
        lastTimestamp: nowMs,
        capacityQuarter: { startMs: quarterStartMs, energyKWh: 2.42, trackedMs: nowMs - quarterStartMs },
      };
      const paceKw = computeDynamicSoftLimit(settings, tracker, nowMs, drainStart).allowedKw;
      const threshold = computeShortfallThreshold(settings, tracker, nowMs);

      // Pace: 0.03 kWh over at least 10 s is 10.8 kW, capped at the 9.8 kW sustainable rate.
      expect(paceKw).toBeCloseTo(9.8, 6);
      // Hard cap: 2.5 - 2.42 = 0.08 kWh over the same 10 s floor => 28.8 kW.
      expect(threshold).toBeCloseTo(28.8, 6);
      expect(threshold).toBeGreaterThanOrEqual(paceKw);
    }
  });

  it('never falls below the hourly pace in the last seconds of an hour', () => {
    // A zero safety margin leaves no gap between the hard cap and the pace's budget.
    const settings = { limitKw: 10, marginKw: 0, periodMinutes: 60 as const };
    const nowMs = Date.UTC(2025, 0, 15, 12, 59, 57);
    const tracker = { buckets: { [getHourBucketKey(nowMs)]: 9.94 } };
    const paceKw = computeDynamicSoftLimit(settings, tracker, nowMs, { drawKw: 10, minutesRemaining: 10 }).allowedKw;
    const threshold = computeShortfallThreshold(settings, tracker, nowMs);

    // Pace: the drain ceiling at the 10 kW sustainable rate binds the 72 kW burst rate.
    expect(paceKw).toBeCloseTo(10, 6);
    // Hard cap: 0.06 kWh over the 3 s actually left => 72 kW.
    expect(threshold).toBeCloseTo(72, 6);
    expect(threshold).toBeGreaterThanOrEqual(paceKw);
  });
});
