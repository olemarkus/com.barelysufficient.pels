import { inactiveTaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { emitDeferredObjectiveLifecycleTransitions } from '../../lib/objectives/deferredObjectives';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticsBridge';

const baseDiagnostic = ({ deadlineAtMs = 1_700_000_000_000, ...overrides }: Partial<DeferredObjectiveDiagnostic> & {
  deadlineAtMs?: number;
  deviceId: string;
  trajectory: DeferredObjectiveDiagnostic['trajectory'];
}): DeferredObjectiveDiagnostic => ({
  deviceName: 'Boiler',
  objectiveId: `${overrides.deviceId}:temperature`,
  objectiveKind: 'temperature',
  progressDirection: 'increasing',
  enforcement: 'soft',
  reasonCode: overrides.reasonCode ?? 'objective_invalid_deadline',
  currentValue: 50,
  targetValue: 55,
  evaluation: inactiveTaskEvaluation(overrides.deviceId, deadlineAtMs, 55),
  deadlineLocalTime: '07:00',
  energyNeededKWh: 1.5,
  kWhPerUnitBanded: 0.3,
  rateConfidence: null,
  horizonBucketCount: 1,
  ...overrides,
} as DeferredObjectiveDiagnostic);

const emitLifecycle = (params: {
  diagnostics: DeferredObjectiveDiagnostic[];
  nowMs: number;
  onDeadlineReached?: (
    deviceId: string,
    deadlineAtMs: number,
    nowMs: number,
  ) => void;
  onFallbackInactive?: (deviceId: string) => void;
}): void => {
  emitDeferredObjectiveLifecycleTransitions(params.diagnostics, new Set(), params.nowMs, params);
};

describe('emitDeferredObjectiveLifecycleTransitions', () => {
  it('fires onDeadlineReached (deviceId, deadlineAtMs, nowMs) once the deadline has passed', () => {
    // Regression: the clock-driven terminal disable. Before this, a cap-off
    // device on a missed deadline in power_source=flow mode was left running —
    // the auto-disable removed the diagnostic before the next sparse plan cycle
    // could emit the terminal shed_release. The lifecycle clock now drives the
    // ending (release + gated disarm); the app callback gets deadlineAtMs/nowMs
    // so it can grace-bound the disarm while the release settles.
    const onDeadlineReached = vi.fn();
    const diag = baseDiagnostic({ deviceId: 'heater-1', trajectory: { kind: 'resolved', status: 'at_risk' }, deadlineAtMs: 1_000 });

    emitLifecycle({ diagnostics: [diag], nowMs: 999, onDeadlineReached });
    expect(onDeadlineReached).not.toHaveBeenCalled();

    emitLifecycle({ diagnostics: [diag], nowMs: 1_000, onDeadlineReached });
    expect(onDeadlineReached).toHaveBeenCalledWith('heater-1', 1_000, 1_000);
  });

  it('routes EV tasks through the same smart-task-neutral deadline hook', () => {
    const onDeadlineReached = vi.fn();
    const diag = baseDiagnostic({
      deviceId: 'ev-1',
      trajectory: { kind: 'resolved', status: 'cannot_meet' },
      objectiveKind: 'ev_soc',
      deadlineAtMs: 1_000,
    });

    emitLifecycle({ diagnostics: [diag], nowMs: 2_000, onDeadlineReached });
    expect(onDeadlineReached).toHaveBeenCalledWith('ev-1', 1_000, 2_000);
  });

  // Only the deadline ends a task: a satisfied one keeps governing its device
  // through admission until then (owner ruling 2026-10-17).
  it('owns no fallback for a satisfied task before its deadline, and ends it at the deadline', () => {
    const onFallbackInactive = vi.fn();
    const onDeadlineReached = vi.fn();
    const diag = baseDiagnostic({
      deviceId: 'heater-1',
      trajectory: { kind: 'resolved', status: 'satisfied' },
      deadlineAtMs: 1_000,
    });

    emitLifecycle({ diagnostics: [diag], nowMs: 999, onFallbackInactive, onDeadlineReached });
    expect(onFallbackInactive).toHaveBeenCalledWith('heater-1');
    expect(onDeadlineReached).not.toHaveBeenCalled();

    emitLifecycle({ diagnostics: [diag], nowMs: 1_000, onFallbackInactive, onDeadlineReached });
    expect(onDeadlineReached).toHaveBeenCalledWith('heater-1', 1_000, 1_000);
    expect(onFallbackInactive).toHaveBeenCalledTimes(1);
  });

  it('invokes onDeadlineReached once the deadline has passed (any non-trivial status)', () => {
    const reached: string[] = [];
    const onDeadlineReached = (deviceId: string) => { reached.push(deviceId); };

    const diag = baseDiagnostic({
      deviceId: 'heater-1',
      trajectory: { kind: 'resolved', status: 'at_risk' },
      deadlineAtMs: 1_000,
    });
    // Pre-deadline: no callback.
    emitLifecycle({ diagnostics: [diag], nowMs: 999, onDeadlineReached });
    expect(reached).toEqual([]);
    // Deadline reached: callback fires each post-deadline tick (the app callback
    // gates the actual disarm on the release settling), so we only assert here
    // that the first post-deadline tick triggers it.
    emitLifecycle({ diagnostics: [diag], nowMs: 1_000, onDeadlineReached });
    expect(reached[0]).toBe('heater-1');
  });

  it('invokes onDeadlineReached for a satisfied-at-deadline objective (so the app callback can disarm it)', () => {
    // Regression for the case where a device reaches its target before the
    // deadline and remains 'satisfied' as the deadline passes. The previous
    // gating on deadlineJustPassed (which is false for satisfied) skipped the
    // ending hook; now it fires on any post-deadline diagnostic regardless of
    // status branch so the app callback disarms it.
    const reached: string[] = [];
    const onDeadlineReached = (deviceId: string) => { reached.push(deviceId); };

    const satisfied = baseDiagnostic({
      deviceId: 'heater-1',
      trajectory: { kind: 'resolved', status: 'satisfied' },
      deadlineAtMs: 1_000,
    });
    emitLifecycle({ diagnostics: [satisfied], nowMs: 999, onDeadlineReached });
    expect(reached).toEqual([]);
    emitLifecycle({ diagnostics: [satisfied], nowMs: 1_500, onDeadlineReached });
    expect(reached).toEqual(['heater-1']);
  });
});
