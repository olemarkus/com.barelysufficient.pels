import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { HandleRealtimeDeviceUpdateResult } from './managerRealtimeHandlers';
import type { DeviceFetchSource } from './managerFetch';
import type {
    DeviceDebugObservedSource,
    DeviceDebugObservedSources,
    DeviceTransportObservationState,
} from './observationState';

export function getDebugObservedSources(
    state: DeviceTransportObservationState,
    deviceId: string,
): DeviceDebugObservedSources | null {
    const sources = state.debugObservedSourcesByDeviceId.get(deviceId);
    if (!sources) return null;
    return {
        ...(sources.snapshotRefresh ? { snapshotRefresh: cloneObservedSource(sources.snapshotRefresh) } : {}),
        ...(sources.deviceUpdate ? { deviceUpdate: cloneObservedSource(sources.deviceUpdate) } : {}),
        realtimeCapabilities: Object.fromEntries(
            Object.entries(sources.realtimeCapabilities).map(([capabilityId, source]) => [
                capabilityId,
                cloneObservedSource(source),
            ]),
        ),
        localWrites: Object.fromEntries(
            Object.entries(sources.localWrites).map(([capabilityId, source]) => [
                capabilityId,
                cloneObservedSource(source),
            ]),
        ),
    };
}

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function recordSnapshotRefreshObservations(params: {
    state: DeviceTransportObservationState;
    snapshot: TransportDeviceSnapshot[];
    /** When this read covered only some of the committed snapshot. */
    readSnapshot?: TransportDeviceSnapshot[];
    fetchSource: DeviceFetchSource;
}): void {
    const {
        state,
        snapshot,
        fetchSource,
        readSnapshot = snapshot,
    } = params;
    const observedAt = Date.now();
    const activeDeviceIds = new Set(snapshot.map((device) => device.id));
    for (const deviceId of state.debugObservedSourcesByDeviceId.keys()) {
        if (!activeDeviceIds.has(deviceId)) {
            state.debugObservedSourcesByDeviceId.delete(deviceId);
        }
    }
    for (const device of readSnapshot) {
        const sources = getOrCreateDebugObservedSources(state, device.id);
        sources.snapshotRefresh = {
            observedAt,
            path: 'snapshot_refresh',
            snapshot: cloneTransportDeviceSnapshotForDebug(device),
            fetchSource,
        };
    }
}
/* eslint-enable functional/immutable-data */

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function recordDeviceUpdateObservation(params: {
    state: DeviceTransportObservationState;
    latestSnapshot: TransportDeviceSnapshot[];
    deviceId: string;
    result: HandleRealtimeDeviceUpdateResult;
}): void {
    const {
        state,
        latestSnapshot,
        deviceId,
        result,
    } = params;
    const sources = getOrCreateDebugObservedSources(state, deviceId);
    sources.deviceUpdate = {
        observedAt: Date.now(),
        path: 'device_update',
        snapshot: buildCurrentDebugSnapshot(latestSnapshot, deviceId),
        observedControlStateChanged: result.observedControlStateChanged,
        ...(result.changes.length > 0 ? { changes: result.changes.map((change) => ({ ...change })) } : {}),
    };
}
/* eslint-enable functional/immutable-data */

export function cloneTransportDeviceSnapshotForDebug(
    snapshot: TransportDeviceSnapshot | null,
): TransportDeviceSnapshot | null {
    if (!snapshot) return null;
    return {
        ...snapshot,
        targets: snapshot.targets.map((target) => ({ ...target })),
        ...(snapshot.temperature ? {
            temperature: {
                ...snapshot.temperature,
                target: { ...snapshot.temperature.target },
            },
        } : {}),
        capabilities: Array.isArray(snapshot.capabilities) ? [...snapshot.capabilities] : snapshot.capabilities,
    };
}

function cloneObservedSource(source: DeviceDebugObservedSource): DeviceDebugObservedSource {
    return {
        ...source,
        snapshot: cloneTransportDeviceSnapshotForDebug(source.snapshot),
        changes: source.changes?.map((change) => ({ ...change })),
    };
}

function createEmptyObservedSources(): DeviceDebugObservedSources {
    return {
        realtimeCapabilities: {},
        localWrites: {},
    };
}

export function getOrCreateDebugObservedSources(
    state: DeviceTransportObservationState,
    deviceId: string,
): DeviceDebugObservedSources {
    let sources = state.debugObservedSourcesByDeviceId.get(deviceId);
    if (!sources) {
        sources = createEmptyObservedSources();
        state.debugObservedSourcesByDeviceId.set(deviceId, sources);
    }
    return sources;
}

export function buildCurrentDebugSnapshot(
    latestSnapshot: TransportDeviceSnapshot[],
    deviceId: string,
): TransportDeviceSnapshot | null {
    const snapshot = latestSnapshot.find((entry) => entry.id === deviceId) ?? null;
    return cloneTransportDeviceSnapshotForDebug(snapshot);
}
