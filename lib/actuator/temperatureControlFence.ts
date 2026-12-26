import { withDeviceWriteFence } from '../utils/deviceWriteFence';
import type { TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import type { Actuator } from './deviceActuator';
import type { DeviceCommand } from './deviceCommand';

type TemperatureTargetCommand = Extract<DeviceCommand, { kind: 'target' }>;

/** What the "Disable temperature control" policy falls back on while it is unread. */
export type TemperatureControlDevice = Pick<TargetDeviceSnapshot, 'deviceType'>;

/** The "Disable temperature control" policy, as its settings owner answers it. */
export type TemperatureControlPolicy = {
  readonly temperatureControlPolicyState: 'unavailable' | 'resolved';
  /** May re-read an unread policy, so it is asked before the policy state is. */
  isTemperatureControlDisabled(deviceId: string, device: TemperatureControlDevice | undefined): boolean;
};

/** The inventory read the policy is asked against. */
export type TemperatureControlDevices = {
  descriptor(deviceId: string): TemperatureControlDevice | undefined;
};

/** The observed temperature mode, as far as a setpoint write and a thermal goal need it. */
export type TemperatureModeAuthority = {
  allowsTarget(deviceId: string, value: number, purpose: TemperatureTargetCommand['purpose']): boolean;
  hasTemperatureHold(deviceId: string): boolean;
};

/**
 * Disabling temperature commands governs only the `target_temperature` capability.
 * Binary and stepped axes keep their independent control authority.
 */
const isTemperatureTargetCommand = (command: DeviceCommand): boolean => (
  command.kind === 'target' && command.target === 'temperature'
);

const shouldFenceTemperatureCommand = (
  policy: TemperatureControlPolicy,
  devices: TemperatureControlDevices,
  modes: TemperatureModeAuthority,
  command: DeviceCommand,
): boolean => (
  policy.isTemperatureControlDisabled(command.deviceId, devices.descriptor(command.deviceId))
  // A queued setpoint can outlive its source snapshot. While the cold-boot
  // policy remains unavailable, the command's own temperature target still
  // identifies it as temperature control even if the device has disappeared
  // from the current snapshot.
  || policy.temperatureControlPolicyState === 'unavailable'
  || (command.kind === 'target' && !modes.allowsTarget(
    command.deviceId, command.value, command.purpose,
  ))
);

/**
 * Live point-of-use authorization fence for "Disable temperature control".
 * A setpoint write is refused before transport if policy disallows it: the
 * device has temperature control disabled, the policy is still unread (cold
 * boot), or the observed mode does not allow the target.
 * A thermal goal's other axes also stand down when a temperature hold starts.
 * Independent binary and stepped capacity control still use their own authority.
 */
export const createTemperatureControlFencedActuator = (
  base: Actuator,
  policy: TemperatureControlPolicy,
  devices: TemperatureControlDevices,
  modes: TemperatureModeAuthority,
): Actuator => ({
  hasChargerCurrentHandoff: base.hasChargerCurrentHandoff?.bind(base),
  getNativeRelayBinding: base.getNativeRelayBinding,
  canTurnOnDevice: base.canTurnOnDevice.bind(base),
  resolveTemperatureTarget: base.resolveTemperatureTarget.bind(base),
  apply: (command) => {
    const holdForGoal = () => command.requiresTemperatureGoalControl === true
      && modes.hasTemperatureHold(command.deviceId);
    if ((isTemperatureTargetCommand(command) && shouldFenceTemperatureCommand(policy, devices, modes, command))
      || holdForGoal()) {
      return Promise.resolve({ requested: false, reason: 'command_unavailable' });
    }
    return command.requiresTemperatureGoalControl
      ? withDeviceWriteFence(holdForGoal, () => base.apply(command)) : base.apply(command);
  },
});
