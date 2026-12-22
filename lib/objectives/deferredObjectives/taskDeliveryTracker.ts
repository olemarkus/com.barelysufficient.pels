import type { DeferredObjectivePreparationOrigin } from '../../../packages/contracts/src/deferredObjectiveSettings';
import type { GoalIdentity, StoredObjectiveEntry } from './goalIdentity';
import type { TaskDeliveryEvidence } from '../../../packages/contracts/src/taskDelivery';
import { getDebugEmitter } from '../../logging/logger';
import { resolveObjectiveTargetValue } from '../../../packages/shared-domain/src/deferredObjectiveValues';
import { sameJson } from '../../store/jsonRowTable';
import { goalRunFor, preparationGoalId, type GoalRun } from './goalRun';
import type { DeferredObjectiveDiagnostic } from './diagnosticTypes';
import {
  EMPTY_DELIVERY_EVIDENCE, activeDeliveryCause, observeTaskDelivery, restoreEnergyTaskIdle,
  type TaskDeliveryFacts, type TaskDeliveryReader,
} from './deliveryEvidence';
import { restoreTaskNonDelivery, type TaskReservationReader } from './taskDeliveryState';

type DeliveryRun = {
  deviceId: string;
  deadlineAtMs: number;
  preparation?: DeferredObjectivePreparationOrigin;
  startedAtMs?: number;
  run?: GoalRun;
};

type DeliveryGoal = DeliveryRun & { identity?: GoalIdentity };

type ObservedTarget = {
  objectiveKind: StoredObjectiveEntry['kind'];
  targetValue: number;
};
type Observation = TaskDeliveryCheckpoint & { observedAtMs?: number };
export type TaskDeliveryCheckpoint = DeliveryRun & {
  observed?: ObservedTarget;
  /**
   * The goal has claimed a period. The saved plan cannot answer this: a replan
   * drops its elapsed bookings, and a new goal or an edit replaces it.
   */
  claimedPeriod?: true;
  evidence: TaskDeliveryEvidence;
};

export type TaskDeliveryStore = {
  read(): readonly TaskDeliveryCheckpoint[];
  write(checkpoints: readonly TaskDeliveryCheckpoint[]): void;
};

type DeliveryDiagnostic = Pick<DeferredObjectiveDiagnostic,
  'deviceId' | 'preparation' | 'run' | 'objectiveKind' | 'evaluation'
>;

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

export const deliveryCheckpointKey = (checkpoint: TaskDeliveryCheckpoint): string => (
  keyFor(slotKey(checkpoint), checkpoint.run?.goalId)
);

/** The clock advances evidence once, regardless of whether history can save it. */
export class TaskDeliveryTracker {
  private readonly observations = new Map<string, Observation>();

  private changed = false;

  constructor(private readonly loadIfNeeded: () => void = () => undefined) {}

  hasObservedTask = (deviceId: string, objective: StoredObjectiveEntry): boolean => {
    this.loadIfNeeded();
    const run = goalRunFor(objective);
    const slot = slotKey({ deviceId, deadlineAtMs: objective.deadlineAtMs, preparation: objective.preparation });
    const checkpoint = this.readObservation(slot, objective.goalIdentity, run?.goalId);
    return checkpoint?.observed?.objectiveKind === objective.kind
      && checkpoint.observed.targetValue === resolveObjectiveTargetValue(objective)
      && checkpoint.run?.historyRunId === run?.historyRunId;
  };

  /** Survives replans, target edits and restarts for as long as the goal lives. */
  hasClaimedPeriod = (deviceId: string, objective: StoredObjectiveEntry): boolean => {
    this.loadIfNeeded();
    const slot = slotKey({ deviceId, deadlineAtMs: objective.deadlineAtMs, preparation: objective.preparation });
    return this.readObservation(slot, objective.goalIdentity, goalRunFor(objective)?.goalId)?.claimedPeriod === true;
  };

  restore(checkpoints: readonly TaskDeliveryCheckpoint[]): void {
    for (const checkpoint of checkpoints) {
      const key = deliveryCheckpointKey(checkpoint);
      if (!this.observations.has(key)) {
        this.observations.set(key, restoreObservation(checkpoint));
      }
    }
  }

  get needsCheckpoint(): boolean {
    return this.changed;
  }

  snapshot(): TaskDeliveryCheckpoint[] {
    return [...this.observations.values()].map(({ observedAtMs: _anchor, ...state }) => state);
  }

  acknowledgeCheckpoint(): void {
    this.changed = false;
  }

  getDeliveryEvidence: TaskDeliveryReader = (id, deadline, origin, identity) => {
    this.loadIfNeeded();
    const slot = slotKey({ deviceId: id, deadlineAtMs: deadline, preparation: origin });
    const goalId = identity?.id ?? (origin && preparationGoalId(origin));
    const exact = this.readObservation(slot, identity, goalId);
    if (exact) return exact.evidence;
    // Reporting asks by device and deadline after the clock has pruned replaced goals.
    if (goalId === undefined) {
      for (const observation of this.observations.values()) {
        if (slotKey(observation) === slot) return observation.evidence;
      }
    }
    return EMPTY_DELIVERY_EVIDENCE;
  };

