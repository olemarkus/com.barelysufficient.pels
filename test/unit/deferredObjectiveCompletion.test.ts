import { resolveLiveCompletion } from '../../lib/objectives/deferredObjectives/activePlanDiagnosticReason';
import { reportedPlanStatus } from '../../lib/objectives/deferredObjectives/activePlanRevisionBuild';
import { planDeferredObjectiveHorizon } from '../../lib/objectives/deferredObjectives/horizonPlanner';
import { buildAllocatedTaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluationProducer';
import {
  buildUnallocatedTaskEvaluation, liveTaskPermissions,
} from '../../lib/objectives/deferredObjectives/taskEvaluationProducer';
import { describe, expect, it } from 'vitest';
import {
  assessTaskProgress, isTaskDeviceIdle, isTaskMet, recordTaskCompletion, resolveTaskCompletion, resolveTaskOutcome,
  resolveTaskRemainingWork, type LiveTaskCompletion, type TaskDeviceEvidence, type TaskRemainingWork,
} from '../../lib/objectives/deferredObjectives/taskCompletion';
import { remainingToTarget } from '../helpers/taskDiagnosticFixture';
import {
  inactiveTaskEvaluation, NO_TASK_PERMISSIONS, type TaskEvaluation,
} from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { reportTaskCompletionDiagnostic } from '../../lib/objectives/deferredObjectives/completionDiagnostic';
import type { StallEvidence } from '../../packages/contracts/src/idleClassification';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import { finalizeRecord, mergeRecord, startRecord } from '../../lib/objectives/deferredObjectives/planHistoryInProgressState';
import { applySatisfiedTaskControl } from '../../lib/objectives/deferredObjectives/diagnosticFields';
import { partialDouble } from '../helpers/partialDouble';
import { CAPACITY_ONLY_HORIZON_LIMIT } from '../helpers/powerLimitSettings';

const diagnostic = (
  { completion = { kind: 'unmet' }, ...overrides }: Partial<DeferredObjectiveDiagnostic> & {
    completion?: TaskEvaluation['completion'];
  } = {},
): DeferredObjectiveDiagnostic => {
  const resolved = partialDouble<DeferredObjectiveDiagnostic>({
    deviceId: 'heater', objectiveKind: 'temperature',
    targetValue: 65, reachableTargetValue: 65, currentValue: 61,
    progressDirection: 'increasing', reasonCode: 'planned_with_margin',
    trajectory: { kind: 'resolved', status: 'on_track' },
    ...overrides,
  });
  const inactive = inactiveTaskEvaluation(resolved.deviceId, 3_600_000, resolved.targetValue);
  const progress: TaskEvaluation['progress'] = resolved.currentValue !== null
    && resolved.progressDirection !== 'unknown' && completion.kind !== 'inactive'
    ? { kind: 'known', value: resolved.currentValue, direction: resolved.progressDirection }
    : { kind: 'unobserved' };
  const evaluation: TaskEvaluation = { ...inactive, progress, completion,
    targetControl: resolved.objectiveKind === 'temperature'
      ? { kind: 'temperature', value: resolved.targetValue } : { kind: 'none' },
  };
  return { ...resolved, evaluation: overrides.evaluation ?? evaluation };
};
const nearTarget = { classification: 'near_target_idle' as const, classifiedAgainstTargetValue: 65, temperatureGapC: 4 };
const noDeviceStop = (reachableTarget: number): TaskDeviceEvidence => ({
  reachableTarget, constraint: { kind: 'none' }, thermal: { kind: 'none' },
});
const reportedLimit = { kind: 'device_stopped', stop: { kind: 'reported_limit' } } as const;

// Exercise the evaluator's completion and its reporting projection as separate stages.
const resolvedDiagnostic = (
  diagnostic: DeferredObjectiveDiagnostic,
  evidence: StallEvidence,
  hasObservedTask: boolean,
): DeferredObjectiveDiagnostic => {
  const { evaluation } = diagnostic;
  const { progress } = evaluation;
  if (progress.kind === 'unobserved' || !hasObservedTask || evaluation.targetControl.kind !== 'temperature') {
    return reportTaskCompletionDiagnostic(diagnostic);
  }
  const completion = resolveTaskCompletion({
    currentValue: progress.value, requestedTarget: evaluation.requestedTarget, direction: progress.direction,
    remainingUnits: remainingToTarget(progress.value, evaluation.requestedTarget, progress.direction),
    device: { ...noDeviceStop(evaluation.requestedTarget), thermal: { kind: 'accepted', evidence } },
  });
  return reportTaskCompletionDiagnostic({ ...diagnostic, evaluation: { ...evaluation, completion } });
};

describe('task completion evidence', () => {
  it('accepts the observer near-target band only for previously observed temperature tasks', () => {
    expect(resolvedDiagnostic(diagnostic(), nearTarget, true).trajectory)
      .toEqual({ kind: 'resolved', status: 'satisfied' });
    expect(resolvedDiagnostic(diagnostic(), nearTarget, false).trajectory)
      .toEqual({ kind: 'resolved', status: 'on_track' });
    for (const objectiveKind of ['energy', 'ev_soc'] as const) {
      expect(resolvedDiagnostic(diagnostic({ objectiveKind }), nearTarget, true).trajectory)
        .toEqual({ kind: 'resolved', status: 'on_track' });
    }
  });

  it('keeps observer completion independent of reporting kind and columns when allocation is unavailable', () => {
    const evaluation = buildUnallocatedTaskEvaluation('heater', {
      enabled: true, kind: 'temperature', enforcement: 'soft',
      targetTemperatureC: 65, deadlineAtMs: 3_600_000,
    }, { reasonCode: null, remainingUnits: 4, currentValue: 61, progressDirection: 'increasing', completion: { kind: 'unmet' } });
    expect(evaluation.planning).toEqual({ kind: 'inactive' });
    expect(evaluation.targetControl).toEqual({ kind: 'temperature', value: 65 });
    for (const objectiveKind of ['temperature', 'ev_soc', 'energy'] as const) {
      const reported = diagnostic({
        evaluation, objectiveKind, currentValue: 80, targetValue: 80,
        reachableTargetValue: 70, reasonCode: 'objective_missing_price_horizon',
        trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_price_horizon' },
      });
      expect(resolvedDiagnostic(reported, nearTarget, true).evaluation.completion)
        .toEqual({ kind: 'accepted_near_target', evidence: nearTarget });
      expect(resolvedDiagnostic(reported, nearTarget, false).evaluation.completion)
        .toEqual({ kind: 'unmet' });
    }
  });

  it('does not treat a device internal cap as completion', () => {
    const capped = { ...nearTarget, classification: 'capped_idle' as const };
    expect(resolvedDiagnostic(diagnostic(), capped, true).trajectory)
      .toEqual({ kind: 'resolved', status: 'on_track' });
  });

  it('reopens accepted temperature completion on trusted observer exit', () => {
    const initial = startRecord(diagnostic(), 0, undefined);
    const accepted = mergeRecord(initial, resolvedDiagnostic(diagnostic(), nearTarget, true), 60_000, undefined);
    expect(accepted.satisfied).toBe(true);
    const reopened = mergeRecord(accepted, diagnostic({ currentValue: 55 }), 120_000, undefined);
    expect(reopened.satisfied).toBe(false);
    expect(reopened.metAtMs).toBeNull();
    expect(reopened.finalProgressValue).toBe(55);
  });

  it('preserves accepted completion while progress is unavailable', () => {
    const initial = startRecord(diagnostic(), 0, undefined);
    const accepted = mergeRecord(initial, resolvedDiagnostic(diagnostic(), nearTarget, true), 60_000, undefined);
    const unavailable = diagnostic({ completion: { kind: 'inactive' }, currentValue: null, reasonCode: 'objective_progress_stale', trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' } });
    expect(mergeRecord(accepted, unavailable, 120_000, undefined).satisfied).toBe(true);
  });

  it('records a car stopped at its lower charge limit as stopped, not met, keeping the requested target', () => {
    const atLimit = diagnostic({ objectiveKind: 'ev_soc', targetValue: 80, reachableTargetValue: 70, currentValue: 70,
      completion: reportedLimit });
    const started = startRecord(atLimit, 0, undefined);
    expect(started).toMatchObject({ satisfied: false, metReason: null, targetValue: 80, deviceStopped: true });
    const charging = diagnostic({ objectiveKind: 'ev_soc', targetValue: 80, reachableTargetValue: 70, currentValue: 60 });
    const merged = mergeRecord(startRecord(charging, 0, undefined), atLimit, 60_000, undefined);
    expect(merged).toMatchObject({
      satisfied: false, metAtMs: null, metReason: null, finalProgressValue: 70, deviceStopped: true,
    });
    const unplugged = diagnostic({ objectiveKind: 'ev_soc', targetValue: 80, reachableTargetValue: 70,
      currentValue: null, completion: { kind: 'inactive' } });
    expect(mergeRecord(merged, unplugged, 120_000, undefined).deviceStopped).toBe(true);
    const raised = diagnostic({ objectiveKind: 'ev_soc', targetValue: 80, reachableTargetValue: 90, currentValue: 70 });
    expect(mergeRecord(merged, raised, 180_000, undefined).deviceStopped).toBe(false);
  });
});

describe('operational task completion', () => {
  // The two answers are separate rules; a later change to one shows up here as a row change.
  const answers: Record<string, {
    completion: LiveTaskCompletion; met: boolean; idle: boolean; work: TaskRemainingWork;
  }> = {
    target_reached: { completion: { kind: 'target_reached' }, met: true, idle: false, work: 'none' },
    reported_limit: { completion: reportedLimit, met: false, idle: true, work: 'none' },
    limit_reached: {
      completion: { kind: 'device_stopped', stop: { kind: 'limit_reached' } }, met: false, idle: true, work: 'ordinary',
    },
    accepted_near_target: {
      completion: { kind: 'accepted_near_target', evidence: nearTarget }, met: true, idle: false, work: 'top_up',
    },
    unmet: { completion: { kind: 'unmet' }, met: false, idle: false, work: 'ordinary' },
    device_idle: { completion: { kind: 'device_idle' }, met: false, idle: true, work: 'ordinary' },
    inactive: { completion: { kind: 'inactive' }, met: false, idle: false, work: 'ordinary' },
  };

  it.each(Object.entries(answers))('answers whether a %s task is met, idle, and what work it has left', (
    _kind, { completion, met, idle, work },
  ) => {
    expect(isTaskMet(completion)).toBe(met);
    expect(isTaskDeviceIdle(completion)).toBe(idle);
    expect(resolveTaskRemainingWork(completion)).toBe(work);
  });

  it.each(Object.entries(answers))('gives a %s task its standing rescue grants only while it is neither met nor idle', (
    _kind, { completion, met, idle },
  ) => {
    const objective = {
      enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 65, deadlineAtMs: 3_600_000,
      rescue: { exemptFromBudget: 'always', limitLowerPriorityDevices: 'always', pauseLowerPriorityDevices: 'always' },
    } as const;
    expect(liveTaskPermissions(objective, completion)).toEqual(met || idle ? NO_TASK_PERMISSIONS
      : { budgetExempt: true, limitLowerPriority: true, pauseLowerPriority: true });
  });

  it('uses only the requested target and known progress for reaching the obligation', () => {
    expect(resolveTaskCompletion({ currentValue: 70, requestedTarget: 80, remainingUnits: 10,
      direction: 'increasing', device: noDeviceStop(80) })).toEqual({ kind: 'unmet' });
    expect(resolveTaskCompletion({ currentValue: 80, requestedTarget: 80, remainingUnits: 0,
      direction: 'increasing', device: noDeviceStop(80) })).toEqual({ kind: 'target_reached' });
    expect(resolveTaskCompletion({ currentValue: 20, requestedTarget: 22, remainingUnits: 0,
      direction: 'decreasing', device: noDeviceStop(22) })).toEqual({ kind: 'target_reached' });
  });

  it('stops a task at the device\'s reported cap below the target, and reaching the target still counts as reached', () => {
    expect(resolveTaskCompletion({ currentValue: 69, requestedTarget: 80, remainingUnits: 1,
      direction: 'increasing', device: noDeviceStop(70) })).toEqual({ kind: 'unmet' });
    expect(resolveTaskCompletion({ currentValue: 70, requestedTarget: 80, remainingUnits: 0,
      direction: 'increasing', device: noDeviceStop(70) })).toEqual(reportedLimit);
    expect(resolveTaskCompletion({ currentValue: 85, requestedTarget: 80, remainingUnits: 0,
      direction: 'increasing', device: noDeviceStop(70) })).toEqual({ kind: 'target_reached' });
  });

  it('reads a device idle at its own limit short of the target as stopped, whatever the goal', () => {
    const constraint = { kind: 'limit_reached' } as const;
    expect(resolveTaskCompletion({ currentValue: 60, requestedTarget: 80, remainingUnits: 20,
      direction: 'increasing', device: { ...noDeviceStop(80), constraint } }))
      .toEqual({ kind: 'device_stopped', stop: constraint });
    expect(resolveTaskCompletion({ currentValue: 80, requestedTarget: 80, remainingUnits: 0,
      direction: 'increasing', device: { ...noDeviceStop(80), constraint } })).toEqual({ kind: 'target_reached' });
  });

  // A stop of the device's own below any limit leaves the task unmet: delivery
  // evidence, which knows the claimed hour, the draw and PELS's own control,
  // reports it.
  it.each(['device_not_accepting', 'device_schedule'] as const)('leaves a task unmet when the device stops (%s)', (cause) => {
    expect(resolveTaskCompletion({ currentValue: 60, requestedTarget: 80, remainingUnits: 20,
      direction: 'increasing', device: { ...noDeviceStop(80), constraint: { kind: 'self_stopped', cause } } }))
      .toEqual({ kind: 'unmet' });
  });

  it('holds a car stopped at its limit at that limit, not at the requested target', () => {
    const objective = { enabled: true, kind: 'ev_soc' as const, enforcement: 'soft' as const,
      targetPercent: 80, deadlineAtMs: 3_600_000 };
    const atLimit = diagnostic({ objectiveKind: 'ev_soc', targetValue: 80, reachableTargetValue: 70, currentValue: 70 });
    expect(applySatisfiedTaskControl(atLimit, objective, true, 0).evaluation.targetControl).toEqual({
      kind: 'battery_hold', hold: { kind: 'target_reached', targetPercent: 70 },
    });
    const atTarget = diagnostic({ objectiveKind: 'ev_soc', targetValue: 80, reachableTargetValue: 80, currentValue: 80 });
    expect(applySatisfiedTaskControl(atTarget, objective, true, 0).evaluation.targetControl).toEqual({
      kind: 'battery_hold', hold: { kind: 'target_reached', targetPercent: 80 },
    });
  });

  it('settles the evaluation and live completion as device idle at the car\'s limit, with no rescue grants', () => {
    const objective = { enabled: true, kind: 'ev_soc' as const, enforcement: 'soft' as const,
      targetPercent: 80, deadlineAtMs: 3_600_000,
      rescue: { exemptFromBudget: 'always', limitLowerPriorityDevices: 'always', pauseLowerPriorityDevices: 'always' },
    } as const;
    const evaluation = buildUnallocatedTaskEvaluation('ev', objective, {
      reasonCode: null, remainingUnits: 0, currentValue: 70, progressDirection: 'increasing',
      completion: reportedLimit,
    });
    expect(evaluation).toMatchObject({ requestedTarget: 80, completion: reportedLimit, permissions: NO_TASK_PERMISSIONS });
    const report = diagnostic({ objectiveKind: 'ev_soc', targetValue: 80, evaluation });
    expect(resolveLiveCompletion(report)).toEqual({ kind: 'device_idle' });
    expect(reportTaskCompletionDiagnostic(report).trajectory).toEqual({ kind: 'resolved', status: 'on_track' });
  });

  it('accepts only eligible observer evidence covering the requested target', () => {
    expect(resolveTaskCompletion({ currentValue: 61, requestedTarget: 65, remainingUnits: 4,
      direction: 'increasing', device: { ...noDeviceStop(65), thermal: { kind: 'accepted', evidence: nearTarget } } }))
      .toEqual({ kind: 'accepted_near_target', evidence: nearTarget });
    expect(resolveTaskCompletion({ currentValue: 55, requestedTarget: 65, remainingUnits: 10,
      direction: 'increasing', device: { ...noDeviceStop(65), thermal: { kind: 'accepted',
        evidence: { ...nearTarget, classifiedAgainstTargetValue: 55 } } } })).toEqual({ kind: 'unmet' });
  });

  it('keeps tiny positive energy obligations unmet despite a satisfied allocation forecast or report', () => {
    const objective = {
      enabled: true, kind: 'energy' as const, enforcement: 'soft' as const,
      targetEnergyKWh: 1, deadlineAtMs: 3_600_000,
    };
    const plan = planDeferredObjectiveHorizon({
      powerLimit: CAPACITY_ONLY_HORIZON_LIMIT,
      nowMs: 0, objective: {
        id: 'heater:energy', kind: 'energy', enforcement: 'soft', energyNeededKWh: 0.0005,
        deadlineAtMs: objective.deadlineAtMs, deadlineMarginMs: 0, fullyReserved: false, continuousHeating: 'off', lowerRankedReserveKw: 0,
      }, steps: [], buckets: [], commitment: { kind: 'uncommitted' },
    });
    expect(plan.status).toBe('satisfied');
    const evaluation = buildAllocatedTaskEvaluation('heater', objective, {
      reasonCode: null, remainingUnits: 0.0005, currentValue: 0.9995, progressDirection: 'increasing',
      completion: { kind: 'unmet' },
    }, plan);
    expect(evaluation.completion).toEqual({ kind: 'unmet' });
    for (const status of ['satisfied', 'cannot_meet', 'on_track'] as const) {
      const report = diagnostic({ evaluation, trajectory: { kind: 'resolved', status } });
      expect(resolveLiveCompletion(report)).toEqual({ kind: 'unmet', status: 'on_track' });
      expect(reportedPlanStatus(report, plan)).toBe('on_track');
    }
    const reached = diagnostic({
      evaluation: { ...evaluation, completion: { kind: 'target_reached' } },
      trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' },
    });
    expect(resolveLiveCompletion(reached)).toEqual({ kind: 'satisfied' });
    expect(reportedPlanStatus(reached, plan)).toBe('satisfied');
    expect(resolveLiveCompletion(diagnostic({
      evaluation: { ...evaluation, planning: { kind: 'inactive' } },
    }))).toEqual({ kind: 'unavailable' });
  });

  it('records completion from the verdict independently of reporting reason codes', () => {
    const initial = startRecord(diagnostic(), 0, undefined);
    const misleadingReason = mergeRecord(initial,
      diagnostic({ reasonCode: 'objective_stalled_near_target' }), 60_000, undefined);
    expect(misleadingReason.satisfied).toBe(false);
    const accepted = mergeRecord(initial,
      diagnostic({ completion: { kind: 'accepted_near_target', evidence: nearTarget } }), 60_000, undefined);
    expect(accepted.satisfied).toBe(true);
    expect(accepted.metReason).toBe('stalled');
    const reached = startRecord(diagnostic({ currentValue: 65,
      completion: { kind: 'target_reached' }, trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_price_horizon' } }),
    60_000, undefined);
    expect(reached.satisfied).toBe(true);
  });
});

describe('goal outcome boundaries', () => {
  it('ignores temperature evidence on an energy goal even when the numeric target looks eligible', () => {
    const objective = {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 7, deadlineAtMs: 3_600_000,
      rescue: { exemptFromBudget: 'always' },
    } as const;
    const assessed = assessTaskProgress(objective, {
      reasonCode: null, remainingUnits: 0.1, currentValue: 6.9, progressDirection: 'increasing',
    }, { ...noDeviceStop(7), thermal: { kind: 'accepted', evidence: nearTarget } });
    expect(assessed.completion).toEqual({ kind: 'unmet' });
    expect(buildUnallocatedTaskEvaluation('heater', objective, assessed).permissions.budgetExempt).toBe(true);
    expect(resolveTaskOutcome({
      objectiveKind: 'energy', targetValue: 7, satisfied: false, finalProgressValue: 6.9,
      finalProgressDirection: 'increasing',
    }, 'deadline_passed', false)).toBe('met');
  });

  it('requires some energy delivered before accepting a small shortfall', () => {
    const run = startRecord(diagnostic({
      objectiveKind: 'energy', currentValue: 0, targetValue: 0.1,
    }), 0, undefined);
    expect(finalizeRecord(run, 60_000, 'replaced').outcome).toBe('replaced');
    expect(finalizeRecord(run, 60_000, 'abandoned').outcome).toBe('abandoned');
    expect(finalizeRecord(run, 3_600_000, 'deadline_passed').outcome).toBe('missed');
    expect(resolveTaskOutcome(run, 'deadline_passed', true)).toBe('device_idle');
  });

  it('reports a confirmed energy stop as idle but leaves a recovering stop missed', () => {
    const record = startRecord(diagnostic({
      objectiveKind: 'energy', currentValue: 3, targetValue: 7,
    }), 0, undefined);
    const accepted = { ...record, deliveryEvidence: {
      ...record.deliveryEvidence, energyIdle: { kind: 'accepted' as const },
    } };
    expect(finalizeRecord(accepted, 3_600_000, 'deadline_passed').outcome).toBe('device_idle');
    const recovering = { ...record, deliveryEvidence: {
      ...record.deliveryEvidence, energyIdle: { kind: 'recovering' as const, startedKWh: 3, previouslyAccepted: true },
    } };
    expect(finalizeRecord(recovering, 3_600_000, 'deadline_passed').outcome).toBe('missed');
  });

  it('records an accepted plateau only after the first observation', () => {
    const completion = { kind: 'accepted_near_target', evidence: nearTarget } as const;
    const progress = { kind: 'known', value: 61, direction: 'increasing' } as const;
    const first = recordTaskCompletion(undefined, completion, progress, 1_000);
    expect(first).toMatchObject({ satisfied: false, metAtMs: null, finalProgressValue: 61 });
    expect(recordTaskCompletion(first, completion, progress, 2_000))
      .toMatchObject({ satisfied: true, metAtMs: 2_000, metReason: 'stalled', finalProgressValue: 61 });
  });
});
