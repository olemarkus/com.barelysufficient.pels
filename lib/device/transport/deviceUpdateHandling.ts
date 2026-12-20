/**
 * Whole-device realtime update handling for `DeviceTransport`, extracted as
 * homey-free free functions over a shared `RealtimeIngestService`. Reconciles a
 * pushed `device.update` against the held snapshot (binary-settle evidence,
 * native stepped-load adapters, calibration-input detection) and defers the
 * observed-state emission until the snapshot commit is in place.
 *
 * NOT in the Homey-SDK-leaf allowlist — must stay homey-free.
 */
import { stateOfChargeLevelsDiffer } from './stateOfChargeLevel';
import { forgetWithheldDeviceUpdateValues } from './observationMerge';
import { resolveDeviceViews } from './deviceReadContract';
import type { DeviceControlAdapterSnapshot, TargetDeviceSnapshot } from '../../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { HomeyDeviceLike } from '../../utils/types';
import { getDeviceId } from './managerHelpers';
import { getDebugEmitter, getLogger } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';
import {
  recordDeviceUpdateObservation,
  recordSnapshotCapabilityObservations,
} from './managerObservation';
import {
  UNTRACKED_DEVICE_UPDATE,
  buildDeviceUpdateProcessedDebugEvent,
  deviceUpdateObservesState,
  didMeasurePowerBecomeSignificantlyPositive,
  extractRawBinaryValue,
  toRealtimeDeviceUpdateResult,
  type RealtimeDeviceUpdateResult,
} from './managerRealtimeHandlers';
import { reconcileRealtimeDeviceUpdate, type RealtimeReconcileResult } from '../managerRuntime';
import { TARGET_TEMPERATURE_CAPABILITY_ID } from './temperatureObservation';
import { buildNativeEvObservationDevice } from '../nativeEvWiring';
import { MIN_SIGNIFICANT_POWER_W } from './transportTypes';
import type { RealtimeIngestService } from './transportServices';
import type { SnapshotRefreshService } from './snapshotRefresh';
import type { TransportSnapshotStore } from './transportSnapshotStore';
import type { ObservedControlStateChangedEvent, ObservedStateChangedEvent } from '../../ports/observedStateEvents';

const moduleLogger = getLogger('device/transport');
const emitDeviceDebug = getDebugEmitter('devices', 'devices');

export function didSnapshotChangeCalibrationInputs(params: {
    previousSnapshot: TransportDeviceSnapshot | undefined;
    currentSnapshot: TransportDeviceSnapshot;
    observedCapabilityIds: readonly string[];
}): boolean {
    const { previousSnapshot, currentSnapshot, observedCapabilityIds } = params;
    if (observedCapabilityIds.includes('measure_power')) return true;
    if (!previousSnapshot) {
        return typeof currentSnapshot.measuredPowerKw === 'number'
            || typeof currentSnapshot.reportedStepId === 'string';
    }
    if (!Object.is(previousSnapshot.measuredPowerKw, currentSnapshot.measuredPowerKw)) return true;
    if (previousSnapshot.reportedStepId !== currentSnapshot.reportedStepId) return true;
    return false;
}

export function fireSnapshotMutatedForRefresh(
    refresh: SnapshotRefreshService,
    snapshot: readonly TransportDeviceSnapshot[],
    previousSnapshot: readonly TransportDeviceSnapshot[],
): void {
    const previousByDeviceId = new Map(previousSnapshot.map((entry) => [entry.id, entry]));
    const nowMs = Date.now();
    for (const entry of snapshot) {
        if (didSnapshotChangeCalibrationInputs({
            previousSnapshot: previousByDeviceId.get(entry.id),
            currentSnapshot: entry,
            observedCapabilityIds: [],
        })) {
            refresh.notifications.snapshotChanged(entry, nowMs);
        }
    }
}

