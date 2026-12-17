import { bookingStartMs } from '../../../packages/shared-domain/src/deferredPlanBookedHours';
import {
  resolveEvChargingManualAllowance, type EvChargingSessionSmoothingPreference,
} from '../../../packages/shared-domain/src/settings/evChargingSessionSmoothing';
import type { TaskAllocationRosterSnapshot } from './taskAllocationRoster';
import type { ModePriorityOrder } from '../../../packages/shared-domain/src/settings/modePriorities';
import type {
  DeferredObjectivePlanInterval,
  DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectiveActivePlanReservationSegmentV1,
  DeferredObjectiveActivePlansV2,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  resolveObjectiveProgressDirectionRead,
  type ObjectiveDeviceInput,
} from '../../objectives/types';
import {
  planningGoalKey, resolveDeviceCommitment, type DeviceCommitment, type RecordedDevicePlans,
} from './deviceCommitment';
import { buildObjectiveSignatureForEntry, compareObjectiveSignatures } from './activePlanSignature';
import { buildLiveReservationSegments } from './activePlanSchedule';
import type { TaskEvaluation } from './taskEvaluation';
import { onBookingLadder, resolveHighestObjectiveAdmissionPowerKw, resolveObjectiveSteps } from './objectiveSteps';
import { bookedHeatingPowerKw } from './objectiveStepPower';
import type {
  DeferredObjectivePriorityReservation,
} from './policyHorizon';
import type {
  DeferredObjectiveSettingsEntry,
  DeferredObjectiveRoster,
} from '../../../packages/contracts/src/deferredObjectiveSettings';
import {
  selectMinimumStepForEnergy,
} from './stepSelection';
import type { DeferredObjectiveStep } from './types';
import { resolveActiveCommittedPlan } from './resolveCommittedHours';
import type { PlanningCeilingSchedule } from '../../ports/planningCeilingSchedule';
import { planningCeilingSchedule, type ScheduledPowerLimits } from '../../power/heldCapacityLimit';
import { isTaskSatisfied } from './taskCompletion';
import { taskCapacityFingerprint, TARIFF_CAPACITY_CONTEXT } from './taskCapacityContext';
import type { StoredObjectiveEntry } from './goalIdentity';

const HOUR_MS = 60 * 60 * 1000;
const EPSILON_KWH = 0.001;
const POWER_EPSILON_KW = 0.001;

