import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { TARGET_TEMPERATURE_CAPABILITY_ID } from './temperatureObservation';
import {
    EV_SOC_NATIVE_CAPABILITY_IDS,
    isStateOfChargeCapabilityId,
} from './stateOfCharge';
import {
    buildCapabilityObservationKey,
    type CapabilityObservationSource,
    type DeviceTransportObservationState,
} from './observationState';
import { buildCurrentDebugSnapshot, getOrCreateDebugObservedSources } from './observationDebugSources';

type RecordSnapshotObservationOptions = {
    state: DeviceTransportObservationState;
    deviceId: string;
    snapshot: TransportDeviceSnapshot;
    source: CapabilityObservationSource;
    observedAt: number;
    capabilityIdSet: ReadonlySet<string>;
};

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function recordLocalWriteObservation(params: {
    state: DeviceTransportObservationState;
    latestSnapshot: TransportDeviceSnapshot[];
    deviceId: string;
    capabilityId: string;
    value: unknown;
}): void {
    const {
        state,
        latestSnapshot,
        deviceId,
        capabilityId,
        value,
    } = params;
    const observedAt = Date.now();
    const sources = getOrCreateDebugObservedSources(state, deviceId);
    sources.localWrites[capabilityId] = {
        observedAt,
        path: 'local_write',
        snapshot: buildCurrentDebugSnapshot(latestSnapshot, deviceId),
        capabilityId,
        value,
    };
    // A setpoint write is evidence of intent. Only an echo or device report
    // can change the target baseline used for adoption.
    if (capabilityId === TARGET_TEMPERATURE_CAPABILITY_ID) return;
    recordCapabilityObservation({
        state,
        latestSnapshot,
        deviceId,
        capabilityId,
        value,
        source: 'local_write',
        observedAt,
        countsTowardDeviceFreshness: false,
    });
}
/* eslint-enable functional/immutable-data */

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function recordSnapshotCapabilityObservations(params: {
    state: DeviceTransportObservationState;
    latestSnapshot: TransportDeviceSnapshot[];
    deviceId: string;
    source: CapabilityObservationSource;
    capabilityIds: readonly string[];
}): void {
    const {
        state,
        latestSnapshot,
        deviceId,
        source,
        capabilityIds,
    } = params;
    const snapshot = latestSnapshot.find((entry) => entry.id === deviceId);
    if (!snapshot) return;
    const observedAt = Date.now();
    const capabilityIdSet: ReadonlySet<string> = new Set(capabilityIds);
    const recordedFreshData = [
        capabilityIdSet.has('measure_power') && snapshot.measuredPowerReading !== undefined,
        recordSnapshotControlObservation({ state, deviceId, snapshot, source, observedAt, capabilityIdSet }),
        recordSnapshotTargetObservations({ state, deviceId, snapshot, source, observedAt, capabilityIdSet }),
        recordSnapshotScalarObservation(state, snapshot, {
            deviceId,
            capabilityId: 'measure_temperature',
            value: snapshot.temperature?.currentTemperature,
            source,
            observedAt,
            capabilityIdSet,
            countsTowardDeviceFreshness: true,
        }),
        recordSnapshotScalarObservation(state, snapshot, {
            deviceId,
            capabilityId: 'evcharger_charging_state',
            value: snapshot.evChargingState,
            source,
            observedAt,
            capabilityIdSet,
            countsTowardDeviceFreshness: true,
        }),
    ].some(Boolean);
    const stateOfChargeCapabilityId = snapshot.stateOfCharge?.capabilityId;
    const observedStateOfChargeCapabilityId = stateOfChargeCapabilityId
        && isStateOfChargeCapabilityId(stateOfChargeCapabilityId)
        ? stateOfChargeCapabilityId
        : 'measure_battery';
    recordSnapshotScalarObservation(state, snapshot, {
        deviceId,
        capabilityId: observedStateOfChargeCapabilityId,
        value: snapshot.stateOfCharge?.report.percent,
        source,
        observedAt,
        capabilityIdSet,
        countsTowardDeviceFreshness: false,
    });
    if (recordedFreshData) {
        snapshot.lastFreshDataMs = Math.max(snapshot.lastFreshDataMs ?? 0, observedAt);
        snapshot.lastUpdated = snapshot.lastFreshDataMs;
    }
}
/* eslint-enable functional/immutable-data */

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function recordCapabilityObservation(params: {
    state: DeviceTransportObservationState;
    latestSnapshot: TransportDeviceSnapshot[];
    deviceId: string;
    capabilityId: string;
    value: unknown;
    source: CapabilityObservationSource;
    observedAt?: number;
    snapshot?: TransportDeviceSnapshot;
    countsTowardDeviceFreshness: boolean;
}): void {
    const {
        state,
        latestSnapshot,
        deviceId,
        capabilityId,
        value,
        source,
        observedAt = Date.now(),
        snapshot,
        countsTowardDeviceFreshness,
    } = params;
    // Power retains its typed source interval on the snapshot, never a scalar receipt-time echo.
    if (capabilityId !== 'measure_power') {
        state.capabilityObservations.set(buildCapabilityObservationKey(deviceId, capabilityId), {
            value,
            observedAt,
            source,
            countsTowardDeviceFreshness,
        });
    }
    const resolvedSnapshot = snapshot ?? latestSnapshot.find((entry) => entry.id === deviceId);
    if (!resolvedSnapshot) return;
    // PELS's own write is not news about the device: it moves no freshness stamp.
    if (source === 'local_write') return;
    if (!countsTowardDeviceFreshness) return;
    resolvedSnapshot.lastFreshDataMs = Math.max(resolvedSnapshot.lastFreshDataMs ?? 0, observedAt);
    resolvedSnapshot.lastUpdated = resolvedSnapshot.lastFreshDataMs;
}
/* eslint-enable functional/immutable-data */

