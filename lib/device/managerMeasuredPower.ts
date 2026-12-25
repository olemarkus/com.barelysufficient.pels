import type { LiveDevicePowerWatts } from './managerEnergy';
import type { resolveFlowCapabilityOverlay } from './managerNativeEv';
import { updateLastKnownPower } from './managerRuntime';
import { readDeviceMeasuredPowerObservation, type MeterEnergyReading } from './measuredPowerReader';
import type { DeviceMeasuredPowerResolution } from './measuredPowerResolver';
import type { ParsedDeviceIdentity } from './transport/managerParseIdentity';
import type { DeviceTransportParseDeps } from './transport/managerParseTypes';

export function resolveMeasuredPowerKw(
  identity: ParsedDeviceIdentity,
  overlay: ReturnType<typeof resolveFlowCapabilityOverlay>,
  { measuredPowerResolver, powerState }: DeviceTransportParseDeps,
  sourceDeviceId: string,
  livePowerWByDeviceId: LiveDevicePowerWatts,
  deviceEnergyW: number | null,
  now: number,
): DeviceMeasuredPowerResolution & { meterEnergy?: MeterEnergyReading } {
  const { deviceId, deviceLabel } = identity;
  const observation = readDeviceMeasuredPowerObservation(
    deviceId, overlay.capabilities, overlay.capabilityObj, now, livePowerWByDeviceId, deviceEnergyW,
  );
  const measuredPower = measuredPowerResolver.resolve(deviceId, deviceLabel, observation);
  // Report the binding even before it has a reading so learning cannot mix
  // samples across successive sources. Standby readings also reach the learner.
  updateLastKnownPower({
    state: powerState,
    deviceId,
    sourceDeviceId,
    measuredKw: measuredPower.measuredPowerKw,
    observedAtMs: measuredPower.observedAtMs,
    deviceLabel,
    // WHEN PELS READ IT, not the capability's `lastUpdated`: Homey reports on
    // change, so a steady device would otherwise have its peak expire.
    nowMs: now,
    onPeakChanged: powerState.onLearnedPeakChanged,
  });
  return { ...measuredPower, meterEnergy: observation.meterEnergy };
}