export type OrderedDeferredObjective = {
  deviceId: string;
  objective: StoredObjectiveEntry;
  /** Sorted by identity. The representative carries the last deadline in the group. */
  groupedGoals?: readonly StoredObjectiveEntry[];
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
  departure?: import('./departureTail').DepartureTailInput;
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

export const orderDeferredObjectives = (
  settings: DeferredObjectiveRoster,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
  /** See `TaskAllocationRoster.observe`: durably out of the main lane. */
  isDeviceExcluded: (deviceId: string) => boolean,
  allocationRoster: TaskAllocationRosterSnapshot,
  activePlans: DeferredObjectiveActivePlansV2,
  // The catalog owner orders the complete visible-plus-grace roster; callers
  // receive only resolved ranks, including temporarily missing devices.
  getPrioritiesForDevices: (deviceIds: readonly string[]) => ModePriorityOrder,
): OrderedDeferredObjective[] => {
  const entries = Object.entries(settings.objectivesByDeviceId).flatMap(([deviceId, objective]) => {
    if (!objective.enabled || isDeviceExcluded(deviceId)) return [];
    const device = deviceById.get(deviceId);
    const activePlan = resolveActiveCommittedPlan(
      deviceId,
      objective,
      resolveObjectiveProgressDirectionRead({
        objectiveKind: objective.kind,
        thermalDirection: device?.thermalDirection ?? 'unknown',
      }),
      activePlans,
    );
    const reservationEligible = device !== undefined || allocationRoster.shouldReserveMissingDevice(
      deviceId,
      activePlan !== undefined,
    );
    return [{ deviceId, objective, device, reservationEligible }];
  });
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
  const inactivePriorities = getPrioritiesForDevices(
    entries.flatMap((entry) => entry.reservationEligible ? [] : [entry.deviceId]),
  );
  const activeDeviceCount = new Set(activeDeviceIds).size;
  const rankedActiveDeviceIds = [...new Set(activeDeviceIds)]
    .sort((left, right) => activePriorities.getPriority(left) - activePriorities.getPriority(right));
  return entries
    .map((entry) => {
      const priority = entry.reservationEligible
        ? activePriorities.getPriority(entry.deviceId)
        : activeDeviceCount + inactivePriorities.getPriority(entry.deviceId);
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

const allocationRosterEntry = (entry: OrderedDeferredObjective): string => JSON.stringify([
  entry.deviceId,
  entry.priority,
  objectiveSignature(entry),
  ...(entry.groupedGoals ? [entry.groupedGoals.map(planningGoalKey)] : []),
  ...(entry.objective.kind === 'ev_soc' && entry.device?.usableEvBatteryKWh !== undefined
    ? [entry.device.usableEvBatteryKWh] : []),
]);

function resolveTaskCommitment(
  task: OrderedDeferredObjective, activePlans: RecordedDevicePlans, context: string,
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
  const keys = task.groupedGoals?.map(planningGoalKey) ?? [planningGoalKey(objective)];
  return resolveDeviceCommitment(plan, keys, context, steps);
}

/** An ordered task with the stable context of its complete allocation prefix. */
export type ContextualDeferredObjective = OrderedDeferredObjective & {
  rosterSignature: string;
  planningContextSignature: string;
  commitment: DeviceCommitment;
};

/**
 * Serialize each roster entry and committed revision once per walk. Appending
 * JSON tuples preserves the persisted format, including nulls in revision tuples.
 */
export const withTaskAllocationContexts = (
  ordered: readonly OrderedDeferredObjective[],
  activePlans: RecordedDevicePlans,
  operatingGeneration = 0, nativePriceRevision?: string, powerLimits?: ScheduledPowerLimits,
): ContextualDeferredObjective[] => {
  // Bookings from a previous operating mode must settle against the new constraints.
  let roster = operatingGeneration ? `[${JSON.stringify([operatingGeneration, nativePriceRevision])},` : '[';
  const capacityFingerprint = powerLimits && taskCapacityFingerprint(powerLimits);
  if (capacityFingerprint !== undefined) {
    roster += `${JSON.stringify([TARIFF_CAPACITY_CONTEXT, capacityFingerprint])},`;
  }
  let quotedRoster = JSON.stringify(roster).slice(0, -1);
  let higherClaims = '[';
  return ordered.map((task, index) => {
    const separator = index === 0 ? '' : ',';
    const entry = allocationRosterEntry(task);
    roster += separator + entry;
    // Escape each entry once rather than re-escaping every complete prefix.
    quotedRoster += separator + JSON.stringify(entry).slice(1, -1);
    const plan = activePlans.plansByDeviceId[task.deviceId];
    const planningContextSignature = `[${quotedRoster}]",${higherClaims}]]`;
    const contextual = {
      ...task,
      rosterSignature: `${roster}]`,
      planningContextSignature,
      commitment: resolveTaskCommitment(task, activePlans, planningContextSignature),
    };
    const identity = plan?.latest?.lowerPriorityContext ?? plan?.latest;
    higherClaims += separator + JSON.stringify([
      task.deviceId, plan?.objectiveSignature, identity?.revision, identity?.revisedAtMs,
    ]);
    return contextual;
  });
};

export const buildTaskAllocationContextSignature = (params: {
  rosterSignature: string;
  higherPriorityReservations?: readonly DeferredObjectivePriorityReservation[];
}): string => {
  const claimsByKey = new Map<string, readonly [string, string]>();
  for (const reservation of params.higherPriorityReservations ?? []) {
    if (reservation.admissionOnly) continue;
    const claim = [reservation.deviceId, reservation.topologyKey] as const;
    claimsByKey.set(JSON.stringify(claim), claim);
  }
  return JSON.stringify([
    params.rosterSignature,
    [...claimsByKey.values()]
      .sort((left, right) => compareDeviceIdAsc(left[0], right[0]) || compareDeviceIdAsc(left[1], right[1])),
  ]);
};

// A legacy booking without a known rung can draw up to the greatest ceiling
// across its covered span. With limits off, only its average power is known.
const legacyBookingCeilingKw = (
  ceiling: PlanningCeilingSchedule, startMs: number, endMs: number,
): number | null => {
  const limits = [startMs, ...ceiling.transitions(startMs, endMs)].flatMap((atMs) => {
    const kw = ceiling.at(atMs);
    return kw === null ? [] : [kw];
  });
  return limits.length > 0 ? Math.max(...limits) : null;
};

export const reservationsFromSegments = (
  deviceId: string,
  segments: readonly DeferredObjectiveActivePlanReservationSegmentV1[],
  exemptFromBudget: boolean,
): DeferredObjectivePriorityReservation[] => segments.map((segment) => ({
  deviceId,
  topologyKey: segment.sourceBucketId ?? `segment:${segment.startMs}:${segment.endMs}`,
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
  heatingPowerKw: number | null = null,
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

/** Original committed coverage and energy, before projecting physical draw windows. */
export const committedPriorityReservations = (
  deviceId: string,
  latest: DeferredObjectiveActivePlanRevisionV1,
  device: ObjectiveDeviceInput | undefined,
  powerLimits: ScheduledPowerLimits,
  deadlineAtMs: number,
  exemptFromBudget: boolean,
): DeferredObjectivePriorityReservation[] => {
  if (latest.reservationSegments !== undefined) {
    return reservationsFromSegments(deviceId, latest.reservationSegments, exemptFromBudget);
  }
  // Legacy revisions only recorded hours. Resolve missing power on the
  // booking ladder once per revision, keeping the original price-period key.
  let steps: DeferredObjectiveStep[] | undefined;
  let ceiling: PlanningCeilingSchedule | undefined;
  const admissionPowerKw = (hour: DeferredObjectivePlanInterval, startMs: number, endMs: number): number => {
    const persisted = hour.plannedAdmissionPowerKw;
    if (typeof persisted === 'number' && Number.isFinite(persisted) && persisted > 0) return persisted;
    const durationHours = Math.min(1, Math.max(Number.EPSILON, (endMs - startMs) / HOUR_MS));
    steps ??= device ? resolveObjectiveSteps(onBookingLadder(device)) : [];
    const step = selectMinimumStepForEnergy(steps, hour.plannedKWh, durationHours, EPSILON_KWH);
    if (step) return step.admissionPowerKw;
    ceiling ??= planningCeilingSchedule(powerLimits);
    return legacyBookingCeilingKw(ceiling, startMs, endMs) ?? hour.plannedKWh / durationHours;
  };
  return latest.hours.flatMap((hour) => {
    const startMs = bookingStartMs(hour);
    const endMs = Math.min(hour.endsAtMs, deadlineAtMs);
    if (endMs <= startMs || hour.plannedKWh <= 0) return [];
    return [{
      deviceId,
      topologyKey: `legacy:${hour.startsAtMs}:${startMs}-${endMs}`,
      startsAtMs: hour.startsAtMs,
      plannedKWh: hour.plannedKWh,
      admissionPowerKw: admissionPowerKw(hour, startMs, endMs),
      exemptFromBudget,
      energySegments: [{ startMs, endMs, plannedKWh: hour.plannedKWh }],
    }];
  });
};

export const buildPriorityReservations = (
  evaluation: TaskEvaluation,
  objective: DeferredObjectiveSettingsEntry,
  device: ObjectiveDeviceInput | undefined,
  activePlans: DeferredObjectiveActivePlansV2,
  powerLimits: ScheduledPowerLimits,
  nowMs: number,
  heatingPowerKw: number | null = null,
): DeferredObjectivePriorityReservation[] => {
  if (isTaskSatisfied(evaluation.completion)) return [];
  const activePlan = resolveActiveCommittedPlan(
    evaluation.deviceId,
    objective,
    evaluation.progress.kind === 'known'
      ? evaluation.progress.direction
      : resolveObjectiveProgressDirectionRead({
        objectiveKind: objective.kind,
        thermalDirection: device?.thermalDirection ?? 'unknown',
      }),
    activePlans, powerLimits,
  );
  const exemptFromBudget = evaluation.permissions.budgetExempt;
  if (evaluation.planning.kind === 'allocated' && evaluation.planning.plan.frozenRead !== true) {
    return narrowPriorityReservations(reservationsFromSegments(
      evaluation.deviceId,
      buildLiveReservationSegments(evaluation.planning.plan),
      exemptFromBudget,
    ), device, nowMs, heatingPowerKw);
  }
  // Fresh allocation is authoritative even when empty; frozen/inactive reads
  // retain the coherent settled revision's exact segments or legacy coverage.
  if (activePlan === undefined) return [];
  return narrowPriorityReservations(committedPriorityReservations(
    evaluation.deviceId, activePlan.latest, device, powerLimits, objective.deadlineAtMs, exemptFromBudget,
  ), device, nowMs, bookedHeatingPowerKw(device, objective.kind, activePlan.latest));
};

type PriorityReservationSegment = DeferredObjectivePriorityReservation['energySegments'][number];

/** With no timed claim, the ordinary priority walk already accounts for this device. */
export const resolvePreparationOrdinaryPower = (
  { objective, device }: OrderedDeferredObjective,
  governs: boolean,
  bookings: readonly DeferredObjectivePriorityReservation[],
): number | null => (
  objective.preparation && governs && bookings.length > 0 && device?.control.commandAuthority
    ? resolveHighestObjectiveAdmissionPowerKw(device) : null
);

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
