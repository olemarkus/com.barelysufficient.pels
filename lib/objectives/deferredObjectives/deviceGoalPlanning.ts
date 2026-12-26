import { singletonAllocation } from './deviceCommitment';
import { buildTaskBookings, plansJointly, type CoordinatedDeferredObjective } from './priorityAllocation';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationInputs';
import { mapDeviceDiagnostic, type TaskEvaluationReport } from './taskEvaluationReport';
import type { DeferredObjectivePriorityReservation } from './types';
import { allocatedTaskPlan } from './taskEvaluation';
import { captureTaskProgress, withDeadlineRecovery } from './taskEvaluationProducer';
import type { CurrentPeriodNeedChecks } from './currentPeriodNeed';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import { isFreshTaskEvaluation, taskReplanRequested, type TaskAllocationMode } from './taskPlanningTurns';
import { resolveHigherPriorityContentionEvaluation } from './contentionOverlay';
import { reportHigherPriorityContention } from './contentionReporting';
import { planGoalsTogether, recordedAllocation } from './groupedGoalProjection';
import { actionBookings } from './deviceActions';
import { buildDeferredObjectiveDiagnostic } from './singleGoalDiagnostic';
import { resolveEnergyIdlePlanning, type EnergyIdlePlanning } from './energyIdlePlanning';

type Reservations = readonly DeferredObjectivePriorityReservation[];

/** What a device records and holds against the tasks below, once every pass over its plan has run. */
export type DeviceSettlement = {
  recording: Pick<DeferredObjectiveDiagnostic, 'scheduledReplan' | 'allocation' | 'replaceCommitment'>;
  bookings?: readonly DeferredObjectivePriorityReservation[];
};

/**
 * How one device's goals are planned. Every device's evaluation goes through
 * this one shape, so the passes over its plan are the same for every device.
 */
export type DeviceGoalPlanner = {
  /** How the device's own report of having stopped drawing shapes its plan on this turn. */
  energyIdle: (selected: boolean) => EnergyIdlePlanning;
  /** The device's plan in this allocation mode, against the claims of the tasks above it. */
  plan: (task: CoordinatedDeferredObjective, claims: Reservations, mode: TaskAllocationMode) => TaskEvaluationReport;
  /**
   * A fresh shortfall attributed to higher-priority load where the plan
   * without it fits. `control` is that plan.
   */
  attributeContention: (
    report: TaskEvaluationReport, reservations: Reservations, unbookedPowerKw: number,
    control: () => TaskEvaluationReport,
  ) => TaskEvaluationReport;
  /**
   * The live answer for the current period: given up when cheaper booked
   * periods cover what is left, kept to the booked step when it is dear, or
   * taken on available power in the final hour.
   */
  adjustCurrentPeriod: (
    report: TaskEvaluationReport, checks: CurrentPeriodNeedChecks, reservations: Reservations,
  ) => TaskEvaluationReport;
  /** The revision a scheduled turn records and the bookings the device holds. */
  settle: (report: TaskEvaluationReport, reservations: Reservations, scheduled: boolean) => DeviceSettlement;
};

/**
 * The one fork in a device's evaluation. One goal is planned by the single-goal
 * planner. Several goals are planned together by the joint allocator, whose
 * saved actions credit every goal they serve.
 */
export function planDeviceGoals(
  task: CoordinatedDeferredObjective, snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
  live: boolean,
): DeviceGoalPlanner {
  return plansJointly(task)
    ? jointGoalPlanner(task, snapshot, readers, live)
    : singleGoalPlanner(task, snapshot, readers);
}

// Any higher-priority load, booked or held at a device's maximum step, can move
// under a frozen commitment, so a fresh allocation then replaces it.
const holdsHigherPriorityLoad = (task: CoordinatedDeferredObjective, reservations: Reservations): boolean => (
  reservations.length > 0 || task.higherPriorityUnbookedPowerKw > 0
);

const shouldReplaceCommitment = (
  diagnostic: DeferredObjectiveDiagnostic, fresh: boolean, contextChanged: boolean, higherPriorityLoad: boolean,
): boolean => (
  fresh && (contextChanged || higherPriorityLoad
    || diagnostic.restoresIdleBookings === true || diagnostic.releasesIdleBookings === true)
);

function singleGoalPlanner(
  device: CoordinatedDeferredObjective, snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
): DeviceGoalPlanner {
  const progress = captureTaskProgress(device, readers);
  return {
    energyIdle: (selected) => resolveEnergyIdlePlanning(device, snapshot, readers.getEnergyIdleState, selected),
    plan: (task, claims, mode) => {
      const diagnostic = buildDeferredObjectiveDiagnostic(snapshot, readers, task, claims, mode, progress);
      return { diagnostic, goals: [{ objective: task.objective, diagnostic }] };
    },
    attributeContention: (report, reservations, unbookedPowerKw, control) => mapDeviceDiagnostic(
      report, (diagnostic) => reportHigherPriorityContention(diagnostic, resolveHigherPriorityContentionEvaluation(
        diagnostic.evaluation, reservations, unbookedPowerKw, () => control().diagnostic.evaluation,
      )),
    ),
    adjustCurrentPeriod: (report, checks, reservations) => mapDeviceDiagnostic(report, (diagnostic) => (
      withDeadlineRecovery(checks.apply(diagnostic, device, snapshot, readers, reservations), snapshot.nowMs)
    )),
    settle: ({ diagnostic }, reservations, scheduled) => {
      const { evaluation } = diagnostic;
      const fresh = isFreshTaskEvaluation(evaluation);
      return {
        recording: {
          ...(scheduled && fresh ? { scheduledReplan: true as const, allocation: singletonAllocation(
            device.objective, device.allocationContext, allocatedTaskPlan(evaluation).plannedBuckets,
          ) } : {}),
          ...(shouldReplaceCommitment(
            diagnostic, fresh, device.commitment.kind === 'waiting', holdsHigherPriorityLoad(device, reservations),
          ) ? { replaceCommitment: true as const } : {}),
        },
        ...(evaluation.planning.kind === 'awaiting_plan' ? {} : { bookings: buildTaskBookings(evaluation, device) }),
      };
    },
  };
}

function jointGoalPlanner(
  device: CoordinatedDeferredObjective, snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
  live: boolean,
): DeviceGoalPlanner {
  return {
    // The joint allocator books from its saved actions alone and has no
    // posture for a device that stopped drawing on its own.
    energyIdle: () => 'ineligible',
    plan: (task, claims, mode) => planGoalsTogether(task, snapshot, readers, claims, {
      solves: taskReplanRequested(mode, task.commitment.kind === 'accepted', snapshot.nowMs), live,
    }),
    // The saved read of a joint plan cannot restore a cause the solver did not
    // book, so its fresh shortfall keeps the solver's own status.
    attributeContention: (report) => report,
    // Its admission serves only the saved actions. A released period would leave
    // energy that those later actions cannot make up, and final-hour recovery would
    // not change what the device does, so the answer only limits the current step.
    adjustCurrentPeriod: (report, checks, reservations) => (
      live ? checks.applyToGoals(report, device, snapshot, readers, reservations) : report
    ),
    settle: ({ allocation, goals, diagnostic }, _reservations, scheduled) => ({
      // The solver plans from the saved bookings, so its fresh plan replaces them.
      recording: scheduled && allocation && isFreshTaskEvaluation(diagnostic.evaluation) ? {
        scheduledReplan: true, replaceCommitment: true, allocation: recordedAllocation(allocation, goals),
      } : {},
      ...(allocation ? { bookings: actionBookings(device.deviceId, allocation, device.goals) } : {}),
    }),
  };
}
