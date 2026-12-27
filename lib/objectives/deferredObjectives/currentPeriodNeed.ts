import {
  getSteppedLoadHighestStep, getSteppedLoadStep, sortSteppedLoadSteps,
} from '../../../packages/shared-domain/src/deviceControlProfiles';
import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';
import type { SteppedLoadStep } from '../../../packages/contracts/src/types';
import type { ObjectiveDeviceInput } from '../types';
import { keepsToBookedStep, planningGoalKey, type DeviceAllocation, type DeviceAction } from './deviceCommitment';
import type { StoredObjectiveEntry } from './goalIdentity';
import {
  ENERGY_EPSILON_KWH, normalizeHorizonBuckets, resolveBucketStepCapacityKWh, selectBucketsInIntervals,
  type NormalizedBucket,
} from './bucketAllocation';
import { isWorthPausingFor, resolveContinuousHeating } from './continuousHeating';
import { adjustCurrentClaim, resolveCurrentHourBooking } from './currentHourClaim';
import { DEADLINE_RESERVE_MS } from './deadline';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import { admitUnderPowerLimit } from './horizonPlanner';
import { resolveObjectiveSteps } from './objectiveSteps';
import { resolveTaskHeatingPowerKw } from './objectiveStepPower';
import { buildDeferredObjectivePolicyHorizon, resolveDeferredObjectivePowerLimit } from './policyHorizon';
import { isMeaningfullyCheaper } from './priceBand';
import type { CoordinatedDeferredObjective } from './priorityAllocation';
import { getActiveObjectiveSteps, normalizeObjectiveSteps, resolveHighestStepWithinHeadroom } from './stepSelection';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationInputs';
import {
  mapDeviceDiagnostic, type CurrentDeviceAction, type GoalReport, type TaskEvaluationReport,
} from './taskEvaluationReport';
import { resolveTaskRemainingWork } from './taskCompletion';
import { buildPolicyHorizonInputs } from './taskPricePlanning';
import type {
  DeferredObjectiveHorizonPlan, DeferredObjectivePriorityReservation, DeferredObjectiveStep,
} from './types';

/** Every native price period starts on one of these edges, so a check never outlives its period. */
const CHECK_INTERVAL_MS = 15 * 60_000;
const POWER_EPSILON_KW = 0.001;

/**
 * What a task that claims the current period does with it, until the next quarter hour:
 * - `covered_later`: later, meaningfully cheaper booked periods hold the rest, so it gives the period up;
 * - `up_to_step`: cheaper booked periods follow but do not hold the rest, so the period is
 *   dear and the device runs up to its booked step (`step`);
 * - `as_needed`: no cheaper booked period follows, so the device takes what it needs.
 */
export type CurrentPeriodAnswer =
  | { kind: 'covered_later' }
  | { kind: 'up_to_step'; step: SteppedLoadStep }
  | { kind: 'as_needed' };

const AS_NEEDED = { kind: 'as_needed' } as const;
const COVERED_LATER = { kind: 'covered_later' } as const;

type HeldCheck = { interval: number; taskSignature: string; answer: CurrentPeriodAnswer };
type CurrentPeriodObligation = { objective: StoredObjectiveEntry; revisionKey: string };

/** Use the saved action's actual span, including edges inside a native price period. */
const currentPeriodRevisionKey = (
  task: CoordinatedDeferredObjective, plan: DeferredObjectiveHorizonPlan, nowMs: number,
): string => {
  if (plan.frozenRead && task.commitment.kind === 'accepted') {
    const { authority, latest } = task.commitment;
    const action = authority.actions.find(({ startMs, endMs }) => startMs <= nowMs && nowMs < endMs);
    return JSON.stringify([latest.revisedAtMs, action?.sourceBucketId, action?.startMs, action?.endMs]);
  }
  const bucket = plan.plannedBuckets.find(({ id }) => id === plan.currentBucket?.bucketId);
  return JSON.stringify([nowMs, bucket?.sourceBucketId, bucket?.startMs, bucket?.endMs]);
};

