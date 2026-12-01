import type {
  TargetDeviceSnapshot,
  TemperatureObservation,
  TemperatureTargetCapabilitySnapshot,
} from '../../../packages/contracts/src/types';
import type { TemperatureReportGrid, TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { isFiniteNumber } from '../../../packages/shared-domain/src/numberGuards';

import type { ObservedCapabilityChange } from '../../ports/observedStateEvents';
import type { CapabilityValue } from '../../utils/types';
import { toCapabilityTimestampMs } from '../managerControl';
import type { CapabilityObservation } from './observationState';
import { formatTargetValue } from './managerRealtimeSupport';

export const TARGET_TEMPERATURE_CAPABILITY_ID = 'target_temperature';

/** Accepted setpoint evidence. A repeated or newly admitted target cannot be adopted. */
export type TemperatureTargetReport = {
  target: TemperatureTargetCapabilitySnapshot;
  reportedAtMs: number;
  changed: boolean;
  grid?: TemperatureReportGrid;
};

export function resolveTemperatureReportGrid(
  target: TemperatureTargetCapabilitySnapshot, decimals: unknown,
): TemperatureReportGrid | undefined {
  const { step, min } = target;
  if (step !== undefined && step > 0) return { step, origin: min ?? 0 };
  // Display precision is a fallback hint only when Homey gives no value step.
  if (typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= 6) {
    return { step: 10 ** -decimals, origin: 0 };
  }
  return undefined;
}

/** Use a source-dated device read only when its target survived the merge. */
export function readTemperatureTargetReport(
  previous: TransportDeviceSnapshot | undefined,
  current: TransportDeviceSnapshot,
  reading: CapabilityValue<number> | undefined,
  retained: CapabilityObservation | undefined,
): TemperatureTargetReport | undefined {
  const target = current.temperature?.target;
  const reportedAtMs = toCapabilityTimestampMs(reading?.lastUpdated);
  if (!target || reportedAtMs === undefined || reading?.value !== target.value
    || (retained !== undefined && retained.observedAt > reportedAtMs)) return undefined;
  const previousTarget = previous?.temperature?.target;
  return {
    target, reportedAtMs, grid: current.temperatureReportGrid,
    changed: previousTarget !== undefined && previousTarget.value !== target.value,
  };
}

export function diffTemperatureTarget(
  previousValue: number, target: TemperatureTargetCapabilitySnapshot,
): ObservedCapabilityChange {
  return {
    capabilityId: TARGET_TEMPERATURE_CAPABILITY_ID,
    previousValue: formatTargetValue(previousValue, target.unit),
    nextValue: formatTargetValue(target.value, target.unit),
  };
}

/** Admit the atomic temperature facet, or refuse it. */
export function resolveTemperatureObservation(
  currentTemperature: number | undefined,
  targets: TargetDeviceSnapshot['targets'],
): TemperatureObservation | undefined {
  const target = targets.find((entry) => entry.id === TARGET_TEMPERATURE_CAPABILITY_ID);
  if (!target || currentTemperature === undefined || !isFiniteNumber(target.value)) return undefined;
  return {
    currentTemperature,
    target: { ...target, id: TARGET_TEMPERATURE_CAPABILITY_ID, value: target.value },
  };
}

export function resolveTargetDeviceType(
  temperature?: TemperatureObservation,
): TargetDeviceSnapshot['deviceType'] {
  return temperature ? 'temperature' : 'onoff';
}

/**
 * Whether the device has a control facet besides temperature: a binary axis or
 * a stepped ladder. A device without one has nothing left to plan it by once its
 * temperature facet is rejected, so it leaves the snapshot.
 */
export function hasControlFacetBesideTemperature(snapshot: TransportDeviceSnapshot): boolean {
  return snapshot.binaryCapabilityId !== undefined || snapshot.steppedLoadProfile !== undefined;
}

/** Remove the complete temperature facet while leaving every other device facet intact. */
/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function removeTemperatureObservation(snapshot: TransportDeviceSnapshot): boolean {
  const hadTemperature = snapshot.temperature !== undefined
    || snapshot.targets.some((target) => target.id === TARGET_TEMPERATURE_CAPABILITY_ID)
    || snapshot.deviceType === 'temperature';
  if (!hadTemperature) return false;
  const mutableSnapshot = snapshot;
  delete mutableSnapshot.temperature;
  mutableSnapshot.targets = snapshot.targets.filter((target) => target.id !== TARGET_TEMPERATURE_CAPABILITY_ID);
  if (snapshot.deviceType === 'temperature') mutableSnapshot.deviceType = 'onoff';
  return true;
}
/* eslint-enable functional/immutable-data */

/** Apply a finite measurement only to an already-admitted atomic facet. */
/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function updateTemperatureMeasurement(
  snapshot: TransportDeviceSnapshot,
  value: number,
): boolean {
  if (!snapshot.temperature) return false;
  if (Object.is(snapshot.temperature.currentTemperature, value)) return false;
  const mutableSnapshot = snapshot;
  mutableSnapshot.temperature = { ...snapshot.temperature, currentTemperature: value };
  return true;
}
/* eslint-enable functional/immutable-data */

/** Apply a finite exact target only to an already-admitted atomic facet. */
/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function updateTemperatureTarget(
  snapshot: TransportDeviceSnapshot,
  value: number,
): { changed: boolean; previousValue?: number } {
  if (!snapshot.temperature) return { changed: false };
  const previousValue = snapshot.temperature.target.value;
  if (Object.is(previousValue, value)) return { changed: false, previousValue };
  const target = { ...snapshot.temperature.target, value };
  const mutableSnapshot = snapshot;
  mutableSnapshot.temperature = { ...snapshot.temperature, target };
  mutableSnapshot.targets = snapshot.targets.map((entry) => (
    entry.id === TARGET_TEMPERATURE_CAPABILITY_ID ? target : entry
  ));
  return { changed: true, previousValue };
}
/* eslint-enable functional/immutable-data */
