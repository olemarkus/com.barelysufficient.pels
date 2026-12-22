import { sortSteppedLoadSteps } from '../../../packages/shared-domain/src/deviceControlProfiles';
import { isEvDevice } from '../../../packages/shared-domain/src/commandableNow';
import type { ObjectiveDeviceInput } from '../types';
import { planningGoalKey } from './deviceCommitment';
import type { StoredObjectiveEntry } from './goalIdentity';
import {
  ENERGY_EPSILON_KWH, normalizeHorizonBuckets, resolveBucketStepCapacityKWh, selectBucketsInIntervals,
} from './bucketAllocation';
import { isWorthPausingFor } from './continuousHeating';
import { adjustCurrentClaim, resolveCurrentHourBooking } from './currentHourClaim';
import { DEADLINE_RESERVE_MS } from './deadline';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import { admitUnderPowerLimit } from './horizonPlanner';
import { resolveObjectiveSteps } from './objectiveSteps';
import { resolveTaskHeatingPowerKw } from './objectiveStepPower';
import { buildDeferredObjectivePolicyHorizon, resolveDeferredObjectivePowerLimit } from './policyHorizon';
import type { DeferredObjectivePriorityReservation } from './policyHorizon';
import { isMeaningfullyCheaper } from './priceBand';
import type { CoordinatedDeferredObjective } from './priorityAllocation';
import { getActiveObjectiveSteps, normalizeObjectiveSteps, resolveHighestStepWithinHeadroom } from './stepSelection';
import type { TaskEvaluationReaders, TaskEvaluationSnapshot } from './taskEvaluationCoordinator';
import { buildPolicyHorizonInputs } from './taskPricePlanning';
import type { DeferredObjectiveHorizonPlan, DeferredObjectiveStep } from './types';

/** Every native price period starts on one of these edges, so a check never outlives its period. */
const CHECK_INTERVAL_MS = 15 * 60_000;
const POWER_EPSILON_KW = 0.001;

type HeldCheck = { interval: number; taskSignature: string; coveredLater: boolean };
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
 * Whether the remaining need fits in the booked periods from `fromMs` on that are
 * cheaper than the current one by the task's margin, at the steps the device has reached
 * and within the house forecast and higher-priority bookings the planner books
 * with. The daily budget is a soft share, not room: running in a dear period does
 * not add to it, so it never keeps a task in one. The hour before ready-by is the
 * task's reserve and never counts. Null when there are no prices to compare.
 */
const fitsInCheaperBookedPeriods = (
  task: CoordinatedDeferredObjective & { device: ObjectiveDeviceInput },
  plan: DeferredObjectiveHorizonPlan,
  snapshot: TaskEvaluationSnapshot,
  readers: TaskEvaluationReaders,
  reservations: readonly DeferredObjectivePriorityReservation[],
  fromMs: number,
): boolean | null => {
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
  const currentPrice = buckets.find((bucket) => bucket.current)?.price ?? null;
  if (currentPrice === null) return null;

  // Room heating that has started pauses by its own rule: only a booking with
  // energy, clearly cheaper, is worth it. Its 0 kWh bookings keep warm, no more.
  const keepsWarm = task.continuousHeating === 'started';
  const isCheaper = keepsWarm ? isWorthPausingFor : isMeaningfullyCheaper;
  const booked = plan.plannedBuckets
    .filter((bucket) => bucket.booked && (!keepsWarm || bucket.plannedUsefulEnergyKWh > 0))
    .map(({ startMs, endMs }) => ({ startsAtMs: startMs, endsAtMs: endMs }));
  const cheaper = selectBucketsInIntervals(buckets, booked).filter((bucket) => (
    !bucket.current && !bucket.reserve && bucket.startMs >= fromMs && isCheaper(bucket.price, currentPrice)
  ));
  const heatingPowerKw = resolveTaskHeatingPowerKw(device, objective.kind, snapshot.profiles, nowMs);
  const [lowest, ...higher] = resolveReachedSteps(device, admitUnderPowerLimit(
    getActiveObjectiveSteps(normalizeObjectiveSteps(resolveObjectiveSteps(device, heatingPowerKw))),
    resolveDeferredObjectivePowerLimit(inputs.powerLimits, inputs.hasSolarProduction),
  ));
  if (lowest === undefined) return false;
  const highest = higher.at(-1) ?? lowest;
  const reached: [DeferredObjectiveStep, ...DeferredObjectiveStep[]] = [lowest, ...higher];
  let roomKWh = 0;
  for (const bucket of cheaper) {
    const step = resolveHighestStepWithinHeadroom(reached, bucket.room, highest);
    roomKWh += resolveBucketStepCapacityKWh(bucket, step);
    if (plan.energyNeededKWh - roomKWh <= ENERGY_EPSILON_KWH) return true;
  }
  return false;
};

// A long trip's timing, and the latest start of work without prices, are chosen
// for reasons a cheaper period does not change.
const mayYieldToCheaperPeriods = (plan: DeferredObjectiveHorizonPlan): boolean => (
  plan.currentHourClaim === 'claimed' && plan.energyNeededKWh > ENERGY_EPSILON_KWH
  && plan.departureHold === undefined && plan.maximumStepId === undefined
  && plan.runsOnAvailablePower !== true
);

/**
 * One home's answers to "does this task need the current period?".
 *
 * An answer stands for the rest of its quarter hour. Asking every cycle would let
 * a device that idles in a skipped period (a tank cools, a battery level is
 * rounded) cross the threshold back and forth. Both live lanes share one
 * instance, so they cannot answer differently.
 */
export class CurrentPeriodNeedChecks {
  private readonly heldByDeviceId = new Map<string, HeldCheck>();

  /** An unavailable check keeps the period for this revision and segment. */
  isCoveredLater(
    deviceId: string, obligation: CurrentPeriodObligation, nowMs: number, check: () => boolean | null,
  ): boolean {
    const interval = Math.floor(nowMs / CHECK_INTERVAL_MS);
    const taskSignature = JSON.stringify([planningGoalKey(obligation.objective), obligation.revisionKey]);
    const held = this.heldByDeviceId.get(deviceId);
    if (held?.interval === interval && held.taskSignature === taskSignature) return held.coveredLater;
    const coveredLater = check() ?? false;
    this.heldByDeviceId.set(deviceId, { interval, taskSignature, coveredLater });
    return coveredLater;
  }

  /**
   * The single rule by which a task gives up a period it claims: what is left fits
   * in later, meaningfully cheaper booked periods. The same rule serves every
   * device and task kind, on a fresh plan and on a saved one.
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
    const booking = resolveCurrentHourBooking(plan.currentBucket);
    const lowestStepId = booking === 'booked_with_energy' || booking === 'booked_continuous'
      ? resolveLowestChargingStepId(device) : null;
    const fromMs = booking === 'booked_continuous' && lowestStepId === null
      ? resolveRunEndMs(plan) : snapshot.nowMs;
    const coveredLater = this.isCoveredLater(
      task.deviceId, { objective: task.objective, revisionKey: currentPeriodRevisionKey(task, plan, snapshot.nowMs) },
      snapshot.nowMs,
      () => fitsInCheaperBookedPeriods({ ...task, device }, plan, snapshot, readers, reservations, fromMs),
    );
    if (!coveredLater) return diagnostic;
    const yielded = adjustCurrentClaim(plan, { kind: 'cheaper_periods', lowestStepId });
    return {
      ...diagnostic,
      evaluation: { ...evaluation, planning: { kind: 'allocated', plan: yielded } },
    };
  }
}
