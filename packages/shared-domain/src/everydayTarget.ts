import type { EvChargeTargetConfig, TargetCapabilitySnapshot, ThermalDirection } from '../../contracts/src/types';
import { normalizeTargetCapabilityValue } from './targetCapabilities';

/** The owner's ordinary stopping point, in the same unit as the proposed task. */
export type EverydayTarget =
  | { kind: 'temperature'; targetC: number; direction: ThermalDirection }
  | { kind: 'ev_soc'; targetPercent: number }
  | { kind: 'none' };

/** A disabled target and 100% both leave the stop to the car. */
export function resolveChargerStopPercent(config: Pick<EvChargeTargetConfig, 'targetPercent'> | undefined) {
  return config && config.targetPercent < 100 ? config.targetPercent : undefined;
}

export function everydayChargeTarget(config: Pick<EvChargeTargetConfig, 'targetPercent'> | undefined): EverydayTarget {
  const targetPercent = resolveChargerStopPercent(config);
  return targetPercent === undefined ? { kind: 'none' } : { kind: 'ev_soc', targetPercent };
}

/** Only an actual mode setting establishes an everyday target. */
export function everydayTemperatureTarget(
  valueC: number | undefined, direction: ThermalDirection, target: TargetCapabilitySnapshot | null,
): EverydayTarget {
  if (valueC === undefined || !target) return { kind: 'none' };
  return { kind: 'temperature', targetC: normalizeTargetCapabilityValue({ target, value: valueC }), direction };
}

/** Positive when a setpoint change would ask the device for more work. */
export function demandShortfallC(direction: ThermalDirection, valueC: number, targetC: number): number {
  return direction === 'cooling' ? valueC - targetC : targetC - valueC;
}

/** Admission and the editor compare a goal with the same everyday setting. */
export function taskAddsDemand(everyday: EverydayTarget, requestedTarget: number): boolean {
  switch (everyday.kind) {
    case 'temperature': return demandShortfallC(everyday.direction, everyday.targetC, requestedTarget) > 0;
    case 'ev_soc': return requestedTarget > everyday.targetPercent;
    case 'none': return false;
    default: return everyday satisfies never;
  }
}