function syncRealtimeDeviceUpdateSnapshot(
    snapshotStore: TransportSnapshotStore,
    deviceId: string,
    currentSnapshot: TargetDeviceSnapshot | null | undefined,
): TargetDeviceSnapshot | null {
    if (currentSnapshot === undefined) return null;
    if (currentSnapshot) {
        snapshotStore.replaceSnapshotEntry(deviceId, currentSnapshot);
        return currentSnapshot;
    }
    snapshotStore.removeSnapshotEntry(deviceId);
    return null;
}

// Realtime zone move: the replacement entry carries a different `zoneId` than
// the one it replaced (or the device first appeared with a zone via the
// realtime path). Called AFTER the snapshot commit so the membership recompute
// this triggers reads the NEW zone; contained, so a subscriber throw never
// surfaces on the realtime event path (parity with the zone-tree-commit
// notify in `snapshotRefresh.ts`).
function notifyDeviceZoneChangeContained(
    ingest: RealtimeIngestService,
    previousSnapshot: { zoneId?: string | null } | undefined,
    currentSnapshot: { zoneId?: string | null } | null,
): void {
    if (!currentSnapshot) return;
    if ((previousSnapshot?.zoneId ?? null) === (currentSnapshot.zoneId ?? null)) return;
    try {
        ingest.notifications.notifyDeviceZoneChanged(currentSnapshot.zoneId ?? null);
    } catch (error) {
        emitDeviceDebug({
            event: 'device_zone_changed_notify_failed',
            error: normalizeError(error).message,
        });
    }
}

export function handleRealtimeDeviceUpdateEvent(ingest: RealtimeIngestService, device: HomeyDeviceLike): void {
    // Withhold invalid fields before producers see each view. Valid siblings
    // continue through the device update path.
    const views = resolveDeviceViews(
        ingest.reader.snapshotStore,
        ingest.reader.observeKeptValues(ingest.reader.applyDeviceDriverOverride(device)),
        'device_update',
        moduleLogger,
        ingest.reader.snapshotStore.getLastAcceptedRawDevice,
    );
    for (const view of views) handleRealtimeViewUpdate(ingest, view);
    requestRemovalOfDroppedViews(ingest, device, views);
}

/**
 * A device update that no longer produces a view the transport holds for that
 * Homey device (a P1 whose batteries were removed): the full inventory read
 * removes it, exactly as it would on its next round, rather than leaving it
 * listed until then.
 */
function requestRemovalOfDroppedViews(
    ingest: RealtimeIngestService, device: HomeyDeviceLike, views: readonly HomeyDeviceLike[],
): void {
    const homeyDeviceId = getDeviceId(device);
    const produced = new Set(views.map(getDeviceId));
    const { snapshotStore } = ingest.reader;
    const dropped = snapshotStore.getSnapshot().map((entry) => entry.id).filter((id) => (
        !produced.has(id) && id !== homeyDeviceId && snapshotStore.sourceDeviceId(id) === homeyDeviceId
    ));
    if (dropped.length === 0) return;
    emitDeviceDebug({ event: 'device_views_dropped', deviceId: homeyDeviceId, droppedDeviceIds: dropped });
    ingest.notifications.notifyInventoryChanged();
}

function acceptRealtimeView(ingest: RealtimeIngestService, device: HomeyDeviceLike) {
    const previousAdapter = ingest.reader.snapshotStore.getSnapshotByDeviceId(device.id)?.controlAdapter;
    ingest.reader.snapshotStore.updateAcceptedRawDevice(device);
    forgetWithheldDeviceUpdateValues(ingest.observationBridge.state.getObservationState(), device);
    ingest.observeChargingDevice(device);
    return previousAdapter;
}

