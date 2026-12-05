import type { HomeyDeviceLike } from '../../utils/types';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { SnapshotRefreshService } from './snapshotRefresh';
import { observeBatteryStateFromList, updateSnapshotSubscriptions } from './refreshProducers';
import {
    mergeFresherCapabilityObservations, retainUnreadHomeyEnergyPower, recordSnapshotRefreshObservations,
} from './managerObservation';
import { fireSnapshotMutatedForRefresh } from './deviceUpdateHandling';
import { getLogger } from '../../logging/logger';
import { normalizeError } from '../../utils/errorUtils';

/** The by-id read failed before anything could project the accepted routes. */
export class RouteViewReadFailedError extends Error {
    constructor(cause?: unknown, readonly needsInventoryRefresh = false) {
        super('Device read failed after a Flow-conflict change', { cause });
    }
}

/** A fresh scoped read, serialized with the inventory by SnapshotRefreshService. */
export async function refreshRouteViews(
    refresh: SnapshotRefreshService, viewIds: ReadonlySet<string>, isStopped: () => boolean,
): Promise<void> {
    if (isStopped() || !refresh.refreshState.isWarm() || viewIds.size === 0) return;
    const store = refresh.reader.snapshotStore;
    // Flow facts can name deleted devices. Only re-read a view we know about.
    const known = [...viewIds].filter((id) => store.getLastAcceptedRawDevice(id) || store.getSnapshotByDeviceId(id));
    if (known.length === 0) return;
    const sockets = (refresh.reader.externalPower?.sourcesForTargets(known) ?? [])
        .filter((id) => store.getLastAcceptedRawDevice(id) !== undefined);
    const sourceIds = [...new Set([...known.map((id) => store.sourceDeviceId(id)), ...sockets])];
    const start = Date.now();
    const fetch = await refresh.deviceSdk.fetchDevicesByIds(sourceIds, false)
        .catch((error: unknown) => { throw new RouteViewReadFailedError(error); });
    if (isStopped()) return;
    // A cached socket would be passed through power learning as a fresh read.
    // Wait for all the power sources to answer before projecting any of them.
    if (fetch.failedIds.length > 0) {
        // An assigned socket may have been deleted after the last inventory.
        // Recover its membership before retrying; the stale setting alone must
        // not permanently veto the Flow decisions of every other device.
        throw new RouteViewReadFailedError(undefined, fetch.failedIds.some((id) => sockets.includes(id)));
    }
    const previous = store.getSnapshot();
    const accepted = refresh.reader.resolveAcceptedReads(fetch.devices, start);
    for (const device of accepted) store.updateAcceptedRawDevice(device);
    const effective = observeBatteryStateFromList(
        refresh.observationProducers.battery, refresh.observationProducers.solar, accepted, fetch.fetchSource,
    );
    const parsed = refresh.reader.parseFetchedDeviceList(effective, start, {});
    retainUnreadHomeyEnergyPower(previous, parsed, false);
    mergeFresherCapabilityObservations({
        state: refresh.observationBridge.state.getObservationState(),
        previousSnapshot: previous, nextSnapshot: parsed, devices: effective,
    });
    const fresh = parsed.map((device) => refresh.reader.chargingCurrentControl.projectControl(device));
    commitRouteViews(refresh, sourceIds, accepted, fresh, previous);
}

function commitRouteViews(
    refresh: SnapshotRefreshService,
    sourceIds: readonly string[],
    accepted: readonly HomeyDeviceLike[],
    fresh: TransportDeviceSnapshot[],
    previous: readonly TransportDeviceSnapshot[],
): void {
    const store = refresh.reader.snapshotStore;
    const previousById = store.getSnapshotIndex();
    const readIds = new Set(sourceIds);
    const freshById = new Map(fresh.map((device) => [device.id, device]));
    const readView = (device: { id: string }) => readIds.has(store.sourceDeviceId(device.id));
    const removed = previous.filter((device) => readView(device) && !freshById.has(device.id));
    const next = [
        ...previous.flatMap((device) => freshById.get(device.id) ?? (readView(device) ? [] : [device])),
        ...fresh.filter(({ id }) => !previousById.has(id)),
    ];
    const affected = [...fresh, ...removed];
    for (const device of affected) refresh.refreshState.getTargetedMisses().delete(device.id);
    // This read covers only a subset. Keep every unread tracked raw entry,
    // including chargers that hold session state but currently have no snapshot.
    const tracked = [...store.getTrackedRawDevicesById().values()].filter((device) => !readView(device));
    refresh.snapshotCommit.commit(next);
    refresh.reader.syncTrackedDevices([...accepted, ...tracked]);
    updateSnapshotSubscriptions(refresh, next);
    refresh.observationBridge.dispatchViewsRead(fresh, removed, previousById, accepted);
    recordSnapshotRefreshObservations({
        state: refresh.observationBridge.state.getObservationState(), snapshot: next,
        fetchSource: 'targeted_by_id', readSnapshot: fresh,
    });
    try {
        fireSnapshotMutatedForRefresh(refresh, fresh, previous);
    } catch (error) {
        getLogger('device/transport').warn({ event: 'route_refresh_notify_failed', err: normalizeError(error) });
    }
    const destinationZones = new Set<string>();
    let membershipChanged = removed.length > 0;
    for (const device of fresh) {
        const old = previousById.get(device.id);
        if (old && old.zoneId === device.zoneId) continue;
        membershipChanged = true;
        if (device.zoneId != null) destinationZones.add(device.zoneId);
    }
    if (membershipChanged) {
        try { refresh.notifications.notifyDeviceZoneChanged(null); }
        catch (error) {
            getLogger('device/transport').warn({
                event: 'device_zone_changed_notify_failed', err: normalizeError(error),
            });
        }
    }
    for (const zoneId of destinationZones) refresh.refreshZoneTreeIfUnknown(zoneId);
}
