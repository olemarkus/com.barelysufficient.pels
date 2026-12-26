import type { TaskAllocationRoster } from './taskAllocationRoster';
import type {
  DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { DeferredObjectiveActivePlanV1 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { TaskReservationSource, TaskReservationsRead } from '../../ports/taskReservations';
import type { ObjectiveDeviceSource } from '../types';
import type { DeferredObjectivePriorityReservation } from './types';
import {
  plansJointly, readCommittedTaskReservations, reservationsFromSegments, type ContextualDeferredObjective,
} from './priorityAllocation';
import { orderTasksForEvaluation, type TaskEvaluationSource } from './taskEvaluationCoordinator';
import type { TaskAllocationSnapshot } from './taskEvaluationInputs';
import { captureTaskAllocationInputs, type TaskAllocationSource } from './taskEvaluationSnapshot';
import { actionSegments } from './deviceCommitment';
import type { StoredObjectiveEntry } from './goalIdentity';
import { readServedGroupAllocation } from './groupedTaskEvaluation';
import { captureTaskProgress, type TaskProgressReaders } from './taskEvaluationProducer';
import { resolveTaskRemainingWork } from './taskCompletion';

type ReservationReaders = TaskAllocationSource & TaskProgressReaders & Pick<TaskEvaluationSource,
  'getOperatingMode' | 'getPrioritiesForDevices' | 'resolveDeviceExclusion' | 'getPriceOptimizationEnabled'> & {
  readonly state: { readonly allocationRoster: Pick<TaskAllocationRoster, 'read'> };
  readTrustedObjectiveSettings: () => DeferredObjectiveRoster | undefined;
};

const remainingEnergySegments = (reservation: DeferredObjectivePriorityReservation, nowMs: number) => (
  reservation.admissionOnly ? [] : reservation.energySegments.filter(({ endMs, plannedKWh }) => (
    endMs > nowMs && plannedKWh > 0
  ))
);

/**
 * Whether a single goal still has work its bookings serve, from its live
 * progress: a goal accepted near its target keeps its top-up bookings. An
 * unreadable progress read keeps the answer the task's last evaluation saved,
 * so a reading gap does not reopen a finished task's bookings.
 */
function hasWorkLeft(
  task: ContextualDeferredObjective, plan: DeferredObjectiveActivePlanV1, readers: TaskProgressReaders,
): boolean {
  const progress = captureTaskProgress(task, readers);
  if (progress === undefined || progress.reasonCode !== null) return plan.liveCompletion.kind !== 'satisfied';
  return resolveTaskRemainingWork(progress.completion) !== 'none';
}

/** Resolve one configured obligation completely before including it in the household read. */
function readTaskReservations(
  task: ContextualDeferredObjective,
  snapshot: Pick<TaskAllocationSnapshot, 'activePlans' | 'nowMs' | 'profiles'>,
  readers: ReservationReaders,
  userGoal: StoredObjectiveEntry,
): TaskReservationsRead {
  const { deviceId, commitment, objective } = task;
  const joint = plansJointly(task);
  const { activePlans, nowMs } = snapshot;
  const plan = activePlans.plansByDeviceId[deviceId];
  if (plan === undefined) return { kind: 'waiting' };
  // A charger with no creditable session (no car plugged in, or an EV state
  // that cannot be read) has nothing to plan until it has one: its task books
  // nothing for battery planning, and whatever the charger draws counts as
  // standing load. Its task hands the device back to normal running.
  if (plan.diagnosticReasonCode === 'objective_invalid_session') {
    return { kind: 'ready', taskDeadlineMsByDeviceId: new Map(), energy: [], admission: [] };
  }
  if ((!joint && objective.preparation !== undefined) || commitment.kind !== 'accepted'
    || plan.diagnosticReasonCode === 'objective_waiting_for_plan') return { kind: 'waiting' };
  const { deadlineAtMs } = userGoal;
  const taskDeadlineMsByDeviceId = new Map([[deviceId, deadlineAtMs]]);
  // A task with no work left books nothing more but still governs its device
  // until the deadline: every hour it did not book holds the device off.
  if (!joint && !hasWorkLeft(task, plan, readers)) {
    return { kind: 'ready', taskDeadlineMsByDeviceId, energy: [], admission: [] };
  }
  const reservations = joint
    ? exactActionReservations(task, snapshot, readers)
    : readCommittedTaskReservations(task, commitment, nowMs, false);
  if (!reservations) return { kind: 'waiting' };
  const { bookings, admission } = reservations;
  return {
    kind: 'ready', taskDeadlineMsByDeviceId,
    // Economic energy uses the original coverage. Admission uses the projected draw windows.
    energy: bookings.flatMap((booking) => remainingEnergySegments(booking, nowMs)
      .map(({ startMs, endMs, plannedKWh }) => ({ deviceId, startMs, endMs, plannedKWh }))),
    admission: admission.flatMap((reservation) => remainingEnergySegments(reservation, nowMs)
      .map(({ startMs, endMs }) => ({ startMs, endMs, admissionPowerKw: reservation.admissionPowerKw }))),
  };
}

function exactActionReservations(
  task: ContextualDeferredObjective,
  snapshot: Pick<TaskAllocationSnapshot, 'profiles' | 'nowMs'>,
  readers: ReservationReaders,
) {
  if (!readers.getPriceOptimizationEnabled()) return undefined;
  const allocation = readServedGroupAllocation(task, snapshot, readers);
  if (!allocation) return undefined;
  // Joint actions already carry physical draw windows. Each action spends
  // household room once even when several goals credit its energy.
  const reservations = reservationsFromSegments(task.deviceId, actionSegments(allocation), false);
  return { bookings: reservations, admission: reservations };
}

/**
 * Smart-task persistence is interpreted here, once for economic energy and once
 * for physical admission. Snapshot projection must use the existing no-storage
 * settings projection: reading PlanService.getPlanDevices here would recurse
 * into battery planning. The caller supplies settled managed Main membership;
 * this owner applies task enablement and the metered objective-device gate.
 */
export class ObjectiveTaskReservationSource<Device extends { id: string }> implements TaskReservationSource {
  constructor(
    private readonly readers: ReservationReaders,
    private readonly getDevices: () => readonly Device[],
    private readonly projectDevice: (device: Device) => ObjectiveDeviceSource,
  ) {}

  read(nowMs: number, managedMainDeviceIds: ReadonlySet<string>): TaskReservationsRead {
    const roster = this.readers.readTrustedObjectiveSettings();
    if (roster === undefined) return { kind: 'waiting' };
    const tasks = new Map(Object.entries(roster.objectivesByDeviceId).filter(([deviceId, objective]) => (
      managedMainDeviceIds.has(deviceId) && objective.enabled && objective.deadlineAtMs > nowMs
    )));
    if (tasks.size === 0) return { kind: 'ready', taskDeadlineMsByDeviceId: new Map(), energy: [], admission: [] };
    const operating = this.readers.getOperatingMode();
    if (operating === null) return { kind: 'waiting' };
    const devices = this.getDevices().filter(({ id }) => managedMainDeviceIds.has(id)).map(this.projectDevice);
    const captured = captureTaskAllocationInputs(this.readers, nowMs, devices, roster, operating);
    const ordered = orderTasksForEvaluation({
      ...captured, allocationRoster: this.readers.state.allocationRoster.read(nowMs),
    }, this.readers, new Map(captured.devices.map((device) => [device.id, device])));
    const ready = ordered.flatMap((task) => {
      const goal = tasks.get(task.deviceId);
      if (!goal) return [];
      const result = readTaskReservations(task, captured, this.readers, goal);
      return result.kind === 'ready' ? [result] : [];
    });
    if (ready.length !== tasks.size) return { kind: 'waiting' };
    return {
      kind: 'ready',
      taskDeadlineMsByDeviceId: new Map(ready.flatMap((task) => Array.from(task.taskDeadlineMsByDeviceId))),
      energy: ready.flatMap((task) => task.energy),
      admission: ready.flatMap((task) => task.admission),
    };
  }
}