/**
 * The steps the device is known to deliver. A charger's ladder can end in one
 * step it has not reached yet, offered so PELS can try it; work is never
 * postponed on the strength of that step.
 */
const resolveReachedSteps = (
  device: ObjectiveDeviceInput, steps: DeferredObjectiveStep[],
): DeferredObjectiveStep[] => {
  const { highestReachedPowerKw } = device;
  if (highestReachedPowerKw === undefined) return steps;
  const reached = steps.filter((step) => step.admissionPowerKw <= highestReachedPowerKw + POWER_EPSILON_KW);
  return reached.length > 0 ? reached : steps.slice(0, 1);
};

/** The lowest step of a charger that can slow down instead of stopping. */
const resolveLowestChargingStepId = (device: ObjectiveDeviceInput): string | null => {
  if (!isEvDevice(device) || device.permittedChargingEnvelopes !== undefined) return null;
  const running = sortSteppedLoadSteps(device.steppedLoadProfile?.steps ?? [])
    .filter((step) => step.planningPowerW > 0);
  const [lowest] = running;
  return lowest !== undefined && running.length > 1 ? lowest.id : null;
};

/** The end of the joined charging run the current period belongs to. */
const resolveRunEndMs = (plan: DeferredObjectiveHorizonPlan): number => {
  let endMs = plan.horizonStartMs;
  for (const bucket of plan.plannedBuckets) {
    if (bucket.endMs <= endMs) continue;
    if (bucket.startMs > endMs || !bucket.keepCharging) break;
    endMs = bucket.endMs;
  }
  return endMs;
};

/**
 * The one exception to the booked-step limit: where the task would otherwise miss,
 * because its bookings (the booked step here, the later dear periods at what they
 * book, the cheaper periods at the top step) and the last hour before ready-by at
 * the top step still leave work, the limit rises to the lowest step at which they
 * do not, and is lifted where none does. An unfinished task may use available power
 * in that last hour, booked or not. A task that cannot finish therefore runs as it
 * needs. Without this the limit is the booked step.
 */
const raiseLimitToCoverNeed = (
  booked: DeferredObjectiveStep, reached: readonly DeferredObjectiveStep[], current: NormalizedBucket,
  laterKWh: number, needKWh: number,
): DeferredObjectiveStep | null => reached
  .filter((step) => step.admissionPowerKw >= booked.admissionPowerKw)
  .find((step) => needKWh - laterKWh - resolveBucketStepCapacityKWh(current, step) <= ENERGY_EPSILON_KWH) ?? null;

/** What periods hold when each runs at the highest reached step its room allows. */
const resolveFullReachedKWh = (
  buckets: readonly NormalizedBucket[], reached: readonly [DeferredObjectiveStep, ...DeferredObjectiveStep[]],
): number => {
  const highest = reached.at(-1)!;
  let kWh = 0;
  for (const bucket of buckets) {
    kWh += resolveBucketStepCapacityKWh(bucket, resolveHighestStepWithinHeadroom(reached, bucket.room, highest));
  }
  return kWh;
};

/**
 * The answer from the resolved quantities: the need, the current period, the later
 * meaningfully cheaper booked periods, the energy the later dear periods book, the
 * last hour before ready-by, the reached steps, and the step booked here. Cheaper
 * periods and the last hour count at full reached power. Only the cheaper periods
 * can cover the rest; the others count only towards raising the limit.
 */
