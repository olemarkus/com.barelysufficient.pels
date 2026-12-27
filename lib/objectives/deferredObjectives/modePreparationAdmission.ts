import type { PlanInputDevice } from '../../../packages/planner-types/src/planInputDevice';
import type { PreparedModeTarget } from '../../../packages/planner-types/src/temperatureSetpoints';
import { ORDINARY_CONTROL, type DeferredAdmissionDecision } from './admission';
import { resolvedTrajectoryStatus, type DeferredObjectiveDiagnostic } from './diagnosticTypes';
import { resolveEvaluationClaimEnd } from './temperatureClaim';

const isClaimedNow = (until: number | undefined, nowMs: number): boolean => until !== undefined && until > nowMs;

/** Preparation only asks a heater with standing authority for a higher setpoint. */
export function resolveModePreparationAdmission(
  diagnostic: DeferredObjectiveDiagnostic,
  device: PlanInputDevice | undefined,
  nowMs: number,
  claimedUntilMs?: number,
): Extract<DeferredAdmissionDecision, { kind: 'mode_preparation' | 'ordinary' | 'waiting' }> | undefined {
  const { evaluation } = diagnostic;
  if (!diagnostic.preparation || evaluation.targetControl.kind !== 'temperature'
    || !device?.control.commandAuthority || !device.control.managed || device.externalOffHoldActive) return undefined;
  // Keep the observed setpoint between revisions without extending the old preparation claim.
  if (evaluation.planning.kind === 'awaiting_plan' && evaluation.planning.device === 'replanning') {
    return { kind: 'waiting', budgetExempt: false };
  }
  const { scheduleId, atMs, mode, occurrenceKey } = diagnostic.preparation;
  const status = resolvedTrajectoryStatus(diagnostic);
  const atRisk = status === 'at_risk' || status === 'cannot_meet';
  const target: PreparedModeTarget = {
    scheduleId, atMs, mode, at: occurrenceKey.slice(11), targetC: evaluation.targetControl.value,
  };
  if (isClaimedNow(claimedUntilMs ?? resolveEvaluationClaimEnd(evaluation, nowMs), nowMs)) {
    return {
      kind: 'mode_preparation', budgetExempt: false,
      temperature: { kind: 'claimed', target: atRisk ? { ...target, atRisk: true } : target },
    };
  }
  if (atRisk) return {
    ...ORDINARY_CONTROL,
    temperature: { kind: 'unclaimed_at_risk', target: { ...target, atRisk: true } },
  };
  return evaluation.planning.kind === 'allocated' ? ORDINARY_CONTROL : undefined;
}