/** One view's whole-device update; temperature recovery also re-admits an accepted read through it. */
export function handleRealtimeViewUpdate(ingest: RealtimeIngestService, effectiveDevice: HomeyDeviceLike): void {
    const deviceId = getDeviceId(effectiveDevice);
    const previousAdapter = acceptRealtimeView(ingest, effectiveDevice);
    if (deviceId && !ingest.reader.shouldTrackRealtimeDeviceRead(deviceId, effectiveDevice)) {
        ingest.binaryEvidence.clearBinarySettleEvidence(deviceId);
        ingest.reader.snapshotStore.untrackRawDevice(deviceId);
    }
    // Keep the battery membership set non-empty for a present battery even before
    // the first full refresh — the realtime path parses the battery (stamped
    // non-controllable structurally, its Managed toggle read by id), so the
    // deviceId-only resolve* consumers must agree. Additive: a full refresh
    // re-derives the set; this never narrows it.
    ingest.observationProducers.battery.noteBatteryDevice(effectiveDevice);
    // Same machinery for a present solar device: keep the solar membership set
    // non-empty before the first full refresh so the deviceId-only resolve* consumers
    // agree with the structural managed, non-controllable stamp. Additive; full
    // refresh re-derives the set.
    ingest.observationProducers.solar.noteSolarDevice(effectiveDevice);
    const previousSnapshot = ingest.reader.snapshotStore.getSnapshotIndex().get(deviceId);
    if (deviceId && ingest.reader.shouldTrackRealtimeDeviceRead(deviceId, effectiveDevice)) {
        ingest.reader.snapshotStore.trackRawDevice(deviceId, effectiveDevice);
        ingest.reader.syncNativeSteppedLoadCommandAdapters();
    }
    const observedDevice = buildNativeEvObservationDevice(effectiveDevice, previousSnapshot);
    // The reconcile builds this update's observed-state events; they are
    // dispatched only AFTER the snapshot commit below. `dispatchObservedStateChanged`
    // enriches the event by projecting `latestSnapshotById`, so dispatching
    // earlier would project the PRE-update snapshot and lag the projection one
    // device-update behind.
    const retainedTarget = ingest.observationBridge.retainedTemperatureTarget(deviceId);
    const result = reconcileRealtimeView(ingest, observedDevice);
    const currentSnapshot = deviceId
        ? syncRealtimeDeviceUpdateSnapshot(ingest.reader.snapshotStore, deviceId, result.currentSnapshot)
        : null;
    if (deviceId) {
        ingest.publishDeviceConfiguration(deviceId);
        ingest.binaryEvidence.applyFromDeviceUpdate({
            deviceId,
            device: observedDevice,
            snapshot: currentSnapshot,
            previousSnapshot,
        });
    }
    if (deviceId && result.observedControlStateChanged) {
        recordDeviceUpdateObservation({
            state: ingest.observationBridge.state.getObservationState(),
            latestSnapshot: ingest.reader.snapshotStore.getSnapshot(),
            deviceId,
            result,
        });
    }
    if (currentSnapshot && didSnapshotChangeCalibrationInputs({
        previousSnapshot,
        currentSnapshot,
        observedCapabilityIds: result.observedCapabilityIds,
    })) {
        ingest.notifications.snapshotChanged(currentSnapshot, Date.now());
    }
    notifyDeviceZoneChangeContained(ingest, previousSnapshot, currentSnapshot);
    // Snapshot (and binary-settle evidence) is now committed to
    // `latestSnapshotById`, so each enriched observed value projects the
    // post-update state rather than the previous one.
    flushDeferredObservedState(ingest, deviceId, result.observedState, previousSnapshot, currentSnapshot);
    if (currentSnapshot) ingest.observationBridge.dispatchReadTemperatureReport(
        previousSnapshot, currentSnapshot, observedDevice, retainedTarget, 'device_update',
    );
    flushDeferredControlChanges(ingest, result.controlStateChanged, previousAdapter, currentSnapshot);
    // Car-link devices reach us only here and on the device fetch: the live
    // feed pushes `device.update` for EVERY device, while parse drops unsupported
    // classes. Passed every update, not just cars — a charger's own update is what
    // timestamps its plug edge correctly. Inert while no car is tracked.
    //
    // Deliberately AFTER the snapshot commit, for the same reason as the
    // observed-state dispatch above: the probe resolves charger state by reading
    // the committed snapshot, so running it earlier would diff against the
    // PRE-update state and lag every charger edge by one device update.
    ingest.observationProducers.evCarLink.noteDeviceUpdate(effectiveDevice, Date.now());
}

