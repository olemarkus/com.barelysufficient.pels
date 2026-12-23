import { resolveDeviceExecutionState } from '../../lib/executor/deviceExecutionState';
import { buildExecutableDeviceIntent } from '../utils/executionDecisionFixture';
import { buildExecutableObservedDeviceState } from '../../lib/executor/executablePlanProjection';
import type { ExecutorDeviceRead } from '../../lib/executor/executorDeviceRead';
import { buildPlanMeta, steppedPlanDevice, buildPlanDevice } from '../utils/planTestUtils';
import { isSteppedLoadDevice } from '../../lib/plan/planSteppedLoad';

const noCommands = {
  binary: { kind: 'none' as const }, step: { kind: 'none' as const }, target: null,
  unansweredStepCommands: { kind: 'none' as const }, refusedStops: 0,
};
const offPlan = steppedPlanDevice({
  id: 'connected-300', currentState: 'on', selectedStepId: 'low', reportedStepId: 'low',
  desiredStepId: 'low', plannedState: 'shed',
  plannedShedTargetKind: 'binary_off', shedAction: 'turn_off',
  reason: { code: 'deferred_objective_avoid' },
});
const profile = isSteppedLoadDevice(offPlan) ? offPlan.steppedLoadProfile : undefined;
const observe = (binaryOn: boolean, reportedStepId?: string) => buildExecutableObservedDeviceState(
  { id: offPlan.id, name: offPlan.name, isEvCharger: false, available: true,
    targets: [], binaryControl: { on: binaryOn }, reportedStepId, steppedLoadProfile: profile,
  } as ExecutorDeviceRead,
  profile,
);