export function decideCurrentPeriod(
  needKWh: number, current: NormalizedBucket, cheaper: readonly NormalizedBucket[], dearBookedKWh: number,
  reserve: readonly NormalizedBucket[],
  reached: readonly [DeferredObjectiveStep, ...DeferredObjectiveStep[]], bookedStepId: string | null,
): { kind: 'covered_later' } | { kind: 'up_to_step'; step: DeferredObjectiveStep } | { kind: 'as_needed' } {
  if (cheaper.length === 0) return AS_NEEDED;
  const highest = reached.at(-1)!;
  const cheaperKWh = resolveFullReachedKWh(cheaper, reached);
  if (needKWh - cheaperKWh <= ENERGY_EPSILON_KWH) return COVERED_LATER;
  const booked = reached.find(({ id }) => id === bookedStepId);
  // A period booked at 0 kWh, or claimed without a booking, has no step to keep to.
  if (booked === undefined) return AS_NEEDED;
  const laterKWh = cheaperKWh + dearBookedKWh + resolveFullReachedKWh(reserve, reached);
  const limit = raiseLimitToCoverNeed(booked, reached, current, laterKWh, needKWh);
  return limit === null || limit === highest ? AS_NEEDED : { kind: 'up_to_step', step: limit };
}

/** The energy the plan books within a period, prorated over each booking's span. */
const resolveBookedKWh = (plan: DeferredObjectiveHorizonPlan, period: NormalizedBucket): number => {
  let kWh = 0;
  for (const bucket of plan.plannedBuckets) {
    const overlapMs = Math.min(bucket.endMs, period.endMs) - Math.max(bucket.startMs, period.startMs);
    if (!bucket.booked || overlapMs <= 0) continue;
    kWh += bucket.plannedUsefulEnergyKWh * overlapMs / (bucket.endMs - bucket.startMs);
  }
  return kWh;
};

const booksEnergyNow = (plan: DeferredObjectiveHorizonPlan): boolean => {
  const booking = resolveCurrentHourBooking(plan.currentBucket);
  return booking === 'booked_with_energy' || booking === 'booked_continuous';
};

/** The step the plan booked for the current period, when it books energy there. */
const resolveBookedStepId = (plan: DeferredObjectiveHorizonPlan): string | null => (
  booksEnergyNow(plan) ? plan.currentBucket?.expectedStepId ?? null : null
);

/** A limit binds only on a rung of the device's own ladder below its top. */
const resolveLadderLimit = (device: ObjectiveDeviceInput, stepId: string): CurrentPeriodAnswer => {
  const profile = device.steppedLoadProfile;
  const step = profile === undefined ? null : getSteppedLoadStep(profile, stepId);
  if (!profile || !step || getSteppedLoadHighestStep(profile)?.id === step.id) return AS_NEEDED;
  return { kind: 'up_to_step', step };
};

function resolvePeriodHorizon(
  task: CoordinatedDeferredObjective & { device: ObjectiveDeviceInput },
  snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
  reservations: readonly DeferredObjectivePriorityReservation[],
) {
  const { device, objective } = task;
  const { nowMs } = snapshot;
  const { deadlineAtMs } = objective;
  const inputs = buildPolicyHorizonInputs(
    snapshot, task, reservations, deadlineAtMs,
    readers.buildPriceHorizon(nowMs, deadlineAtMs, snapshot.priceBasis),
  );
  const horizon = buildDeferredObjectivePolicyHorizon({ ...inputs, exemptFromBudget: true });
  if (horizon.reasonCode !== null) return null;
  const buckets = normalizeHorizonBuckets(nowMs, deadlineAtMs, DEADLINE_RESERVE_MS, horizon.buckets);
  const current = buckets.find((bucket) => bucket.current);
  if (!current || current.price === null) return null;
  const heatingPowerKw = resolveTaskHeatingPowerKw(device, objective.kind, snapshot.profiles, nowMs);
  const [lowest, ...higher] = resolveReachedSteps(device, admitUnderPowerLimit(
    getActiveObjectiveSteps(normalizeObjectiveSteps(resolveObjectiveSteps(device, heatingPowerKw))),
    resolveDeferredObjectivePowerLimit(inputs.powerLimits, inputs.hasSolarProduction),
  ));
  if (lowest === undefined) return null;
  const reached: [DeferredObjectiveStep, ...DeferredObjectiveStep[]] = [lowest, ...higher];
  return { buckets, current, reached };
}

