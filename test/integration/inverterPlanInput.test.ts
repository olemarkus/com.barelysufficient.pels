import { describe, expect, it } from 'vitest';
import { readInverterPlanInputs, type InverterPlanInputSource } from '../../lib/planInput/inverterPlanInput';
import { InverterCurtailmentPlanner } from '../../lib/plan/inverterCurtailment';
import type { DeviceConfigurationRead } from '../../lib/ports/deviceConfigurationRead';
import type { InverterClaim, InverterOwnership, InverterWattClaim } from '../../lib/ports/inverterControl';
import type { HomeMembershipPort } from '../../lib/home/membership';
import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import type { InverterWattObservation, InverterWattSurface, ZeroExportSetting } from '../../packages/contracts/src/inverterControl';
import { partialDouble } from '../helpers/partialDouble';

const surface: InverterWattSurface = { kind: 'watts', maxW: 6000, stepW: 1, mode: 'direct', authority: 'limit_and_release' };
const observation: InverterWattObservation = {
  kind: 'watts',
  production: { value: 1000, observedAtMs: 1000 }, limit: { value: 1000, observedAtMs: 1000 }, mode: { kind: 'direct' },
};
const claim: InverterWattClaim = {
  kind: 'watts', previousLimitW: 6000, previousMode: { kind: 'direct' }, claimedAtMs: 0,
  restoration: { kind: 'native', binding: surface },
};

