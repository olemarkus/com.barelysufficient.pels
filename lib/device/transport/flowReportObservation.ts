import type { RealtimeIngestService } from './transportServices';
import type { FlowReportedCapabilityEntry, FlowReportedCapabilityId } from './flowReportedCapabilities';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { mergeDeviceUpdateObservations, retainUnreadHomeyEnergyPower } from './observationMerge';
import { formatBinaryState } from './managerRealtimeSupport';
import { stateOfChargeLevelsDiffer } from './stateOfChargeLevel';

/**
 * A Flow report changes the effective view of one device without acquiring a
 * fresh Homey reading. Reuse admission and capability overlay from parse, but
 * do not send the cached raw read through whole-device observation producers.
 */
export function reprojectFlowReport(
    ingest: RealtimeIngestService,
    deviceId: string,
    capabilityId: FlowReportedCapabilityId,
    report: FlowReportedCapabilityEntry,
): void {
    const { reader, observationBridge, binaryEvidence, notifications } = ingest;
    const store = reader.snapshotStore;
    const raw = store.getLastAcceptedRawDevice(deviceId);
    if (!raw) return;
    const previous = store.getSnapshotByDeviceId(deviceId);
    // Parse owns the runtime admission policy, including installs with no
    // managed filter yet. A Flow-backed device may enter on its first report.
    const next = reader.parseDevice(raw, Date.now(), {});
    if (!next) {
        if (previous) {
            store.removeSnapshotEntry(deviceId);
            binaryEvidence.clearBinarySettleEvidence(deviceId);
            ingest.publishDeviceConfiguration(deviceId);
            observationBridge.dispatchStateRemoved(deviceId);
        }
        notifications.inventoryRefreshed();
        return;
    }
    if (previous) {
        // Flow reports are only admitted for binary loads and EV chargers,
        // so this path cannot reinstate a withheld thermostat facet.
        mergeDeviceUpdateObservations(observationBridge.state.getObservationState(), previous, next, raw);
        retainUnreadHomeyEnergyPower([previous], [next], false);
    }
    stampFlowBinaryEvidence(next, capabilityId, report);
    store.replaceSnapshotEntry(deviceId, next);
    binaryEvidence.reconcileSnapshotEntry(next);
    ingest.publishDeviceConfiguration(deviceId);
    if (!previous || reportContributed(capabilityId, previous, next)) {
        observationBridge.dispatchStateForDevice(deviceId, capabilityId);
        emitBinaryChange(ingest, capabilityId, previous, next);
        if (next.isEvCharger) ingest.observationProducers.evCarLink.tick(report.reportedAt);
    }
    if (!previous) {
        if (next.measuredPowerKw !== undefined || next.reportedStepId !== undefined) {
            notifications.snapshotChanged(next, Date.now());
        }
        notifications.notifyDeviceZoneChanged(next.zoneId ?? null);
        notifications.inventoryRefreshed();
    }
}

function emitBinaryChange(
    ingest: RealtimeIngestService,
    capabilityId: FlowReportedCapabilityId,
    previous: TransportDeviceSnapshot | undefined,
    next: TransportDeviceSnapshot,
): void {
    if (!previous || !next.flowBackedCapabilityIds?.includes(capabilityId)
        || capabilityId !== next.binaryCapabilityId
        || previous.binaryControl?.on === next.binaryControl?.on) return;
    ingest.observationBridge.emitControlStateChanged({
        deviceId: next.id, name: next.name, pelsEcho: false,
        changes: [{
            capabilityId,
            previousValue: formatBinaryState(previous.binaryControl?.on),
            nextValue: formatBinaryState(next.binaryControl?.on),
        }],
    });
}

function reportContributed(
    capabilityId: FlowReportedCapabilityId,
    previous: TransportDeviceSnapshot,
    next: TransportDeviceSnapshot,
): boolean {
    if (capabilityId === 'measure_battery' && next.stateOfCharge?.source.kind !== 'charger') {
        return stateOfChargeLevelsDiffer(previous.stateOfCharge?.level, next.stateOfCharge?.level);
    }
    return next.flowBackedCapabilityIds?.includes(capabilityId) === true
        || previous.evChargingState !== next.evChargingState
        || previous.evChargingStateObservedAtMs !== next.evChargingStateObservedAtMs;
}

/* eslint-disable functional/immutable-data -- The just-parsed entry belongs to transport until commit. */
function stampFlowBinaryEvidence(
    next: TransportDeviceSnapshot,
    capabilityId: FlowReportedCapabilityId,
    report: FlowReportedCapabilityEntry,
): void {
    const observation = next.binaryControlObservation;
    if (next.flowBackedCapabilityIds?.includes(capabilityId) !== true
        || observation?.observedAtMs !== report.reportedAt
        || !observation.observedCapabilityIds.includes(capabilityId)) return;
    Object.assign(next, { binaryControlObservation: { ...observation, source: 'realtime_capability' } });
}
/* eslint-enable functional/immutable-data */