/** A single goal can count its last hour for raising the step even outside a booking. */
const resolveCurrentPeriodAnswer = (
  task: CoordinatedDeferredObjective & { device: ObjectiveDeviceInput },
  plan: DeferredObjectiveHorizonPlan,
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  reservations: readonly DeferredObjectivePriorityReservation[],
  fromMs: number,
): CurrentPeriodAnswer | null => {
  const horizon = resolvePeriodHorizon(task, snapshot, readers, reservations);
  if (!horizon) return null;
  const { buckets, current, reached } = horizon;
  const currentPrice = current.price;

  // Room heating that has started pauses by its own rule: only a booking with
  // energy, clearly cheaper, is worth it. Its 0 kWh bookings keep warm, no more.
  const keepsWarm = task.continuousHeating === 'started';
  const isCheaper = keepsWarm ? isWorthPausingFor : isMeaningfullyCheaper;
  const booked = plan.plannedBuckets
    .filter((bucket) => bucket.booked && (!keepsWarm || bucket.plannedUsefulEnergyKWh > 0))
    .map(({ startMs, endMs }) => ({ startsAtMs: startMs, endsAtMs: endMs }));
  const later = selectBucketsInIntervals(buckets, booked).filter((bucket) => (
    !bucket.current && !bucket.reserve && bucket.startMs >= fromMs
  ));
  const cheaper = later.filter((bucket) => isCheaper(bucket.price, currentPrice));
  const dearBookedKWh = later.filter((bucket) => !isCheaper(bucket.price, currentPrice))
    .reduce((sum, bucket) => sum + resolveBookedKWh(plan, bucket), 0);
  // The last hour before ready-by, booked or not; in that hour itself, nothing follows.
  const reserve = current.reserve ? [] : buckets.filter((bucket) => bucket.reserve);
  const answer = decideCurrentPeriod(
    plan.energyNeededKWh, current, cheaper, dearBookedKWh, reserve, reached, resolveBookedStepId(plan),
  );
  return answer.kind === 'up_to_step' ? resolveLadderLimit(task.device, answer.step.id) : answer;
};

// A long trip's timing, and the latest start of work without prices, are chosen
// for reasons a cheaper period does not change.
const mayYieldToCheaperPeriods = (plan: DeferredObjectiveHorizonPlan): boolean => (
  plan.currentHourClaim === 'claimed' && plan.energyNeededKWh > ENERGY_EPSILON_KWH
  && plan.departureHold === undefined && plan.maximumStepId === undefined
  && plan.runsOnAvailablePower !== true
);

/** A joined charging run without a lower step yields only to the periods after the run. */
const resolveCheaperFromMs = (
  device: ObjectiveDeviceInput, plan: DeferredObjectiveHorizonPlan, nowMs: number,
): number => (
  resolveCurrentHourBooking(plan.currentBucket) === 'booked_continuous' && resolveLowestChargingStepId(device) === null
    ? resolveRunEndMs(plan) : nowMs
);

const withPlan = (
  diagnostic: DeferredObjectiveDiagnostic, plan: DeferredObjectiveHorizonPlan,
): DeferredObjectiveDiagnostic => ({
  ...diagnostic, evaluation: { ...diagnostic.evaluation, planning: { kind: 'allocated', plan } },
});

/** A goal of a shared device that claims the current period with work left in its window. */
const claimsCurrentPeriod = ({ objective, diagnostic: { evaluation } }: GoalReport, nowMs: number): boolean => (
  objective.enabled && (objective.goalIdentity?.startsAtMs ?? 0) <= nowMs && nowMs < objective.deadlineAtMs
  && evaluation.planning.kind === 'allocated' && evaluation.usesAvailablePower !== true
  && resolveTaskRemainingWork(evaluation.completion) !== 'none' && mayYieldToCheaperPeriods(evaluation.planning.plan)
);

const isAllocatedPlan = (diagnostic: DeferredObjectiveDiagnostic): DeferredObjectiveHorizonPlan | undefined => (
  diagnostic.evaluation.planning.kind === 'allocated' ? diagnostic.evaluation.planning.plan : undefined
);

