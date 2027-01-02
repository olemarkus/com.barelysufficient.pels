import type { RealtimeIngest } from './realtimeIngest';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { mergeDeviceUpdateObservations, retainUnreadHomeyEnergyPower } from './observationMerge';
import { EV_SOC_CAPABILITY_ID } from './stateOfCharge';
import { stateOfChargeLevelsDiffer } from './stateOfChargeLevel';

/**
 * A Flow's battery report changes the effective view of one charger without a
 * fresh Homey reading. Parse its last accepted read again, which takes in the
 * report, but do not send that cached read through the whole-device observation
 * producers. A repeated percentage is applied too: its new date can put the
 * level in the current charging session.
 */
export function applyFlowBatteryReport(ingest: RealtimeIngest, chargerId: string, reportedAt: number): void {
    const { reader, observationBridge, binaryEvidence } = ingest;
    const store = reader.snapshotStore;
    const raw = store.getLastAcceptedRawDevice(chargerId);
    const previous = store.getSnapshotByDeviceId(chargerId);
    if (!raw || !previous) return;
    const next = reader.parseDevice(raw, Date.now(), {});
    // A battery level never decides admission; the next device read settles that.
    if (!next) return;
    mergeDeviceUpdateObservations(observationBridge.state.getObservationState(), previous, next, raw);
    retainUnreadHomeyEnergyPower([previous], [next], false);
    store.replaceSnapshotEntry(chargerId, next);
    binaryEvidence.reconcileSnapshotEntry(next);
    ingest.publishDeviceConfiguration(chargerId);
    if (!changesStateOfCharge(previous, next)) return;
    observationBridge.dispatchStateForDevice(chargerId, EV_SOC_CAPABILITY_ID);
    ingest.observationProducers.evCarLink.tick(reportedAt);
}

/** False for a charger whose level comes from its car or from a capability of its own. */
function changesStateOfCharge(previous: TransportDeviceSnapshot, next: TransportDeviceSnapshot): boolean {
    return previous.stateOfCharge?.report.observedAtMs !== next.stateOfCharge?.report.observedAtMs
        || stateOfChargeLevelsDiffer(previous.stateOfCharge?.level, next.stateOfCharge?.level);
}