function recordSnapshotControlObservation(options: RecordSnapshotObservationOptions): boolean {
    const {
        state,
        deviceId,
        snapshot,
        source,
        observedAt,
        capabilityIdSet,
    } = options;
    if (
        !snapshot.binaryCapabilityId
        || !capabilityIdSet.has(snapshot.binaryCapabilityId)
    ) {
        return false;
    }
    const controlValue = snapshot.binaryCapabilityId === 'evcharger_charging'
        ? snapshot.evCharging
        : snapshot.binaryControl?.on;
    if (typeof controlValue !== 'boolean') {
        return false;
    }
    recordCapabilityObservation({
        state,
        latestSnapshot: [],
        deviceId,
        capabilityId: snapshot.binaryCapabilityId,
        value: controlValue,
        source,
        observedAt,
        snapshot,
        countsTowardDeviceFreshness: true,
    });
    return true;
}

function recordSnapshotTargetObservations(options: RecordSnapshotObservationOptions): boolean {
    const {
        state,
        deviceId,
        snapshot,
        source,
        observedAt,
        capabilityIdSet,
    } = options;
    let recorded = false;
    for (const target of snapshot.targets) {
        if (!capabilityIdSet.has(target.id)) continue;
        recordCapabilityObservation({
            state,
            latestSnapshot: [],
            deviceId,
            capabilityId: target.id,
            value: target.value,
            source,
            observedAt,
            snapshot,
            countsTowardDeviceFreshness: true,
        });
        recorded = true;
    }
    return recorded;
}

function recordSnapshotScalarObservation(
    state: DeviceTransportObservationState,
    snapshot: TransportDeviceSnapshot,
    params: {
        deviceId: string;
        capabilityId: 'measure_temperature' | 'evcharger_charging_state'
            | (typeof EV_SOC_NATIVE_CAPABILITY_IDS)[number];
        value: number | string | undefined;
        source: CapabilityObservationSource;
        observedAt: number;
        capabilityIdSet: ReadonlySet<string>;
        countsTowardDeviceFreshness: boolean;
    },
): boolean {
    const {
        deviceId,
        capabilityId,
        value,
        source,
        observedAt,
        capabilityIdSet,
        countsTowardDeviceFreshness,
    } = params;
    if (typeof value !== 'number' && typeof value !== 'string') return false;
    if (!capabilityIdSet.has(capabilityId)) return false;
    recordCapabilityObservation({
        state,
        latestSnapshot: [],
        deviceId,
        capabilityId,
        value,
        source,
        observedAt,
        snapshot,
        countsTowardDeviceFreshness,
    });
    return true;
}

