import type { TargetCapabilitySnapshot, ThermalDirection } from '../../packages/contracts/src/types';
import { normalizeTargetCapabilityValue } from '../../packages/shared-domain/src/targetCapabilities';
import { demandShortfallC } from '../../packages/shared-domain/src/everydayTarget';

/** Whether moving a device's setpoint from `fromC` to `toC` makes it work harder. */
export function setpointAddsDemand(direction: ThermalDirection, fromC: number, toC: number): boolean {
  return demandShortfallC(direction, fromC, toC) > 0;
}

/** Of two setpoints, the one that asks for more work. */
export function moreDemandingSetpoint(direction: ThermalDirection, aC: number, bC: number): number {
  return setpointAddsDemand(direction, aC, bC) ? bC : aC;
}

/** `fromC` moved `deltaC` towards more work: up for a heater, down for a cooling unit. */
export function towardDemand(direction: ThermalDirection, fromC: number, deltaC: number): number {
  return direction === 'cooling' ? fromC - deltaC : fromC + deltaC;
}

/** Quantize on the capability grid in the same direction as the thermal bound. */
export function quantizeDemandTarget(
  direction: ThermalDirection, target: TargetCapabilitySnapshot | null, value: number, toward: 'demand' | 'release',
): number {
  const up = (direction !== 'cooling') === (toward === 'demand');
  const quantized = normalizeTargetCapabilityValue({ target, value }, up ? 'up' : 'down');
  // An endpoint can be off-grid. Match the value the actuator will actually request.
  return normalizeTargetCapabilityValue({ target, value: quantized });
}
