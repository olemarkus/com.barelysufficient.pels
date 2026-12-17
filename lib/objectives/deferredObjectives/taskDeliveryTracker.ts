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

// The current roster has one goal per device. Keep a distinct map entry for a
// previous deadline until its final observation. Origin guards against a same-
// deadline swap between a user task and preparation.
const keyFor = (deviceId: string, deadlineAtMs: number): string => `${deviceId}|${deadlineAtMs}`;

/** The clock advances evidence once, regardless of whether history can save it. */
export class TaskDeliveryTracker {
  private readonly observations = new Map<string, Observation>();

  private goals = new Map<string, DeliveryGoal>();

  getDeliveryEvidence: TaskDeliveryReader = (id, deadline, origin, identity) => {
    const current = this.observations.get(keyFor(id, deadline));
    return current && samePreparationOrigin(current.preparation, origin)
      && (identity === undefined || hasSameGoalIdentity(current, identity))
      ? current.evidence : EMPTY_DELIVERY_EVIDENCE;
  };

  isReservationSuppressed: TaskReservationReader = (...args) => (
    this.getDeliveryEvidence(...args).nonDelivery.kind === 'confirmed'
  );

  /** Keep a restored latch. Never consider the downtime a continuous watch. */
  restore(run: DeliveryRun, saved: TaskDeliveryEvidence): TaskDeliveryEvidence {
    const evidence = restoreDeliveryEvidence(saved);
    const { deviceId, deadlineAtMs, preparation, startedAtMs } = run;
    this.observations.set(keyFor(deviceId, deadlineAtMs), {
      deviceId, deadlineAtMs, preparation, startedAtMs, evidence,
      goalId: preparation ? undefined : run.run?.goalId,
    });
    return evidence;
  }

  retainGoals(goals: readonly DeliveryGoal[]): void {
    this.goals = new Map(goals.map((goal) => [goal.deviceId, goal]));
    for (const [key, observation] of this.observations) {
      const goal = this.goals.get(observation.deviceId);
      if (!goal || goal.deadlineAtMs !== observation.deadlineAtMs
        || !samePreparationOrigin(goal.preparation, observation.preparation)
        || !hasSameGoalIdentity(observation, goal.identity)) {
        this.observations.delete(key);
      }
    }
  }

  observe(run: DeliveryRun, facts: TaskDeliveryFacts, nowMs: number): void {
    const { deviceId, deadlineAtMs, preparation } = run;
    const key = keyFor(deviceId, deadlineAtMs);
    const previous = this.observations.get(key);
    const prior = previous && samePreparationOrigin(previous.preparation, preparation) ? previous : undefined;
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
    const goal = this.goals.get(deviceId);
    this.observations.set(key, { deviceId, deadlineAtMs, preparation, evidence, observedAtMs: nowMs,
      startedAtMs: prior?.startedAtMs ?? nowMs, goalId: goal?.identity?.id });
  }
}

function hasSameGoalIdentity(observation: Observation, identity: GoalIdentity | undefined): boolean {
  if (observation.goalId !== undefined) return identity?.id === observation.goalId;
  return identity === undefined
    || (observation.startedAtMs !== undefined && observation.startedAtMs >= identity.startsAtMs);
}