describe('inverter input hand-back eligibility', () => {
  const source = (): InverterPlanInputSource => ({
    configurations: () => [partialDouble<DeviceConfigurationRead>({ id: 'pv', inverterControl: surface })],
    observed: () => partialDouble<ProjectedObservedDeviceState>({ available: true, inverterObservation: observation }),
    selected: () => ({ pv: true }), simulation: () => false,
    membership: () => partialDouble<HomeMembershipPort>({ filterDevicesForHome: (devices) => [...devices] }),
    execution: {
      heldDeviceIds: () => ['pv'], ready: () => true, ownership: () => ({ kind: 'held', claim, recovering: false }), notBeforeMs: () => 0,
    },
    zeroExportRunnable: () => true,
  });

  it.each(['missing control', 'retained control', 'unavailable', 'missing observation', 'changed range'] as const)(
    'releases a held inverter with %s during negative-price export', (scenario) => {
      const h = source();
      if (scenario === 'missing control') h.configurations = () => [partialDouble<DeviceConfigurationRead>({ id: 'pv' })];
      if (scenario === 'retained control') h.configurations = () => [partialDouble<DeviceConfigurationRead>({
        id: 'pv', inverterControl: { ...surface, authority: 'release_only' },
      })];
      if (scenario === 'changed range') h.configurations = () => [partialDouble<DeviceConfigurationRead>({
        id: 'pv', inverterControl: { ...surface, maxW: 7000 },
      })];
      if (scenario === 'unavailable') h.observed = () => partialDouble<ProjectedObservedDeviceState>({
        available: false, inverterObservation: observation,
      });
      if (scenario === 'missing observation') h.observed = () => undefined;
      const inputs = readInverterPlanInputs(h);
      expect(inputs).toEqual([{ kind: 'hand_back', deviceId: 'pv' }]);
      const planner = new InverterCurtailmentPlanner({ inputs: () => inputs, exportCost: () => 'costly' });
      expect(planner.decide(-3000, 10_000, 0, null)).toEqual([{ kind: 'release', deviceId: 'pv' }]);
      expect(planner.releaseAll()).toEqual([{ kind: 'release', deviceId: 'pv' }]);
    },
  );

  describe('an inverter that holds zero export itself', () => {
    const restorable = { kind: 'restorable', restore: { kind: 'app' } } as const;
    const zeroClaim: InverterClaim = { kind: 'zero_export', restore: { kind: 'app' }, phase: 'engaged', claimedAtMs: 0 };
    const zeroSource = (
      setting: ZeroExportSetting = restorable, ownership: InverterOwnership = { kind: 'free' }, available = true,
    ): InverterPlanInputSource => ({
      ...source(),
      configurations: () => [partialDouble<DeviceConfigurationRead>({
        id: 'pv', inverterControl: { kind: 'zero_export', confirmation: { kind: 'reported' } },
      })],
      observed: () => partialDouble<ProjectedObservedDeviceState>({
        available, inverterObservation: { kind: 'zero_export', setting, observedAtMs: 1000 },
      }),
      execution: { heldDeviceIds: () => [], ready: () => true, ownership: () => ownership, notBeforeMs: () => 0 },
    });
    const input = (h: InverterPlanInputSource) => readInverterPlanInputs(h);

    it('is free only with a setting PELS can put back and an action it can run', () => {
      expect(input(zeroSource())).toEqual([{ kind: 'zero_export', deviceId: 'pv', enabled: true, state: 'free' }]);
      const blocked = [{ kind: 'zero_export', deviceId: 'pv', enabled: true, state: 'blocked' }];
      expect(input(zeroSource({ kind: 'other_limit' }))).toEqual(blocked);
      expect(input(zeroSource({ kind: 'zero_export' }))).toEqual(blocked);
      expect(input(zeroSource(restorable, { kind: 'free' }, false))).toEqual(blocked);
      expect(input({ ...zeroSource(), zeroExportRunnable: () => false })).toEqual(blocked);
    });

    it('stays held while offline or unrunnable, and is disabled by opt-out, simulation or another home', () => {
      const held: InverterOwnership = { kind: 'held', claim: zeroClaim, recovering: true };
      const h = zeroSource(restorable, held, false);
      expect(input({ ...h, zeroExportRunnable: () => false }))
        .toEqual([{ kind: 'zero_export', deviceId: 'pv', enabled: true, state: 'held' }]);
      for (const off of [
        { selected: () => ({ pv: false }) }, { simulation: () => true },
        { membership: () => partialDouble<HomeMembershipPort>({ filterDevicesForHome: () => [] }) },
      ]) expect(input({ ...h, ...off })).toEqual([{ kind: 'zero_export', deviceId: 'pv', enabled: false, state: 'held' }]);
    });

    it('stays held while a restart has not read the inverter yet', () => {
      const ownership: InverterOwnership = { kind: 'held', claim: zeroClaim, recovering: true };
      const h = zeroSource(restorable, ownership);
      const held = [{ kind: 'zero_export', deviceId: 'pv', enabled: true, state: 'held' }];
      h.execution.heldDeviceIds = () => ['pv'];
      expect(input({ ...h, configurations: () => [] })).toEqual(held);
      expect(input({ ...h, configurations: () => [partialDouble<DeviceConfigurationRead>({ id: 'pv' })] })).toEqual(held);
    });

    it('hands back a claim that does not fit the control the inverter has now', () => {
      expect(input(zeroSource(restorable, { kind: 'held', claim, recovering: true })))
        .toEqual([{ kind: 'hand_back', deviceId: 'pv' }]);
      const watts = source();
      watts.execution.ownership = () => ({ kind: 'held', claim: zeroClaim, recovering: true });
      expect(input(watts)).toEqual([{ kind: 'hand_back', deviceId: 'pv' }]);
    });
  });

  it('does not admit a new cap without accepted controls, and never deletes a claim for an absent device', () => {
    const h = source();
    h.configurations = () => [partialDouble<DeviceConfigurationRead>({ id: 'pv' })];
    h.execution.ownership = () => ({ kind: 'free' });
    h.execution.heldDeviceIds = () => [];
    expect(readInverterPlanInputs(h)).toEqual([]);
    h.configurations = () => [];
    h.execution.ownership = () => ({ kind: 'held', claim, recovering: true });
    h.execution.heldDeviceIds = () => ['pv'];
    expect(readInverterPlanInputs(h)).toEqual([{ kind: 'hand_back', deviceId: 'pv' }]);
  });
});
