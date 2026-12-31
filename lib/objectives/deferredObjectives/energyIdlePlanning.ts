import { NO_UNBOOKED_POWER } from './devicePowerReserve';
import { adjustCurrentClaim } from './currentHourClaim';
import type {
  DeferredObjectiveActivePlanRevisionV1,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { EnergyTaskIdleState } from '../../../packages/contracts/src/taskDelivery';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import type { DeferredObjectivePriorityReservation } from './types';
import {
  reserveCommittedTask, type CoordinatedDeferredObjective,
  type ContextualDeferredObjective,
} from './priorityAllocation';
import { isTaskMet } from './taskCompletion';
import { NO_TASK_PERMISSIONS } from './taskEvaluation';
import { taskPermissionsForObjective } from './taskEvaluationProducer';
import type { EnergyTaskIdleReader, TaskEvaluationSnapshot } from './taskEvaluationInputs';
import type { TaskReservationReader } from './taskDeliveryState';
import type { TaskAllocationMode } from './taskPlanningTurns';
import type { StoredObjectiveEntry } from './goalIdentity';
import { mapDeviceDiagnostic, mapGoalDiagnostics, type TaskEvaluationReport } from './taskEvaluationReport';
import type { DeviceGoalPlanner } from './deviceGoalPlanning';

const supportsEnergyIdle = (task: ContextualDeferredObjective): boolean => {
  const { objective, device } = task;
  return objective.kind === 'energy' && device?.energyIdleCapable === true;
};

const hasBookingAfterDrawResumed = (
  state: EnergyTaskIdleState | undefined,
  latest: DeferredObjectiveActivePlanRevisionV1 | null | undefined,
  nowMs: number,
): boolean => state?.kind === 'reopened' && latest !== undefined && latest !== null
  && latest.revisedAtMs >= state.sinceMs
  && latest.hours.some((hour) => hour.endsAtMs > nowMs && hour.plannedKWh > 0);

export type EnergyIdlePlanning = 'ineligible' | 'eligible' | 'available_power' | 'reopening' | 'rebooked';

export const resolveEnergyIdlePlanning = (
  task: ContextualDeferredObjective, snapshot: TaskEvaluationSnapshot, read: EnergyTaskIdleReader,
  selected: boolean,
): EnergyIdlePlanning => {
  if (!supportsEnergyIdle(task)) return 'ineligible';
  const { deviceId, objective } = task;
  const state = read(deviceId, objective.deadlineAtMs, objective.goalIdentity);
  if (state === undefined) return 'eligible';
  const latest = task.commitment.kind === 'accepted' ? task.commitment.latest : undefined;
  if (hasBookingAfterDrawResumed(state, latest, snapshot.nowMs)) return 'rebooked';
  return state.kind === 'reopened' && selected ? 'reopening' : 'available_power';
};

const hasFreshPositiveEnergy = (diagnostic: DeferredObjectiveDiagnostic): boolean => {
  const { planning } = diagnostic.evaluation;
  return planning.kind === 'allocated'
    && !planning.plan.frozenRead && planning.plan.plannedUsefulEnergyKWh > 0;
};

/** Use the existing eligible windows without their energy or admission promises. */
const withoutIdleBookings = (
  diagnostic: DeferredObjectiveDiagnostic, write: boolean,
): DeferredObjectiveDiagnostic => {
  const evaluation = diagnostic.evaluation;
  if (isTaskMet(evaluation.completion) || evaluation.planning.kind === 'inactive') return diagnostic;
  if (evaluation.planning.kind !== 'allocated') {
    return { ...diagnostic, evaluation: { ...evaluation, permissions: NO_TASK_PERMISSIONS, usesAvailablePower: true } };
  }
  const { frozenRead: _frozenRead, ...source } = evaluation.planning.plan;
  const { currentBucket } = source;
  const plan = adjustCurrentClaim({
    ...source,
    plannedUsefulEnergyKWh: 0,
    currentBucket: currentBucket === null ? null : {
      ...currentBucket, plannedUsefulEnergyKWh: 0, expectedStepId: null,
    },
    plannedBuckets: source.plannedBuckets.map((bucket) => ({
      ...bucket, plannedUsefulEnergyKWh: 0, plannedAdmissionPowerKw: 0,
    })),
    ...(write ? {} : { frozenRead: true as const }),
  }, { kind: 'idle_energy' });
  return {
    ...diagnostic,
    evaluation: {
      ...evaluation, planning: { kind: 'allocated', plan }, permissions: NO_TASK_PERMISSIONS, usesAvailablePower: true,
    },
    ...(write ? { releasesIdleBookings: true } : {}),
  };
};

const resolveEnergyIdleReport = (
  evaluate: (allocation: TaskAllocationMode) => TaskEvaluationReport,
  planGoal: StoredObjectiveEntry,
  allocation: TaskAllocationMode,
  energyIdle: EnergyIdlePlanning,
  selected: boolean,
): TaskEvaluationReport => {
  const report = evaluate(allocation);
  const idle = (source: TaskEvaluationReport, write: boolean) => mapGoalDiagnostics(
    source, planGoal, (diagnostic) => withoutIdleBookings(diagnostic, write),
  );
  if (energyIdle === 'available_power') return idle(report, selected);
  if (energyIdle !== 'reopening') return report;
  if (hasFreshPositiveEnergy(report.diagnostic)) {
    return mapDeviceDiagnostic(report, (diagnostic) => ({ ...diagnostic, restoresIdleBookings: true }));
  }
  // Serving the prior idle posture keeps this unsuccessful allocation in the
  // planning queue. There is no new booking to commit.
  return idle(evaluate('serve_idle'), false);
};

/** The device's plan with its energy-idle posture and any shortfall attributed to higher-priority load. */
export const resolveTaskAllocationReport = (
  task: CoordinatedDeferredObjective,
  planner: DeviceGoalPlanner,
  allocation: TaskAllocationMode,
  energyIdle: EnergyIdlePlanning,
  selected: boolean,
  reservations: readonly DeferredObjectivePriorityReservation[],
  readOtherBookings: () => DeferredObjectivePriorityReservation[],
): TaskEvaluationReport => {
  const protectedBookings = energyIdle === 'reopening' ? readOtherBookings() : undefined;
  const allocationReservations = protectedBookings ? [...reservations, ...protectedBookings] : reservations;
  const report = resolveEnergyIdleReport(
    (mode) => planner.plan(task, allocationReservations, mode), task.objective,
    energyIdle === 'available_power' ? 'serve_idle' : allocation,
    energyIdle, selected,
  );
  const resolved = report.diagnostic.evaluation.usesAvailablePower ? report : planner.attributeContention(
    report, reservations, task.higherPriorityUnbookedPower,
    () => planner.plan({ ...task, higherPriorityUnbookedPower: NO_UNBOOKED_POWER }, protectedBookings ?? [], 'fresh'),
  );
  if (energyIdle === 'ineligible') return resolved;
  return mapDeviceDiagnostic(resolved, (diagnostic) => ({
    ...diagnostic,
    energyIdleEligible: true,
    ...(energyIdle === 'rebooked' ? { energyIdleBookingRestored: true } : {}),
  }));
};

/** A reopening task seeks only room left by already settled promises. */
export const preserveOtherTaskBookings = (
  snapshot: TaskEvaluationSnapshot, tasks: readonly ContextualDeferredObjective[],
  isSuppressed: TaskReservationReader, read: EnergyTaskIdleReader,
): DeferredObjectivePriorityReservation[] => tasks
  .filter((task) => task.reservationEligible
    && !isSuppressed(
      task.deviceId, task.objective.deadlineAtMs, task.objective.preparation, task.objective.goalIdentity,
    )
    && resolveEnergyIdlePlanning(task, snapshot, read, false) !== 'available_power')
  .flatMap((task) => reserveCommittedTask(
    task, snapshot.nowMs, taskPermissionsForObjective(task.objective).budgetExempt,
  ));
