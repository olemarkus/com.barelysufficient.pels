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
import type {
  ObservedCapabilityChange,
  ObservedControlStateChangedEvent,
  ObservedStateChangedEvent,
} from '../../ports/observedStateEvents';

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

export type HandleRealtimeDeviceUpdateResult = {
  /**
   * At least one control-relevant capability moved in this event.
   *
   * Read the name as scoped to this result rather than as a universal claim
   * about the observation: the producer reports which capabilities moved, so a
   * `measure_temperature` move does not qualify.
   *
   * What it is NOT is a plan verb. The producer knows which capabilities are
   * control-relevant and whether it already dispatched; it does not know what
   * the plan wants, whether the device disagrees with it, or what should happen
   * next. Deciding that is the executor's
   * (`lib/executor/executorConvergence.ts`) and the planner's, in that order.
   *
   * Formerly `shouldReconcilePlan` — a producer naming a plan operation, which
   * is inversion #1 of the drift/reconcile layering problem. Do not reintroduce
   * an imperative name here. The flag still carries two things — the
   * observation fact and the dispatch-suppression bit — and they want
   * splitting into separate fields.
   */
  observedControlStateChanged: boolean;
  changes: ObservedCapabilityChange[];
  observedCapabilityIds: string[];
  /** Undefined for an untracked device; null when the update leaves no snapshot entry. */
  currentSnapshot: TransportDeviceSnapshot | null | undefined;
  /**
   * The events this update observed, on one cursor taken before the snapshot
   * commit; the caller dispatches them after it, so each projects the
   * committed state.
   */
  observedState: ObservedStateChangedEvent | null;
  controlStateChanged: ObservedControlStateChangedEvent | null;
};

/** A device update for a device the transport does not track: nothing observed, the snapshot untouched. */
export const UNTRACKED_DEVICE_UPDATE: HandleRealtimeDeviceUpdateResult = Object.freeze({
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
): HandleRealtimeDeviceUpdateResult {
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
