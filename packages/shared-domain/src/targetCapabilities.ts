import type { TargetCapabilitySnapshot } from '../../contracts/src/types';
import { isFiniteNumber } from './numberGuards';

const getDecimalPlaces = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  const match = value.toString().match(/(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/);
  if (!match) return 0;
  const decimals = match[1] ? match[1].length : 0;
  const exponent = match[2] ? Number.parseInt(match[2], 10) : 0;
  return Math.max(0, decimals - exponent);
};

export const getPrimaryTargetCapability = (
  targets?: TargetCapabilitySnapshot[] | null,
): TargetCapabilitySnapshot | null => (
  Array.isArray(targets) ? targets[0] ?? null : null
);

/** The target the transport commands for a device's temperature. */
export const getTemperatureTargetCapability = (
  targets: readonly TargetCapabilitySnapshot[],
): TargetCapabilitySnapshot | undefined => targets.find((target) => target.id.startsWith('target_temperature'));

const clampTargetCapabilityValue = (
  target: Partial<Pick<TargetCapabilitySnapshot, 'min' | 'max'>> | null | undefined,
  value: number,
): number => {
  let normalized = value;
  if (isFiniteNumber(target?.min)) {
    normalized = Math.max(target.min, normalized);
  }
  if (isFiniteNumber(target?.max)) {
    normalized = Math.min(target.max, normalized);
  }
  return normalized;
};

type TargetRounding = 'nearest' | 'up' | 'down';

const roundTargetCapabilityValue = (
  target: Partial<Pick<TargetCapabilitySnapshot, 'min' | 'max' | 'step'>> | null | undefined,
  value: number,
  rounding: TargetRounding,
): number => {
  const step = target?.step;
  if (!isFiniteNumber(step) || step <= 0) return value;
  const base = isFiniteNumber(target?.min) ? target.min : 0;
  const decimals = Math.max(
    getDecimalPlaces(step),
    isFiniteNumber(target?.min) ? getDecimalPlaces(target.min) : 0,
    isFiniteNumber(target?.max) ? getDecimalPlaces(target.max) : 0,
  );
  const nearest = Math.round((value - base) / step);
  const atStep = (index: number): number => Number((base + index * step).toFixed(decimals));
  const result = atStep(nearest);
  // A representable step adjacent to the bound still has to be on the chosen side.
  if (rounding === 'down' && result > value) return atStep(nearest - 1);
  if (rounding === 'up' && result < value) return atStep(nearest + 1);
  return result;
};

export const normalizeTargetCapabilityValue = (
  params: { target?: Partial<Pick<TargetCapabilitySnapshot, 'min' | 'max' | 'step'>> | null; value: number },
  rounding: TargetRounding = 'nearest',
): number => {
  const { target, value } = params;
  const clamped = clampTargetCapabilityValue(target, value);
  const rounded = roundTargetCapabilityValue(target, clamped, rounding);
  return clampTargetCapabilityValue(target, rounded);
};
