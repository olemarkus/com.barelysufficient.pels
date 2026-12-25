import type { FlowEffectiveRequiredCapabilityId, resolveFlowCapabilityOverlay } from './managerNativeEv';
import {
  getExactPowerCapabilityValue,
} from './transport/managerParse';

type FlowCapabilityOverlay = ReturnType<typeof resolveFlowCapabilityOverlay>;

export function shouldSkipFlowBackedCandidate(
  overlay: FlowCapabilityOverlay,
  powerCapable: boolean,
  nativeOnOffControl: boolean,
): boolean {
  const { flowAugmentedDeviceType, requiredFlowCapabilityIds } = overlay;
  if (flowAugmentedDeviceType === 'unsupported') return false;

  const isFlowBacked = overlay.flowBackedCapabilityIds.some((capabilityId) => capabilityId !== 'measure_battery');
  if (isFlowBacked) {
    return !requiredFlowCapabilityIds.every((capabilityId) => hasRequiredFlowCapability(overlay, capabilityId));
  }
  return !powerCapable && !(flowAugmentedDeviceType === 'binary' && nativeOnOffControl);
}

function hasRequiredFlowCapability(
  { capabilities, capabilityObj, reportedCapabilities }: FlowCapabilityOverlay,
  capabilityId: FlowEffectiveRequiredCapabilityId,
): boolean {
  if (capabilityId === 'measure_power') {
    return getExactPowerCapabilityValue(capabilities, capabilityObj, 'measure_power') !== undefined
      || getExactPowerCapabilityValue(capabilities, capabilityObj, 'meter_power') !== undefined;
  }

  if (capabilityId === 'alarm_generic.car_connected' || capabilityId === 'pels_evcharger_resumable') {
    return typeof reportedCapabilities[capabilityId]?.value === 'boolean';
  }

  return capabilities.includes(capabilityId) && capabilityObj[capabilityId] !== undefined;
}
