import type {
  DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { DeferredObjectiveActivePlansV2 } from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import type {
  TaskAdmissionReservation, TaskEnergyReservation, TaskReservationSource, TaskReservationsRead,
} from '../../ports/taskReservations';
import {
  resolveObjectiveDeviceInputs, resolveObjectiveProgressDirectionRead, withPermittedChargingEnvelopes,
  type ObjectiveDeviceSource,
} from '../types';
import type { DeferredObjectivePriorityReservation } from './policyHorizon';
import {
  withTaskAllocationContexts, committedPriorityReservations, narrowPriorityReservations,
  orderDeferredObjectives, type ContextualDeferredObjective,
} from './priorityAllocation';
import { resolveActiveCommittedPlan } from './resolveCommittedHours';
import type { TaskEvaluationSource } from './taskEvaluationCoordinator';
import { matchesTaskCapacityContext, taskPlanningPowerLimits } from './taskCapacityContext';
import { servesSavedCommitment } from './taskPlanningTurns';
import { bookedHeatingPowerKw } from './objectiveStepPower';
import { buildObjectiveDeviceExclusionPredicate } from './deviceExclusion';

type ReservationReaders = Pick<TaskEvaluationSource,
  'getDeferredObjectiveActivePlans' | 'getCapacitySettings' | 'getThermalDirection' | 'getChargingPhaseEnvelopes'
  | 'getOperatingMode' | 'getNativeTaskPriceRevision' | 'getPrioritiesForDevices'
  | 'allocationRoster' | 'resolveDeviceExclusion'>;

/** Original economic coverage is independent of the projected admission window. */
const energyReservations = (
  reservations: readonly DeferredObjectivePriorityReservation[],
  nowMs: number,
): TaskEnergyReservation[] => reservations.flatMap((reservation) => (
  reservation.admissionOnly ? [] : reservation.energySegments
    .filter((segment) => segment.plannedKWh > 0 && segment.endMs > nowMs)
));

const admissionReservations = (
  reservations: readonly DeferredObjectivePriorityReservation[],
  nowMs: number,
): TaskAdmissionReservation[] => reservations.flatMap((reservation) => (
  reservation.admissionOnly ? [] : reservation.energySegments
    .filter((segment) => segment.plannedKWh > 0 && segment.endMs > nowMs)
    .map((segment) => ({
      startMs: segment.startMs, endMs: segment.endMs, admissionPowerKw: reservation.admissionPowerKw,
    }))
));

/** Resolve one configured obligation completely before including it in the household read. */
function readTaskReservations(
  task: ContextualDeferredObjective,
  activePlans: DeferredObjectiveActivePlansV2,
  powerLimits: ScheduledPowerLimits,
  nowMs: number,
): TaskReservationsRead {
  const { deviceId, objective, device } = task;
  const allocationContext = task.planningContextSignature;
  const plan = activePlans.plansByDeviceId[deviceId];
  if (plan === undefined) return { kind: 'waiting' };
  // A charger with no creditable session (no car plugged in, or an EV state
  // that cannot be read) has nothing to plan until it has one: its task books
  // nothing for battery planning, and whatever the charger draws counts as
  // standing load.
  if (plan.diagnosticReasonCode === 'objective_invalid_session') {
    return { kind: 'ready', taskDeviceIds: new Set(), energy: [], admission: [] };
  }
  const committed = resolveActiveCommittedPlan(deviceId, objective, resolveObjectiveProgressDirectionRead({
    objectiveKind: objective.kind, thermalDirection: device?.thermalDirection ?? 'unknown',
  }), activePlans);
  if (committed === undefined) return { kind: 'waiting' };
  // Only the matching obligation's completion can suppress reservations.
  if (plan.liveCompletion.kind === 'satisfied') {
    return { kind: 'ready', taskDeviceIds: new Set(), energy: [], admission: [] };
  }
  // A queued plan retains its last revision for history, but those bookings
  // cannot be spent by battery planning. Compare the current higher revisions
  // directly: the lifecycle overlay may not have observed their latest write yet.
  // Every saved plan the evaluator serves in a changed context spends its bookings too.
  const heldContext = committed.latest.allocationContextSignature;
  if (!matchesTaskCapacityContext(heldContext, powerLimits)
    || plan.diagnosticReasonCode === 'objective_waiting_for_plan'
    || (heldContext !== allocationContext
      && !servesSavedCommitment(heldContext, allocationContext, task.rosterSignature))) {
    return { kind: 'waiting' };
  }
  const reservations = committedPriorityReservations(
    deviceId, committed.latest, device, powerLimits, objective.deadlineAtMs, false,
  );
  const heatingPowerKw = bookedHeatingPowerKw(device, objective.kind, committed.latest.planningSpeedKw);
  return {
    kind: 'ready', taskDeviceIds: new Set([deviceId]),
    energy: energyReservations(reservations, nowMs),
    admission: admissionReservations(narrowPriorityReservations(reservations, device, nowMs, heatingPowerKw), nowMs),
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
    private readonly readRoster: () => DeferredObjectiveRoster | undefined,
    private readonly getDevices: () => readonly Device[],
    private readonly projectDevice: (device: Device) => ObjectiveDeviceSource,
  ) {}

  read(nowMs: number, managedMainDeviceIds: ReadonlySet<string>): TaskReservationsRead {
    const roster = this.readRoster();
    if (roster === undefined) return { kind: 'waiting' };
    const tasks = Object.entries(roster.objectivesByDeviceId).filter(([deviceId, objective]) => (
      managedMainDeviceIds.has(deviceId) && objective.enabled && objective.deadlineAtMs > nowMs
    ));
    const taskIds = new Set(tasks.map(([deviceId]) => deviceId));
    if (taskIds.size === 0) return { kind: 'ready', taskDeviceIds: taskIds, energy: [], admission: [] };
    const operating = this.readers.getOperatingMode?.();
    if (operating === null) return { kind: 'waiting' };
    const devices = resolveObjectiveDeviceInputs(
      withPermittedChargingEnvelopes(
        this.getDevices().filter((device) => managedMainDeviceIds.has(device.id)).map(this.projectDevice),
        operating?.mode === 'price_only' ? new Map() : this.readers.getChargingPhaseEnvelopes(nowMs),
      ),
      this.readers.getThermalDirection,
    );
    const devicesById = new Map(devices.map((device) => [device.id, device]));
    const activePlans = this.readers.getDeferredObjectiveActivePlans();
    const powerLimits = taskPlanningPowerLimits(
      this.readers.getCapacitySettings(nowMs), operating?.mode === 'price_only',
    );
    const ordered = withTaskAllocationContexts(orderDeferredObjectives(
      { objectivesByDeviceId: Object.fromEntries(tasks) }, devicesById,
      buildObjectiveDeviceExclusionPredicate(this.readers.resolveDeviceExclusion),
      this.readers.allocationRoster.read(nowMs), activePlans, this.readers.getPrioritiesForDevices,
    ), activePlans, operating?.generation,
    operating?.mode === 'price_only' ? this.readers.getNativeTaskPriceRevision?.() : undefined,
    powerLimits);
    const ready = ordered.map((task) => readTaskReservations(
      task, activePlans, powerLimits, nowMs,
    )).filter((task) => task.kind === 'ready');
    if (ready.length !== tasks.length) return { kind: 'waiting' };
    return {
      kind: 'ready',
      taskDeviceIds: new Set(ready.flatMap((task) => Array.from(task.taskDeviceIds))),
      energy: ready.flatMap((task) => task.energy),
      admission: ready.flatMap((task) => task.admission),
    };
  }
}
