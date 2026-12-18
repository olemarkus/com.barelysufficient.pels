import { fixtureListStatus } from '../helpers/activePlanFixtures';
import { describe, expect, it } from 'vitest';
import { applyDeferredAdmissionToInput } from '../../lib/objectives/deferredObjectives/admission';
import {
  resolveEffectivePlanStatus,
} from '../../packages/shared-domain/src/smartTaskCopy/listStatus';
import { resolveSmartTaskLiveCause } from '../../packages/shared-domain/src/smartTaskCopy/shortfallCauses';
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

// Earlier builds persisted `objective_device_left_off` while the hold was on.
// A booked hour now ends the hold, so it is no risk to the task: the stored code
// is dropped on load (`deferredObjectiveActivePlan.test.ts`) and inert in every
// resolver a browser may reach first.
describe('external-off hold — the retired objective_device_left_off code', () => {
  const retired = 'objective_device_left_off' as never;
  const cachedOnTrackPlan = {
    pending: false,
    latest: { planStatus: 'on_track' as const, hours: [] },
    targetValue: 55,
  };

  it('is ignored by every resolver', () => {
    expect(fixtureListStatus({
      liveCompletion: { kind: 'unavailable' }, ...cachedOnTrackPlan, diagnosticReasonCode: retired,
    }, 1_000_000)).toBe('on_track');
    expect(resolveEffectivePlanStatus('on_track', {
      liveCompletion: { kind: 'unavailable' }, targetValue: 55, diagnosticReasonCode: retired,
    })).toBe('on_track');
    expect(resolveSmartTaskLiveCause(retired)).toBeNull();
  });
});
