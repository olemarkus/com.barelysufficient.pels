import { assertDeviceWriteCurrent } from '../../lib/utils/deviceWriteFence';
import type { BinaryControlCapabilityId } from '../../packages/contracts/src/types';
import type { AppContext, InitializedAppContext } from '../../lib/app/appContext';
import { DeyeCloudClient } from '../../lib/actuator/deyeCloudClient';
import type { DeyeDischargeLimitPort } from '../../lib/ports/deyeDischargeLimit';
import { createApplianceCommandSink, createDeviceActuator, type Actuator } from '../../lib/actuator/deviceActuator';
import type { ApplianceCommandSink } from '../../lib/ports/appliance';
import type { ActuatorTransport } from '../../lib/actuator/deviceCommand';
import { createTemperatureControlFencedActuator } from '../../lib/actuator/temperatureControlFence';
import { resolveFlowBackedBinaryTriggerCardId } from '../../flowCards/flowBackedDeviceCards';

// Single definition of the flow-backed binary trigger so production wiring and
// tests resolve the SAME trigger card — no hand-copied closure that can drift.
// Throws when the card is unavailable: a flow-backed binary must never silently
// no-op (a direct setCapability would, leaving the load on).
export const makeFlowBackedBinaryTrigger = (
  flow: AppContext['homey']['flow'],
) => async (
  deviceId: string,
  capabilityId: BinaryControlCapabilityId,
  desired: boolean,
): Promise<void> => {
  const triggerCardId = resolveFlowBackedBinaryTriggerCardId(capabilityId, desired);
  const triggerCard = flow?.getTriggerCard?.(triggerCardId);
  if (!triggerCard?.trigger) throw new Error(`Flow trigger ${triggerCardId} is unavailable`);
  assertDeviceWriteCurrent();
  await triggerCard.trigger({}, { deviceId });
};

// Compose the device actuator from app wiring: the device-manager writes plus a
// flow-backed binary control trigger (Homey Flow card) for devices whose binary
// capability is flow-backed. Transport stays the sole SDK owner; this wraps it as
// the injected write surface behind the actuator seam, behind the temperature
// write fence its rule lives with (`lib/actuator/temperatureControlFence.ts`). Reachable from app wiring
// without a planner-owned write path, so both lifecycle fallback and ordinary
// plan execution route their writes through one actuator.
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
      makeFlowBackedBinaryTrigger(ctx.homey.flow),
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

export const buildDeyeDischargeLimitActuator = (): DeyeDischargeLimitPort => new DeyeCloudClient();