describe('resolveDeviceExecutionState', () => {
  it('settles a binary-off decision despite a retained active step and target', () => {
    const state = resolveDeviceExecutionState(buildExecutableDeviceIntent(offPlan, buildPlanMeta(), false), observe(false, 'low'), noCommands, false);
    expect(state).toMatchObject({ physicalState: 'off', observedStepId: 'low', desiredBinary: 'off',
      desiredStepId: null, binaryProgress: 'settled', stepProgress: 'undriven', resumeExpected: false });
  });

  it('expects a step-only device to resume through its active step without a binary command', () => {
    const plan = steppedPlanDevice({ binaryCapabilityId: undefined, currentState: 'off',
      selectedStepId: 'off', reportedStepId: 'off', plannedState: 'keep',
      desiredStepId: 'low' });
    const observed = buildExecutableObservedDeviceState({
      id: plan.id, name: plan.name, isEvCharger: false, available: true, targets: [], reportedStepId: 'off',
      steppedLoadProfile: plan.steppedLoadProfile,
    }, plan.steppedLoadProfile);
    const intent = buildExecutableDeviceIntent(plan, buildPlanMeta(), false);
    expect(resolveDeviceExecutionState(intent, observed, noCommands, false)).toMatchObject({
      physicalState: 'off', desiredBinary: null, desiredStepId: 'low', resumeExpected: true,
      stepProgress: 'unmet', steppedTransitionPending: false,
    });
    expect(resolveDeviceExecutionState(intent, observed, {
      ...noCommands, step: { kind: 'pending' },
    }, false)).toMatchObject({ stepProgress: 'pending', steppedTransitionPending: true });
  });

  it('reports a pending stepped transition while binary restoration waits at a matching active step', () => {
    const plan = steppedPlanDevice({ currentState: 'off', selectedStepId: 'low',
      reportedStepId: 'low', desiredStepId: 'low', plannedState: 'keep' });
    expect(resolveDeviceExecutionState(buildExecutableDeviceIntent(plan, buildPlanMeta(), false), observe(false, 'low'), {
      ...noCommands, binary: { kind: 'pending', desired: true },
    }, false)).toMatchObject({ physicalState: 'off', desiredBinary: 'on', resumeExpected: true,
      binaryProgress: 'pending', stepProgress: 'settled', steppedTransitionPending: true });
  });

  it('does not mistake a matching pending command for settled state', () => {
    const state = resolveDeviceExecutionState(buildExecutableDeviceIntent(offPlan, buildPlanMeta(), false), observe(true, 'low'), {
      ...noCommands, binary: { kind: 'pending', desired: false },
    }, false);
    expect(state).toMatchObject({ physicalState: 'on', binaryProgress: 'pending' });
    expect(resolveDeviceExecutionState(buildExecutableDeviceIntent(offPlan, buildPlanMeta(), false), observe(true, 'low'), noCommands, false)
      .binaryProgress).toBe('unmet');
  });

  it('leaves missing reported-step evidence unobserved instead of confirming a fallback', () => {
    const plan = steppedPlanDevice({ plannedState: 'shed', plannedShedTargetKind: 'step',
      plannedShedStepId: 'low', desiredStepId: 'low', selectedStepId: 'low', reportedStepId: undefined });
    const state = resolveDeviceExecutionState(buildExecutableDeviceIntent(plan, buildPlanMeta(), false), observe(true), noCommands, false);
    expect(state).toMatchObject({ physicalState: 'on', observedStepId: null, stepProgress: 'unobserved' });
  });

  it('retains independent raw binary and effective off-step truth', () => {
    const offStep = profile?.steps.find((step) => step.planningPowerW === 0);
    if (!offStep) throw new Error('fixture needs an off rung');
    const observed = observe(true, offStep.id);
    expect(observed.observedBinaryAxis).toBe('on');
    expect(resolveDeviceExecutionState(buildExecutableDeviceIntent(offPlan, buildPlanMeta(), false), observed, noCommands, false)
      .physicalState).toBe('off');
  });

  it('does not demand restoration while an external-off hold is active', () => {
    const keep = steppedPlanDevice({ plannedState: 'keep', desiredStepId: 'max' });
    expect(resolveDeviceExecutionState(buildExecutableDeviceIntent(keep, buildPlanMeta(), false), observe(false, 'low'), noCommands, true))
      .toMatchObject({ physicalState: 'off', desiredBinary: null, desiredStepId: null,
        binaryProgress: 'undriven', stepProgress: 'undriven', resumeExpected: false });
  });

  it('compares a binary lifecycle release against the raw handle even at an off rung', () => {
    const offStep = profile?.steps.find((step) => step.planningPowerW === 0);
    if (!offStep) throw new Error('fixture needs an off rung');
    const intent = buildExecutableDeviceIntent(steppedPlanDevice({
      id: offPlan.id, plannedState: 'keep', controllable: false, deferredReleaseIntent: { kind: 'binary_release' },
    }), buildPlanMeta(), false);
    const state = resolveDeviceExecutionState(intent, observe(true, offStep.id), noCommands, false);
    expect(state).toMatchObject({ physicalState: 'off', desiredBinary: 'off', binaryProgress: 'unmet' });
  });

  it('compares a setpoint command against observed setpoint and pending command state', () => {
    const plan = buildPlanDevice({ deviceType: 'temperature', binaryCapabilityId: undefined,
      currentState: 'not_applicable', currentTarget: 18, plannedTarget: 21, currentTemperature: 19 });
    const observed = buildExecutableObservedDeviceState({ id: plan.id, name: plan.name,
      isEvCharger: false, available: true, targets: [{ id: 'target_temperature', value: 18, unit: '°C' }] }, undefined);
    const intent = buildExecutableDeviceIntent(plan, buildPlanMeta(), false);
    expect(resolveDeviceExecutionState(intent, observed, { ...noCommands, target: { desired: 21 } }, false))
      .toMatchObject({ targetProgress: 'pending', physicalState: 'not_applicable' });
    expect(resolveDeviceExecutionState(intent, observed, noCommands, false).targetProgress).toBe('unmet');
    const repeated = { ...noCommands, target: { desired: 21, failedAttempts: 2 } };
    expect(resolveDeviceExecutionState(intent, observed, repeated, false).targetCommandFailing)
      .toEqual({ desired: 21 });
    expect(resolveDeviceExecutionState(intent, observed, {
      ...repeated, target: { desired: 21, failedAttempts: 1 },
    }, false).targetCommandFailing).toBeUndefined();
    expect(resolveDeviceExecutionState(intent, observed, {
      ...repeated, target: { desired: 20, failedAttempts: 2 },
    }, false).targetCommandFailing).toBeUndefined();
    expect(resolveDeviceExecutionState(intent, observed, repeated, true).targetCommandFailing).toBeUndefined();
    const confirmed = buildExecutableObservedDeviceState({ id: plan.id, name: plan.name,
      isEvCharger: false, available: true, targets: [{ id: 'target_temperature', value: 21, unit: '°C' }] }, undefined);
    expect(resolveDeviceExecutionState(intent, confirmed, repeated, false).targetCommandFailing).toBeUndefined();
  });

  it('reports a step nothing answers only after two unanswered commands, and never once it is reached', () => {
    const plan = steppedPlanDevice({ currentState: 'on', selectedStepId: 'low', reportedStepId: 'low',
      desiredStepId: 'max', plannedState: 'keep' });
    const intent = buildExecutableDeviceIntent(plan, buildPlanMeta(), false);
    const unanswered = (count: number, reportedStepId: string, stepId = 'max') => resolveDeviceExecutionState(
      intent, observe(true, reportedStepId), { ...noCommands, unansweredStepCommands: { kind: 'unanswered', stepId, count } }, false,
    ).stepCommandUnanswered;
    expect(unanswered(1, 'low')).toBe(false);
    expect(unanswered(2, 'low')).toBe(true);
    expect(unanswered(2, 'max')).toBe(false);
    // A count left over from a step the plan has moved off says nothing about this one.
    expect(unanswered(2, 'low', 'medium')).toBe(false);
  });

  it('shows repeated native level rejection only for the current unconfirmed command', () => {
    const plan = steppedPlanDevice({ currentState: 'on', selectedStepId: 'low', reportedStepId: 'low',
      desiredStepId: 'max', plannedState: 'keep' });
    const intent = buildExecutableDeviceIntent(plan, buildPlanMeta(), false);
    const state = (count: number, reported: string, stepId = 'max', externalOffHeld = false) =>
      resolveDeviceExecutionState(intent, observe(true, reported), {
        ...noCommands, rejectedStepCommands: { stepId, count },
      }, externalOffHeld);
    expect(state(1, 'low').stepCommandRejected).toBeUndefined();
    expect(state(2, 'low').stepCommandRejected).toBe(true);
    expect(state(2, 'low').stepCommandUnanswered).toBe(false);
    expect(state(2, 'max').stepCommandRejected).toBeUndefined();
    expect(state(2, 'low', 'medium').stepCommandRejected).toBeUndefined();
    expect(state(2, 'low', 'max', true).stepCommandRejected).toBeUndefined();
  });

  it('reports a refused stop after two in a row, while the device is still on', () => {
    // The plan withholds the stop while it waits for the retry, so the fact does not hang on the intent.
    const keep = steppedPlanDevice({ plannedState: 'keep', desiredStepId: 'low' });
    for (const plan of [offPlan, keep]) {
      const intent = buildExecutableDeviceIntent(plan, buildPlanMeta(), false);
      const refused = (refusedStops: number, on: boolean) => resolveDeviceExecutionState(
        intent, observe(on, 'low'), { ...noCommands, refusedStops }, false,
      ).stopCommandRefused;
      expect(refused(1, true)).toBeUndefined();
      expect(refused(2, true)).toBe(true);
      expect(refused(2, false)).toBeUndefined();
    }
  });

  it('keeps a step nothing answers while the plan steps back to retry, when the device reports no level', () => {
    // The plan holds a running device at its assumed step between step-up attempts.
    // A device that never reported a level has answered none of them.
    const plan = steppedPlanDevice({ currentState: 'on', selectedStepId: 'low', plannedState: 'keep',
      desiredStepId: 'low' });
    const intent = buildExecutableDeviceIntent(plan, buildPlanMeta(), false);
    const state = (observed: ReturnType<typeof observe>) => resolveDeviceExecutionState(intent, observed,
      { ...noCommands, unansweredStepCommands: { kind: 'unanswered', stepId: 'max', count: 2 } }, false);
    expect(state(observe(true, 'medium')).stepCommandUnanswered).toBe(false);
    expect(state(observe(true)).stepCommandUnanswered).toBe(true);
  });

  it('classifies absent observation as unavailable rather than inventing a device state', () => {
    expect(resolveDeviceExecutionState(buildExecutableDeviceIntent(offPlan, buildPlanMeta(), false), undefined, noCommands, false))
      .toMatchObject({ available: false, binaryProgress: 'unobserved' });
  });
});
