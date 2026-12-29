import { describe, expect, it } from 'vitest';
import { steppedStoresForTest } from '../helpers/steppedStores';
import { STEPPED_LOAD_COMMAND_STALE_MS } from '../../lib/executor/steppedCommandState';
import { withDeviceConfiguration } from '../utils/planTestUtils';
import { isSteppedLoadCommandInFlight } from '../../lib/ports/steppedCommand';

/**
 * The store's own contract: it is the single path to the commanded axis. The
 * transitions themselves are covered against `steppedCommandState.ts`; what is
 * asserted here is that each question a consumer used to answer by reaching
 * into the raw maps is answered by a method, and answers the same thing.
 */
describe('SteppedCommandStore', () => {
  const high = { id: 'high', planningPowerW: 3000 };

  it('keeps a native refusal through an accepted retry until a matching fresh report', () => {
    const { store } = steppedStoresForTest();
    store.recordNativeStepRejection('main', 'dev-1', high, 1_000);
    store.recordNativeStepRejection('main', 'dev-1', high, 2_000);
    expect(store.getRejectedStepCommands('dev-1')).toMatchObject({ stepId: 'high', count: 2 });
    expect(store.hasTrackedState()).toBe(true);
    expect(store.isLevelUnconfirmed('dev-1')).toBe(false);
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'high', issuedAtMs: 3_000 });
    store.noteReportedStep('dev-1', 'high', 1_500);
    store.noteReportedStep('dev-1', 'low', 3_001);
    expect(store.getRejectedStepCommands('dev-1')).toMatchObject({ count: 2 });
    store.noteReportedStep('dev-1', 'high', 3_002);
    expect(store.getRejectedStepCommands('dev-1')).toBeUndefined();
  });

  it('names the refused step only while it is on the ladder at the refused power', () => {
    const { store } = steppedStoresForTest();
    const profile = { steps: [{ id: 'low', planningPowerW: 1000 }, high] };
    expect(store.getRefusedStepId('dev-1', profile)).toBeUndefined();
    store.recordNativeStepRejection('main', 'dev-1', high, 1_000);
    expect(store.getRefusedStepId('dev-1', profile)).toBe('high');
    expect(store.getRefusedStepId('dev-1', { steps: [{ ...high, planningPowerW: high.planningPowerW + 1 }] }))
      .toBeUndefined();
    store.trackFlowStepAttempt('dev-2', 'low', 1_000, false)('rejected');
    expect(store.getRefusedStepId('dev-2', profile)).toBe('low');
    store.trackFlowStepAttempt('dev-2', 'low', 2_000, false)('requested');
    expect(store.getRefusedStepId('dev-2', profile)).toBeUndefined();
  });

  it('retires native rejection history with the owning home’s decision or removed session', () => {
    const { store } = steppedStoresForTest();
    store.recordNativeStepRejection('main', 'dev-1', high, 1_000);
    store.recordNativeStepRejection('main', 'dev-1', high, 2_000);
    store.retainNativeStepRejections('another-home', new Map());
    expect(store.getRejectedStepCommands('dev-1')).toMatchObject({ count: 2 });
    store.retainNativeStepRejections('main', new Map([['dev-1', { level: 'high' }]]));
    expect(store.getRejectedStepCommands('dev-1')).toMatchObject({ count: 2 });
    store.retainNativeStepRejections('main', new Map([['dev-1', { level: 'low' }]]));
    expect(store.getRejectedStepCommands('dev-1')).toBeUndefined();
    store.recordNativeStepRejection('main', 'dev-1', high, 3_000);
    expect(store.getRejectedStepCommands('dev-1')).toMatchObject({ count: 1 });
    store.clearCommandSession('dev-1');
    expect(store.getRejectedStepCommands('dev-1')).toBeUndefined();
  });

  it('keeps refusals above the confirmed ladder until the plan changes or control moves to Flow', () => {
    const { store } = steppedStoresForTest();
    const charger = {
      id: 'charger', name: 'Charger', isEvCharger: true,
      steppedLoadProfile: { steps: [{ id: '6a', planningPowerW: 1380 }] },
    };
    const native = withDeviceConfiguration({
      ...charger, controlAdapter: { activationEnabled: true, activationAvailable: true },
    });
    const probe = { id: '8a', planningPowerW: 1840 };
    store.recordNativeStepRejection('main', charger.id, probe, 1_000);
    store.reconcileConfiguration(native);
    store.retainNativeStepRejections('main', new Map([[charger.id, { level: probe.id }]]));
    store.recordNativeStepRejection('main', charger.id, probe, 31_000);
    expect(store.getRejectedStepCommands(charger.id)).toMatchObject({ count: 2 });

    store.recordNativeStepRejection('main', charger.id, { ...probe, planningPowerW: 5520 }, 32_000);
    expect(store.getRejectedStepCommands(charger.id)).toMatchObject({ count: 1 });
    store.reconcileConfiguration(withDeviceConfiguration(charger));
    expect(store.getRejectedStepCommands(charger.id)).toBeUndefined();
  });

  it('tracks an issued command as pending and hands it back', () => {
    const { store } = steppedStoresForTest();
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'high', issuedAtMs: 1_000 });

    expect(store.getDesired('dev-1')).toMatchObject({
      stepId: 'high', status: 'pending',
    });
    expect(store.hasPriorStepCommand('dev-1')).toBe(true);
    expect(store.getDesired('dev-2')).toBeUndefined();
    expect(store.hasPriorStepCommand('dev-2')).toBe(false);
  });

  it('retires only the unresolved attempt named by the plan', () => {
    const { store } = steppedStoresForTest();
    const retirement = { stepId: 'low', issuedAtMs: 1_000 };
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'low', issuedAtMs: 2_000 });
    store.retireStepDown('dev-1', retirement);
    expect(isSteppedLoadCommandInFlight(store.getDesired('dev-1')?.status)).toBe(true);

    const newer = { ...retirement, issuedAtMs: 2_000 };
    store.noteReportedStep('dev-1', 'low', 2_001);
    store.retireStepDown('dev-1', newer);
    expect(store.getDesired('dev-1')?.status).toBe('success');

    store.markDesiredStepIssued({ deviceId: 'dev-2', desiredStepId: 'low', issuedAtMs: 1_000 });
    store.retireStepDown('dev-2', retirement);
    expect(store.getDesired('dev-2')).toBeUndefined();
    expect(store.hasPriorStepCommand('dev-2')).toBe(true);
  });

  it('goes stale only once the pending window has elapsed', () => {
    const { store } = steppedStoresForTest();
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'high', issuedAtMs: 1_000 });

    expect(store.pruneStale(1_000 + STEPPED_LOAD_COMMAND_STALE_MS - 1)).toBe(false);
    expect(store.getDesired('dev-1')?.status).toBe('pending');

    expect(store.pruneStale(1_000 + STEPPED_LOAD_COMMAND_STALE_MS)).toBe(true);
    expect(store.getDesired('dev-1')).toMatchObject({ status: 'stale' });
  });

  it('counts the commands for one step that drew no report in a row, and starts over on another step', () => {
    const { store } = steppedStoresForTest();
    const issueAndExpire = (stepId: string, issuedAtMs: number) => {
      store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: stepId, issuedAtMs });
      store.pruneStale(issuedAtMs + STEPPED_LOAD_COMMAND_STALE_MS);
    };

    expect(store.getUnansweredStepCommands('dev-1')).toEqual({ kind: 'none' });
    issueAndExpire('high', 1_000);
    expect(store.getUnansweredStepCommands('dev-1')).toEqual({ kind: 'unanswered', stepId: 'high', count: 1 });
    // The reissue in flight still carries the expiries before it.
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'high', issuedAtMs: 200_000 });
    expect(store.getUnansweredStepCommands('dev-1')).toEqual({ kind: 'unanswered', stepId: 'high', count: 1 });
    expect(store.isLevelUnconfirmed('dev-1')).toBe(false);
    store.pruneStale(200_000 + STEPPED_LOAD_COMMAND_STALE_MS);
    expect(store.getUnansweredStepCommands('dev-1')).toEqual({ kind: 'unanswered', stepId: 'high', count: 2 });
    // Two in a row is what the card calls unconfirmed, and so does the setup recommendation.
    expect(store.isLevelUnconfirmed('dev-1')).toBe(true);
    store.confirmDesired('dev-1', store.getDesired('dev-1')!);
    expect(store.getUnansweredStepCommands('dev-1')).toEqual({ kind: 'none' });
    expect(store.isLevelUnconfirmed('dev-1')).toBe(false);

    issueAndExpire('low', 400_000);
    expect(store.getUnansweredStepCommands('dev-1')).toEqual({ kind: 'unanswered', stepId: 'low', count: 1 });
  });

  it('caps the device-wide Flow backoff at fifteen minutes after each confirmation window', () => {
    const { store } = steppedStoresForTest();
    let issuedAtMs = 1_000;
    for (const delayMs of [30_000, 120_000, 300_000, 900_000, 900_000]) {
      store.trackFlowStepAttempt('dev-1', 'low', issuedAtMs, true)('requested');
      const nextRetryAtMs = issuedAtMs + STEPPED_LOAD_COMMAND_STALE_MS + delayMs;
      expect(store.getFlowStepRetryAtMs('dev-1')).toBe(nextRetryAtMs);
      issuedAtMs = nextRetryAtMs;
    }
    expect(store.getFlowStepRetryAtMs('dev-2')).toBeUndefined();
  });

  it('does not rearm Flow feedback backoff when a fresh level arrives before the trigger returns', () => {
    const { store } = steppedStoresForTest();
    const initial = { deviceId: 'dev-1', stepId: 'low', planningPowerW: 100, observedAtMs: 1_000 };
    store.reportActualStep(initial);

    store.trackFlowStepAttempt('dev-1', 'low', 1_000, true)('requested');
    expect(store.getFlowStepRetryAtMs('dev-1')).toBe(121_000);

    const complete = store.trackFlowStepAttempt('dev-1', 'low', 121_000, true);
    expect(store.reportActualStep({ ...initial, observedAtMs: 121_000 })).toBe('unchanged');
    complete('requested');
    expect(store.getFlowStepRetryAtMs('dev-1')).toBeUndefined();
  });

  it('warns as soon as delivery is rejected or the first confirmation window expires', () => {
    const { store } = steppedStoresForTest();
    const issuedAtMs = 1_000;
    const confirmationDueAtMs = issuedAtMs + STEPPED_LOAD_COMMAND_STALE_MS;
    store.trackFlowStepAttempt('timed-out', 'low', issuedAtMs, false)('requested');
    store.trackFlowStepAttempt('rejected', 'high', issuedAtMs, false)('rejected');

    expect(store.getUnansweredStepCommands('timed-out', confirmationDueAtMs - 1)).toEqual({ kind: 'none' });
    expect(store.getUnansweredStepCommands('timed-out', confirmationDueAtMs))
      .toEqual({ kind: 'flow_unanswered', stepId: 'low' });
    expect(store.getUnansweredStepCommands('rejected', issuedAtMs))
      .toEqual({ kind: 'flow_unanswered', stepId: 'high' });
    expect(store.getFlowStepRetryAtMs('rejected')).toBeUndefined();
    expect(store.getDesired('rejected')).toBeUndefined();

    const retryAtMs = confirmationDueAtMs + 30_000;
    store.trackFlowStepAttempt('timed-out', 'low', retryAtMs, false)('requested');
    expect(store.getUnansweredStepCommands('timed-out', retryAtMs))
      .toEqual({ kind: 'flow_unanswered', stepId: 'low' });
    store.reportActualStep({ deviceId: 'timed-out', stepId: 'low', planningPowerW: 100, observedAtMs: retryAtMs + 1 });
    expect(store.getUnansweredStepCommands('timed-out', retryAtMs + 1)).toEqual({ kind: 'none' });
  });

  it('keeps warning and rejection retry with a legacy Flow and clears them on native handoff', () => {
    const { store } = steppedStoresForTest();
    const legacy = {
      id: 'dev-1',
      name: 'Charger',
      steppedLoadProfile: { steps: [{ id: 'low', planningPowerW: 1_000 }, { id: 'high', planningPowerW: 2_000 }] },
    };
    store.trackFlowStepAttempt(legacy.id, 'low', 1_000, false)('rejected');
    store.trackFlowStepAttempt(legacy.id, 'low', 31_000, false)('rejected');
    store.reconcileFlowStepFeedback(() => withDeviceConfiguration(legacy));
    expect(store.getUnansweredStepCommands(legacy.id, 31_000)).toEqual({ kind: 'flow_unanswered', stepId: 'low' });
    expect(store.getRejectedFlowStepRetry(legacy.id)).toMatchObject({ stepId: 'low', retryAtMs: 151_000 });

    const native = withDeviceConfiguration({
      ...legacy,
      controlAdapter: {
        activationEnabled: true, activationAvailable: true,
      },
    });
    store.reconcileFlowStepFeedback(() => native);
    expect(store.getUnansweredStepCommands(legacy.id, 31_000)).toEqual({ kind: 'none' });
    expect(store.getRejectedFlowStepRetry(legacy.id)).toBeUndefined();
  });

  it('clears the whole command session when the ladder changed under it', () => {
    const { store } = steppedStoresForTest();
    store.markDesiredStepIssued({
      deviceId: 'dev-1', desiredStepId: 'low', issuedAtMs: 1_000, confirmationPolicy: 'assume_applied',
    });
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'high', issuedAtMs: 2_000 });
    expect(store.peekInitializationLatch('dev-1', 'low')).toBe('low');

    store.clearCommandSession('dev-1');

    expect(store.peekInitializationLatch('dev-1', 'low')).toBeUndefined();
    expect(store.getDesired('dev-1')).toBeUndefined();
    expect(store.hasPriorStepCommand('dev-1')).toBe(false);
  });

  it('reports a pending target-power probe only while one is in flight', () => {
    const { store } = steppedStoresForTest();
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'high', issuedAtMs: 1_000 });
    // A command with no admitted rung above the confirmed ceiling is not a probe.
    expect(store.hasPendingTargetPowerProbe()).toBe(false);

    store.markDesiredStepIssued({
      deviceId: 'dev-2',
      desiredStepId: 'high',
      issuedAtMs: 1_000,
      planningPowerW: 7_000,
      targetPowerProbeConfirmedMaxPowerW: 3_600,
    });
    expect(store.hasPendingTargetPowerProbe()).toBe(true);

    // Settling the probe ends it: nothing is in flight to settle any more.
    store.deleteDesired('dev-2');
    expect(store.hasPendingTargetPowerProbe()).toBe(false);
  });

  it.each(['high', 'middle'])('retires commands when their %s rung is removed by a profile edit', (removedStepId) => {
    const { store } = steppedStoresForTest();
    store.markDesiredStepIssued({
      deviceId: 'dev-1', desiredStepId: 'low', issuedAtMs: 1000, confirmationPolicy: 'assume_applied',
    });
    store.markDesiredStepIssued({
      deviceId: 'dev-1', desiredStepId: 'high', previousStepId: 'middle', issuedAtMs: 2000,
    });
    const configuration = withDeviceConfiguration({
      id: 'dev-1', name: 'Flow heater', steppedLoadProfile: {
        steps: [
          { id: 'low', planningPowerW: 1000 },
          { id: 'middle', planningPowerW: 2000 },
          { id: 'high', planningPowerW: 3000 },
        ].filter((step) => step.id !== removedStepId),
      },
    });

    store.reconcileConfiguration(configuration);

    expect(store.getDesired('dev-1')).toBeUndefined();
    expect(store.peekInitializationLatch('dev-1', 'low')).toBeUndefined();
    expect(store.hasPriorStepCommand('dev-1')).toBe(false);
    expect(isSteppedLoadCommandInFlight(store.getDesired('dev-1')?.status)).toBe(false);
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'low', issuedAtMs: 3000 });
    expect(store.getDesired('dev-1')).toMatchObject({ stepId: 'low', retryCount: 0, status: 'pending' });
  });

  it('drops a stale initialization latch when the ladder changed under it', () => {
    const { store } = steppedStoresForTest();
    store.markDesiredStepIssued({
      deviceId: 'dev-1', desiredStepId: 'low', issuedAtMs: 1_000, confirmationPolicy: 'assume_applied',
    });
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'high', issuedAtMs: 2_000 });

    // Asking must not change the answer: the peek reports the latch as invalid
    // against the new ladder, and leaves the session alone.
    expect(store.peekInitializationLatch('dev-1', 'lowest-2')).toBeUndefined();
    expect(store.getDesired('dev-1')).toBeDefined();

    // The settle pass is what acts on it.
    store.reconcileInitializationLatch('dev-1', 'lowest-2');

    expect(store.getDesired('dev-1')).toBeUndefined();
    expect(store.hasPriorStepCommand('dev-1')).toBe(false);
  });

  it('drops a command session when the device is observed turning off', () => {
    const { store } = steppedStoresForTest();
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'high', issuedAtMs: 1_000 });
    store.expireConfirmedDesiredOnBinaryOff('dev-1', true);
    expect(store.getDesired('dev-1')).toBeDefined();

    store.expireConfirmedDesiredOnBinaryOff('dev-1', false);

    expect(store.getDesired('dev-1')).toBeUndefined();
    expect(store.hasPriorStepCommand('dev-1')).toBe(false);
  });
  it('tells the contest record the steps the device reports and which command sessions ended', () => {
    const { store, contests } = steppedStoresForTest();
    // PELS asks for `low` and the device reports `max` before each send.
    const send = (atMs: number) => {
      contests.commandSent({ homeId: 'main', deviceId: 'dev-1', deviceName: 'Tank', setting: 'level', value: 'low', atMs });
      store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'low', issuedAtMs: atMs });
    };
    send(0);
    for (let round = 1; round <= 4; round += 1) {
      store.noteReportedStep('dev-1', 'max', round * 60_000 - 1_000);
      send(round * 60_000);
    }
    expect(contests.contestedControl('dev-1', 5 * 60_000)).toMatchObject({
      setting: 'level', commanded: 'low', observed: 'max', count: 4,
    });

    // A Flow's report of the step is the device's own report too.
    const { store: flowStore, contests: flowContests } = steppedStoresForTest();
    flowContests.commandSent({ homeId: 'main', deviceId: 'dev-1', deviceName: 'Tank', setting: 'level', value: 'low', atMs: 0 });
    for (let round = 1; round <= 4; round += 1) {
      flowStore.reportActualStep({ deviceId: 'dev-1', stepId: 'max', planningPowerW: 3000, observedAtMs: round * 60_000 - 1_000 });
      flowContests.commandSent({ homeId: 'main', deviceId: 'dev-1', deviceName: 'Tank', setting: 'level', value: 'low', atMs: round * 60_000 });
    }
    expect(flowContests.contestedControl('dev-1', 5 * 60_000)).toMatchObject({ observed: 'max', count: 4 });

    // An on→off edge ends the session: a later send of the same step is a new command.
    const { store: fresh, contests: freshContests } = steppedStoresForTest();
    freshContests.commandSent({ homeId: 'main', deviceId: 'dev-1', deviceName: 'Tank', setting: 'level', value: 'low', atMs: 0 });
    fresh.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'low', issuedAtMs: 0 });
    fresh.noteReportedStep('dev-1', 'low', 1_000);
    fresh.expireConfirmedDesiredOnBinaryOff('dev-1', true);
    fresh.expireConfirmedDesiredOnBinaryOff('dev-1', false);
    for (let round = 1; round <= 4; round += 1) {
      fresh.noteReportedStep('dev-1', 'max', round * 60_000 - 1_000);
      freshContests.commandSent({ homeId: 'main', deviceId: 'dev-1', deviceName: 'Tank', setting: 'level', value: 'low', atMs: round * 60_000 });
    }
    expect(freshContests.contestedControl('dev-1', 5 * 60_000)).toBeUndefined();
  });
});
