import type { ModePreparationTemperaturePosture } from '../../../packages/planner-types/src/temperatureSetpoints';
import type { PlanInputDevice } from '../../../packages/planner-types/src/planInputDevice';
import { resolveReleasedDecision, type DeferredAdmissionDecision, type EverydayControl } from './admission';
import type { CurrentDeviceAction, GoalReport, TaskEvaluationReport } from './taskEvaluationReport';
import { matchesGoalRevision } from './goalIdentity';
import { keepsToBookedStep } from './deviceCommitment';
import { resolveTaskRemainingWork } from './taskCompletion';
import { resolveModePreparationAdmission } from './modePreparationAdmission';

const INACTIVE = { kind: 'inactive', budgetExempt: false } as const;
const WAITING = { kind: 'waiting', budgetExempt: false } as const;

const withinGoal = ({ objective }: GoalReport, nowMs: number): boolean => (
  objective.enabled && (objective.goalIdentity?.startsAtMs ?? 0) <= nowMs && nowMs < objective.deadlineAtMs
);

const isLive = ({ diagnostic: { evaluation } }: GoalReport): boolean => (
  evaluation.progress.kind === 'known'
  && evaluation.completion.kind !== 'inactive' && evaluation.usesAvailablePower !== true
);

// A goal accepted near its target still has its top-up to run.
const hasLiveWork = (goal: GoalReport): boolean => (
  isLive(goal) && resolveTaskRemainingWork(goal.diagnostic.evaluation.completion) !== 'none'
);

function hasWorkForAction(action: CurrentDeviceAction, goals: readonly GoalReport[]): boolean {
  const { target, plannedKWh } = action;
  // A 0 kWh action keeps the target, also once it is met.
  return goals.some((goal) => (plannedKWh > 0 ? hasLiveWork(goal) : isLive(goal))
    && goal.objective.kind === 'temperature' && goal.objective.targetTemperatureC === target.targetC);
}

function verifiesWitness(action: CurrentDeviceAction, goals: readonly GoalReport[]): boolean {
  const { witness, permissions } = action;
  if (!witness) return action.sponsor === undefined && !permissions.budgetExempt
    && !permissions.limitLowerPriority && !permissions.pauseLowerPriority;
  // The action's grants are already this witness's standing grants, resolved from its sponsor.
  const goal = goals.find(({ objective }) => matchesGoalRevision(objective, witness));
  return goal !== undefined && hasLiveWork(goal);
}

function reachedActionBound(action: CurrentDeviceAction, device: PlanInputDevice): boolean {
  if (device.controlModel !== 'stepped_load' || action.plannedKWh === 0) return true;
  if (!('steppedLoadProfile' in device)) return false;
  const step = device.steppedLoadProfile?.steps.find(({ id }) => id === action.stepId);
  return step !== undefined && step.planningPowerW <= action.plannedAdmissionPowerKw * 1000 + 1e-6;
}

/**
 * An action that keeps to its booked step (`keepsToBookedStep`) is limited to it.
 * Otherwise the device's current-period answer (`currentPeriodNeed.ts`) sets the
 * limit: its booked step in a dear period, none in a cheaper one.
 */
function resolveStepCeiling(
  action: CurrentDeviceAction, device: PlanInputDevice, group: TaskEvaluationReport,
): Pick<Extract<DeferredAdmissionDecision, { kind: 'planned' }>, 'maximumStepId' | 'maximumStepPowerW'> {
  if (device.controlModel !== 'stepped_load' || action.plannedKWh === 0) return {};
  const booked = { maximumStepId: action.stepId, maximumStepPowerW: action.plannedAdmissionPowerKw * 1000 };
  if (keepsToBookedStep(action, device.control)) return booked;
  const { planning } = group.diagnostic.evaluation;
  const { maximumStepId, maximumStepPowerW } = planning.kind === 'allocated' ? planning.plan : {};
  if (maximumStepId === undefined) return {};
  // The answer reads each goal's share of the period. The action's own step is never undercut.
  return (maximumStepPowerW ?? 0) < booked.maximumStepPowerW ? booked : { maximumStepId, maximumStepPowerW };
}

function resolveGroupWithoutAction(
  group: TaskEvaluationReport, device: PlanInputDevice, active: readonly GoalReport[], everyday: EverydayControl,
): DeferredAdmissionDecision {
  const user = active.find(({ objective }) => objective.preparation === undefined);
  if (!user) return INACTIVE;
  const { evaluation } = user.diagnostic;
  if (group.joint?.kind === 'waiting' || evaluation.planning.kind !== 'allocated') return WAITING;

  // Joint actions have no departure or available-power fallback.
  // Absence of a proven action restricts live admission only.
  return resolveReleasedDecision(evaluation, evaluation.planning.plan, device, group.replan ? undefined : everyday);
}

