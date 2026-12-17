import type { DeferredObjectivePreparationOrigin } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { GoalIdentity } from './goalIdentity';
import type { TaskDeliveryEvidence } from '../../../packages/contracts/src/taskDelivery';
import { getDebugEmitter } from '../../logging/logger';
import { samePreparationOrigin } from './activePlanSignature';
import {
  EMPTY_DELIVERY_EVIDENCE, activeDeliveryCause, observeTaskDelivery, restoreEnergyTaskIdle,
  type TaskDeliveryFacts, type TaskDeliveryReader,
} from './deliveryEvidence';
import { restoreTaskNonDelivery, type TaskReservationReader } from './taskDeliveryState';

type DeliveryRun = import('./goalRun').RunScope & {
  deviceId: string;
  deadlineAtMs: number;
  preparation?: DeferredObjectivePreparationOrigin;
  startedAtMs?: number;
  run?: { goalId: string };
};

type DeliveryGoal = DeliveryRun & { identity?: GoalIdentity };

type Observation = DeliveryRun & {
  goalId?: string;
  evidence: TaskDeliveryEvidence;
  observedAtMs?: number;
};

const emitDebug = getDebugEmitter('deferred_objectives', 'deferred_objectives');

export const restoreDeliveryEvidence = (saved: TaskDeliveryEvidence): TaskDeliveryEvidence => {
  const energyIdle = restoreEnergyTaskIdle(saved.energyIdle);
  return {
    explanation: saved.explanation,
    nonDelivery: restoreTaskNonDelivery(saved.nonDelivery),
    ...(energyIdle === undefined ? {} : { energyIdle }),
  };
};

const slotKey = ({ deviceId, deadlineAtMs, preparation }: DeliveryRun): string => JSON.stringify([
  deviceId, deadlineAtMs, preparation?.scheduleId, preparation?.occurrenceKey, preparation?.atMs, preparation?.mode,
]);

const keyFor = (slot: string, goalId: string | undefined): string => JSON.stringify([slot, goalId]);

/** The clock advances evidence once, regardless of whether history can save it. */
export class TaskDeliveryTracker {
  private readonly observations = new Map<string, Observation>();

  private goals = new Map<string, DeliveryGoal>();

  getDeliveryEvidence: TaskDeliveryReader = (id, deadline, origin, identity) => {
    const slot = slotKey({ deviceId: id, deadlineAtMs: deadline, preparation: origin });
    const effectiveIdentity = identity ?? this.goals.get(slot)?.identity;
    const current = this.readObservation(slot, effectiveIdentity);
    return current && samePreparationOrigin(current.preparation, origin)
      ? current.evidence : EMPTY_DELIVERY_EVIDENCE;
  };

  private readObservation(slot: string, identity?: GoalIdentity): Observation | undefined {
    const exact = this.observations.get(keyFor(slot, identity?.id));
    if (exact || !identity) return exact;
    const legacy = this.observations.get(keyFor(slot, undefined));
    return legacy && hasSameGoalIdentity(legacy, identity) ? legacy : undefined;
  }

  isReservationSuppressed: TaskReservationReader = (...args) => (
    this.getDeliveryEvidence(...args).nonDelivery.kind === 'confirmed'
  );

  /** Keep a restored latch. Never consider the downtime a continuous watch. */
  restore(run: DeliveryRun, saved: TaskDeliveryEvidence): TaskDeliveryEvidence {
    const evidence = restoreDeliveryEvidence(saved);
    const { deviceId, deadlineAtMs, preparation, startedAtMs } = run;
    const goalId = run.run?.goalId;
    this.observations.set(keyFor(slotKey(run), goalId), {
      deviceId, deadlineAtMs, preparation, startedAtMs, evidence, goalId,
    });
    return evidence;
  }

  retainGoals(goals: readonly DeliveryGoal[]): void {
    this.goals = new Map(goals.map((goal) => [slotKey(goal), goal]));
    for (const [key, observation] of this.observations) {
      if (!goals.some((goal) => (
        slotKey(goal) === slotKey(observation) && hasSameGoalIdentity(observation, goal.identity)
      ))) {
        this.observations.delete(key);
      }
    }
  }

  private readPriorForRun(run: DeliveryRun, slot: string) {
    const identity = this.goals.get(slot)?.identity;
    const goalId = run.run?.goalId ?? identity?.id;
    const key = keyFor(slot, goalId);
    const prior = goalId === identity?.id ? this.readObservation(slot, identity) : this.observations.get(key);
    return { goalId, key, prior };
  }

  observe(run: DeliveryRun, facts: TaskDeliveryFacts, nowMs: number): void {
    const { deviceId, deadlineAtMs, preparation } = run;
    const slot = slotKey(run);
    const { goalId, key, prior } = this.readPriorForRun(run, slot);
    // A cold expired diagnostic has no live obligation or history run.
    if (!prior && nowMs >= deadlineAtMs) return;
    const before = prior?.evidence ?? EMPTY_DELIVERY_EVIDENCE;
    const elapsedMs = Math.max(0, nowMs - (prior?.observedAtMs ?? nowMs));
    const evidence = observeTaskDelivery(before, facts, nowMs, elapsedMs);
    if (activeDeliveryCause(before) !== activeDeliveryCause(evidence)
      || before.nonDelivery.kind !== evidence.nonDelivery.kind) {
      emitDebug({ event: 'smart_task_delivery_blocker_changed', deviceId, deadlineAtMs,
        before: activeDeliveryCause(before), after: activeDeliveryCause(evidence),
        nonDelivery: evidence.nonDelivery.kind, facts });
    }
    if (goalId !== undefined && prior?.goalId === undefined) this.observations.delete(keyFor(slot, undefined));
    this.observations.set(key, { deviceId, deadlineAtMs, preparation, evidence, observedAtMs: nowMs,
      startedAtMs: prior?.startedAtMs ?? nowMs, goalId });
  }
}

function hasSameGoalIdentity(observation: Observation, identity: GoalIdentity | undefined): boolean {
  if (observation.goalId !== undefined) return identity?.id === observation.goalId;
  return identity === undefined
    || (observation.startedAtMs !== undefined && observation.startedAtMs >= identity.startsAtMs);
}
