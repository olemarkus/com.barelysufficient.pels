import { describe, expect, it, vi } from 'vitest';
import { ActivePlanLiveReports } from '../../lib/objectives/deferredObjectives/activePlanLiveReports';

describe('ActivePlanLiveReports', () => {
  it('projects the latest observation after a burst and cancels pending work on shutdown', async () => {
    vi.useFakeTimers();
    try {
      const snapshot = { version: 2 as const, plansByDeviceId: {} };
      const project = vi.fn(() => ({ view: snapshot, roster: { objectivesByDeviceId: {} } }));
      const reports = new ActivePlanLiveReports(() => snapshot, { project, publish: vi.fn() });
      reports.requestForObservation();
      await vi.advanceTimersByTimeAsync(500);
      reports.requestForObservation();
      expect(project).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      expect(project).toHaveBeenCalledTimes(1);
      reports.requestForObservation();
      reports.close();
      await vi.advanceTimersByTimeAsync(1000);
      expect(project).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('orders live changes without a new saved plan and pushes the same bootstrap projection', async () => {
    const snapshot = { version: 2 as const, plansByDeviceId: {} };
    const roster = { objectivesByDeviceId: {} };
    const project = vi.fn(() => ({ view: snapshot, roster }));
    const publish = vi.fn();
    const reports = new ActivePlanLiveReports(() => snapshot, { project, publish });
    const first = reports.read();

    reports.request();
    reports.request();
    await Promise.resolve();
    expect(publish).toHaveBeenCalledExactlyOnceWith(first);
    expect(project).toHaveBeenCalledTimes(2);

    project.mockReturnValue({
      view: snapshot,
      roster: { objectivesByDeviceId: { heater: {
        kind: 'temperature', enabled: true, deadlineAtMs: 9000, enforcement: 'soft', targetTemperatureC: 22,
      } } },
    });
    const next = reports.read();
    expect(next?.liveUpdate).toMatchObject({
      sessionId: first?.liveUpdate?.sessionId, sequence: 2,
    });
    reports.request();
    await Promise.resolve();
    expect(publish).toHaveBeenLastCalledWith(next);

    reports.request();
    await Promise.resolve();
    expect(publish).toHaveBeenCalledTimes(2);
  });
});