/**
 * Reconcile one view's whole-device update against the held snapshot: parse
 * it, merge it into the snapshot list, record the capabilities it observed at
 * receipt time, and build the events it observed on one observation cursor.
 * The caller commits the snapshot and then dispatches those events.
 */
function reconcileRealtimeView(
    ingest: RealtimeIngestService,
    device: HomeyDeviceLike,
): RealtimeDeviceUpdateResult {
    const deviceId = device.id;
    if (!ingest.reader.shouldTrackRealtimeDevice(deviceId)) return UNTRACKED_DEVICE_UPDATE;
    const latestSnapshot = ingest.reader.snapshotStore.getSnapshot();
    const priorSnapshot = latestSnapshot.find((s) => s.id === deviceId);
    const binaryCapabilityId = priorSnapshot?.binaryObservationCapabilityId ?? priorSnapshot?.binaryCapabilityId;
    const rawBinaryValue = extractRawBinaryValue(device, binaryCapabilityId);
    const parsed = deviceId ? ingest.reader.parseDevice(device, Date.now(), {}) : null;
    const result = reconcileRealtimeDeviceUpdate(latestSnapshot, device, parsed, ingest.observationBridge.state);
    recordReceiptTimedCapabilities(ingest, deviceId, result);
    const measurePowerBecameSignificantlyPositive = didMeasurePowerBecomeSignificantlyPositive(
        priorSnapshot?.measuredPowerKw,
        result.currentSnapshot?.measuredPowerKw,
        MIN_SIGNIFICANT_POWER_W,
    );
    emitDeviceDebug(buildDeviceUpdateProcessedDebugEvent(
        device, priorSnapshot, result, binaryCapabilityId, rawBinaryValue, measurePowerBecameSignificantlyPositive,
    ));
    const cursor = deviceUpdateObservesState(priorSnapshot, result)
        ? ingest.observationBridge.nextCursor(deviceId)
        : null;
    return toRealtimeDeviceUpdateResult(device, result, cursor, measurePowerBecameSignificantlyPositive);
}

/**
 * Setpoints are recorded from the dated read at commit, and a capability the
 * reconcile already settled at Homey's own timestamps keeps them: a merged
 * local write can differ from the old snapshot without being a device report.
 */
function recordReceiptTimedCapabilities(
    ingest: RealtimeIngestService,
    deviceId: string,
    result: RealtimeReconcileResult,
): void {
    const capabilityIds = result.observedCapabilityIds.filter(
        (capabilityId) => capabilityId !== TARGET_TEMPERATURE_CAPABILITY_ID
            && !result.sourceDatedCapabilityIds.includes(capabilityId),
    );
    if (capabilityIds.length === 0) return;
    recordSnapshotCapabilityObservations({
        state: ingest.observationBridge.state.getObservationState(),
        latestSnapshot: ingest.reader.snapshotStore.getSnapshot(),
        deviceId,
        source: 'device_update',
        capabilityIds,
    });
}

function flushDeferredControlChanges(
    ingest: RealtimeIngestService,
    event: ObservedControlStateChangedEvent | null,
    previous: DeviceControlAdapterSnapshot | undefined,
    current: TransportDeviceSnapshot | null,
): void {
    if (event) ingest.observationBridge.emitControlStateChanged(event);
    if (current && previous?.activityOffEvidence !== current.controlAdapter?.activityOffEvidence) {
        ingest.observationBridge.emitControlStateChanged({ deviceId: current.id, pelsEcho: false });
    }
}

