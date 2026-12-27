import type { StorageDischargeObservation } from '../../../packages/planner-types/src/storageDischarge';
import type { PlanInputDevice } from '../../../packages/planner-types/src/planInputDevice';
import {
  buildBatteryDischargePause,
  followsSurplusWhileWaiting,
  type DeferredAdmissionDecision,
} from './admission';
import type { TaskEvaluation } from './taskEvaluation';

/**
 * The rules for pausing a protected EV charger's task while the home's
 * batteries discharge: the deadband, the pause claim and how long it lasts.
 * The decoration controller keeps the claims between builds and applies the
 * resulting decision.
 */

const BATTERY_DISCHARGE_DEADBAND_W = 500;
const RETRY_QUARTER_MS = 15 * 60 * 1000;

/** A claim a task holds for one interval, tied to the task revision that made it. */
export type TaskIntervalClaim = {
  taskSignature: string;
  startsAtMs: number;
  endsAtMs: number;
};

/**
 * Whether the task lets its charger run this cycle, so battery discharge can pause
 * it. This includes unbooked runs on spare power or solar surplus.
 */
const chargerMayRun = (decision: DeferredAdmissionDecision, device: PlanInputDevice): boolean => (
  decision.kind === 'planned'
  || (decision.kind === 'ordinary' && device.chargeTargetHold.kind === 'below_target')
  || (decision.kind === 'idle' && (decision.holdCause === 'cheaper_hours' || decision.holdCause === 'departure_wait')
    && followsSurplusWhileWaiting(device))
);

/**
 * Whether the home's batteries discharge more than the deadband, leaving out
 * reserved discharge and every battery whose scheduled discharge stops for EV
 * charging: those stop for the car, so they never pause it.
 */
export const batteryDischargeExceedsDeadband = (
  observations: ReadonlyMap<string, StorageDischargeObservation>, dischargeStopsForEv: ReadonlySet<string>,
): boolean => {
  let dischargeW = 0;
  for (const [id, observation] of observations) {
    if (observation.heldDischarge !== 'releasable' || dischargeStopsForEv.has(id)) continue;
    dischargeW += observation.dischargeW;
  }
  return dischargeW > BATTERY_DISCHARGE_DEADBAND_W;
};

const isCurrentClaim = (claim: TaskIntervalClaim | undefined, signature: string, nowMs: number):
claim is TaskIntervalClaim => (
  claim?.taskSignature === signature && nowMs >= claim.startsAtMs && nowMs < claim.endsAtMs
);

const getBatteryPauseEnd = (evaluation: TaskEvaluation, nowMs: number): number => {
  if (evaluation.planning.kind === 'allocated') {
    const { plan } = evaluation.planning;
    const bucket = plan.plannedBuckets.find((entry) => entry.id === plan.currentBucket?.bucketId);
    if (bucket) return bucket.endMs;
  }
  return (Math.floor(nowMs / RETRY_QUARTER_MS) + 1) * RETRY_QUARTER_MS;
};

/**
 * The battery-discharge pause for a protected charger's task this cycle. A
 * current claim from the same task revision holds until it ends; otherwise
 * discharge above the deadband opens one while the task lets the charger run.
 * `pause` replaces the task's decision only while the charger may run.
 */
export function resolveBatteryDischargePause(
  evaluation: TaskEvaluation,
  device: PlanInputDevice,
  decision: DeferredAdmissionDecision,
  heldClaim: TaskIntervalClaim | undefined,
  taskSignature: string,
  homeBatteryDischarging: boolean,
  nowMs: number,
): { claim: TaskIntervalClaim; pause?: DeferredAdmissionDecision } | undefined {
  const mayRun = chargerMayRun(decision, device);
  const pause = isCurrentClaim(heldClaim, taskSignature, nowMs) ? heldClaim : undefined;
  const claim = pause ?? (mayRun && homeBatteryDischarging ? {
    taskSignature, startsAtMs: nowMs, endsAtMs: getBatteryPauseEnd(evaluation, nowMs),
  } : undefined);
  if (!claim) return undefined;
  return mayRun ? { claim, pause: buildBatteryDischargePause(device) } : { claim };
}
