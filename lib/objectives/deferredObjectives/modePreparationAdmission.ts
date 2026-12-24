import type { PlanInputDevice } from '../../../packages/planner-types/src/planInputDevice';
import type { PreparedModeTarget } from '../../../packages/planner-types/src/temperatureSetpoints';
import type { DeferredAdmissionDecision } from './admission';
import { resolvedTrajectoryStatus, type DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { TaskEvaluation } from './taskEvaluation';
import { isTaskSatisfied } from './taskCompletion';

const QUARTER_MS = 15 * 60 * 1000;

export type ModePreparationAdmission = {
  decision: Extract<DeferredAdmissionDecision, { kind: 'mode_preparation' | 'waiting' }>;
  claimEndsAtMs?: number;
};

function claimEnd(evaluation: TaskEvaluation, nowMs: number): number | undefined {
  const { planning } = evaluation;
  const availablePowerEndMs = (Math.floor(nowMs / QUARTER_MS) + 1) * QUARTER_MS;
  if (planning.kind === 'allocated') {
    if (planning.plan.currentHourClaim === 'claimed') {
      const id = planning.plan.currentBucket?.bucketId;
      const bucket = planning.plan.plannedBuckets.find((entry) => entry.id === id);
      return Math.min(evaluation.deadlineAtMs, bucket?.endMs ?? availablePowerEndMs);
    }
    if (planning.plan.runsOnAvailablePower !== true) return undefined;
  } else if (planning.kind !== 'learning'
    && !(planning.kind === 'awaiting_prices' && planning.device === 'running')) {
    return undefined;
  }
  if (isTaskSatisfied(evaluation.completion)) return undefined;
  // A learning or latest-start attempt lasts no longer than this control interval.
  return Math.min(evaluation.deadlineAtMs, availablePowerEndMs);
}

/** Preparation only asks a heater with standing authority for a higher setpoint. */
export function resolveModePreparationAdmission(
  diagnostic: DeferredObjectiveDiagnostic,
  device: PlanInputDevice | undefined,
  nowMs: number,
): ModePreparationAdmission | undefined {
  const { evaluation } = diagnostic;
  if (!diagnostic.preparation || evaluation.targetControl.kind !== 'temperature'
    || !device?.control.commandAuthority || !device.control.managed || device.externalOffHoldActive) return undefined;
  // Keep the observed setpoint between revisions without extending the old preparation claim.
  if (evaluation.planning.kind === 'awaiting_plan' && evaluation.planning.device === 'replanning') {
    return { decision: { kind: 'waiting', budgetExempt: false } };
  }
  const { scheduleId, atMs, mode, occurrenceKey } = diagnostic.preparation;
  const status = resolvedTrajectoryStatus(diagnostic);
  const atRisk = status === 'at_risk' || status === 'cannot_meet';
  const target: PreparedModeTarget = {
    scheduleId, atMs, mode, at: occurrenceKey.slice(11), targetC: evaluation.targetControl.value,
  };
  const until = claimEnd(evaluation, nowMs);
  if (until !== undefined && until > nowMs) {
    return {
      decision: {
        kind: 'mode_preparation', budgetExempt: false,
        temperature: { kind: 'claimed', target: atRisk ? { ...target, atRisk: true } : target },
      },
      claimEndsAtMs: until,
    };
  }
  return atRisk ? {
    decision: {
      kind: 'mode_preparation', budgetExempt: false,
      temperature: { kind: 'unclaimed_at_risk', target: { ...target, atRisk: true } },
    },
  } : undefined;
}
