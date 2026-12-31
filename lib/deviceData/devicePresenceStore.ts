import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { createJsonRowTable } from '../store/jsonRowTable';
import type { UserdataDatabase } from '../store/userdataDatabase';

/** A device PELS holds data for: its name while Homey listed it, and since when Homey has not. */
export type PresenceRecord = { name?: string; missingSinceMs?: number };

export type DevicePresenceStore = {
  read(): ReadonlyMap<string, PresenceRecord>;
  /** Persist `records`, touching only the devices that differ from what the store holds. */
  write(records: ReadonlyMap<string, PresenceRecord>): void;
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

/** One row per device in the userdata database, on the connection open now. */
export const createDevicePresenceStore = (db: UserdataDatabase): DevicePresenceStore => {
  const devices = createJsonRowTable<PresenceRecord>(
    db, 'device_presence', ['device_id', 'presence_json'], acceptRecord,
  );
  return {
    read: () => db.transaction(() => devices.read()),
    write: (records) => db.transaction(() => devices.write(records)),
  };
};
