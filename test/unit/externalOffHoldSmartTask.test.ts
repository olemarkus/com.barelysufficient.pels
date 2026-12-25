import { describe, expect, it } from 'vitest';
import { applyDeferredAdmissionToInput } from '../../lib/objectives/deferredObjectives/admission';
import { withBinaryDiscriminant, type PlanInputDevice } from '../../lib/plan/planTypes';
import type { DeferredAdmissionDecision } from '../../lib/objectives/deferredObjectives/admission';
import { fixtureControlPosture, withFixtureResidualKw } from '../utils/planTestUtils';

// "Leave off until turned on again" against a smart task: the task wins (owner
// ruling, 2026-10-06). An hour the task books ends the hold; an hour it does not
// book leaves the hold alone, since both want the device off.
describe('external-off hold — a booked smart-task hour ends it', () => {
  const buildDevice = (overrides: Partial<PlanInputDevice> = {}): PlanInputDevice => (
    withBinaryDiscriminant(withFixtureResidualKw({
      id: 'heater-1',
      name: 'Water heater',
      targets: [],
      binaryCapabilityId: 'onoff',
      binaryControl: { on: false },
      control: fixtureControlPosture({ controllable: false, managed: true }),
      ...overrides,
    })) as PlanInputDevice
  );

  const plannedRescue: DeferredAdmissionDecision = {
    kind: 'planned',
    budgetExempt: true,
    engageBoost: true,
    reservesStartupPower: true,
  };
  const idle: DeferredAdmissionDecision = { kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours' };

  const admit = (device: PlanInputDevice, decision: DeferredAdmissionDecision) => (
    applyDeferredAdmissionToInput([device], new Map([[device.id, decision]]))
  );

  it('ends the hold and claims what the task needs in a booked hour', () => {
    const admission = admit(buildDevice({ externalOffHoldActive: true }), plannedRescue);
    const device = admission.admittedDevices[0]!;
    expect(admission.decisionsByDeviceId.get(device.id)?.liftsExternalOffHold).toBe(true);
    expect(device.externalOffHoldActive).toBeUndefined();
    expect(device.reservesStartupPower).toBe(true);
    expect(device.forceBoostActive).toBe(true);
    expect(device.budgetExempt).toBe(true);
    expect(device.control.commandAuthority).toBe(true);
  });

  it('claims the same for a device that was never held', () => {
    const admission = admit(buildDevice(), plannedRescue);
    const device = admission.admittedDevices[0]!;
    expect(admission.decisionsByDeviceId.get(device.id)?.liftsExternalOffHold).toBe(false);
    expect(device.reservesStartupPower).toBe(true);
    expect(device.forceBoostActive).toBe(true);
    expect(device.budgetExempt).toBe(true);
    expect(device.control.commandAuthority).toBe(true);
  });

  it('leaves the hold in place in an hour the task does not book', () => {
    const admission = admit(buildDevice({ externalOffHoldActive: true }), idle);
    const device = admission.admittedDevices[0]!;
    expect(admission.decisionsByDeviceId.get(device.id)?.liftsExternalOffHold).toBe(false);
    expect(device.externalOffHoldActive).toBe(true);
    // Already off by its owner's hand: the task lends no authority to release it.
    expect(device.control.commandAuthority).toBe(false);
    expect(admission.decisionsByDeviceId.get(device.id)?.lentAuthority).toBe(false);
  });
});
