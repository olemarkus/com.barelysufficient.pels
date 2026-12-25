import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { TARGET_TEMPERATURE_CAPABILITY_ID } from './temperatureObservation';
import {
    isStateOfChargeCapabilityId,
} from './stateOfCharge';
import {
    buildCapabilityObservationKey,
    type CapabilityObservation,
    type CapabilityObservationSource,
    type DeviceTransportObservationState,
} from './observationState';
import { buildCurrentDebugSnapshot, getOrCreateDebugObservedSources } from './observationDebugSources';

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function recordLocalWriteObservation(
    state: DeviceTransportObservationState,
    latestSnapshot: TransportDeviceSnapshot[],
    deviceId: string,
    capabilityId: string,
    value: unknown,
): void {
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
    recordCapabilityObservation(state, deviceId, capabilityId, {
        value, observedAt, source: 'local_write', countsTowardDeviceFreshness: false,
    });
}
/* eslint-enable functional/immutable-data */

export function recordSnapshotCapabilityObservations(
    state: DeviceTransportObservationState,
    latestSnapshot: TransportDeviceSnapshot[],
    deviceId: string,
    source: CapabilityObservationSource,
    capabilityIds: readonly string[],
): void {
    const snapshot = latestSnapshot.find((entry) => entry.id === deviceId);
    if (!snapshot) return;
    const observedAt = Date.now();
    const capabilityIdSet: ReadonlySet<string> = new Set(capabilityIds);
    const record = (capabilityId: string, value: unknown, countsTowardDeviceFreshness: boolean): void => {
        if (value === undefined || !capabilityIdSet.has(capabilityId)) return;
        recordCapabilityObservation(
            state, deviceId, capabilityId, { value, observedAt, source, countsTowardDeviceFreshness }, snapshot,
        );
    };
    if (capabilityIdSet.has('measure_power') && snapshot.measuredPowerReading !== undefined) {
        markFreshData(snapshot, observedAt);
    }
    if (snapshot.binaryCapabilityId) {
        record(
            snapshot.binaryCapabilityId,
            snapshot.binaryCapabilityId === 'evcharger_charging' ? snapshot.evCharging : snapshot.binaryControl?.on,
            true,
        );
    }
    for (const target of snapshot.targets) record(target.id, target.value, true);
    record('measure_temperature', snapshot.temperature?.currentTemperature, true);
    record('evcharger_charging_state', snapshot.evChargingState, true);
    const stateOfChargeCapabilityId = snapshot.stateOfCharge?.capabilityId;
    record(
        stateOfChargeCapabilityId && isStateOfChargeCapabilityId(stateOfChargeCapabilityId)
            ? stateOfChargeCapabilityId
            : 'measure_battery',
        snapshot.stateOfCharge?.report.percent,
        false,
    );
}

/** Retain one accepted observation; `snapshot` is the device entry whose freshness it moves, when there is one. */
export function recordCapabilityObservation(
    state: DeviceTransportObservationState,
    deviceId: string,
    capabilityId: string,
    observation: CapabilityObservation,
    snapshot?: TransportDeviceSnapshot,
): void {
    // Power retains its typed source interval on the snapshot, never a scalar receipt-time echo.
    if (capabilityId !== 'measure_power') {
        state.capabilityObservations.set(buildCapabilityObservationKey(deviceId, capabilityId), observation);
    }
    // PELS's own write is not news about the device: it moves no freshness stamp.
    if (!snapshot || observation.source === 'local_write' || !observation.countsTowardDeviceFreshness) return;
    markFreshData(snapshot, observation.observedAt);
}

/* eslint-disable functional/immutable-data, no-param-reassign --
   In-place update avoids another state or accumulator copy. */
function markFreshData(snapshot: TransportDeviceSnapshot, observedAt: number): void {
    snapshot.lastFreshDataMs = Math.max(snapshot.lastFreshDataMs ?? 0, observedAt);
    snapshot.lastUpdated = snapshot.lastFreshDataMs;
}
/* eslint-enable functional/immutable-data, no-param-reassign */
