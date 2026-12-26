import {
  readTemperatureControlDisabledDevicesSetting,
  resolveTemperatureControlDisabled,
} from '../../lib/device/temperatureControlSettings';
import { describe, expect, it, vi } from 'vitest';
import { steppedStoresForTest } from '../helpers/steppedStores';
import type { TargetDeviceSnapshot, TemperatureObservedProbe } from '../../packages/contracts/src/types';
import type { ActuatorOutcome, DeviceCommand } from '../../lib/actuator/deviceCommand';
import { DeviceConfigurationStore } from '../../lib/device/deviceConfiguration';
import { projectObservedState } from '../../lib/device/observedStateProjection';
import { resolveDefaultSmartTaskKind } from '../../packages/shared-domain/src/smartTaskDeviceKind';
import { decorateSnapshotWithDeviceControl, DeviceControlProjection } from '../../lib/planInput/deviceControlProjection';
import { createTemperatureControlFencedActuator } from '../../lib/actuator/temperatureControlFence';

/**
 * Settings double for the reader's structural port. No cast: a wrong shape is a
 * compile error rather than a `TypeError` the reader's `catch` would swallow
 * into the `unavailable` several of these cases assert.
 *
 * `absent` is the shape an unwritten key reads back as. The SDK answers `null`;
 * object doubles elsewhere in the suite answer `undefined`, and the reader
 * accepts both, so the cases below drive each explicitly.
 */
const settingsStore = (params: {
  entries: Record<string, unknown>;
  absent?: unknown;
  get?: (key: string) => unknown;
  getKeys?: () => unknown;
}) => ({
  get: params.get
    ?? ((key: string) => {
      if (Object.prototype.hasOwnProperty.call(params.entries, key)) return params.entries[key];
      // Presence of the field, not its value: `absent: undefined` is a case to
      // drive, and `?? null` would quietly turn it back into the null case.
      return Object.prototype.hasOwnProperty.call(params, 'absent') ? params.absent : null;
    }),
  getKeys: params.getKeys ?? (() => Object.keys(params.entries)),
});

const UNAVAILABLE = { devices: {}, state: 'unavailable' as const };

const thermostat = (): TargetDeviceSnapshot & TemperatureObservedProbe => ({
  available: true,
  id: 'thermostat-1',
  expectedPowerKw: 1, expectedPowerSource: 'default',
  name: 'Thermostat',
  deviceClass: 'thermostat',
  deviceType: 'temperature',
  isEvCharger: false,
  isBatteryOrSolar: false,
  powerCapable: false, controllable: true, budgetExempt: false,
  controlModel: 'temperature_target',
  temperature: { currentTemperature: 21, target: { id: 'target_temperature', value: 21, unit: '°C' } },
  targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
  capabilities: ['onoff', 'target_temperature', 'measure_temperature'],
  binaryControllable: true,
  managed: true,
  binaryControl: { on: true },
});

describe('temperature policy projection', () => {
  it('skips adjustment reads for runtime control and keeps the smart-task policy on the full snapshot', () => {
    const thermal = thermostat();
    const relay = {
      ...thermal, id: 'relay', deviceClass: 'socket', deviceType: 'onoff' as const,
      controlModel: 'binary_power' as const, capabilities: ['onoff'], targets: [], temperature: undefined,
    };
    const steppedThermal = {
      ...thermal, id: 'stepped-thermostat', controlModel: 'stepped_load' as const,
      steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'on', planningPowerW: 1000 }] },
    };
    const devices = [relay, thermal, steppedThermal];
    const allowsAdjustments = vi.fn(() => false);
    const projection = new DeviceControlProjection(
      steppedStoresForTest().store, new DeviceConfigurationStore(), () => undefined, () => false, allowsAdjustments,
    );

    const runtime = projection.decorateTargetSnapshotList(devices, 'runtime_control');
    expect(runtime.map((device) => device.controlModel)).toEqual(['binary_power', 'temperature_target', 'stepped_load']);
    expect(runtime.map((device) => device.temperatureAdjustmentsDisabled)).toEqual([undefined, undefined, undefined]);
    expect(allowsAdjustments).not.toHaveBeenCalled();

    const full = projection.decorateTargetSnapshotList(devices, 'smart_task_eligibility');
    expect(full.map(resolveDefaultSmartTaskKind)).toEqual([null, null, null]);
    expect(allowsAdjustments.mock.calls).toEqual(devices.map(({ id }) => [id]));
  });

  it('resolves lifecycle fallback from the setpoint disable policy without reading adjustments', () => {
    const thermal = thermostat();
    const configuration = new DeviceConfigurationStore();
    configuration.replace([thermal]);
    const allowsAdjustments = vi.fn(() => false);
    const disabled = vi.fn(() => false);
    const projection = new DeviceControlProjection(
      steppedStoresForTest().store, configuration, () => projectObservedState(thermal), disabled, allowsAdjustments,
    );

    expect(projection.getLifecycleFallbackDevice(thermal.id)?.targetAxis).toEqual({ state: 'writable' });
    disabled.mockReturnValue(true);
    expect(projection.getLifecycleFallbackDevice(thermal.id)?.targetAxis).toEqual({ state: 'unavailable' });
    expect(allowsAdjustments).not.toHaveBeenCalled();
  });
});

