import {
  resolveEvChargingManualAllowance, type EvChargingSessionSmoothingPreference,
} from '../../../packages/shared-domain/src/settings/evChargingSessionSmoothing';
import type { TaskAllocationRosterSnapshot } from './taskAllocationRoster';
import type { ModePriorityOrder } from '../../../packages/shared-domain/src/settings/modePriorities';
import type {
  DeferredObjectiveActivePlansV2,
  TaskAllocationRevisionContext,
  TaskAllocationRevisionClaim,
  TaskAllocationRosterEntry,
  TaskAllocationTopologyClaim,
  TaskAllocationContext,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  resolveObjectiveProgressDirectionRead,
  type ObjectiveDeviceInput,
} from '../../objectives/types';
import {
  actionSegments, planningGoalKey, resolveDeviceCommitment, type DeviceCommitment, type RecordedDevicePlans,
  type ReservationSegment,
} from './deviceCommitment';
import { buildObjectiveSignatureForEntry, compareObjectiveSignatures } from './activePlanSignature';
import { buildLiveReservationSegments } from './activePlanSchedule';
import type { TaskEvaluation } from './taskEvaluation';
import { onBookingLadder, resolveHighestObjectiveAdmissionPowerKw, resolveObjectiveSteps } from './objectiveSteps';
import { bookedHeatingPowerKw } from './objectiveStepPower';
import type { ContinuousHeating, DeferredObjectivePriorityReservation, DeferredObjectiveStep } from './types';
import type { DepartureTailInput } from './departureTailInput';
import { readMatchingBooking } from './resolveCommittedHours';
import type { ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { resolveTaskRemainingWork } from './taskCompletion';
import type { TaskEvaluationReaders } from './taskEvaluationInputs';
import { taskCapacityContext } from './taskCapacityContext';
import type { StoredObjectiveEntry } from './goalIdentity';
import { planGoal, type DeviceGoalRoster } from './deviceGoals';

const HOUR_MS = 60 * 60 * 1000;
const POWER_EPSILON_KW = 0.001;

export type OrderedDeferredObjective = {
  deviceId: string;
  /** The goal that bounds the device plan (`planGoal`): its storage, signature and planning turn. */
  objective: StoredObjectiveEntry;
  /** The device's goals in identity order, one or more. */
  goals: readonly StoredObjectiveEntry[];
  device?: ObjectiveDeviceInput;
  priority: number;
  reservationEligible: boolean;
  /** Complete main-lane roster above this task, including devices without tasks. */
  higherRankedDeviceIds: readonly string[];
  /** Complete main-lane roster below this task, including devices without tasks. */
  lowerRankedDeviceIds: readonly string[];
};

// An ordered task as the coordinator evaluates it, in the context of the tasks
// already evaluated ahead of it this cycle.
export type CoordinatedDeferredObjective = ContextualDeferredObjective & {
  /** Power reserved for higher-ranked devices outside task control. */
  higherPriorityUnbookedPowerKw: number;
  /** Every higher-ranked device is task-governed, confirmed not taking power, or has a known maximum step. */
  higherRankedLoadAccountedFor: boolean;
  /** Power lower-ranked devices may draw, or null when one of them has no known maximum step. */
  lowerRankedPowerKw: number | null;
  /** Whether room heating runs to the deadline, and whether it has started. */
  continuousHeating: ContinuousHeating;
  /** The rescue permissions the allocator may plan with; none once the task is accepted as satisfied. */
  rescuePermissions: TaskEvaluation['permissions'];
};

export type ChargingContinuityPreference = EvChargingSessionSmoothingPreference | false;

export type ChargingContinuityAllowance = (
  | { kind: 'automatic' }
  | { kind: 'manual'; maxExtraCostPerBreak: number }
) & { costDisplay: { unit: string; divisor: number } };

export type ChargingContinuityPolicy = { kind: 'off' } | ChargingContinuityAllowance;

/** Task scheduling policy resolved once for both fresh allocation and frozen serving. */
export type ScheduledDeferredObjective = CoordinatedDeferredObjective & {
  chargingContinuity: ChargingContinuityPolicy;
  departure?: DepartureTailInput;
};

export const withChargingContinuity = <Task extends CoordinatedDeferredObjective>(
  task: Task,
  preference: EvChargingSessionSmoothingPreference | false,
  readCostDisplay: () => ChargingContinuityAllowance['costDisplay'],
): Task & ScheduledDeferredObjective => {
  if (preference === false) return { ...task, chargingContinuity: { kind: 'off' } };
  const costDisplay = readCostDisplay();
  const amount = resolveEvChargingManualAllowance(preference, costDisplay.unit);
  return {
    ...task,
    chargingContinuity: amount === undefined
      ? { kind: 'automatic', costDisplay }
      : { kind: 'manual', maxExtraCostPerBreak: amount, costDisplay },
  };
};

/** One priority walk's ordinary load, before the task currently being evaluated. */
export class HigherRankedLoad {
  private cursor = 0;
  private higherPriorityUnbookedPowerKw = 0;
  private higherRankedLoadAccountedFor = true;

  constructor(private readonly deviceById: ReadonlyMap<string, ObjectiveDeviceInput>) {}

  // Ordered tasks extend the same unique device prefix. A known-load addition
  // belongs to the task just evaluated, which has not entered that prefix yet.
  // Resolve new ids only after that addition, preserving the original sum order.
  advance(
    task: OrderedDeferredObjective,
    knownLoadHigherDeviceIds: ReadonlySet<string>,
  ): Pick<CoordinatedDeferredObjective, 'higherPriorityUnbookedPowerKw' | 'higherRankedLoadAccountedFor'> {
    const addedIds = task.higherRankedDeviceIds.slice(this.cursor);
    this.cursor = task.higherRankedDeviceIds.length;
    for (const higherId of addedIds) {
      if (knownLoadHigherDeviceIds.has(higherId)) continue;
      const higherDevice = this.deviceById.get(higherId);
      // Devices without standing authority are already background load.
      if (higherDevice?.control.commandAuthority === false) continue;
      const maxStepPowerKw = higherDevice ? resolveHighestObjectiveAdmissionPowerKw(higherDevice) : null;
      if (maxStepPowerKw === null) {
        this.higherRankedLoadAccountedFor = false;
      } else {
        this.higherPriorityUnbookedPowerKw += maxStepPowerKw;
      }
    }
    return {
      higherPriorityUnbookedPowerKw: this.higherPriorityUnbookedPowerKw,
      higherRankedLoadAccountedFor: this.higherRankedLoadAccountedFor,
    };
  }
}

/**
 * What the lower-ranked devices may draw: the sum of their maximum steps, or null
 * when one has no known maximum. Without the "May limit lower-priority devices"
 * permission a task does not step up into their room, so its planned step must
 * leave it to them. Devices without standing authority are already background load.
 */
export const resolveLowerRankedPowerKw = (
  task: OrderedDeferredObjective,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
): number | null => {
  let powerKw = 0;
  for (const lowerId of task.lowerRankedDeviceIds) {
    const lowerDevice = deviceById.get(lowerId);
    if (lowerDevice?.control.commandAuthority === false) continue;
    const maxStepPowerKw = lowerDevice ? resolveHighestObjectiveAdmissionPowerKw(lowerDevice) : null;
    if (maxStepPowerKw === null) return null;
    powerKw += maxStepPowerKw;
  }
  return powerKw;
};

// Keep the same locale-independent tie-break as `lib/plan/planSort.ts` without
// importing across the objectives→plan boundary.
const compareDeviceIdAsc = (left: string, right: string): number => {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
};

/** Until one planner serves every device, a device with several goals is planned jointly. */
export const plansJointly = (task: Pick<OrderedDeferredObjective, 'goals'>): boolean => task.goals.length > 1;

export const orderDeferredObjectives = (
  roster: DeviceGoalRoster,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
  /** See `TaskAllocationRoster.observe`: durably out of the main lane. */
  isDeviceExcluded: (deviceId: string) => boolean,
  allocationRoster: TaskAllocationRosterSnapshot,
  activePlans: DeferredObjectiveActivePlansV2,
  // The catalog owner orders the complete visible-plus-grace roster; callers
  // receive only resolved ranks, including temporarily missing devices.
  getPrioritiesForDevices: (deviceIds: readonly string[]) => ModePriorityOrder,
): OrderedDeferredObjective[] => {
  const entries = Object.entries(roster).flatMap(([deviceId, goals]) => {
    const objective = planGoal(goals);
    if (!objective.enabled || isDeviceExcluded(deviceId)) return [];
    const device = deviceById.get(deviceId);
    const reservationEligible = device !== undefined || allocationRoster.shouldReserveMissingDevice(
      deviceId,
      readMatchingBooking(deviceId, objective, resolveObjectiveProgressDirectionRead({
        objectiveKind: objective.kind, thermalDirection: 'unknown',
      }), activePlans) !== undefined,
    );
    return [{ deviceId, objective, goals, device, reservationEligible }];
  });
  if (!entries.length) return [];
  const activeDeviceIds = [
    ...[...deviceById.values()].flatMap((device) => (
      isDeviceExcluded(device.id) ? [] : [device.id]
    )),
    ...entries.flatMap((entry) => entry.reservationEligible ? [entry.deviceId] : []),
  ];
  // Two independent rankings, each through the mode catalog owner: the devices
  // competing for allocation, and separately the ones held out of it. Ranks are
  // unique within each set by construction — no two devices can tie, which is
  // what makes the allocation order total.
  const activePriorities = getPrioritiesForDevices(activeDeviceIds);
  let inactivePriorities: ModePriorityOrder | undefined;
  const inactiveOrder = () => {
    inactivePriorities ??= getPrioritiesForDevices(
      entries.flatMap((entry) => entry.reservationEligible ? [] : [entry.deviceId]),
    );
    return inactivePriorities;
  };
  const rankedActiveDeviceIds = [...new Set(activeDeviceIds)]
    .sort((left, right) => activePriorities.getPriority(left) - activePriorities.getPriority(right));
  return entries
    .map((entry) => {
      const priority = entry.reservationEligible
        ? activePriorities.getPriority(entry.deviceId)
        : rankedActiveDeviceIds.length + inactiveOrder().getPriority(entry.deviceId);
      return {
        ...entry,
        priority,
        higherRankedDeviceIds: rankedActiveDeviceIds.filter((id) => activePriorities.getPriority(id) < priority),
        lowerRankedDeviceIds: rankedActiveDeviceIds.filter((id) => (
          id !== entry.deviceId && activePriorities.getPriority(id) > priority
        )),
      };
    })
    .sort((left, right) => left.priority - right.priority || compareDeviceIdAsc(left.deviceId, right.deviceId));
};

const objectiveSignature = (entry: OrderedDeferredObjective): string => buildObjectiveSignatureForEntry(
  entry.objective,
  resolveObjectiveProgressDirectionRead({
    objectiveKind: entry.objective.kind,
    thermalDirection: entry.device?.thermalDirection ?? 'unknown',
  }),
);

const allocationRosterEntry = (entry: OrderedDeferredObjective): TaskAllocationRosterEntry => ({
  deviceId: entry.deviceId,
  priority: entry.priority,
  objectiveSignature: objectiveSignature(entry),
  goalKeys: entry.goals.map(planningGoalKey),
  usableEvBatteryKWh: entry.objective.kind === 'ev_soc' ? entry.device?.usableEvBatteryKWh ?? null : null,
});

function resolveTaskCommitment(
  task: OrderedDeferredObjective, activePlans: RecordedDevicePlans, context: TaskAllocationRevisionContext,
): DeviceCommitment {
  const { device, objective } = task;
  const plan = activePlans.plansByDeviceId[task.deviceId];
  if (!plan?.latest || plan.pending) return { kind: 'absent' };
  if (plan.deviceId !== task.deviceId || plan.deadlineAtMs !== objective.deadlineAtMs
    || plan.objectiveKind !== objective.kind
    || compareObjectiveSignatures(plan.objectiveSignature, objectiveSignature(task)).changed) {
    return { kind: 'waiting' };
  }
  // Only a configured ladder contradicts a saved rung. A transient heater draw is not a new ladder.
  const steps = plan.authority && device && (device.steppedLoadProfile || device.permittedChargingEnvelopes)
    ? resolveObjectiveSteps(onBookingLadder(device)) : [];
  return resolveDeviceCommitment(plan, task.goals.map(planningGoalKey), context, steps);
}

/** An ordered task with the stable context of its complete allocation prefix. */
export type ContextualDeferredObjective = OrderedDeferredObjective & {
  allocationContext: TaskAllocationRevisionContext;
  commitment: DeviceCommitment;
};

/** Share entries across every ordered prefix, including the saved identity of each higher task. */
export const withTaskAllocationContexts = (
  ordered: readonly OrderedDeferredObjective[],
  activePlans: RecordedDevicePlans,
  operatingGeneration: number | undefined, nativePriceRevision: string | undefined, powerLimits: ScheduledPowerLimits,
): ContextualDeferredObjective[] => {
  const operating = operatingGeneration ? [operatingGeneration, nativePriceRevision ?? null] as const : null;
  const capacity = taskCapacityContext(powerLimits);
  const roster = ordered.map(allocationRosterEntry);
  const claims = ordered.map(({ deviceId }): TaskAllocationRevisionClaim => {
    const plan = activePlans.plansByDeviceId[deviceId];
    const identity = plan?.latest?.lowerPriorityContext ?? plan?.latest;
    return [deviceId, plan?.objectiveSignature ?? null, identity?.revision ?? null, identity?.revisedAtMs ?? null];
  });
  return ordered.map((task, index) => {
    const allocationContext: TaskAllocationRevisionContext = {
      kind: 'revision', operating, capacity, roster: roster.slice(0, index + 1), higherClaims: claims.slice(0, index),
    };
    return { ...task, allocationContext, commitment: resolveTaskCommitment(task, activePlans, allocationContext) };
  });
};

export function withReservationTopology(
  context: TaskAllocationRevisionContext,
  reservations: readonly DeferredObjectivePriorityReservation[],
): TaskAllocationContext {
  const byDevice = new Map<string, Set<string>>();
  for (const { deviceId, admissionOnly, topologyKey } of reservations) {
    if (admissionOnly) continue;
    const keys = byDevice.get(deviceId) ?? new Set<string>();
    keys.add(topologyKey);
    byDevice.set(deviceId, keys);
  }
  const higherClaims = [...byDevice.keys()].sort(compareDeviceIdAsc).flatMap((deviceId) => (
    [...byDevice.get(deviceId)!].sort(compareDeviceIdAsc)
      .map((key): TaskAllocationTopologyClaim => [deviceId, key])
  ));
  return { ...context, kind: 'topology', higherClaims };
}

export const reservationsFromSegments = (
  deviceId: string,
  segments: readonly ReservationSegment[],
  exemptFromBudget: boolean,
): DeferredObjectivePriorityReservation[] => segments.map((segment) => ({
  deviceId,
  topologyKey: segment.sourceBucketId,
  startsAtMs: segment.startMs,
  plannedKWh: segment.plannedKWh,
  admissionPowerKw: segment.plannedAdmissionPowerKw,
  exemptFromBudget,
  energySegments: [{
    startMs: segment.startMs,
    endMs: segment.endMs,
    plannedKWh: segment.plannedKWh,
  }],
}));

// A booking holds its admission power only for as long as its energy takes at the
// booked rung, not across its whole bucket: 0.56 kWh booked on a 3 kW water heater
// draws for about 11 minutes, and the rest of that hour is free for the tasks
// below. `buildDeferredObjectivePolicyHorizon` already splits a lower task's
// buckets at reservation boundaries, so the narrowed window is all it needs.
//
// The booked rung is the highest one whose nameplate fits the booking's admission
// power: exact for a rung the allocator booked, while a legacy admission figure
// that matches no rung lands on a lower one, whose slower rate only lengthens the
// window. The window starts at the booking's start, or at `nowMs` once the booking
// has begun: the energy may still be undelivered, so the elapsed part of the
// bucket cannot stand in for it. With no rung to read (missing device, nothing
// fits) the booking keeps its whole bucket, the conservative reading.
const narrowToDrawWindow = (
  reservation: DeferredObjectivePriorityReservation,
  steps: readonly DeferredObjectiveStep[],
  nowMs: number,
  heatingPowerKw: number | null,
): DeferredObjectivePriorityReservation => {
  // A cycling element can draw at its full rating anywhere in this booking.
  if (heatingPowerKw !== null && heatingPowerKw < reservation.admissionPowerKw - POWER_EPSILON_KW) return reservation;
  const booked = steps.filter((step) => (
    step.usefulPowerKw > 0 && step.admissionPowerKw <= reservation.admissionPowerKw + POWER_EPSILON_KW
  )).sort((left, right) => left.admissionPowerKw - right.admissionPowerKw).at(-1);
  if (!booked) return reservation;
  const usefulPowerKw = Math.min(heatingPowerKw ?? booked.usefulPowerKw, booked.usefulPowerKw);
  return {
    ...reservation,
    energySegments: reservation.energySegments.map((segment) => {
      const startMs = Math.max(segment.startMs, nowMs);
      if (startMs >= segment.endMs) return segment;
      const drawMs = (segment.plannedKWh / usefulPowerKw) * HOUR_MS;
      return { ...segment, startMs, endMs: Math.min(segment.endMs, startMs + drawMs) };
    }),
  };
};

/** Current ladder and useful delivery bound every consumer's physical reservation. */
export const narrowPriorityReservations = (
  reservations: DeferredObjectivePriorityReservation[],
  device: ObjectiveDeviceInput | undefined,
  nowMs: number,
  heatingPowerKw: number | null,
): DeferredObjectivePriorityReservation[] => {
  const bookingDevice = device && onBookingLadder(device);
  const steps = bookingDevice ? resolveObjectiveSteps(bookingDevice) : [];
  const maxStepPowerKw = bookingDevice ? resolveHighestObjectiveAdmissionPowerKw(bookingDevice) : null;
  return (
    reservations.map((reservation) => reservation.admissionOnly ? reservation : narrowToDrawWindow(
      maxStepPowerKw === null ? reservation : {
        ...reservation,
        admissionPowerKw: Math.min(reservation.admissionPowerKw, maxStepPowerKw),
      },
      steps,
      nowMs,
      heatingPowerKw,
    ))
  );
};

type BookingTask = Pick<OrderedDeferredObjective, 'deviceId' | 'device' | 'objective'>;
type ReservationTask = BookingTask & Pick<ContextualDeferredObjective, 'commitment'>;

type AcceptedCommitment = Extract<DeviceCommitment, { kind: 'accepted' }>;

/** The committed actions' original coverage and energy, and their projected physical draw windows. */
export function readCommittedTaskReservations(
  task: BookingTask, commitment: AcceptedCommitment, nowMs: number, exemptFromBudget: boolean,
) {
  const { authority, latest } = commitment;
  const bookings = reservationsFromSegments(task.deviceId, actionSegments(authority), exemptFromBudget);
  const { device, objective } = task;
  return { bookings, admission: narrowPriorityReservations(
    bookings, device, nowMs, bookedHeatingPowerKw(device, objective.kind, latest),
  ) };
}

/** Ordinary priority and idle reopening both reserve the already accepted revision. */
export function reserveCommittedTask(
  task: ReservationTask, nowMs: number, exemptFromBudget: boolean,
): DeferredObjectivePriorityReservation[] {
  const { commitment } = task;
  if (commitment.kind !== 'accepted') return [];
  return readCommittedTaskReservations(task, commitment, nowMs, exemptFromBudget).admission;
}

/**
 * What a task with a resolved evaluation holds against the tasks below it, and
 * whether it governs its device. The one answer for single and grouped goals.
 */
export type TaskPriorityHold = {
  /**
   * Its bookings reach the tasks below at their booked power: for a task
   * accepted near its target, only its booked top-ups. A task with no work
   * left books nothing. A task that no longer governs reaches them as its
   * device's maximum step instead (`HigherRankedLoad`), never both; only a
   * device with no known maximum keeps its bookings.
   */
  holdsBookings: boolean;
  /** It controls its device: it has a plan and its deadline is ahead, also once its target is reached. */
  governs: boolean;
  /** Confirmed non-delivery, or running on available power, withdraws its reservations. */
  suppressed: boolean;
};

export function resolveTaskPriorityHold(
  task: Pick<OrderedDeferredObjective, 'deviceId' | 'device' | 'objective' | 'reservationEligible'>,
  evaluation: TaskEvaluation,
  readers: Pick<TaskEvaluationReaders, 'isReservationSuppressed'>,
  nowMs: number,
): TaskPriorityHold {
  const { deviceId, device, objective } = task;
  const suppressed = evaluation.usesAvailablePower === true || readers.isReservationSuppressed(
    deviceId, objective.deadlineAtMs, objective.preparation, objective.goalIdentity,
  );
  const reserves = task.reservationEligible && !suppressed;
  const governs = reserves && objective.deadlineAtMs > nowMs && evaluation.planning.kind === 'allocated';
  const holdsBookings = reserves && resolveTaskRemainingWork(evaluation.completion) !== 'none'
    && (governs || device === undefined || resolveHighestObjectiveAdmissionPowerKw(device) === null);
  return { holdsBookings, governs, suppressed };
}

/**
 * A single goal's bookings at their booked coverage, before narrowing: its
 * fresh allocation, or its accepted revision. Its energy is exempt as its
 * evaluation holds that grant.
 */
export function buildTaskBookings(
  evaluation: TaskEvaluation, task: ReservationTask,
): DeferredObjectivePriorityReservation[] {
  const { planning, permissions } = evaluation;
  if (planning.kind === 'allocated' && !planning.plan.frozenRead) {
    // A fresh allocation is authoritative even when empty.
    return reservationsFromSegments(
      task.deviceId, buildLiveReservationSegments(planning.plan), permissions.budgetExempt,
    );
  }
  const { commitment } = task;
  return commitment.kind === 'accepted'
    ? reservationsFromSegments(task.deviceId, actionSegments(commitment.authority), permissions.budgetExempt)
    : [];
}

/**
 * Bookings narrowed to their draw: a fresh allocation at the rate its
 * evaluation learnt, an accepted one at the rate its revision booked.
 */
export function narrowTaskBookings(
  bookings: readonly DeferredObjectivePriorityReservation[], evaluation: TaskEvaluation, task: ReservationTask,
  nowMs: number, learnedHeatingDeliveryKw: number | null,
): DeferredObjectivePriorityReservation[] {
  const { planning } = evaluation;
  const { commitment, device, objective } = task;
  const savedPowerKw = commitment.kind === 'accepted'
    ? bookedHeatingPowerKw(device, objective.kind, commitment.latest) : null;
  const fresh = planning.kind === 'allocated' && !planning.plan.frozenRead;
  return narrowPriorityReservations([...bookings], device, nowMs, fresh ? learnedHeatingDeliveryKw : savedPowerKw);
}

type PriorityReservationSegment = DeferredObjectivePriorityReservation['energySegments'][number];

/** Coverage where a preparation heater keeps its ordinary mode load. */
/* eslint-disable functional/immutable-data -- The complement is a newly created local array. */
const unbookedPreparationLoad = (
  bookings: readonly DeferredObjectivePriorityReservation[],
  nowMs: number,
  horizonEndMs: number,
): PriorityReservationSegment[] => {
  const occupied = bookings.flatMap((booking) => booking.energySegments)
    .sort((left, right) => left.startMs - right.startMs);
  const gaps: PriorityReservationSegment[] = [];
  let coveredThrough = nowMs;
  for (const { startMs, endMs } of occupied) {
    const nextStart = Math.min(startMs, horizonEndMs);
    if (nextStart > coveredThrough) gaps.push({ startMs: coveredThrough, endMs: nextStart, plannedKWh: 0 });
    coveredThrough = Math.min(horizonEndMs, Math.max(coveredThrough, endMs));
    if (coveredThrough >= horizonEndMs) return gaps;
  }
  if (coveredThrough < horizonEndMs) gaps.push({ startMs: coveredThrough, endMs: horizonEndMs, plannedKWh: 0 });
  return gaps;
};
/* eslint-enable functional/immutable-data */

const releasedPreparationLoad = (
  evaluation: TaskEvaluation, nowMs: number, horizonEndMs: number,
): PriorityReservationSegment[] => {
  if (evaluation.planning.kind !== 'allocated') return [];
  const { plan } = evaluation.planning;
  if (plan.currentHourClaim !== 'released' || !plan.currentBucket?.plannedUsefulEnergyKWh) return [];
  const bucket = plan.plannedBuckets.find(({ id }) => id === plan.currentBucket?.bucketId);
  if (!bucket) return [];
  const startMs = Math.max(nowMs, bucket.startMs);
  const endMs = Math.min(horizonEndMs, bucket.endMs);
  return startMs < endMs ? [{ startMs, endMs, plannedKWh: 0 }] : [];
};

/** Ordinary admission load never adds booked energy or preparation authority. */
export const buildPreparationOrdinaryLoad = (
  evaluation: TaskEvaluation,
  bookings: readonly DeferredObjectivePriorityReservation[],
  admissionPowerKw: number,
  nowMs: number,
  horizonEndMs: number,
  serveLiveRelease: boolean,
): DeferredObjectivePriorityReservation[] => {
  const energySegments = [
    ...unbookedPreparationLoad(bookings, nowMs, horizonEndMs),
    ...(serveLiveRelease ? releasedPreparationLoad(evaluation, nowMs, horizonEndMs) : []),
  ];
  return energySegments.length > 0 ? [{
    deviceId: evaluation.deviceId,
    topologyKey: 'mode-preparation-ordinary',
    startsAtMs: nowMs,
    admissionOnly: true,
    plannedKWh: 0,
    admissionPowerKw,
    energySegments,
  }] : [];
};