/** Capacity within one served action, at a step allowed for the overlapping span. */
function actionEnergy(
  action: DeviceAction, bucket: NormalizedBucket, step: DeferredObjectiveStep, bookedOnly: boolean,
): number {
  const overlapMs = Math.min(bucket.endMs, action.endMs) - Math.max(bucket.startMs, action.startMs);
  if (overlapMs <= 0) return 0;
  const capacity = resolveBucketStepCapacityKWh(bucket, step) * overlapMs / (bucket.endMs - bucket.startMs);
  return bookedOnly ? Math.min(capacity, action.plannedKWh * overlapMs / (action.endMs - action.startMs)) : capacity;
}

function laterActionEnergy(
  action: DeviceAction, bucket: NormalizedBucket,
  reached: readonly [DeferredObjectiveStep, ...DeferredObjectiveStep[]], bookedOnly: boolean,
): number {
  const step = bookedOnly
    ? reached.find(({ id }) => id === action.stepId)
    : resolveHighestStepWithinHeadroom(reached, bucket.room, reached.at(-1)!);
  return step ? actionEnergy(action, bucket, step, bookedOnly) : 0;
}

function canReachBookedStep(
  action: DeviceAction, reached: readonly DeferredObjectiveStep[], device: ObjectiveDeviceInput,
): boolean {
  return device.steppedLoadProfile === undefined || reached.some(
    ({ id, admissionPowerKw }) => id === action.stepId && admissionPowerKw <= action.plannedAdmissionPowerKw + 1e-9,
  );
}

const overlapsAction = (bucket: NormalizedBucket, action: DeviceAction): boolean => (
  bucket.startMs < action.endMs && bucket.endMs > action.startMs
);

function resolveLaterActionCapacity(
  allocation: DeviceAllocation, action: CurrentDeviceAction, buckets: readonly NormalizedBucket[],
  reached: readonly [DeferredObjectiveStep, ...DeferredObjectiveStep[]], device: ObjectiveDeviceInput,
  isCheaper: (bucket: NormalizedBucket) => boolean, servesTarget: (later: DeviceAction) => boolean,
) {
  let hasCheaperBooking = false;
  let cheaperKWh = 0;
  let otherKWh = 0;
  // All current work belongs to the one action, even when it crosses a price edge.
  const laterActions = allocation.actions.filter((later) => later.startMs >= action.endMs && later.plannedKWh > 0);
  for (const later of laterActions) {
    const keepsStep = keepsToBookedStep(later, device.control);
    const usable = servesTarget(later) && canReachBookedStep(later, reached, device);
    for (const bucket of buckets.filter((bucket) => overlapsAction(bucket, later))) {
      const cheaper = isCheaper(bucket);
      hasCheaperBooking ||= cheaper;
      if (!usable) continue;
      const energy = laterActionEnergy(later, bucket, reached, keepsStep || (!cheaper && !bucket.reserve));
      if (cheaper) cheaperKWh += energy;
      else otherKWh += energy;
    }
  }
  return { hasCheaperBooking, cheaperKWh, otherKWh };
}

