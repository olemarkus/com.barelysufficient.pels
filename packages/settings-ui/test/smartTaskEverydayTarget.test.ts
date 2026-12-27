import { afterEach, describe, expect, it } from 'vitest';
import { MAIN_HOME_ID } from '../../shared-domain/src/settings/settingsKeys.ts';
import { resolveSmartTaskEverydayTarget } from '../src/ui/smartTaskEverydayTarget.ts';
import { state } from '../src/ui/state.ts';

const room = { deviceId: 'room', kind: 'temperature' } as const;
const device = {
  id: 'room',
  targets: [{ id: 'target_temperature', unit: '°C', step: 0.5, value: 18 }],
  activeModeTemperature: { direction: 'cooling' as const, targetC: 22 },
};
const original = {
  loadedModeHomeId: state.loadedModeHomeId,
  modeTargets: state.modeTargets,
  evChargeTargetSettings: state.evChargeTargetSettings,
};
afterEach(() => { Object.assign(state, original); });

describe('Everyday targets for the Smart task goal field', () => {
  it('uses the latest mode edit on the device grid, including a newly added target', () => {
    state.loadedModeHomeId = MAIN_HOME_ID;
    state.modeTargets = { [state.activeMode]: { room: 20.6 } };
    const expected = { kind: 'temperature', direction: 'cooling', targetC: 20.5 };
    expect(resolveSmartTaskEverydayTarget(room, [device])).toEqual(expected);
    expect(resolveSmartTaskEverydayTarget(room, [{ ...device, activeModeTemperature: { direction: 'cooling' } }]))
      .toEqual(expected);
    state.modeTargets = {};
    expect(resolveSmartTaskEverydayTarget(room, [device])).toEqual({ kind: 'none' });
  });

  it('uses the device’s own mode when the displayed catalog belongs to another home', () => {
    state.loadedModeHomeId = 'cabin';
    state.modeTargets = { [state.activeMode]: { room: 16 } };
    expect(resolveSmartTaskEverydayTarget(room, [device]))
      .toEqual({ kind: 'temperature', direction: 'cooling', targetC: 22 });
  });

  it('uses only an active charge setting below 100% and only for a battery-level goal', () => {
    const goal = { deviceId: 'ev', kind: 'ev_soc' } as const;
    state.evChargeTargetSettings = { ev: { targetPercent: 70, chargeBeforeLevelKnown: true } };
    expect(resolveSmartTaskEverydayTarget(goal, [])).toEqual({ kind: 'ev_soc', targetPercent: 70 });
    expect(resolveSmartTaskEverydayTarget({ ...goal, kind: 'energy' }, [])).toEqual({ kind: 'none' });
    state.evChargeTargetSettings = { ev: { targetPercent: 100, chargeBeforeLevelKnown: true } };
    expect(resolveSmartTaskEverydayTarget(goal, [])).toEqual({ kind: 'none' });
    state.evChargeTargetSettings = { ev: { disabled: true, chargeBeforeLevelKnown: true } };
    expect(resolveSmartTaskEverydayTarget(goal, [])).toEqual({ kind: 'none' });
    state.evChargeTargetSettings = {};
    expect(resolveSmartTaskEverydayTarget(goal, [])).toEqual({ kind: 'none' });
  });
});
