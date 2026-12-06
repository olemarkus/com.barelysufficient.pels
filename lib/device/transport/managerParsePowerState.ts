import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { estimatePower } from '../devicePowerEstimate';
import { resolveMeasuredPowerKw } from '../managerMeasuredPower';
import { getCurrentTemperature } from './managerParse';
import {
  hasHomeyEnergySettingsWithoutDraw, readHomeyEnergyDeviceWatts, type LiveDevicePowerWatts,
} from '../managerEnergy';
import type { resolveFlowCapabilityOverlay } from '../managerNativeEv';
import type { DeviceTransportParseDeps } from './managerParseDevice';
import type { ParsedDeviceIdentity } from './managerParseIdentity';

export function resolveDevicePowerState(
  identity: ParsedDeviceIdentity,
  deps: DeviceTransportParseDeps,
  overlay: ReturnType<typeof resolveFlowCapabilityOverlay>,
  livePowerWByDeviceId: LiveDevicePowerWatts,
  now: number,
): {
  currentTemperature: number | undefined;
  measuredPower: ReturnType<typeof resolveMeasuredPowerKw>;
} {
  const { effectiveDevice: device, deviceId, deviceLabel } = identity;
  const { measuredPowerResolver, powerState } = deps;
  const { capabilities, capabilityObj } = overlay;
  const currentTemperature = getCurrentTemperature(capabilityObj);
  const externalPower = deps.externalPower?.kind === 'external' ? deps.externalPower : undefined;
  const sourceDeviceId = externalPower?.socket.id ?? deviceId;
  // A socket's reading replaces Homey Energy's figure, and a figure from settings
  // that describe no draw is no reading at all.
  const homeyEnergyReads = !externalPower && !hasHomeyEnergySettingsWithoutDraw(device);
  const measuredPower = resolveMeasuredPowerKw({
    deviceId, sourceDeviceId, deviceLabel, capabilities, capabilityObj,
    livePowerWByDeviceId: homeyEnergyReads ? livePowerWByDeviceId : {},
    deviceEnergyW: externalPower ? null : readHomeyEnergyDeviceWatts(device),
    now, measuredPowerResolver, powerState,
  });
  return { currentTemperature, measuredPower };
}

/**
 * The device's expected power. Resolved after the parse has decided whether the
 * device has a power reading (`powerCapable`), so a typed figure counts on
 * exactly the devices whose page offers the field.
 */
export function estimateDevicePower(
  identity: ParsedDeviceIdentity,
  deps: DeviceTransportParseDeps,
  binaryCapabilityId: TransportDeviceSnapshot['binaryCapabilityId'],
  measuredPower: ReturnType<typeof resolveMeasuredPowerKw>,
  powerCapable: boolean,
  now: number,
): ReturnType<typeof estimatePower> {
  const { effectiveDevice: device, deviceId, deviceLabel } = identity;
  const externalPower = deps.externalPower?.kind === 'external' ? deps.externalPower : undefined;
  return estimatePower({
    device,
    deviceId,
    sourceDeviceId: externalPower?.socket.id ?? deviceId,
    deviceLabel,
    binaryCapabilityId,
    measuredPowerKw: measuredPower.measuredPowerKw,
    powerReading: powerCapable,
    now,
    state: deps.powerState,
  });
}