function answerForGoal(
  goal: GoalReport, task: CoordinatedDeferredObjective & { device: ObjectiveDeviceInput },
  snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
  reservations: readonly DeferredObjectivePriorityReservation[],
  action: CurrentDeviceAction, allocation: DeviceAllocation,
): CurrentPeriodAnswer {
  const { objective, diagnostic } = goal;
  const { progress } = diagnostic.evaluation;
  if (objective.kind !== 'temperature' || progress.kind !== 'known') return AS_NEEDED;
  const { device } = task;
  const horizon = resolvePeriodHorizon({ ...task, objective }, snapshot, readers, reservations);
  if (!horizon || horizon.current.reserve) return AS_NEEDED;
  const { buckets, current, reached } = horizon;
  const isCheaper = resolveContinuousHeating(task, objective, readers) === 'started'
    ? isWorthPausingFor : isMeaningfullyCheaper;
  const servesTarget = ({ target }: DeviceAction) => target !== undefined
    && (progress.direction === 'decreasing'
      ? target.targetC <= objective.targetTemperatureC : target.targetC >= objective.targetTemperatureC);
  const { hasCheaperBooking, cheaperKWh, otherKWh } = resolveLaterActionCapacity(
    allocation, action, buckets, reached, device,
    (bucket) => !bucket.reserve && isCheaper(bucket.price, current.price), servesTarget,
  );
  const need = isAllocatedPlan(diagnostic)!.energyNeededKWh;
  if (!hasCheaperBooking) return AS_NEEDED;
  if (need - cheaperKWh <= ENERGY_EPSILON_KWH) return COVERED_LATER;
  const booked = reached.find(({ id }) => id === action.stepId);
  if (!booked || !servesTarget(action)) return AS_NEEDED;
  const limit = reached.find((step) => step.admissionPowerKw >= booked.admissionPowerKw
    && need - cheaperKWh - otherKWh - buckets.reduce(
      (energy, bucket) => energy + actionEnergy(action, bucket, step, false), 0,
    ) <= ENERGY_EPSILON_KWH);
  return limit ? resolveLadderLimit(device, limit.id) : AS_NEEDED;
}

/** A device can yield only when every claiming goal can yield. */
function answerForGoals(
  goals: readonly GoalReport[], task: CoordinatedDeferredObjective & { device: ObjectiveDeviceInput },
  snapshot: TaskEvaluationSnapshot, readers: TaskEvaluationReaders,
  reservations: readonly DeferredObjectivePriorityReservation[],
  action: CurrentDeviceAction, allocation: DeviceAllocation,
): CurrentPeriodAnswer {
  let limit: SteppedLoadStep | undefined;
  for (const goal of goals) {
    const answer = answerForGoal(goal, task, snapshot, readers, reservations, action, allocation);
    if (answer.kind === 'as_needed') return answer;
    if (answer.kind === 'up_to_step' && (!limit || answer.step.planningPowerW > limit.planningPowerW)) {
      limit = answer.step;
    }
  }
  return limit ? { kind: 'up_to_step', step: limit } : COVERED_LATER;
}

/**
 * One home's answers to "does this task need the current period, and how much of it?".
 *
 * An answer stands for the rest of its quarter hour. Asking every cycle would let
 * a device that idles in a skipped period (a tank cools, a battery level is
 * rounded) cross the threshold back and forth. Both live lanes share one
 * instance, so they cannot answer differently.
 */
export class CurrentPeriodNeedChecks {
  private readonly heldByDeviceId = new Map<string, HeldCheck>();

  /** An unavailable check runs the period as the task needs, for this revision and segment. */
  hold(
    deviceId: string, obligation: CurrentPeriodObligation, nowMs: number, check: () => CurrentPeriodAnswer | null,
  ): CurrentPeriodAnswer {
    const interval = Math.floor(nowMs / CHECK_INTERVAL_MS);
    const taskSignature = JSON.stringify([planningGoalKey(obligation.objective), obligation.revisionKey]);
    const held = this.heldByDeviceId.get(deviceId);
    if (held?.interval === interval && held.taskSignature === taskSignature) return held.answer;
    const answer = check() ?? AS_NEEDED;
    this.heldByDeviceId.set(deviceId, { interval, taskSignature, answer });
    return answer;
  }

