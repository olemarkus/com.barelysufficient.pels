import { sameTaskAllocationContext } from './taskCapacityContext';
import type {
  DeferredObjectiveActivePlanV1, DeferredObjectiveActivePlansV2, DeferredObjectiveActivePlanRevisionV1,
  DeferredObjectivePlanInterval, TaskAllocationRevisionContext,
} from '../../../packages/contracts/src/deferredObjectiveActivePlans';
import { buildObjectiveSignatureForEntry } from './activePlanSignature';
import type { WitnessOptimality } from './jointWitnessOptimization';
import type { StoredObjectiveEntry } from './goalIdentity';
import type { DeviceControlPosture } from '../../../packages/planner-types/src/planInputDevice';
import type { DeferredObjectivePlannedBucket, DeferredObjectiveStep } from './types';

/** Only the lifecycle can commit the allocator's exact, ordered device actions. */
export type DeviceAction = {
  sourceBucketId: string;
  physicalSpanStartMs?: number;
  startMs: number;
  endMs: number;
  plannedKWh: number;
  plannedAdmissionPowerKw: number;
  stepId?: string;
  keepCharging?: true;
  /**
   * Index into the revision's goals. The action uses that goal's standing grants;
   * without a sponsor it uses none. No privileged action can have two sponsors.
   */
  sponsor?: number;
  /** Joint actions persist the solver's actual bound, including ordinary spans. */
  target?: { kind: 'temperature'; targetC: number };
};

/**
 * A sponsored action, or one PELS steers without authority of its own, keeps to its
 * booked step in every period. Any other action's step follows the current-period answer.
 */
export const keepsToBookedStep = (
  action: Pick<DeviceAction, 'sponsor'>, control: Pick<DeviceControlPosture, 'commandAuthority'>,
): boolean => action.sponsor !== undefined || !control.commandAuthority;

export type DeviceAllocation = {
  context: TaskAllocationRevisionContext;
  goals: readonly string[];
  actions: readonly DeviceAction[];
  optimality?: WitnessOptimality;
};

/**
 * Display facts attached to the committed revision. Indices reference its one action ledger.
 * Neither compatibility nor admission reads this projection.
 */
export type CommittedGoalProjection = {
  goalIndex: number;
  actionIndices: readonly number[];
  planStatus: Exclude<DeferredObjectiveActivePlanRevisionV1['planStatus'], 'invalid'>;
};

export type CommittedUserProjection = CommittedGoalProjection & {
  historyRunId: string;
  energyNeededKWh: number;
  energyExpectedKWh: number;
};

export type RecordedAllocation = DeviceAllocation & {
  userProjection?: CommittedUserProjection;
  preparationProjections?: readonly CommittedGoalProjection[];
};

export type DevicePlanAuthority = RecordedAllocation & {
  version: 1;
  deviceId: string;
  revision: number;
  revisedAtMs: number;
};

export type RecordedDevicePlan = DeferredObjectiveActivePlanV1 & { authority?: DevicePlanAuthority };
export type RecordedDevicePlans = {
  version: DeferredObjectiveActivePlansV2['version'];
  plansByDeviceId: Record<string, RecordedDevicePlan>;
};

export function publicDevicePlan({ authority: _private, ...plan }: RecordedDevicePlan): DeferredObjectiveActivePlanV1 {
  return plan;
}

export function publicActivePlans(plans: RecordedDevicePlans): DeferredObjectiveActivePlansV2 {
  return { version: plans.version, plansByDeviceId: Object.fromEntries(
    Object.entries(plans.plansByDeviceId).map(([id, plan]) => [id, publicDevicePlan(plan)]),
  ) };
}

/** The signature includes target, deadline, origin and the complete standing grant set. */
export function planningGoalKey(goal: StoredObjectiveEntry): string {
  const identity = goal.goalIdentity;
  return JSON.stringify([
    identity?.id, identity?.revision, identity?.startsAtMs, buildObjectiveSignatureForEntry(goal, 'unknown'),
  ]);
}

