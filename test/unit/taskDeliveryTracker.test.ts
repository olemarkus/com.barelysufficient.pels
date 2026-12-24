import { expect, it } from 'vitest';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import type { DeferredObjectiveHorizonPlan } from '../../lib/objectives/deferredObjectives/types';
import { partialDouble } from '../helpers/partialDouble';
import type { TaskDeliveryFacts } from '../../lib/objectives/deferredObjectives/deliveryEvidence';
import { goalRunFor } from '../../lib/objectives/deferredObjectives/goalRun';
import { inactiveTaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { TaskDeliveryTracker } from '../../lib/objectives/deferredObjectives/taskDeliveryTracker';
import { NON_DELIVERY_HOLD_MS } from '../../lib/objectives/deferredObjectives/taskDeliveryState';

const goal = {
  deviceId: 'heater', deadlineAtMs: 3_600_000, objectiveKind: 'energy' as const,
  evaluation: inactiveTaskEvaluation('heater', 3_600_000, 5),
};
const facts: TaskDeliveryFacts = {
  obligation: 'claimed', control: { kind: 'permitted' }, observation: { kind: 'not_drawing' },
  progress: { kind: 'known', value: 1 }, deviceConstraint: { kind: 'none' }, schedule: 'fits',
};

it('suppresses and restores a reservation without a history recorder', () => {
  const tracker = new TaskDeliveryTracker(() => undefined);
  for (let at = 0; at <= NON_DELIVERY_HOLD_MS; at += 30_000) tracker.observe(goal, facts, at);
  expect(tracker.isReservationSuppressed(goal.deviceId, goal.deadlineAtMs)).toBe(true);
  const restarted = new TaskDeliveryTracker(() => undefined);
  restarted.restore(tracker.snapshot());
  expect(restarted.isReservationSuppressed(goal.deviceId, goal.deadlineAtMs)).toBe(false);
  expect(restarted.getDeliveryEvidence(goal.deviceId, goal.deadlineAtMs).nonDelivery.kind).toBe('stopped');
  tracker.observe(goal, { ...facts, observation: { kind: 'drawing', kw: 1 } }, NON_DELIVERY_HOLD_MS + 30_000);
  expect(tracker.isReservationSuppressed(goal.deviceId, goal.deadlineAtMs)).toBe(false);
});

it('keeps suppression across a target revision and drops it for a new goal in the same slot', () => {
  const tracker = new TaskDeliveryTracker(() => undefined);
  const first = { version: 1, id: 'existing', startsAtMs: 0, revision: 1 } as const;
  tracker.retainGoals([{ ...goal, identity: first }], true);
  const scoped = {
    ...goal, run: { goalId: first.id, historyRunId: 'original', objectiveKind: 'energy', targetValue: 5 } as const,
  };
  for (let at = 0; at <= NON_DELIVERY_HOLD_MS; at += 30_000) tracker.observe(scoped, facts, at);
  expect(tracker.isReservationSuppressed(goal.deviceId, goal.deadlineAtMs)).toBe(true);

  tracker.retainGoals([{ ...goal, identity: { ...first, revision: 2 } }], true);
  expect(tracker.isReservationSuppressed(goal.deviceId, goal.deadlineAtMs)).toBe(true);
  tracker.retainGoals([{ ...goal, identity: { ...first, id: 'new', startsAtMs: NON_DELIVERY_HOLD_MS } }], true);
  expect(tracker.isReservationSuppressed(goal.deviceId, goal.deadlineAtMs)).toBe(false);
});

it('restores thermal observation for the same report revision while keeping latches by goal', () => {
  const identity = { version: 1, id: 'existing', startsAtMs: 0, revision: 1 } as const;
  const objective = {
    enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 65,
    deadlineAtMs: goal.deadlineAtMs, goalIdentity: identity,
  } as const;
  const tracker = new TaskDeliveryTracker(() => undefined);
  tracker.retainGoals([{ ...goal, identity }], true);
  tracker.observe({
    ...goal, objectiveKind: objective.kind, run: goalRunFor(objective),
    evaluation: inactiveTaskEvaluation(goal.deviceId, goal.deadlineAtMs, objective.targetTemperatureC),
  }, facts, 30_000);

  const restarted = new TaskDeliveryTracker(() => undefined);
  restarted.restore(tracker.snapshot());
  expect(restarted.hasObservedTask(goal.deviceId, objective)).toBe(true);
  expect(restarted.hasObservedTask(goal.deviceId, { ...objective, targetTemperatureC: 64 })).toBe(false);
  expect(restarted.hasObservedTask(goal.deviceId, {
    ...objective, goalIdentity: { ...identity, id: 'replacement' },
  })).toBe(false);
});

it('remembers a claimed period through a pause, a target edit and a restart, for this goal only', () => {
  const identity = { version: 1, id: 'room', startsAtMs: 0, revision: 1 } as const;
  const objective = {
    enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 22,
    deadlineAtMs: goal.deadlineAtMs, goalIdentity: identity,
  } as const;
  const observed = (currentHourClaim: 'claimed' | 'released') => ({
    ...goal, objectiveKind: objective.kind, run: goalRunFor(objective),
    evaluation: partialDouble<DeferredObjectiveDiagnostic['evaluation']>({
      deadlineAtMs: goal.deadlineAtMs, requestedTarget: 22, planning: { kind: 'allocated', plan: partialDouble<DeferredObjectiveHorizonPlan>({ currentHourClaim }) },
    }),
  });
  const tracker = new TaskDeliveryTracker(() => undefined);
  tracker.observe(observed('released'), facts, 30_000);
  expect(tracker.hasClaimedPeriod(goal.deviceId, objective)).toBe(false);
  tracker.acknowledgeCheckpoint();
  tracker.observe(observed('claimed'), facts, 60_000);
  expect(tracker.needsCheckpoint).toBe(true);
  tracker.observe(observed('released'), facts, 90_000);

  const restarted = new TaskDeliveryTracker(() => undefined);
  restarted.restore(tracker.snapshot());
  expect(restarted.hasClaimedPeriod(goal.deviceId, {
    ...objective, targetTemperatureC: 23, goalIdentity: { ...identity, revision: 2 },
  })).toBe(true);
  expect(restarted.hasClaimedPeriod(goal.deviceId, {
    ...objective, goalIdentity: { ...identity, id: 'replacement' },
  })).toBe(false);
});

it('keeps a preparation through an unavailable read and drops it once the read shows it ended', () => {
  const preparation = { scheduleId: 'home', occurrenceKey: 'today', atMs: goal.deadlineAtMs, mode: 'Home' };
  const objective = {
    enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 22,
    deadlineAtMs: goal.deadlineAtMs, preparation,
  } as const;
  const tracker = new TaskDeliveryTracker(() => undefined);
  tracker.observe({
    ...goal, preparation, objectiveKind: objective.kind, run: goalRunFor(objective),
    evaluation: partialDouble<DeferredObjectiveDiagnostic['evaluation']>({
      deadlineAtMs: goal.deadlineAtMs, requestedTarget: 22,
      planning: { kind: 'allocated', plan: partialDouble<DeferredObjectiveHorizonPlan>({ currentHourClaim: 'claimed' }) },
    }),
  }, facts, 30_000);
  tracker.retainGoals([], false);
  expect(tracker.hasClaimedPeriod(goal.deviceId, objective)).toBe(true);
  tracker.retainGoals([], true);
  expect(tracker.hasClaimedPeriod(goal.deviceId, objective)).toBe(false);
});
