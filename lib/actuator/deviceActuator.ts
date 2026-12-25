import { SteppedLoadTransportError } from '../ports/steppedLoadWrite';
import { isHomeyRequestTimeout } from '../utils/errorUtils';
import { isDeviceRefusal } from '../utils/homeyHttpStatusError';
import { isHomeyRequestInFlight } from '../utils/homeyRequestInFlightError';
import { assertDeviceWriteCurrent, DeviceWriteSuperseded } from '../utils/deviceWriteFence';
import type { ApplianceCommandSink } from '../ports/appliance';
import type { InverterCommand } from '../ports/inverterControl';
import type { ActuatorOutcome, ActuatorTransport, DeviceCommand } from './deviceCommand';

/**
 * The single write seam. Every device write the runtime issues flows through an
 * `Actuator`: it translates a channel-blind {@link DeviceCommand} onto transport's
 * capability/channel writes, and is the only place that maps intent → SDK call.
 *
 * It owns *mechanism* only. Transport privately resolves channel routing.
 * Cooldowns live in `lib/plan`; executor owns pending intent and observer
 * confirms every binary command before actuation is accounted.
 *
 * See `notes/state-management/actuator-write-seam.md`.
 */
export type Actuator = {
  hasChargerCurrentHandoff?: ActuatorTransport['hasChargerCurrentHandoff'];
  getNativeRelayBinding?: ActuatorTransport['getNativeRelayBinding'];
  canTurnOnDevice: (deviceId: string) => boolean;
  apply: (command: DeviceCommand) => Promise<ActuatorOutcome>;
  resolveTemperatureTarget: (deviceId: string, desired: number) => number;
};

const requestBinaryActuation = (transport: ActuatorTransport, command: Extract<DeviceCommand, { kind: 'binary' }>) => {
  const { deviceId, desired, binarySwitchGeneration, lastResortMaximumW } = command;
  if (lastResortMaximumW !== undefined) {
    return transport.requestBinaryControl(deviceId, desired, binarySwitchGeneration, lastResortMaximumW);
  }
  return binarySwitchGeneration === undefined ? transport.requestBinaryControl(deviceId, desired)
    : transport.requestBinaryControl(deviceId, desired, binarySwitchGeneration);
};

const applyBinary = async (
  transport: ActuatorTransport,
  command: Extract<DeviceCommand, { kind: 'binary' }>,
): Promise<ActuatorOutcome> => {
  try {
    const relay = await requestBinaryActuation(transport, command);
    if (relay === false) return { requested: false, reason: 'command_unavailable' };
    if (relay) return { requested: true, kind: 'binary', ...relay };
    return { requested: true, kind: 'binary', acknowledged: true };
  } catch (err) {
    if (!isHomeyRequestTimeout(err)) throw err;
    return { requested: true, kind: 'binary', acknowledged: false, err };
  }
};

const applyTarget = async (
  transport: ActuatorTransport,
  command: Extract<DeviceCommand, { kind: 'target' }>,
): Promise<ActuatorOutcome> => {
  const requestedTargetValue = await transport.requestTemperatureTarget(command.deviceId, command.value);
  return { requested: true, kind: 'target', requestedTargetValue };
};

const applyStep = async (
  transport: ActuatorTransport,
  command: Extract<DeviceCommand, { kind: 'step' }>,
): Promise<ActuatorOutcome> => {
  try {
    const result = await transport.requestSteppedLoadStep(command);
    return result.requested ? { kind: 'step', ...result } : result;
  } catch (error) {
    const err = error instanceof SteppedLoadTransportError ? error.cause : error;
    if (isHomeyRequestInFlight(err)) return { requested: false, reason: 'previous_command_in_flight' };
    if (isDeviceRefusal(err) && (!(error instanceof SteppedLoadTransportError) || error.transport !== 'flow')) {
      return { requested: false, reason: 'step_rejected', err: error };
    }
    if (!isHomeyRequestTimeout(err)) throw error;
    return {
      requested: true, kind: 'step', acknowledged: false,
      transport: error instanceof SteppedLoadTransportError ? error.transport : 'native_capability',
      reasonCode: 'command_request_timed_out', err,
    };
  }
};

