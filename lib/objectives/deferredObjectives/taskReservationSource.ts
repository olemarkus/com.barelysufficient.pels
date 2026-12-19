import type { TaskAllocationRoster } from './taskAllocationRoster';
import type {
  DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { DeferredObjectiveActivePlansV2 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import type { TaskReservationSource, TaskReservationsRead } from '../../ports/taskReservations';
import {
  resolveObjectiveDeviceInputs, withPermittedChargingEnvelopes,
  type ObjectiveDeviceSource,
} from '../types';
import type { DeferredObjectivePriorityReservation } from './policyHorizon';
import {
  withTaskAllocationContexts, readCommittedTaskReservations,
  orderDeferredObjectives, type ContextualDeferredObjective,
} from './priorityAllocation';
import type { TaskEvaluationSource } from './taskEvaluationCoordinator';
import { taskPlanningPowerLimits } from './taskCapacityContext';
import { buildObjectiveDeviceExclusionPredicate } from './deviceExclusion';

type ReservationReaders = Pick<TaskEvaluationSource,
  'getDeferredObjectiveActivePlans' | 'getCapacitySettings' | 'getThermalDirection' | 'getChargingPhaseEnvelopes'
  | 'getOperatingMode' | 'getNativeTaskPriceRevision' | 'getPrioritiesForDevices'
  | 'resolveDeviceExclusion'> & {
  readonly state: { readonly allocationRoster: Pick<TaskAllocationRoster, 'read'> };
  readTrustedObjectiveSettings: () => DeferredObjectiveRoster | undefined;
};

const remainingEnergySegments = (
  reservation: DeferredObjectivePriorityReservation,
  nowMs: number,
) => (
  reservation.admissionOnly ? [] : reservation.energySegments
    .filter((segment) => segment.plannedKWh > 0 && segment.endMs > nowMs)
);

/** Resolve one configured obligation completely before including it in the household read. */
function readTaskReservations(
  task: ContextualDeferredObjective,
  activePlans: DeferredObjectiveActivePlansV2,
  powerLimits: ScheduledPowerLimits,
  nowMs: number,
): TaskReservationsRead {
  const { deviceId, commitment, objective } = task;
  const plan = activePlans.plansByDeviceId[deviceId];
  if (plan === undefined) return { kind: 'waiting' };
  // A charger with no creditable session (no car plugged in, or an EV state
  // that cannot be read) has nothing to plan until it has one: its task books
  // nothing for battery planning, and whatever the charger draws counts as
  // standing load. Its task hands the device back to normal running.
  if (plan.diagnosticReasonCode === 'objective_invalid_session') {
    return { kind: 'ready', taskDeadlineMsByDeviceId: new Map(), energy: [], admission: [] };
  }
  if (commitment.kind !== 'accepted'
    || plan.diagnosticReasonCode === 'objective_waiting_for_plan') return { kind: 'waiting' };
  const taskDeadlineMsByDeviceId = new Map([[deviceId, objective.deadlineAtMs]]);
  // A satisfied task books nothing more but still governs its device until the
  // deadline: every hour it did not book holds the device off.
  if (plan.liveCompletion.kind === 'satisfied') {
    return { kind: 'ready', taskDeadlineMsByDeviceId, energy: [], admission: [] };
  }
  const { bookings, admission } = readCommittedTaskReservations(task, commitment.latest, powerLimits, nowMs, false);
  return {
    kind: 'ready', taskDeadlineMsByDeviceId,
    // Economic energy uses the original coverage. Admission uses the projected draw windows.
    energy: bookings.flatMap((booking) => remainingEnergySegments(booking, nowMs)
      .map(({ startMs, endMs, plannedKWh }) => ({ deviceId, startMs, endMs, plannedKWh }))),
    admission: admission.flatMap((reservation) => remainingEnergySegments(reservation, nowMs)
      .map(({ startMs, endMs }) => ({ startMs, endMs, admissionPowerKw: reservation.admissionPowerKw }))),
  };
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
    const tasks = Object.entries(roster.objectivesByDeviceId).filter(([deviceId, objective]) => (
      managedMainDeviceIds.has(deviceId) && objective.enabled && objective.deadlineAtMs > nowMs
    ));
    if (tasks.length === 0) return { kind: 'ready', taskDeadlineMsByDeviceId: new Map(), energy: [], admission: [] };
    const operating = this.readers.getOperatingMode();
    if (operating === null) return { kind: 'waiting' };
    const devices = resolveObjectiveDeviceInputs(
      withPermittedChargingEnvelopes(
        this.getDevices().filter((device) => managedMainDeviceIds.has(device.id)).map(this.projectDevice),
        operating.mode === 'price_only' ? new Map() : this.readers.getChargingPhaseEnvelopes(nowMs),
      ),
      this.readers.getThermalDirection,
    );
    const devicesById = new Map(devices.map((device) => [device.id, device]));
    const activePlans = this.readers.getDeferredObjectiveActivePlans();
    const powerLimits = taskPlanningPowerLimits(
      this.readers.getCapacitySettings(nowMs), operating.mode === 'price_only',
    );
    const ordered = withTaskAllocationContexts(orderDeferredObjectives(
      { objectivesByDeviceId: Object.fromEntries(tasks) }, devicesById,
      buildObjectiveDeviceExclusionPredicate(this.readers.resolveDeviceExclusion),
      this.readers.state.allocationRoster.read(nowMs), activePlans, this.readers.getPrioritiesForDevices,
    ), activePlans, operating.generation,
    operating.mode === 'price_only' ? this.readers.getNativeTaskPriceRevision() : undefined,
    powerLimits);
    const ready = ordered.map((task) => readTaskReservations(
      task, activePlans, powerLimits, nowMs,
    )).filter((task) => task.kind === 'ready');
    if (ready.length !== tasks.length) return { kind: 'waiting' };
    return {
      kind: 'ready',
      taskDeadlineMsByDeviceId: new Map(ready.flatMap((task) => Array.from(task.taskDeadlineMsByDeviceId))),
      energy: ready.flatMap((task) => task.energy),
      admission: ready.flatMap((task) => task.admission),
    };
  }
}