describe('temperature-control policy read', () => {
  // The absence classification itself (fresh install, listed-but-empty,
  // malformed-value retention) is covered end-to-end through
  // `DeviceControlSettings` in test/unit/deviceControlSettings.test.ts.
  // These cases pin only what that tier does not reach: both absence shapes,
  // and the guards that fire when the key list itself cannot be trusted.

  it.each([
    ['null, as the SDK answers', null],
    ['undefined, as object doubles answer', undefined],
  ])('resolves a never-written key that reads back as %s', (_label, absent) => {
    expect(readTemperatureControlDisabledDevicesSetting({
      settings: settingsStore({ entries: { capacity_limit_kw: 10 }, absent }),
      current: UNAVAILABLE,
    })).toEqual({ devices: {}, state: 'resolved' });
  });

  it('resolves a never-written key from an empty key list: the store holds nothing', () => {
    expect(readTemperatureControlDisabledDevicesSetting({
      settings: settingsStore({ entries: {} }),
      current: UNAVAILABLE,
    })).toEqual({ devices: {}, state: 'resolved' });
  });

  it.each([
    ['a non-array key list', () => null],
    ['a key list holding non-strings', () => [42, 'capacity_limit_kw']],
  ])('stays unavailable on %s', (_label, getKeys) => {
    // A key list we cannot read is not evidence of absence, so the policy must
    // not resolve to "nothing opted out" off the back of it.
    expect(readTemperatureControlDisabledDevicesSetting({
      settings: settingsStore({ entries: { capacity_limit_kw: 10 }, getKeys }),
      current: UNAVAILABLE,
    })).toEqual(UNAVAILABLE);
  });

  it('stays unavailable when either settings read throws', () => {
    expect(readTemperatureControlDisabledDevicesSetting({
      settings: settingsStore({
        entries: {},
        get: () => { throw new Error('settings unavailable'); },
      }),
      current: UNAVAILABLE,
    })).toEqual(UNAVAILABLE);
    expect(readTemperatureControlDisabledDevicesSetting({
      settings: settingsStore({
        entries: { capacity_limit_kw: 10 },
        getKeys: () => { throw new Error('settings unavailable'); },
      }),
      current: UNAVAILABLE,
    })).toEqual(UNAVAILABLE);
  });

  it('clears a previously resolved map once the key is proven gone', () => {
    // Clearing the last opt-out through the UI unsets the key. Retaining the
    // old map there would keep fencing a device the owner just re-enabled.
    expect(readTemperatureControlDisabledDevicesSetting({
      settings: settingsStore({ entries: { capacity_limit_kw: 10 } }),
      current: { devices: { 'thermostat-1': true }, state: 'resolved' },
    })).toEqual({ devices: {}, state: 'resolved' });
  });
});

