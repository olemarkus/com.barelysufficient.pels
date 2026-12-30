import { readCpuWarningJobs } from '../../lib/diagnostics/cpuWarningJobs';
import { startRuntimeSpan, traceRuntimeWork } from '../../lib/utils/runtimeTrace';

describe('readCpuWarningJobs', () => {
  let cpuMs = 0;
  /** Busy for `ms`: the clock and PELS's CPU time move together. */
  const work = (ms: number): void => {
    cpuMs += ms;
    vi.advanceTimersByTime(ms);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(process, 'cpuUsage').mockImplementation(() => ({ user: cpuMs * 1000, system: 0 }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('lists running jobs and the finished ones by CPU used, and forgets them after 30 s', async () => {
    expect(readCpuWarningJobs(Date.now())).toBeUndefined();

    traceRuntimeWork('small_job', () => work(20));
    traceRuntimeWork('big_job', () => work(900));
    traceRuntimeWork('idle_tick', () => work(1));
    await expect(traceRuntimeWork('failing_job', async () => {
      work(50);
      throw new Error('refused');
    })).rejects.toThrow('refused');
    // Waiting takes time but no CPU.
    const endWaiting = startRuntimeSpan('waiting_job');
    vi.advanceTimersByTime(5_000);
    endWaiting();
    const endRunning = startRuntimeSpan('running_job');
    work(30);

    expect(readCpuWarningJobs(Date.now())).toEqual({
      running: [{ name: 'running_job', runningMs: 30, cpuMs: 30 }],
      recent: [
        { name: 'big_job', durationMs: 900, cpuMs: 900, endedAgoMs: 5_081 },
        { name: 'failing_job', durationMs: 50, cpuMs: 50, endedAgoMs: 5_030 },
        { name: 'small_job', durationMs: 20, cpuMs: 20, endedAgoMs: 5_981 },
      ],
    });

    endRunning();
    vi.advanceTimersByTime(30_001);
    expect(readCpuWarningJobs(Date.now())).toBeUndefined();
  });

  it('ends the span and passes the error on when the work throws', () => {
    expect(() => traceRuntimeWork('throwing_job', () => {
      work(40);
      throw new Error('broken');
    })).toThrow('broken');

    const jobs = readCpuWarningJobs(Date.now());
    expect(jobs?.running).toEqual([]);
    expect(jobs?.recent).toContainEqual(expect.objectContaining({ name: 'throwing_job', cpuMs: 40 }));
  });
});