  /**
   * The single rule for a period a task claims, for every device and task kind, on
   * a fresh plan and on a saved one. When later, meaningfully cheaper booked periods
   * hold what is left, the task gives the period up. When cheaper booked periods
   * follow but do not hold it, the period is dear: the device runs up to the step
   * booked here (`raiseLimitToCoverNeed` is the one exception). Otherwise the device
   * takes what it needs.
   *
   * What giving it up means is the device's: a stepped charger with energy booked
   * here drops to its lowest step, which avoids a charging break; any other
   * device takes its normal released state. A joined charging run is never
   * interrupted: without a lower step it yields only when the periods after the run
   * cover the need. The booking itself stays, as a fallback.
   */
  apply(
    diagnostic: DeferredObjectiveDiagnostic,
    task: CoordinatedDeferredObjective,
    snapshot: TaskEvaluationSnapshot,
    readers: TaskEvaluationReaders,
    reservations: readonly DeferredObjectivePriorityReservation[],
  ): DeferredObjectiveDiagnostic {
    const { evaluation } = diagnostic;
    const { device } = task;
    if (device === undefined || evaluation.planning.kind !== 'allocated' || evaluation.usesAvailablePower) {
      return diagnostic;
    }
    const { plan } = evaluation.planning;
    if (!mayYieldToCheaperPeriods(plan)) return diagnostic;
    const { nowMs } = snapshot;
    const answer = this.hold(
      task.deviceId, { objective: task.objective, revisionKey: currentPeriodRevisionKey(task, plan, nowMs) }, nowMs,
      () => resolveCurrentPeriodAnswer(
        { ...task, device }, plan, snapshot, readers, reservations, resolveCheaperFromMs(device, plan, nowMs),
      ),
    );
    if (answer.kind === 'up_to_step') {
      return withPlan(diagnostic, adjustCurrentClaim(plan, { kind: 'booked_step', step: answer.step }));
    }
    if (answer.kind === 'as_needed') return diagnostic;
    const lowestStepId = booksEnergyNow(plan) ? resolveLowestChargingStepId(device) : null;
    return withPlan(diagnostic, adjustCurrentClaim(plan, { kind: 'cheaper_periods', lowestStepId }));
  }

  /** Apply the shared action's live decision while keeping its saved booking. */
  applyToGoals(
    report: TaskEvaluationReport,
    task: CoordinatedDeferredObjective,
    snapshot: TaskEvaluationSnapshot,
    readers: TaskEvaluationReaders,
    reservations: readonly DeferredObjectivePriorityReservation[],
  ): TaskEvaluationReport {
    const { device } = task;
    const { nowMs } = snapshot;
    const devicePlan = isAllocatedPlan(report.diagnostic);
    const goals = report.goals.filter((goal) => claimsCurrentPeriod(goal, nowMs));
    const { currentAction, allocation } = report;
    if (!device || !devicePlan || !currentAction || !allocation || goals.length === 0) return report;
    // A hold keeps its own target warm, even when another goal has work left.
    if (currentAction.plannedKWh <= 0 || keepsToBookedStep(currentAction, device.control)) return report;
    // A withdrawn action can remove cheaper capacity without changing the saved revision.
    const servedEnergyStarts = report.replan
      ? allocation.actions.filter(({ plannedKWh }) => plannedKWh > 0).map(({ startMs }) => startMs)
      : null;
    const revisionKey = JSON.stringify([
      currentPeriodRevisionKey(task, devicePlan, nowMs), servedEnergyStarts,
      ...goals.map(({ objective }) => planningGoalKey(objective)),
    ]);
    const answer = this.hold(
      task.deviceId, { objective: task.objective, revisionKey }, nowMs,
      () => answerForGoals(goals, { ...task, device }, snapshot, readers, reservations, currentAction, allocation),
    );
    if (answer.kind === 'as_needed') return report;
    if (answer.kind === 'up_to_step') {
      const limited = adjustCurrentClaim(devicePlan, { kind: 'booked_step', step: answer.step });
      return mapDeviceDiagnostic(report, (diagnostic) => withPlan(diagnostic, limited));
    }
    const release = (plan: DeferredObjectiveHorizonPlan) => adjustCurrentClaim(
      plan, { kind: 'cheaper_periods', lowestStepId: null },
    );
    return {
      ...report,
      diagnostic: withPlan(report.diagnostic, release(devicePlan)),
      goals: report.goals.map((goal) => {
        const plan = isAllocatedPlan(goal.diagnostic);
        return plan?.currentHourClaim === 'claimed'
          ? { ...goal, diagnostic: withPlan(goal.diagnostic, release(plan)) } : goal;
      }),
    };
  }
}
