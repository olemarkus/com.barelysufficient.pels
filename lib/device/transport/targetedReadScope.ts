import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import type { SnapshotRefreshService } from './snapshotRefresh';
import type { TransportObservationState, WrittenSinceRead } from './transportObservationState';
import type { SnapshotRefreshOptions } from './transportTypes';
import type { DeviceFetchResult } from './managerFetch';
import { countFailedRefresh, countRefreshRead, type ReadReason } from './refreshWorkload';
import { normalizeError } from '../../utils/errorUtils';
import { getLogger } from '../../logging/logger';

const moduleLogger = getLogger('device/transport');

/**
 * What one refresh reads and confirms. `viewIds` are the views it reads
 * (`null` for a full read). A refresh that confirms PELS's writes reads
 * the written views, or every known one after a command no write names
 * (`WrittenSinceRead`). An early step report leaves those writes for the
 * scheduled confirmation. Tracked cars also need their charger views.
 * Other reads put back what they did not confirm.
 */
export class TargetedReadScope {
    readonly viewIds: Set<string> | null;
    private readonly knownViews: readonly TransportDeviceSnapshot[];
    private readonly written: WrittenSinceRead;

    constructor(
        private readonly observations: TransportObservationState,
        private readonly sourceDeviceId: (viewId: string) => string,
        options: SnapshotRefreshOptions,
        previousSnapshot: readonly TransportDeviceSnapshot[],
        isTargetedRefresh: boolean,
    ) {
        // Feedback can arrive while a Flow is still acting on other devices.
        // Leave the delayed confirmation armed even if this read succeeds.
        const reportOnly = isTargetedRefresh && options.reportedDeviceIds?.length && !options.writtenDevicesOnly;
        this.written = reportOnly ? { kind: 'devices', ids: [] } : observations.takeWrittenSinceRead();
        this.viewIds = isTargetedRefresh ? resolveViewIds(this.written, options, previousSnapshot) : null;
        this.knownViews = previousSnapshot;
    }

    async fetch(refresh: SnapshotRefreshService): Promise<DeviceFetchResult> {
        if (!this.viewIds) return refresh.deviceSdk.fetchDevices();
        // The car-link producer correlates every tracked car with charger state
        // from this same read. Include those views in the overlay and miss grace.
        if (this.viewIds.size < this.knownViews.length
            && refresh.observationProducers.evCarLink.getObservedCarDeviceIds().length) {
            for (const view of this.knownViews) {
                if (view.isEvCharger) this.viewIds.add(view.id);
            }
        }
        if (this.viewIds.size < this.knownViews.length) {
            // A scoped read that returned nothing is no reason to reload the entire inventory.
            const scoped = await refresh.fetchDevicesByKnownIds(this.viewIds, false);
            if (scoped.devices.length) return scoped;
            for (const view of this.knownViews) this.viewIds.add(view.id);
        }
        return refresh.fetchDevicesByKnownIds(this.viewIds);
    }

    /**
     * Put back the writes this read took but did not confirm: all of them when
     * nothing was committed (`failedSourceIds` `null`), otherwise the written
     * views whose Homey device the read failed for. A command no write names is
     * put back whole when any device failed, since it may be the one it drove.
     */
    restoreUnconfirmed(failedSourceIds: readonly string[] | null): void {
        const { written } = this;
        if (failedSourceIds !== null && failedSourceIds.length === 0) return;
        if (failedSourceIds === null || written.kind === 'every_device') {
            this.observations.restoreWrittenSinceRead(written, written.kind === 'devices' ? written.ids : []);
            return;
        }
        const failed = new Set(failedSourceIds);
        const unconfirmed = written.ids.filter((id) => failed.has(this.sourceDeviceId(id)));
        this.observations.restoreWrittenSinceRead(written, unconfirmed);
    }
}

function resolveViewIds(
    written: WrittenSinceRead,
    options: SnapshotRefreshOptions,
    previousSnapshot: readonly TransportDeviceSnapshot[],
): Set<string> {
    const known = previousSnapshot.map((device) => device.id);
    const knownIds = new Set(known);
    const reported = options.reportedDeviceIds ?? [];
    if (written.kind === 'every_device' || (!options.writtenDevicesOnly && !reported.length)
        || reported.some((id) => !knownIds.has(id))) return knownIds;
    const writtenKnown = written.ids.filter((id) => knownIds.has(id));
    // A report joining a confirmation cannot narrow its no-write fallback.
    if (options.writtenDevicesOnly && !writtenKnown.length) return knownIds;
    return new Set([...reported, ...writtenKnown]);
}

/** The read itself; a failed one puts back every write it took. */
export async function fetchDevicesForSnapshotRefresh(
    refresh: SnapshotRefreshService,
    readScope: TargetedReadScope,
    fullReason: Exclude<ReadReason, 'targeted'>,
): Promise<DeviceFetchResult | null> {
    const targetedViewIds = readScope.viewIds;
    const isTargetedRefresh = targetedViewIds !== null;
    const reason = isTargetedRefresh ? 'targeted' : fullReason;
    try {
        const result = await readScope.fetch(refresh);
        countRefreshRead(reason, result.fetchSource === 'targeted_by_id', result.devices.length);
        return result;
    } catch (error) {
        countFailedRefresh(reason);
        readScope.restoreUnconfirmed(null);
        const normalizedError = normalizeError(error);
        moduleLogger.error({
            event: 'device_snapshot_refresh_failed',
            reasonCode: 'refresh_failed',
            targetedRefresh: isTargetedRefresh,
            err: normalizedError,
        });
        return null;
    }
}

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function appendRecoveredTemperatureDevices(
    refresh: SnapshotRefreshService,
    presentSnapshot: readonly TransportDeviceSnapshot[],
    committedSnapshot: TransportDeviceSnapshot[],
): void {
    const pendingIds = new Set(refresh.temperatureRecovery.getPendingDeviceIds());
    const committedIds = new Set(committedSnapshot.map((device) => device.id));
    for (const device of presentSnapshot) {
        if (!pendingIds.has(device.id) || committedIds.has(device.id)) continue;
        committedSnapshot.push(device);
    }
}
/* eslint-enable functional/immutable-data */
