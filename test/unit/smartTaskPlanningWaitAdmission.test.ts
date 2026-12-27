import type { PlanInputDevice } from '../../packages/planner-types/src/planInputDevice';
import { applyDeferredAdmissionToInput } from '../../lib/objectives/deferredObjectives/admission';
import { applyDeferredObjectiveAdmission } from '../helpers/taskAdmission';
import {
  inactiveTaskEvaluation, type TaskEvaluation,
} from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { partialDouble } from '../helpers/partialDouble';

const device = partialDouble<PlanInputDevice>({
  id: 'heater', controlModel: 'binary_power',
  control: partialDouble<PlanInputDevice['control']>({ commandAuthority: true }),
});

const waiting = (posture: 'replanning' | 'unchanged'): TaskEvaluation => ({
  ...inactiveTaskEvaluation('heater', 60_000, 55),
  planning: { kind: 'awaiting_plan', device: posture },
  targetControl: { kind: 'temperature', value: 55 },
  permissions: { budgetExempt: true, limitLowerPriority: true, pauseLowerPriority: true },
});

describe('admission while a smart task waits for its planning turn', () => {
  it('leaves ordinary device control intact until the first plan exists', () => {
    const decisions = applyDeferredObjectiveAdmission([waiting('unchanged')], [device]);
    expect(decisions.get(device.id)).toEqual({ kind: 'inactive', budgetExempt: false });
    const admitted = applyDeferredAdmissionToInput([device], decisions);
    expect(admitted.admittedDevices[0]).toBe(device);
    expect(admitted.decisionsByDeviceId.get(device.id)).toMatchObject({ forceShed: false, lentAuthority: false });
    expect(admitted.decisionsByDeviceId.get(device.id)?.releaseIntent).toBeUndefined();
  });

  it('leaves an incompatible plan waiting without a release, floor, or rescue permissions', () => {
    const decisions = applyDeferredObjectiveAdmission([waiting('replanning')], [device]);
    expect(decisions.get(device.id)).toEqual({ kind: 'waiting', budgetExempt: false });
    const admitted = applyDeferredAdmissionToInput([device], decisions);
    const decision = admitted.decisionsByDeviceId.get(device.id);
    expect(decision?.forceShed).toBe(false);
    expect(decision?.releaseIntent).toBeUndefined();
    expect(admitted.admittedDevices[0]).toEqual({ ...device, waitingForTaskPlan: true });
  });

  it('lends authority while replanning without governing the device or requesting release', () => {
    const unmanaged = { ...device, control: { ...device.control, commandAuthority: false } };
    const decisions = applyDeferredObjectiveAdmission([waiting('replanning')], [unmanaged]);
    const decision = applyDeferredAdmissionToInput([unmanaged], decisions).decisionsByDeviceId.get(device.id);
    expect(decision?.lentAuthority).toBe(true);
    expect(decision?.forceShed).toBe(false);
    expect(decision?.control).toBeUndefined();
    expect(decision?.releaseIntent).toBeUndefined();
  });

  it.each([
    ['off', { kind: 'target_reached', targetPercent: 40 }],
    ['on', { kind: 'awaiting_level' }],
  ] as const)('keeps the standing hold for a charger that is %s with %j', (currentState, chargeTargetHold) => {
    const charger = partialDouble<PlanInputDevice>({ ...device, id: 'charger', currentState, chargeTargetHold });
    const decisions = applyDeferredObjectiveAdmission([{
      ...inactiveTaskEvaluation(charger.id, 60_000, 80),
      planning: { kind: 'awaiting_plan', device: 'replanning' },
    }], [charger]);
    const admitted = applyDeferredAdmissionToInput([charger], decisions);
    expect(admitted.admittedDevices[0]).toEqual({ ...charger, waitingForTaskPlan: true });
  });

  it('retains the price-wait hold when prices have not reached the deadline', () => {
    const evaluation: TaskEvaluation = {
      ...waiting('unchanged'), planning: { kind: 'awaiting_prices', device: 'held' },
    };
    expect(applyDeferredObjectiveAdmission([evaluation], [device]).get(device.id)).toMatchObject({
      kind: 'idle', holdCause: 'cheaper_hours', releaseIntent: 'binary_release', budgetExempt: false,
    });
  });
});
