import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { createJsonRowTable } from '../store/jsonRowTable';
import type { UserdataDatabase } from '../store/userdataDatabase';

/** A device PELS holds data for: its name while Homey listed it, and since when Homey has not. */
export type PresenceRecord = { name?: string; missingSinceMs?: number };

export type PresenceState = {
  readonly records: ReadonlyMap<string, PresenceRecord>;
  /** The latest time a full device list was accepted; absent before the first one. */
  readonly latestListMs?: number;
};

export type DevicePresenceStore = {
  read(): PresenceState;
  /** Persist `state`, touching only the rows that differ from what the store holds. */
  write(state: PresenceState): void;
};

const acceptRecord = (value: unknown): PresenceRecord | undefined => {
  if (!isUnknownRecord(value)) return undefined;
  const { name, missingSinceMs } = value;
  if (name !== undefined && typeof name !== 'string') return undefined;
  if (missingSinceMs !== undefined && (typeof missingSinceMs !== 'number' || !Number.isFinite(missingSinceMs))) {
    return undefined;
  }
  return { ...(name === undefined ? {} : { name }), ...(missingSinceMs === undefined ? {} : { missingSinceMs }) };
};

type ListTime = { atMs: number };
const LATEST_LIST = 'latest';

const acceptListTime = (value: unknown): ListTime | undefined => (
  isUnknownRecord(value) && typeof value.atMs === 'number' && Number.isFinite(value.atMs)
    ? { atMs: value.atMs } : undefined
);

/** One row per device, and one for the latest list, in the userdata database on the connection open now. */
export const createDevicePresenceStore = (db: UserdataDatabase): DevicePresenceStore => {
  const devices = createJsonRowTable<PresenceRecord>(
    db, 'device_presence', ['device_id', 'presence_json'], acceptRecord,
  );
  const lists = createJsonRowTable<ListTime>(
    db, 'device_presence_lists', ['list', 'time_json'], acceptListTime,
  );
  return {
    read: () => db.transaction(() => {
      const latestListMs = lists.read().get(LATEST_LIST)?.atMs;
      return { records: devices.read(), ...(latestListMs === undefined ? {} : { latestListMs }) };
    }),
    write: ({ records, latestListMs }) => db.transaction(() => {
      devices.write(records);
      lists.write(new Map(latestListMs === undefined ? [] : [[LATEST_LIST, { atMs: latestListMs }]]));
    }),
  };
};