/** The facets a whole-device update can change with no capability event of their own. */
type ObservedFlushFacets = Pick<TransportDeviceSnapshot,
    'available' | 'binaryCapabilityId' | 'reportedStepId' | 'reportedStepObservedAtMs' | 'acknowledgedStep'
    | 'externalPowerSocket' | 'measuredPowerKw' | 'measuredPowerObservedAtMs' | 'binarySwitchGeneration'
    | 'stateOfCharge' | 'batteryLevel'>;

// Dispatch the reconcile's deferred observed-state event — and when it built
// none, still dispatch for an availability flip or a reported-step change. Availability is not a
// capability, so it has no per-capability event of its own: it changes only
// here, when the re-parsed device replaces the entry, and the reconcile emits an
// observation event only for a control-state change or a temperature /
// state-of-charge facet. A device.update that ONLY flips `available` would
// otherwise leave the projection reporting the old value until the next full
// refresh — and the executor reads `available` from the projection (stage 5 of
// the snapshot decomposition), so it would keep writing to a device Homey had
// marked unreachable, or skip one that had come back, for up to that long.
// A reported step read from a device setting (Futurehome's current limit) has
// the same problem: a settings change arrives only as a whole-device update, and
// so does an acknowledged step read from one.
// Binary admission can change without a new boolean observation. Publish that
// facet change too, so Observer cannot retain a rejected binary axis.
// Called AFTER the commit, like every dispatch on this path.
function flushDeferredObservedState(
    ingest: RealtimeIngestService,
    deviceId: string,
    event: ObservedStateChangedEvent | null,
    previousSnapshot: ObservedFlushFacets | undefined,
    currentSnapshot: ObservedFlushFacets | null,
): void {
    if (event) ingest.observationBridge.dispatchStateChanged(event);
    if (!currentSnapshot) {
        // An untracked update is a no-op. Only committed absence withdraws
        // Observer's record; the transport may still hold the previous row.
        if (previousSnapshot && !ingest.reader.snapshotStore.getSnapshotByDeviceId(deviceId)) {
            ingest.observationBridge.dispatchStateRemoved(deviceId);
        }
        return;
    }
    if (event) return;
    if (observedFlushFacetsUnchanged(previousSnapshot, currentSnapshot)
        && !stateOfChargeLevelsDiffer(previousSnapshot?.stateOfCharge?.level, currentSnapshot.stateOfCharge?.level)) {
        return;
    }
    ingest.observationBridge.dispatchStateForDevice(deviceId);
}

function observedFlushFacetsUnchanged(
    previous: ObservedFlushFacets | undefined,
    current: ObservedFlushFacets,
): boolean {
    if (!previous) return false;
    return powerUnchanged(previous, current) && batteryLevelUnchanged(previous, current)
        && previous.available === current.available
        && previous.binaryCapabilityId === current.binaryCapabilityId
        && previous.binarySwitchGeneration === current.binarySwitchGeneration
        && previous.reportedStepId === current.reportedStepId
        && previous.reportedStepObservedAtMs === current.reportedStepObservedAtMs
        && previous.acknowledgedStep?.stepId === current.acknowledgedStep?.stepId
        && previous.acknowledgedStep?.observedAtMs === current.acknowledgedStep?.observedAtMs;
}

function powerUnchanged(previous: ObservedFlushFacets, current: ObservedFlushFacets): boolean {
    if ((previous.measuredPowerKw === undefined) !== (current.measuredPowerKw === undefined)) return false;
    return previous.externalPowerSocket?.id === current.externalPowerSocket?.id
        && (current.externalPowerSocket?.id === undefined
            || (previous.measuredPowerKw === current.measuredPowerKw
                && previous.measuredPowerObservedAtMs === current.measuredPowerObservedAtMs));
}

function batteryLevelUnchanged(previous: ObservedFlushFacets, current: ObservedFlushFacets): boolean {
    return previous.batteryLevel?.percent === current.batteryLevel?.percent
        && previous.batteryLevel?.observedAtMs === current.batteryLevel?.observedAtMs;
}