function resolvePreparationPosture(
  active: readonly GoalReport[], device: PlanInputDevice, targetC: number, nowMs: number, releasedUntilMs?: number,
): Extract<ModePreparationTemperaturePosture, { kind: 'claimed' }> | undefined {
  let first: Extract<ModePreparationTemperaturePosture, { kind: 'claimed' }> | undefined;
  for (const goal of active) {
    const { objective } = goal;
    if (objective.kind !== 'temperature' || !objective.preparation || objective.targetTemperatureC !== targetC
      || first && first.target.atMs <= objective.deadlineAtMs) continue;
    const decision = resolveModePreparationAdmission(goal.diagnostic, device, nowMs, releasedUntilMs);
    if (decision?.kind === 'mode_preparation') first = decision.temperature;
  }
  return first;
}

function resolveThermalAction(
  targetC: number, active: readonly GoalReport[], device: PlanInputDevice, nowMs: number,
): Pick<Extract<DeferredAdmissionDecision, { kind: 'planned' }>,
'deadlineFloorTargetC' | 'goalTemperatureSource' | 'modePreparationTemperature'> {
  return {
    deadlineFloorTargetC: targetC,
    goalTemperatureSource: active.some(({ objective }) => objective.preparation === undefined)
      ? 'user_goal' : 'mode_preparation',
    modePreparationTemperature: resolvePreparationPosture(active, device, targetC, nowMs),
  };
}

/**
 * A shared action given up to cheaper booked periods. A user goal keeps holding
 * its device there. Preparations alone leave it to the mode, by the single
 * preparation's rule.
 */
function resolveCheaperPeriodsRelease(
  group: TaskEvaluationReport, action: CurrentDeviceAction, active: readonly GoalReport[],
  device: PlanInputDevice, nowMs: number,
): DeferredAdmissionDecision | undefined {
  const { evaluation } = group.diagnostic;
  if (evaluation.planning.kind !== 'allocated' || evaluation.planning.plan.claimReason !== 'cheaper_periods'
    || keepsToBookedStep(action, device.control)) return undefined;
  if (active.every(({ objective }) => objective.preparation !== undefined)) {
    const [first] = [...active].sort((left, right) => left.objective.deadlineAtMs - right.objective.deadlineAtMs);
    return resolveModePreparationAdmission(first!.diagnostic, device, nowMs) ?? INACTIVE;
  }
  const released = resolveReleasedDecision(evaluation, evaluation.planning.plan, device, undefined);
  if (released.kind !== 'idle') return undefined;
  const { targetC } = action.target;
  return {
    ...released, holdCause: 'cheaper_hours', deadlineFloorTargetC: targetC,
    goalTemperatureSource: active.some(({ objective }) => objective.preparation === undefined
      && objective.kind === 'temperature' && objective.targetTemperatureC === targetC)
      ? 'user_goal' : 'mode_preparation',
    modePreparationTemperature: resolvePreparationPosture(active, device, targetC, nowMs, action.endMs),
  };
}

/** Use the current proof once. A missing proof leaves all of its grants with the goal. */
export function resolveGroupedAdmission(
  group: TaskEvaluationReport, device: PlanInputDevice, nowMs: number, suppressed: ReadonlySet<string>,
  everyday: EverydayControl,
): DeferredAdmissionDecision {
  if (device.lastResort) return INACTIVE;
  const active = group.goals.filter((goal) => withinGoal(goal, nowMs)
    && !suppressed.has(goal.objective.goalIdentity?.id ?? ''));
  if (active.length === 0) return INACTIVE;
  const { currentAction: action } = group;
  if (!action) return resolveGroupWithoutAction(group, device, active, everyday);
  if (nowMs < action.startMs || nowMs >= action.endMs
    || !hasWorkForAction(action, active) || !reachedActionBound(action, device) || !verifiesWitness(action, active)) {
    return WAITING;
  }

  const { permissions, target } = action;
  const released = resolveCheaperPeriodsRelease(group, action, active, device, nowMs);
  if (released) return released;
  return {
    kind: 'planned', budgetExempt: permissions.budgetExempt,
    engageBoost: permissions.limitLowerPriority, reservesStartupPower: permissions.pauseLowerPriority,
    ...resolveThermalAction(target.targetC, active, device, nowMs),
    ...resolveStepCeiling(action, device, group),
    ...(device.controlModel === 'binary_power' ? { releaseIntent: 'binary_restore' } : {}),
  };
}