  private readObservation(slot: string, identity?: GoalIdentity, goalId = identity?.id): Observation | undefined {
    const exact = this.observations.get(keyFor(slot, goalId));
    if (exact || (!identity && goalId === undefined)) return exact;
    const legacy = this.observations.get(keyFor(slot, undefined));
    return legacy && hasSameGoalIdentity(legacy, identity) ? legacy : undefined;
  }

  isReservationSuppressed: TaskReservationReader = (...args) => (
    this.getDeliveryEvidence(...args).nonDelivery.kind === 'confirmed'
  );

  /** An unavailable preparation read says nothing about which preparations ended. */
  retainGoals(goals: readonly DeliveryGoal[], preparationsAvailable: boolean): void {
    for (const [key, observation] of this.observations) {
      if (observation.preparation && !preparationsAvailable) continue;
      if (!goals.some((goal) => (
        slotKey(goal) === slotKey(observation) && hasSameGoalIdentity(observation, goal.identity, goal.run?.goalId)
      ))) {
        this.observations.delete(key);
        this.changed = true;
      }
    }
  }

  observe(
    diagnostic: DeliveryDiagnostic,
    facts: TaskDeliveryFacts,
    nowMs: number,
  ): void {
    const { deviceId, evaluation, preparation, run, objectiveKind } = diagnostic;
    const { deadlineAtMs, requestedTarget } = evaluation;
    const scope = { deviceId, deadlineAtMs, preparation };
    const slot = slotKey(scope);
    const goalId = run?.goalId;
    const key = keyFor(slot, goalId);
    // A compatible legacy observation survived retainGoals, so the first stamped
    // diagnostic can move it to the goal key without losing its stop.
    const prior = this.observations.get(key) ?? this.observations.get(keyFor(slot, undefined));
    // A cold expired diagnostic has no live obligation or history run.
    if (!prior && nowMs >= deadlineAtMs) return;
    const before = prior?.evidence ?? EMPTY_DELIVERY_EVIDENCE;
    const elapsedMs = Math.max(0, nowMs - (prior?.observedAtMs ?? nowMs));
    const evidence = observeTaskDelivery(before, facts, nowMs, elapsedMs);
    logEvidenceChange(scope, facts, before, evidence);
    if (goalId !== undefined) this.observations.delete(keyFor(slot, undefined));
    const observed = { objectiveKind, targetValue: requestedTarget };
    const checkpoint = { ...scope, evidence, observedAtMs: nowMs,
      startedAtMs: prior?.startedAtMs ?? nowMs, observed, run: run ?? prior?.run,
      ...resolveClaimedPeriod(prior, evaluation) };
    this.changed ||= checkpointChanged(prior, checkpoint);
    this.observations.set(key, checkpoint);
  }
}

const resolveClaimedPeriod = (
  prior: TaskDeliveryCheckpoint | undefined, { planning }: DeliveryDiagnostic['evaluation'],
): Pick<TaskDeliveryCheckpoint, 'claimedPeriod'> => (
  prior?.claimedPeriod || (planning.kind === 'allocated' && planning.plan.currentHourClaim === 'claimed')
    ? { claimedPeriod: true } : {}
);

function restoreObservation(checkpoint: TaskDeliveryCheckpoint): Observation {
  return { ...checkpoint, evidence: restoreDeliveryEvidence(checkpoint.evidence) };
}

function logEvidenceChange(
  { deviceId, deadlineAtMs }: DeliveryRun, facts: TaskDeliveryFacts,
  before: TaskDeliveryEvidence, current: TaskDeliveryEvidence,
): void {
  const priorCause = activeDeliveryCause(before);
  const nextCause = activeDeliveryCause(current);
  if (priorCause === nextCause && before.nonDelivery.kind === current.nonDelivery.kind) return;
  emitDebug({
    event: 'smart_task_delivery_blocker_changed', deviceId, deadlineAtMs, before: priorCause, after: nextCause,
    nonDelivery: current.nonDelivery.kind, facts,
  });
}

function checkpointChanged(prior: Observation | undefined, current: Observation): boolean {
  return !prior || !sameJson(prior.observed, current.observed) || prior.claimedPeriod !== current.claimedPeriod
    || prior.evidence.nonDelivery.kind !== current.evidence.nonDelivery.kind
    || prior.evidence.energyIdle?.kind !== current.evidence.energyIdle?.kind
    || prior.run?.historyRunId !== current.run?.historyRunId;
}

function hasSameGoalIdentity(
  observation: Observation, identity: GoalIdentity | undefined, goalId = identity?.id,
): boolean {
  if (observation.run !== undefined) return goalId === observation.run.goalId;
  return identity === undefined
    || (observation.startedAtMs !== undefined && observation.startedAtMs >= identity.startsAtMs);
}
