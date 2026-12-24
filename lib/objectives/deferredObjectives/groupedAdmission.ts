import type { ModePreparationTemperaturePosture } from '../../../packages/planner-types/src/temperatureSetpoints';
import type { PlanInputDevice } from '../../../packages/planner-types/src/planInputDevice';
import { resolveReleasedDecision, type DeferredAdmissionDecision } from './admission';
import type { CurrentDeviceAction, GroupedDeviceReport, GroupedGoalReport } from './taskEvaluationCoordinator';
import { matchesGoalRevision } from './goalIdentity';
import { isTaskSatisfied } from './taskCompletion';
import { resolveModePreparationAdmission } from './modePreparationAdmission';
import { taskPermissionsForObjective } from './taskEvaluationProducer';

const INACTIVE = { kind: 'inactive', budgetExempt: false } as const;
const WAITING = { kind: 'waiting', budgetExempt: false } as const;

const withinGoal = ({ objective }: GroupedGoalReport, nowMs: number): boolean => (
  objective.enabled && (objective.goalIdentity?.startsAtMs ?? 0) <= nowMs && nowMs < objective.deadlineAtMs
);

const isLive = ({ diagnostic: { evaluation } }: GroupedGoalReport): boolean => (
  evaluation.progress.kind === 'known'
  && evaluation.completion.kind !== 'inactive' && evaluation.usesAvailablePower !== true
);

const hasLiveWork = (goal: GroupedGoalReport): boolean => (
  isLive(goal) && !isTaskSatisfied(goal.diagnostic.evaluation.completion)
);

function hasWorkForAction(action: CurrentDeviceAction, goals: readonly GroupedGoalReport[]): boolean {
  const { target, plannedKWh } = action;
  // A 0 kWh action keeps the target, also once it is met.
  return goals.some((goal) => (plannedKWh > 0 ? hasLiveWork(goal) : isLive(goal)) && (target.kind === 'energy'
    || goal.objective.kind === 'temperature' && goal.objective.targetTemperatureC === target.targetC));
}

function verifiesWitness(action: CurrentDeviceAction, goals: readonly GroupedGoalReport[]): boolean {
  const { witness, permissions } = action;
  if (!witness) return action.sponsor === undefined && !permissions.budgetExempt
    && !permissions.limitLowerPriority && !permissions.pauseLowerPriority;
  const goal = goals.find(({ objective }) => matchesGoalRevision(objective, witness));
  if (!goal || !hasLiveWork(goal)) return false;
  const live = taskPermissionsForObjective(goal.objective);
  return (!permissions.budgetExempt || live.budgetExempt)
    && (!permissions.limitLowerPriority || live.limitLowerPriority)
    && (!permissions.pauseLowerPriority || live.pauseLowerPriority);
}

function reachedActionBound(action: CurrentDeviceAction, device: PlanInputDevice): boolean {
  if (device.controlModel !== 'stepped_load' || action.plannedKWh === 0) return true;
  if (!('steppedLoadProfile' in device)) return false;
  const step = device.steppedLoadProfile?.steps.find(({ id }) => id === action.stepId);
  return step !== undefined && step.planningPowerW <= action.plannedAdmissionPowerKw * 1000 + 1e-6;
}

function needsStepCeiling(
  action: CurrentDeviceAction, device: PlanInputDevice, goals: readonly GroupedGoalReport[],
): boolean {
  if (device.controlModel !== 'stepped_load' || action.plannedKWh === 0) return false;
  if (action.target.kind !== 'temperature' || action.sponsor !== undefined || !device.control.commandAuthority) {
    return true;
  }
  // With every preparation met, only the user's heating task needs energy.
  // Its ordinary booking reserves the planned step but the heater can use spare power.
  return goals.some(({ objective, diagnostic }) => (
    objective.preparation !== undefined && !isTaskSatisfied(diagnostic.evaluation.completion)
  ));
}