const applyStoragePower = async (
  transport: ActuatorTransport,
  command: Extract<DeviceCommand, { kind: 'storage_power' }>,
): Promise<ActuatorOutcome> => {
  const write = await transport.requestStoragePower(command);
  if (write.kind === 'claim_rejected') {
    return { requested: false, reason: write.kind, errorMessage: write.errorMessage };
  }
  return { requested: true, kind: 'storage_power', requestedSetpointW: write.setpointW,
    ...(write.leaseEndsAtMs === undefined ? {} : { leaseEndsAtMs: write.leaseEndsAtMs }) };
};

const applyStorageRelease = async (
  transport: ActuatorTransport,
  command: Extract<DeviceCommand, { kind: 'storage_release' }>,
): Promise<ActuatorOutcome> => {
  await transport.releaseStorageControl(command);
  return { requested: true, kind: 'storage_release' };
};

const isInverterCommand = (command: DeviceCommand): command is InverterCommand => (
  command.kind === 'production_limit' || command.kind === 'production_release'
  || command.kind === 'zero_export_start' || command.kind === 'zero_export_stop'
);

const applyCommand = (
  transport: ActuatorTransport,
  command: Exclude<DeviceCommand, InverterCommand | { kind: 'charger_current_handoff' }>,
): Promise<ActuatorOutcome> => {
  switch (command.kind) {
    case 'charging_phase':
    case 'charging_phase_prepare':
    case 'charging_phase_release':
      return transport.requestChargingPhaseControl(command).then((requested) => (
        requested ? { requested: true, kind: command.kind } : { requested: false, reason: 'command_unavailable' }
      ));
    case 'car_wake':
      return transport.requestCarWake(command.deviceId).then((requested) => (
        requested ? { requested: true, kind: command.kind } : { requested: false, reason: 'command_unavailable' }
      ));
    case 'binary':
      return applyBinary(transport, command);
    case 'target':
      return applyTarget(transport, command);
    case 'step':
      return applyStep(transport, command);
    case 'target_power_claim':
      return transport.requestTargetPowerControlClaim(command).then((result): ActuatorOutcome => {
        if (result.kind === 'claimed') return { requested: true, kind: command.kind };
        return result.kind === 'refused'
          ? { requested: false, reason: 'target_power_claim_refused', errorMessage: result.errorMessage }
          : { requested: false, reason: 'command_unavailable' };
      });
    case 'storage_power':
      return applyStoragePower(transport, command);
    case 'storage_own_mode':
      return transport.requestStorageOwnMode(command).then(() => ({ requested: true, kind: command.kind }));
    case 'storage_release':
      return applyStorageRelease(transport, command);
    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
};

/**
 * Build an {@link Actuator} bound to an injected transport write surface. Wiring
 * (`setup/**`) supplies the transport; the actuator layer never imports
 * `lib/device/**` itself.
 */
export const createDeviceActuator = (transport: ActuatorTransport): Actuator => ({
  getNativeRelayBinding: transport.getNativeRelayBinding,
  hasChargerCurrentHandoff: transport.hasChargerCurrentHandoff,
  canTurnOnDevice: (deviceId) => transport.canTurnOnDevice(deviceId),
  apply: async (command) => {
    try {
      assertDeviceWriteCurrent();
      if (command.kind === 'charger_current_handoff') {
        return await transport.requestChargerCurrentHandoff?.(command)
          ? { requested: true, kind: command.kind } : { requested: false, reason: 'command_unavailable' };
      }
      if (isInverterCommand(command)) {
        await transport.requestProductionControl(command);
        return { requested: true, kind: command.kind };
      }
      return await applyCommand(transport, command);
    } catch (error) {
      const cause = error instanceof SteppedLoadTransportError ? error.cause : error;
      if (cause instanceof DeviceWriteSuperseded) return { requested: false, reason: 'command_unavailable' };
      throw error;
    }
  },
  resolveTemperatureTarget: (deviceId, desired) => transport.resolveTemperatureTarget(deviceId, desired),
});

/**
 * The appliance programs' write seam: each command through its own app's
 * run, behind the same device-write fence, with a typed outcome. A fenced
 * command never left PELS.
 */
export const createApplianceCommandSink = (
  run: ApplianceCommandSink['applyApplianceProgram'],
): ApplianceCommandSink => ({
  applyApplianceProgram: async (command) => {
    try {
      assertDeviceWriteCurrent();
    } catch (error) {
      if (error instanceof DeviceWriteSuperseded) return 'unsent';
      throw error;
    }
    return run(command);
  },
});