describe('disabled temperature control', () => {
  it('fails closed only for temperature devices while the policy is unavailable', () => {
    expect(resolveTemperatureControlDisabled('unavailable', {}, 'thermostat-1', thermostat())).toBe(true);
    expect(resolveTemperatureControlDisabled('unavailable', {}, 'charger', { deviceType: 'onoff' })).toBe(false);
    expect(resolveTemperatureControlDisabled('resolved', { 'thermostat-1': true }, 'thermostat-1', undefined)).toBe(true);
  });

  // The flag denies ONE axis. It used to demote the device wholesale — a
  // `binary_power` rewrite plus a wipe of the whole stepped cluster and its
  // command state — so a stepped water heater whose setpoint another Flow owns
  // could only be switched off, never trimmed to a lower rung.
  it('keeps the stepped axis and its command state while stamping the denial', () => {
    const raw = thermostat();
    const profile = {
      steps: [
        { id: 'off', planningPowerW: 0 },
        { id: 'high', planningPowerW: 2_000 },
      ],
    };
    const { store, reportedStore } = steppedStoresForTest();
    store.markDesiredStepIssued({
      deviceId: raw.id,
      desiredStepId: 'high',
      issuedAtMs: 100,
    });
    // Latch the lowest-step initialization at the ladder's lowest ACTIVE rung,
    // so the decorator's ordinary re-initialization check leaves it alone. An
    // assumed-applied command is the one that sets the latch.
    store.markDesiredStepIssued({
      deviceId: raw.id,
      desiredStepId: 'high',
      confirmationPolicy: 'assume_applied',
    });
    expect(store.reportActualStep({
      deviceId: raw.id, stepId: 'high', planningPowerW: 2000, observedAtMs: 90,
    })).toBe('changed');
    const decorated = decorateSnapshotWithDeviceControl({ ...raw, steppedLoadProfile: profile,
      controlModel: 'stepped_load', reportedStepId: 'high', reportedStepObservedAtMs: 90 }, store, true, false);

    expect(decorated.deviceType).toBe('temperature');
    expect(decorated.targets).toEqual(raw.targets);
    expect(decorated.temperatureControlDisabled).toBe(true);
    expect(decorated.controlModel).toBe('stepped_load');
    expect(decorated.steppedLoadProfile).toEqual(profile);
    expect(decorated.reportedStepId).toBe('high');
    // Live command state survives the decoration. It has to:
    // `decorateTargetSnapshotList` is a pure read run once per power
    // sample, so tearing the command axis down here would wipe it every few
    // seconds — no command would ever confirm, retry back-off would die, and
    // the lowest-step initialization latch would never latch.
    expect(store.peekInitializationLatch(raw.id, 'high')).toBe('high');
    expect(store.hasPriorStepCommand(raw.id)).toBe(true);
    expect(reportedStore.get(raw.id)?.stepId).toBe('high');
  });

  it('falls the temperature model back to binary when there is no ladder to keep', () => {
    const decorated = decorateSnapshotWithDeviceControl(thermostat(), steppedStoresForTest().store, true, false);

    expect(decorated.controlModel).toBe('binary_power');
    expect(decorated.temperatureControlDisabled).toBe(true);
    expect(decorated.deviceType).toBe('temperature');
  });

  // The fence governs the `target_temperature` capability, nothing else. It used
  // to refuse every non-binary command, `kind: 'step'` included, so a planner
  // that had decided to trim a stepped device watched the actuator swallow the
  // command as `{ requested: false }` — the plan believed it had trimmed the
  // device and nothing surfaced the divergence.
  it('fences the setpoint live while letting binary and step commands through', async () => {
    const apply = vi.fn(async (command: DeviceCommand): Promise<ActuatorOutcome> => {
      if (command.kind === 'binary') return { requested: true, kind: 'binary', acknowledged: true };
      if (command.kind === 'step') {
        return { requested: true, kind: 'step', acknowledged: true, transport: 'native_capability' };
      }
      if (command.kind === 'target') return { requested: true, kind: 'target', requestedTargetValue: command.value };
      throw new Error(`No ${command.kind} command in this spec`);
    });
    let disabled = true;
    const actuator = createTemperatureControlFencedActuator(
      {
        apply,
        canTurnOnDevice: () => true,
        resolveTemperatureTarget: (_deviceId, desired) => desired,
      },
      { temperatureControlPolicyState: 'resolved', isTemperatureControlDisabled: () => disabled },
      { descriptor: () => undefined },
      { allowsTarget: () => true, hasTemperatureHold: () => false },
    );

    await expect(actuator.apply({
      kind: 'target', deviceId: 'thermostat-1', target: 'temperature', purpose: 'plan', value: 18,
    })).resolves.toEqual({ requested: false, reason: 'command_unavailable' });
    await expect(actuator.apply({
      kind: 'step',
      deviceId: 'thermostat-1',
      profile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'high', planningPowerW: 2_000 }] },
      desiredStepId: 'high',
      planningPowerW: 2_000,
      planningCurrentA: 9,
    })).resolves.toEqual({
      requested: true,
      kind: 'step',
      acknowledged: true, transport: 'native_capability',
    });
    await expect(actuator.apply({
      kind: 'binary', deviceId: 'thermostat-1', desired: false,
    })).resolves.toEqual({
      requested: true,
      kind: 'binary', acknowledged: true,
    });
    await expect(actuator.apply({
      kind: 'binary', deviceId: 'thermostat-1', desired: true,
    })).resolves.toEqual({
      requested: true,
      kind: 'binary', acknowledged: true,
    });
    // Everything but the setpoint reached the base actuator.
    expect(apply).toHaveBeenCalledTimes(3);

    disabled = false;
    await actuator.apply({
      kind: 'target', deviceId: 'thermostat-1', target: 'temperature', purpose: 'plan', value: 20,
    });
    expect(apply).toHaveBeenCalledTimes(4);
  });
});
