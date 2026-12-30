import { describe, expect, it } from 'vitest';
import { ChargingInstallationPlan } from '../../lib/plan/chargingInstallationPlan';
import { buildIdentityDecorationBundle } from '../../lib/plan/planBuilderDecoration';
import type { DevicePlanDevice, PlanInputDevice } from '../../lib/plan/planTypes';
import { buildPlanDevice, buildPlanInputDevice, buildPlanMeta, buildUnmeasuredPlanMeta } from '../utils/planTestUtils';

const adapterOf = (id: string) => ({
  activationEnabled: false,
  chargingInstallation: {
    id: 'installation', role: id === 'main' ? 'main' as const : 'secondary' as const,
    mainId: 'main', memberIds: ['main', 'second'],
  },
});

const main = buildPlanInputDevice({
  id: 'main', isEvCharger: true, controllable: true, currentDrawKw: 1.5, budgetExempt: true,
  controlAdapter: adapterOf('main'), chargingInstallationLoad: {
    level: { stepId: 'steady', watts: 3000 }, control: 'switch_only', currentDrawKw: 3,
    eligibleMemberIds: ['main', 'second'], running: true, charging: true,
  },
});

describe('a charger that refused its last stop', () => {
  const load = {
    level: { stepId: 'steady', watts: 3000 }, control: 'switch_only' as const, currentDrawKw: 3,
    eligibleMemberIds: ['main', 'second'], running: true, charging: true,
  };
  const member = (id: string, refused: boolean, extra: Partial<PlanInputDevice> = {}) => buildPlanInputDevice({
    id, isEvCharger: true, controllable: true, currentDrawKw: 1.5, binaryControl: { on: true }, controlAdapter: adapterOf(id),
    ...(id === 'main' ? { chargingInstallationLoad: load } : {}),
    ...(refused ? { commandableNow: false, commandabilityReason: 'binary_command_refused' as const } : {}), ...extra,
  });
  const stops = (devices: PlanInputDevice[], group: Partial<DevicePlanDevice>, meta = buildPlanMeta()) => {
    const plan = new ChargingInstallationPlan(buildIdentityDecorationBundle(devices)).withSwitches({
      meta, inverterDecisions: [], chargingPhaseDecisions: [], storageReleases: [],
      devices: devices.map(({ id }) => buildPlanDevice({
        id, isEvCharger: true, controlAdapter: adapterOf(id), ...(id === 'main' ? group : {}),
      })),
    });
    return new Map(plan.devices.map((device) => [device.id, device]));
  };
  const groupOff = { plannedState: 'shed' as const, plannedShedTargetKind: 'binary_off' as const };

  it('gets no stop until its backoff ends, while the other charger still pauses', () => {
    const waiting = stops([member('main', false), member('second', true)], groupOff);
    expect(waiting.get('main')?.chargingInstallationSwitch).toMatchObject({ deviceId: 'main', desiredOn: false });
    expect(waiting.get('second')?.chargingInstallationSwitch).toBeUndefined();
    const retried = stops([member('main', false), member('second', false)], groupOff);
    expect(retried.get('second')?.chargingInstallationSwitch).toMatchObject({ deviceId: 'second', desiredOn: false });
  });

  it('gets no group pause while its car has finished, except from the silent-meter pass', () => {
    const finished = { chargingInstallationLoad: { ...load, eligibleMemberIds: ['main'] } };
    const devices = [member('main', false, finished), member('second', false)];
    const paused = stops(devices, groupOff);
    expect(paused.get('main')?.chargingInstallationSwitch).toMatchObject({ desiredOn: false });
    expect(paused.get('second')?.chargingInstallationSwitch).toBeUndefined();
    expect(stops(devices, groupOff, buildUnmeasuredPlanMeta()).get('second')?.chargingInstallationSwitch)
      .toMatchObject({ desiredOn: false });
  });

  it('is still asked to pause by the silent-meter pass', () => {
    const silent = stops([member('main', false), member('second', true)], groupOff, buildUnmeasuredPlanMeta());
    expect(silent.get('second')?.chargingInstallationSwitch)
      .toMatchObject({ desiredOn: false, meterSilencePausePrimaryId: 'main' });
  });

  it('keeps the reason of its own hold while the stop waits', () => {
    const reached = { chargeTargetHold: { kind: 'target_reached' as const, targetPercent: 80 } };
    const held = (refused: boolean) => stops([member('main', false), member('second', refused, reached)], {}).get('second');
    expect(held(false)?.chargingInstallationSwitch).toMatchObject({ desiredOn: false });
    expect(held(true)?.chargingInstallationSwitch).toBeUndefined();
    expect(held(true)?.chargeTargetHeld).toEqual(held(false)?.chargeTargetHeld);
    expect(held(true)?.chargeTargetHeld).toBeDefined();
  });
});

describe('shared charging current authority', () => {
  it('does not combine an exemption and boost from distinct members', () => {
    const second = buildPlanInputDevice({
      id: 'second', isEvCharger: true, controllable: true, currentDrawKw: 1.5, forceBoostActive: true,
      controlAdapter: adapterOf('second'), reservesStartupPower: true,
    });
    const installation = new ChargingInstallationPlan(buildIdentityDecorationBundle([main, second]));
    const shared = installation.forCapacity().admittedDevices.find(({ id }) => id === 'main');
    expect(shared).toMatchObject({ budgetExempt: false, forceBoostActive: false, reservesStartupPower: false });
    expect(installation.usageDevices).toEqual([main, second]);
  });

  it('withholds a lone member exemption if another configured member cannot be observed', () => {
    const installation = new ChargingInstallationPlan(buildIdentityDecorationBundle([main]));
    expect(installation.forCapacity().admittedDevices[0]?.budgetExempt).toBe(false);
  });
});
