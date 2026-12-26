import { describe, expect, it, vi } from 'vitest';
import type { Actuator } from '../../lib/actuator/deviceActuator';
import type { ActuatorOutcome, DeviceCommand } from '../../lib/actuator/deviceCommand';
import {
  createTemperatureControlFencedActuator,
  type TemperatureControlDevices,
  type TemperatureControlPolicy,
  type TemperatureModeAuthority,
} from '../../lib/actuator/temperatureControlFence';

const refused = { requested: false, reason: 'command_unavailable' };
const setpoint = (value: number): DeviceCommand => ({
  kind: 'target', deviceId: 'thermostat', target: 'temperature', purpose: 'plan', value,
});

const buildBase = () => {
  const apply = vi.fn(async (command: DeviceCommand): Promise<ActuatorOutcome> => (
    command.kind === 'target'
      ? { requested: true, kind: 'target', requestedTargetValue: command.value }
      : { requested: true, kind: 'binary', acknowledged: true }
  ));
  const base: Actuator = { apply, canTurnOnDevice: () => true, resolveTemperatureTarget: (_id, desired) => desired };
  return { apply, base };
};

const resolvedPolicy = (disabled = false): TemperatureControlPolicy => ({
  temperatureControlPolicyState: 'resolved',
  isTemperatureControlDisabled: () => disabled,
});
const noDevices: TemperatureControlDevices = { descriptor: () => undefined };
const modes = (overrides: Partial<TemperatureModeAuthority> = {}): TemperatureModeAuthority => ({
  allowsTarget: () => true,
  hasTemperatureHold: () => false,
  ...overrides,
});

describe('createTemperatureControlFencedActuator', () => {
  it('passes a setpoint the policy and the observed mode both allow', async () => {
    const { apply, base } = buildBase();
    const actuator = createTemperatureControlFencedActuator(base, resolvedPolicy(), noDevices, modes());
    await expect(actuator.apply(setpoint(20))).resolves.toEqual(
      { requested: true, kind: 'target', requestedTargetValue: 20 },
    );
    expect(apply).toHaveBeenCalledOnce();
  });

  it('refuses a setpoint for a device with temperature control disabled, asked against its descriptor', async () => {
    const { apply, base } = buildBase();
    const isTemperatureControlDisabled = vi.fn(() => true);
    const devices: TemperatureControlDevices = { descriptor: () => ({ deviceType: 'temperature' }) };
    const actuator = createTemperatureControlFencedActuator(
      base, { temperatureControlPolicyState: 'resolved', isTemperatureControlDisabled }, devices, modes(),
    );
    await expect(actuator.apply(setpoint(20))).resolves.toEqual(refused);
    expect(isTemperatureControlDisabled).toHaveBeenCalledWith('thermostat', { deviceType: 'temperature' });
    expect(apply).not.toHaveBeenCalled();
  });

  it('fences a snapshotless terminal temperature target while the policy is unavailable', async () => {
    const { apply, base } = buildBase();
    const actuator = createTemperatureControlFencedActuator(
      base,
      { temperatureControlPolicyState: 'unavailable', isTemperatureControlDisabled: () => false },
      noDevices,
      modes(),
    );
    await expect(actuator.apply({
      kind: 'target', deviceId: 'missing-thermostat', target: 'temperature', purpose: 'plan', value: 5,
    })).resolves.toEqual(refused);
    expect(apply).not.toHaveBeenCalled();
  });

  it('reads the policy state after asking the policy, which may re-read an unread one', async () => {
    const { apply, base } = buildBase();
    const policy = {
      temperatureControlPolicyState: 'unavailable' as TemperatureControlPolicy['temperatureControlPolicyState'],
      isTemperatureControlDisabled(): boolean {
        this.temperatureControlPolicyState = 'resolved';
        return false;
      },
    };
    const actuator = createTemperatureControlFencedActuator(base, policy, noDevices, modes());
    await expect(actuator.apply(setpoint(20))).resolves.toEqual(
      { requested: true, kind: 'target', requestedTargetValue: 20 },
    );
    expect(apply).toHaveBeenCalledOnce();
  });

  it('refuses a target the observed mode does not allow, for that purpose', async () => {
    const { apply, base } = buildBase();
    const allowsTarget = vi.fn(() => false);
    const actuator = createTemperatureControlFencedActuator(base, resolvedPolicy(), noDevices, modes({ allowsTarget }));
    await expect(actuator.apply({
      kind: 'target', deviceId: 'thermostat', target: 'temperature', purpose: 'limit', value: 16,
    })).resolves.toEqual(refused);
    expect(allowsTarget).toHaveBeenCalledWith('thermostat', 16, 'limit');
    expect(apply).not.toHaveBeenCalled();
  });

  it('leaves binary commands to their own authority, but stands a thermal goal down on a temperature hold', async () => {
    const { apply, base } = buildBase();
    let held = false;
    const actuator = createTemperatureControlFencedActuator(
      base, resolvedPolicy(true), noDevices, modes({ hasTemperatureHold: () => held }),
    );
    const goalBinary: DeviceCommand = {
      kind: 'binary', deviceId: 'thermostat', desired: true, requiresTemperatureGoalControl: true,
    };
    await expect(actuator.apply(goalBinary)).resolves.toEqual({ requested: true, kind: 'binary', acknowledged: true });
    held = true;
    await expect(actuator.apply(goalBinary)).resolves.toEqual(refused);
    await expect(actuator.apply({ kind: 'binary', deviceId: 'thermostat', desired: false })).resolves.toEqual(
      { requested: true, kind: 'binary', acknowledged: true },
    );
    expect(apply).toHaveBeenCalledTimes(2);
  });
});
