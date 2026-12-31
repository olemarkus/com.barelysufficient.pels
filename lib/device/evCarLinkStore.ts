/**
 * The EV car-to-charger link probe's state in the userdata database: its
 * repository and the in-memory access the probe reads and writes through.
 *
 * Learned data lives there by ruling (`notes/settings-key-ownership.md`
 * § "Which store a key lives in"). The snapshot is three families — pair votes,
 * per-car stop samples, open sessions — and each is one JSON row, diffed, so a
 * vote rewrites the pairs and nothing else. Every accepted change is written
 * as it is set: nothing is buffered, so a restart (or an OOM kill) loses no
 * vote, and nothing needs a debounce, dirty flag or flush.
 *
 * Losing this state is not a correctness problem for the probe (votes simply
 * re-accumulate), but it would reset the observed-charge-limit samples, which
 * is exactly the multi-session evidence the probe exists to gather.
 */
import type { EvCarLinkSnapshot } from '../../packages/contracts/src/evCarLink';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { getLogger } from '../logging/logger';
import { createJsonRowTable } from '../store/jsonRowTable';
import type { UserdataDatabase } from '../store/userdataDatabase';
import { normalizeError } from '../utils/errorUtils';
import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { EvCarLinkSnapshotAccess } from './evCarLinkWiring';
import {
    createEmptyEvCarLinkSnapshot,
    EV_CAR_LINK_VERSION,
    forgetEvCarLinkDevices,
    listEvCarLinkDeviceIds,
    normalizeEvCarLinkSnapshot,
    pruneEvCarLinkSnapshot,
} from './evCarLinkSnapshot';

const moduleLogger = getLogger('device/ev-car-link-store');

const FAMILIES: ReadonlySet<string> = new Set(['pairs', 'cars', 'sessions']);

export type EvCarLinkRepository = {
    /**
     * What the store holds, normalised and with records past the retention
     * window pruned; `null` when it holds nothing. Throws only on I/O.
     */
    read(nowMs: number): EvCarLinkSnapshot | null;
    /** Persist `snapshot`, touching only the families that differ from what the store holds. */
    write(snapshot: EvCarLinkSnapshot): void;
};

export const createEvCarLinkRepository = (db: UserdataDatabase): EvCarLinkRepository => {
    // A family row that is not a record is the store's own damage; one that is
    // has its malformed records dropped by the normaliser on read.
    const families = createJsonRowTable<object>(db, 'ev_car_link_state', ['family', 'value_json'], (value, key) => (
        FAMILIES.has(key) && isUnknownRecord(value) ? value : undefined
    ));
    const writeFamilies = (snapshot: EvCarLinkSnapshot): void => families.write(new Map<string, object>([
        ['pairs', snapshot.pairs],
        ['cars', snapshot.cars],
        ['sessions', snapshot.sessions],
    ]));
    return {
        read: (nowMs) => {
            const rows = db.transaction(() => families.read());
            if (rows.size === 0) return null;
            const snapshot = normalizeEvCarLinkSnapshot({
                version: EV_CAR_LINK_VERSION,
                pairs: rows.get('pairs') ?? {},
                cars: rows.get('cars') ?? {},
                sessions: rows.get('sessions') ?? {},
            }, nowMs);
            // Pruned on read rather than on a timer: pair records accumulate only
            // through device churn across restarts, so boot is exactly when stale
            // ones appear. The pruned families are written at the next change.
            return snapshot === null ? null : pruneEvCarLinkSnapshot(snapshot, nowMs);
        },
        write: (snapshot) => db.transaction(() => writeFamilies(snapshot)),
    };
};

/**
 * The probe's snapshot, read once from the store and written through on every
 * change. A write that fails keeps the change in memory, and the next write
 * carries it too: the diff base is what the database last committed.
 */
export const createPersistedEvCarLinkAccess = (
    repository: EvCarLinkRepository,
    now: () => number,
): EvCarLinkSnapshotAccess & { dataHolder: DeviceDataHolder } => {
    let snapshot = repository.read(now()) ?? createEmptyEvCarLinkSnapshot();
    return {
        get: () => snapshot,
        dataHolder: {
            name: 'ev_car_link_state',
            deviceIds: () => listEvCarLinkDeviceIds(snapshot),
            clear: (ids) => {
                const next = forgetEvCarLinkDevices(snapshot, ids);
                if (next === snapshot) return true;
                repository.write(next);
                snapshot = next;
                return true;
            },
        },
        set: (next) => {
            if (next === snapshot) return;
            snapshot = next;
            try {
                repository.write(next);
            } catch (error) {
                moduleLogger.error({ event: 'ev_car_link_persist_failed', err: normalizeError(error) });
            }
        },
    };
};
