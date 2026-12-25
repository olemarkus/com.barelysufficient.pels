/**
 * Pure translation for one whole-device realtime update: the result and
 * observed-state events `deviceUpdateHandling.ts` builds from
 * `reconcileRealtimeDeviceUpdate`'s merge, and its debug event.
 */
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { HomeyDeviceLike } from '../../utils/types';
import type { ObservationCursor } from './transportObservationState';
import type { RealtimeReconcileResult } from '../managerRuntime';
import { isStateOfChargeCapabilityId } from './stateOfCharge';
import type { ObservedCapabilityChange } from '../../ports/observedStateEvents';
import type { RealtimeDeviceUpdateResult } from './transportTypes';

export type DeviceUpdateProcessedDebugEvent = {
  event: 'device_update_processed';
  source: 'device_update';
  deviceId: string;
  deviceName: string | null;
  reasonCode: 'control_state_changed' | 'no_snapshot_change';
  observedControlStateChanged: boolean;
  changeCount: number;
  changes: ObservedCapabilityChange[];
  observedCapabilityIds: string[];
  binaryCapabilityId: string | null;
  rawBinaryObserved: boolean;
  rawBinaryValue: boolean | null;
  previousCurrentOn: boolean | null;
  nextCurrentOn: boolean | null;
  previousMeasuredPowerKw: number | null;
  nextMeasuredPowerKw: number | null;
  measurePowerBecameSignificantlyPositive: boolean;
};

/** A device update for a device the transport does not track: nothing observed, the snapshot untouched. */
export const UNTRACKED_DEVICE_UPDATE: RealtimeDeviceUpdateResult = Object.freeze({
  observedControlStateChanged: false,
  changes: [],
  observedCapabilityIds: [],
  currentSnapshot: undefined,
  observedState: null,
  controlStateChanged: null,
});

/** Whether the reconciled update observed anything Observer has to hear about. */
export function deviceUpdateObservesState(
  priorSnapshot: TransportDeviceSnapshot | undefined,
  result: RealtimeReconcileResult,
): boolean {
  const relayMeterAdvanced = result.currentSnapshot?.binaryControl?.on === false && hasNewNativeRelayMeter(
    priorSnapshot?.nativeRelayMeter, result.currentSnapshot.nativeRelayMeter,
  );
  return result.changes.length > 0
    || result.observedCapabilityIds.some(isNonControlObservedFacet)
    || relayMeterAdvanced;
}

function isNonControlObservedFacet(capabilityId: string): boolean {
  return capabilityId === 'measure_temperature' || isStateOfChargeCapabilityId(capabilityId);
}

/**
 * The update's result, with the events it observed built on `cursor` (null
 * when {@link deviceUpdateObservesState} found nothing to report).
 */
export function toRealtimeDeviceUpdateResult(
  device: HomeyDeviceLike,
  result: RealtimeReconcileResult,
  cursor: ObservationCursor | null,
  measurePowerBecameSignificantlyPositive: boolean,
): RealtimeDeviceUpdateResult {
  const observedControlStateChanged = result.changes.length > 0;
  const { changes, observedCapabilityIds, currentSnapshot } = result;
  return {
    observedControlStateChanged,
    changes,
    observedCapabilityIds,
    currentSnapshot,
    observedState: cursor ? {
      source: 'device_update',
      deviceId: device.id,
      ...cursor,
      observedCapabilityIds,
      measurePowerBecameSignificantlyPositive,
    } : null,
    controlStateChanged: cursor && observedControlStateChanged ? {
      pelsEcho: false,
      deviceId: device.id,
      ...cursor,
      name: device.name,
      changes,
    } : null,
  };
}

function hasNewNativeRelayMeter(
  before: TransportDeviceSnapshot['nativeRelayMeter'],
  after: TransportDeviceSnapshot['nativeRelayMeter'],
): boolean {
  if (!after) return false;
  const previousWatts = before?.watts;
  const { watts, energy } = after;
  // The capability callback carries receipt time. A later device update can
  // supply its source time even when that time precedes the callback.
  const wattsAdvanced = watts !== undefined
    && (watts.atMs > (previousWatts?.atMs ?? -Infinity)
      || (watts.sourceDated && previousWatts?.sourceDated === false));
  return wattsAdvanced || (energy !== undefined && energy.atMs > (before?.energy?.atMs ?? -Infinity));
}

export function didMeasurePowerBecomeSignificantlyPositive(
  previousPowerKw: number | null | undefined,
  nextPowerKw: number | null | undefined,
  minSignificantPowerW: number,
): boolean {
  const thresholdKw = minSignificantPowerW / 1000;
  const previousKw = typeof previousPowerKw === 'number' ? previousPowerKw : 0;
  const nextKw = typeof nextPowerKw === 'number' ? nextPowerKw : 0;
  return previousKw <= thresholdKw && nextKw > thresholdKw;
}

export function buildDeviceUpdateProcessedDebugEvent(
  device: HomeyDeviceLike,
  priorSnapshot: TransportDeviceSnapshot | undefined,
  result: RealtimeReconcileResult,
  binaryCapabilityId: string | undefined,
  rawBinaryValue: boolean | undefined,
  measurePowerBecameSignificantlyPositive: boolean,
): DeviceUpdateProcessedDebugEvent {
  const { changes, observedCapabilityIds, currentSnapshot } = result;
  const observedControlStateChanged = changes.length > 0;
  return {
    event: 'device_update_processed',
    source: 'device_update',
    deviceId: device.id,
    deviceName: device.name ?? null,
    reasonCode: observedControlStateChanged ? 'control_state_changed' : 'no_snapshot_change',
    observedControlStateChanged,
    changeCount: changes.length,
    changes,
    observedCapabilityIds,
    binaryCapabilityId: binaryCapabilityId ?? null,
    rawBinaryObserved: hasRawBinaryObservation(rawBinaryValue),
    rawBinaryValue: rawBinaryValue ?? null,
    previousCurrentOn: priorSnapshot ? (priorSnapshot.binaryControl?.on ?? true) : null,
    nextCurrentOn: currentSnapshot ? (currentSnapshot.binaryControl?.on ?? true) : null,
    previousMeasuredPowerKw: priorSnapshot?.measuredPowerKw ?? null,
    nextMeasuredPowerKw: currentSnapshot?.measuredPowerKw ?? null,
    measurePowerBecameSignificantlyPositive,
  };
}

function hasRawBinaryObservation(rawBinaryValue: boolean | undefined): rawBinaryValue is boolean {
  return rawBinaryValue !== undefined;
}

export function extractRawBinaryValue(device: HomeyDeviceLike, capabilityId: string | undefined): boolean | undefined {
  if (capabilityId === undefined) return undefined;
  const capValue = device.capabilitiesObj[capabilityId]?.value;
  return typeof capValue === 'boolean' ? capValue : undefined;
}
