import type { DeferredObjectivePreparationOrigin } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { StoredObjectiveEntry } from './goalIdentity';
import type { TaskEvaluation } from './taskEvaluation';
import type { TaskEvaluationReport } from './taskEvaluationReport';
import { isTaskMet } from './taskCompletion';

// The setpoint a device's Smart task decides right now, whichever goal claims it:
// a user goal and a mode preparation are the same here. The thermostat owner
// writes it, and under "Save as current mode target" the write fence admits it
// and an outside change while it decides is not saved as the mode target
// (`ObservedTemperatureModeUpdates`).

const QUARTER_MS = 15 * 60 * 1000;

/**
 * Where the task's authority over its device ends in the interval serving now:
 * the joint action's end, or the single plan's current claim. `undefined` with
 * no current interval. Plan authority, budget exemptions and temperature claims
 * all end here.
 */
export function resolveCurrentAuthorityEnd(report: TaskEvaluationReport, nowMs: number): number | undefined {
  if (report.joint) {
    const action = report.currentAction;
    return action && action.startMs <= nowMs && nowMs < action.endMs ? action.endMs : undefined;
  }
  return evaluationAuthorityEnd(report.diagnostic.evaluation, nowMs);
}

function evaluationAuthorityEnd(evaluation: TaskEvaluation, nowMs: number): number | undefined {
  if (evaluation.planning.kind !== 'allocated') return undefined;
  const endMs = evaluation.planning.plan.currentBucket?.authorityEndsAtMs;
  return endMs !== undefined && endMs > nowMs ? endMs : undefined;
}

/**
 * Until when a single evaluation claims its device now, or `undefined`: whether
 * a preparation runs toward its target. A claimed interval runs to the end of its
 * authority; an attempt lasts this control interval (`resolveAttemptEnd`).
 */
export function resolveEvaluationClaimEnd(evaluation: TaskEvaluation, nowMs: number): number | undefined {
  const { planning } = evaluation;
  if (planning.kind === 'allocated' && planning.plan.currentHourClaim === 'claimed') {
    const endMs = evaluationAuthorityEnd(evaluation, nowMs);
    return endMs === undefined ? undefined : Math.min(evaluation.deadlineAtMs, endMs);
  }
  return resolveAttemptEnd(evaluation, nowMs);
}

/** A learning or latest-start attempt, or a run on available power, lasts no longer than this control interval. */
function resolveAttemptEnd(evaluation: TaskEvaluation, nowMs: number): number | undefined {
  const { planning } = evaluation;
  const attempting = planning.kind === 'allocated'
    ? planning.plan.currentHourClaim !== 'claimed' && planning.plan.runsOnAvailablePower === true
    : planning.kind === 'learning' || (planning.kind === 'awaiting_prices' && planning.device === 'running');
  if (!attempting || isTaskMet(evaluation.completion)) return undefined;
  return Math.min(evaluation.deadlineAtMs, (Math.floor(nowMs / QUARTER_MS) + 1) * QUARTER_MS);
}

/**
 * Until when the task's temperature decides the device's setpoint, for a decision
 * that hands the thermostat owner the task's temperature. A single attempt lasts
 * its control interval. Otherwise the task decides until its authority ends, or
 * its deadline where no current interval bounds it: waiting for cheaper hours, a
 * released interval and a met task alike. That is the bound plan authority
 * already has, so the claim does not shorten it.
 */
export function resolveTemperatureClaimEnd(report: TaskEvaluationReport, nowMs: number): number {
  const { evaluation } = report.diagnostic;
  const attemptEndMs = report.joint ? undefined : resolveAttemptEnd(evaluation, nowMs);
  return Math.min(
    evaluation.deadlineAtMs,
    attemptEndMs ?? resolveCurrentAuthorityEnd(report, nowMs) ?? evaluation.deadlineAtMs,
  );
}

/** Whether this goal is open now and asks for this setpoint. */
export function claimsTemperature(
  goal: StoredObjectiveEntry, targetC: number, nowMs: number,
  isCurrentPreparation: (origin: DeferredObjectivePreparationOrigin) => boolean,
): boolean {
  return goal.enabled && goal.kind === 'temperature' && goal.targetTemperatureC === targetC
    && (goal.goalIdentity?.startsAtMs ?? 0) <= nowMs && nowMs < goal.deadlineAtMs
    && (goal.preparation === undefined || isCurrentPreparation(goal.preparation));
}