function resolveGroupWithoutAction(
  group: GroupedDeviceReport, device: PlanInputDevice, active: readonly GroupedGoalReport[],
): DeferredAdmissionDecision {
  const user = active.find(({ objective }) => objective.preparation === undefined);
  if (!user) return INACTIVE;
  const { evaluation } = user.diagnostic;
  if (group.kind === 'waiting' || evaluation.planning.kind !== 'allocated') return WAITING;

  // Joint actions have no departure or available-power fallback.
  // Absence of a proven action restricts live admission only.
  return resolveReleasedDecision(evaluation, evaluation.planning.plan, device);
}

function resolvePreparationPosture(
  active: readonly GroupedGoalReport[], device: PlanInputDevice, targetC: number, nowMs: number,
): Extract<ModePreparationTemperaturePosture, { kind: 'claimed' }> | undefined {
  let first: Extract<ModePreparationTemperaturePosture, { kind: 'claimed' }> | undefined;
  for (const goal of active) {
    const { objective } = goal;
    if (objective.kind !== 'temperature' || !objective.preparation || objective.targetTemperatureC !== targetC
      || first && first.target.atMs <= objective.deadlineAtMs) continue;
    const decision = resolveModePreparationAdmission(goal.diagnostic, device, nowMs)?.decision;
    if (decision?.kind === 'mode_preparation' && decision.temperature.kind === 'claimed') first = decision.temperature;
  }
  return first;
}

function resolveThermalAction(
  targetC: number, active: readonly GroupedGoalReport[], device: PlanInputDevice, nowMs: number,
): Pick<Extract<DeferredAdmissionDecision, { kind: 'planned' }>,
'deadlineFloorTargetC' | 'goalTemperatureSource' | 'modePreparationTemperature'> {
  return {
    deadlineFloorTargetC: targetC,
    goalTemperatureSource: active.some(({ objective }) => objective.preparation === undefined)
      ? 'user_goal' : 'mode_preparation',
    modePreparationTemperature: resolvePreparationPosture(active, device, targetC, nowMs),
  };
}

/** Use the current proof once. A missing proof leaves all of its grants with the goal. */
export function resolveGroupedAdmission(
  group: GroupedDeviceReport, device: PlanInputDevice, nowMs: number, suppressed: ReadonlySet<string>,
): DeferredAdmissionDecision {
  if (device.lastResort) return INACTIVE;
  const active = group.goals.filter((goal) => withinGoal(goal, nowMs)
    && !suppressed.has(goal.objective.goalIdentity?.id ?? ''));
  if (active.length === 0) return INACTIVE;
  const { currentAction: action } = group;
  if (!action) return resolveGroupWithoutAction(group, device, active);
  if (nowMs < action.startMs || nowMs >= action.endMs
    || !hasWorkForAction(action, active) || !reachedActionBound(action, device) || !verifiesWitness(action, active)) {
    return WAITING;
  }

  const { permissions, target } = action;
  return {
    kind: 'planned', budgetExempt: permissions.budgetExempt,
    engageBoost: permissions.limitLowerPriority, reservesStartupPower: permissions.pauseLowerPriority,
    ...(target.kind === 'temperature' ? resolveThermalAction(target.targetC, active, device, nowMs) : {}),
    ...(needsStepCeiling(action, device, group.goals) ? {
      maximumStepId: action.stepId, maximumStepPowerW: action.plannedAdmissionPowerKw * 1000,
    } : {}),
    ...(device.controlModel === 'binary_power' ? { releaseIntent: 'binary_restore' } : {}),
  };
}

/** Only ordinary standing preparation may authorize an update-mode setpoint write. */
export function groupedStandingPreparationEnd(
  action: CurrentDeviceAction | undefined, decision: DeferredAdmissionDecision,
): number | undefined {
  if (decision.kind !== 'planned' || !action || action.target.kind !== 'temperature') return undefined;
  const { sponsor, witness, permissions } = action;
  if (sponsor !== undefined || witness !== undefined
    || permissions.budgetExempt || permissions.limitLowerPriority || permissions.pauseLowerPriority) return undefined;
  return decision.modePreparationTemperature?.target.targetC === action.target.targetC ? action.endMs : undefined;
}
