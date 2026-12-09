import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import type { HeatingDemandObservation } from '../ports/heatingDemandObservation';
import { resolveThermalDirection } from './thermalDirection';

const MIN_HEATING_DEMAND_C = 1;
// Match the electrical noise floor used by objective profile sampling.
const MIN_CREDIBLE_POWER_KW = 0.005;
const MILLISECONDS_PER_HOUR = 3_600_000;

type HeldHeatingDraw = HeatingDemandObservation & {
  measuredPowerKw: number;
  integratedAtMs: number;
};

// Keep the off edge until the old positive power reading is superseded. A
// thermostat can report on again before its next actual draw observation.
type AwaitingDrawAfterOff = { switchedOffAtMs: number };
export type HeatingDemandEvidence = HeldHeatingDraw | AwaitingDrawAfterOff;

function awaitingDrawAfterOff(
  device: ProjectedObservedDeviceState,
  receivedAtMs: number | undefined,
  previous: HeatingDemandEvidence | undefined,
): AwaitingDrawAfterOff | undefined {
  if (receivedAtMs !== undefined && device.binaryControl?.on === false && (device.temperature || previous)) {
    return { switchedOffAtMs: receivedAtMs };
  }
  if (!previous || !('switchedOffAtMs' in previous)) return undefined;
  if (!hasObservedMeasuredPower(device)) return previous;
  const measuredAtMs = device.measuredPowerObservedAtMs;
  return device.measuredPowerKw > 0 && (measuredAtMs === undefined || measuredAtMs <= previous.switchedOffAtMs)
    ? previous : undefined;
}

function heatingDemandTarget(device: ProjectedObservedDeviceState): number | undefined {
  const temperature = device.temperature;
  if (!temperature || device.available === false || device.binaryControl?.on === false
    || device.steppedLoadProfile !== undefined || resolveThermalDirection(device) !== 'heating') return undefined;
  const targetC = temperature.target.value;
  return targetC - temperature.currentTemperature >= MIN_HEATING_DEMAND_C ? targetC : undefined;
}

function integrateHeldDraw(previous: HeldHeatingDraw, atMs: number): number {
  return previous.cumulativeEnergyKWh
    + previous.measuredPowerKw * (atMs - previous.integratedAtMs) / MILLISECONDS_PER_HOUR;
}

/** Bill the held draw until the next accepted edge within the same heating demand. */
export function observeHeatingDemand(
  device: ProjectedObservedDeviceState,
  receivedAtMs: number | undefined,
  drawCoveredSinceMs: number | undefined,
  previous: HeatingDemandEvidence | undefined,
): HeatingDemandEvidence | undefined {
  const awaitingDraw = awaitingDrawAfterOff(device, receivedAtMs, previous);
  if (awaitingDraw) return awaitingDraw;
  if (receivedAtMs === undefined || drawCoveredSinceMs === undefined
    || !hasObservedMeasuredPower(device)) return undefined;
  const targetC = heatingDemandTarget(device);
  if (targetC === undefined) return undefined;
  const continuous = previous && 'targetC' in previous && previous.targetC === targetC
    && previous.integratedAtMs <= receivedAtMs && drawCoveredSinceMs <= previous.integratedAtMs;
  return {
    targetC,
    integratedAtMs: receivedAtMs,
    measuredPowerKw: device.measuredPowerKw > MIN_CREDIBLE_POWER_KW ? device.measuredPowerKw : 0,
    cumulativeEnergyKWh: continuous ? integrateHeldDraw(previous, receivedAtMs) : 0,
    coveredSinceMs: Math.max(
      drawCoveredSinceMs, continuous ? previous.coveredSinceMs : receivedAtMs,
    ),
  };
}

/** Extend the latest accepted draw to the sampler clock without changing the accumulator. */
export function readHeatingDemandAt(
  evidence: HeatingDemandEvidence | undefined, atMs: number,
): HeatingDemandObservation | undefined {
  if (!evidence || !('targetC' in evidence) || evidence.integratedAtMs > atMs) return undefined;
  return {
    targetC: evidence.targetC,
    coveredSinceMs: evidence.coveredSinceMs,
    cumulativeEnergyKWh: integrateHeldDraw(evidence, atMs),
  };
}