/** A singleton allocation already is the independent witness for its one goal. */
export function singletonAllocation(
  goal: StoredObjectiveEntry,
  context: TaskAllocationRevisionContext,
  buckets: readonly DeferredObjectivePlannedBucket[],
): DeviceAllocation | undefined {
  const actions = buckets.filter((bucket) => bucket.booked).map((bucket): DeviceAction | undefined => {
    const plannedKWh = bucket.plannedUsefulEnergyKWh;
    const power = bucket.plannedAdmissionPowerKw;
    const stepId = bucket.availableStepId;
    if (plannedKWh > 0 && (power === undefined || power <= 0 || !stepId)) return undefined;
    if (bucket.startMs < (goal.goalIdentity?.startsAtMs ?? 0) || bucket.endMs > goal.deadlineAtMs) return undefined;
    return {
      sourceBucketId: bucket.sourceBucketId, physicalSpanStartMs: bucket.physicalSpanStartMs,
      startMs: bucket.startMs, endMs: bucket.endMs, plannedKWh,
      plannedAdmissionPowerKw: plannedKWh > 0 ? power! : 0,
      ...(plannedKWh > 0 ? { stepId, sponsor: 0 } : {}),
      ...(bucket.keepCharging ? { keepCharging: true } : {}),
    };
  });
  if (!actions.every((action) => action !== undefined)) return undefined;
  return { context, goals: [planningGoalKey(goal)], actions };
}

export function actionHours(allocation: DeviceAllocation): DeferredObjectivePlanInterval[] {
  return allocation.actions.map((action) => ({
    startsAtMs: action.startMs, endsAtMs: action.endMs, plannedKWh: action.plannedKWh,
    ...(action.plannedKWh > 0 ? { plannedAdmissionPowerKw: action.plannedAdmissionPowerKw } : {}),
    ...(action.keepCharging ? { keepCharging: true } : {}),
  }));
}

/** One booked draw with energy: its span, energy, admission power and source bucket. */
export type ReservationSegment = Pick<
  DeviceAction, 'startMs' | 'endMs' | 'plannedKWh' | 'plannedAdmissionPowerKw' | 'sourceBucketId'
>;

export function actionSegments(allocation: DeviceAllocation): ReservationSegment[] {
  return allocation.actions.filter((action) => action.plannedKWh > 0)
    .map(({ startMs, endMs, plannedKWh, plannedAdmissionPowerKw, sourceBucketId }) => ({
      startMs, endMs, plannedKWh, plannedAdmissionPowerKw, sourceBucketId,
    }));
}

export function bindDeviceAuthority(
  deviceId: string, latest: DeferredObjectiveActivePlanRevisionV1, allocation: RecordedAllocation | undefined,
): DevicePlanAuthority | undefined {
  if (!allocation) return undefined;
  return { version: 1, deviceId, revision: latest.revision, revisedAtMs: latest.revisedAtMs, ...allocation };
}

export type DeviceCommitment =
  | { kind: 'absent' }
  | { kind: 'waiting' }
  | { kind: 'accepted'; authority: DevicePlanAuthority; latest: DeferredObjectiveActivePlanRevisionV1;
      departureTail?: RecordedDevicePlan['departureTail'] };

/** A missing live ladder can retain a known bound. A contradictory rung cannot. */
export function resolveDeviceCommitment(
  plan: RecordedDevicePlan | undefined, goals: readonly string[], context: TaskAllocationRevisionContext,
  steps: readonly DeferredObjectiveStep[],
): DeviceCommitment {
  if (!plan?.latest || plan.pending) return { kind: 'absent' };
  const { latest, authority } = plan;
  if (!authority || !plan.commitment || !sameTaskAllocationContext(authority.context, context)
    || !sameTaskAllocationContext(latest.allocationContext, authority.context)
    || authority.revision !== latest.revision || authority.revisedAtMs !== latest.revisedAtMs
    || authority.deviceId !== plan.deviceId || authority.goals.length !== goals.length
    || authority.goals.some((key, index) => key !== goals[index])) return { kind: 'waiting' };
  if (steps.length && authority.actions.some((action) => action.plannedKWh > 0 && !steps.some((step) => (
    step.id === action.stepId && step.admissionPowerKw === action.plannedAdmissionPowerKw
  )))) return { kind: 'waiting' };
  return { kind: 'accepted', authority, latest, departureTail: plan.departureTail };
}

export function sameDeviceAllocation(held: DevicePlanAuthority | undefined, allocation: DeviceAllocation): boolean {
  return held !== undefined && sameTaskAllocationContext(held.context, allocation.context)
    && held.optimality === allocation.optimality
    && JSON.stringify(held.goals) === JSON.stringify(allocation.goals)
    && JSON.stringify(held.actions) === JSON.stringify(allocation.actions);
}
