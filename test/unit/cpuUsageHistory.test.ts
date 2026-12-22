import { CpuUsageHistory } from '../../lib/diagnostics/cpuUsageHistory';

// A reading every 5 s, each step using `pcts[i]` % of one core.
const historyWith = (pcts: number[]): { history: CpuUsageHistory; atMs: number; cpuMs: number } => {
  let atMs = 1_000;
  let cpuMs = 200;
  const history = new CpuUsageHistory({ atMs, cpuMs });
  for (const pct of pcts) {
    atMs += 5_000;
    cpuMs += (pct / 100) * 5_000;
    history.record({ atMs, cpuMs });
  }
  return { history, atMs, cpuMs };
};

describe('CpuUsageHistory', () => {
  it('reports the last 30 s in 5 s steps, oldest first, with the share over the whole window', () => {
    const { history, atMs, cpuMs } = historyWith([90, 90, 2, 4, 6, 8, 10, 12]);

    const summary = history.summarize({ atMs, cpuMs });

    expect(summary).toEqual({
      pct: 7,
      sec: 30,
      steps: [
        { fromAgoSec: 30, sec: 5, pct: 2 },
        { fromAgoSec: 25, sec: 5, pct: 4 },
        { fromAgoSec: 20, sec: 5, pct: 6 },
        { fromAgoSec: 15, sec: 5, pct: 8 },
        { fromAgoSec: 10, sec: 5, pct: 10 },
        { fromAgoSec: 5, sec: 5, pct: 12 },
      ],
    });
  });

  // Homey's check lands between readings: the part since the last one is the
  // freshest and must not be dropped.
  it('adds the part since the last reading as a shorter final step', () => {
    const { history, atMs, cpuMs } = historyWith([10, 10, 10, 10, 10, 10]);

    const summary = history.summarize({ atMs: atMs + 2_000, cpuMs: cpuMs + 1_000 });

    expect(summary?.steps.at(-1)).toEqual({ fromAgoSec: 2, sec: 2, pct: 50 });
    expect(summary?.steps[0]).toEqual({ fromAgoSec: 27, sec: 5, pct: 10 });
  });

  it('reports what it has when the history is younger than the window', () => {
    const { history, atMs, cpuMs } = historyWith([40]);

    expect(history.summarize({ atMs: atMs + 1_000, cpuMs: cpuMs + 100 })).toEqual({
      pct: 35,
      sec: 6,
      steps: [{ fromAgoSec: 6, sec: 5, pct: 40 }, { fromAgoSec: 1, sec: 1, pct: 10 }],
    });
  });

  it('has nothing to report right after it starts', () => {
    const history = new CpuUsageHistory({ atMs: 0, cpuMs: 0 });

    expect(history.summarize({ atMs: 100, cpuMs: 50 })).toBeNull();
  });

  it('reports the app-thread share independently of the process share', () => {
    const history = new CpuUsageHistory({ atMs: 0, cpuMs: 200, threadCpuMs: 100 });
    history.record({ atMs: 5_000, cpuMs: 6_200, threadCpuMs: 3_100 });

    expect(history.summarize({ atMs: 7_000, cpuMs: 7_200, threadCpuMs: 3_600 })).toEqual({
      pct: 100,
      threadPct: 50,
      sec: 7,
      steps: [
        { fromAgoSec: 7, sec: 5, pct: 120, threadPct: 60 },
        { fromAgoSec: 2, sec: 2, pct: 50, threadPct: 25 },
      ],
    });
  });

  it('omits the app-thread share when a reading is unavailable', () => {
    const history = new CpuUsageHistory({ atMs: 0, cpuMs: 0, threadCpuMs: 0 });

    expect(history.summarize({ atMs: 5_000, cpuMs: 500 })).toEqual({
      pct: 10,
      sec: 5,
      steps: [{ fromAgoSec: 5, sec: 5, pct: 10 }],
    });
  });
});
