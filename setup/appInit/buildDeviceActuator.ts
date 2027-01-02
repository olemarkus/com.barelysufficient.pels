import type { AppContext, InitializedAppContext } from '../../lib/app/appContext';
import { createApplianceCommandSink, createDeviceActuator, type Actuator } from '../../lib/actuator/deviceActuator';
import type { ApplianceCommandSink } from '../../lib/ports/appliance';
import type { ActuatorTransport } from '../../lib/actuator/deviceCommand';
import { createTemperatureControlFencedActuator } from '../../lib/actuator/temperatureControlFence';

// Compose the device actuator from app wiring over the device-manager writes.
// Transport stays the sole SDK owner; this wraps it as the injected write surface
// behind the actuator seam, behind the temperature write fence its rule lives with
// (`lib/actuator/temperatureControlFence.ts`). Reachable from app wiring without a
// planner-owned write path, so both lifecycle fallback and ordinary plan execution
// route their writes through one actuator.
//
// Returns null when the device manager is absent (startup / snapshot flicker) so
// callers can guard before actuating.
export const buildDeviceActuator = (ctx: AppContext): Actuator | null => {
  const transport = ctx.deviceManager;
  if (!transport) return null;
  const actuatorTransport: ActuatorTransport = {
    requestChargingPhaseControl: (command) => transport.requestChargingPhaseControl(command),
    requestProductionControl: (command) => transport.requestProductionControl(command),
    hasChargerCurrentHandoff: (command) => transport.chargerHandoffs.hasWork(command),
    requestChargerCurrentHandoff: (command) => transport.chargerHandoffs.deliver(command),
    requestCarWake: (carId) => transport.carWake.request(carId),
    getNativeRelayBinding: (deviceId) => transport.getNativeRelayBinding(deviceId),
    canTurnOnDevice: (deviceId) => transport.canTurnOnDevice(deviceId),
    requestBinaryControl: (deviceId, desired, generation, lastResortMaximumW) => transport.requestBinaryControl(
      deviceId,
      desired,
      generation,
      lastResortMaximumW,
    ),
    requestTemperatureTarget: (deviceId, desired) => transport.requestTemperatureTarget(deviceId, desired),
    resolveTemperatureTarget: (deviceId, desired) => transport.resolveTemperatureTarget(deviceId, desired),
    requestSteppedLoadStep: transport.requestSteppedLoadStep.bind(transport),
    requestTargetPowerControlClaim: (request) => transport.requestTargetPowerControlClaim(request),
    requestStoragePower: (command) => transport.requestStoragePower(command),
    requestStorageOwnMode: (command) => transport.requestStorageOwnMode(command),
    releaseStorageControl: (command) => transport.releaseStorageControl(command),
  };
  return createTemperatureControlFencedActuator(
    createDeviceActuator(actuatorTransport),
    ctx.deviceControlSettings,
    ctx.deviceReads,
    ctx.observedTemperatureModeUpdates,
  );
};

/** The appliance programs' write seam over the device transport's app actions. */
export const buildApplianceCommandSink = (ctx: InitializedAppContext): ApplianceCommandSink => {
  const { applianceAppActions } = ctx.deviceManager;
  return createApplianceCommandSink((command) => applianceAppActions.run(command));
};
