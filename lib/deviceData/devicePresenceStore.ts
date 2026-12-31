import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { createJsonRowTable } from '../store/jsonRowTable';
import type { UserdataDatabase } from '../store/userdataDatabase';

/** A device PELS holds data for: its name while Homey listed it, and how long PELS has seen it missing. */
export type PresenceRecord = { name?: string; missingForMs?: number };
export type PresenceRecords = ReadonlyMap<string, PresenceRecord>;

export type DevicePresenceStore = {
  read(): PresenceRecords;
  /** Persist `records`, touching only the rows that differ from what the store holds. */
  write(records: PresenceRecords): void;
};

const acceptRecord = (value: unknown): PresenceRecord | undefined => {
  if (!isUnknownRecord(value)) return undefined;
  const { name, missingForMs } = value;
  if (name !== undefined && typeof name !== 'string') return undefined;
  if (missingForMs !== undefined && (typeof missingForMs !== 'number' || !Number.isFinite(missingForMs))) {
    return undefined;
  }
  return { ...(name === undefined ? {} : { name }), ...(missingForMs === undefined ? {} : { missingForMs }) };
};

/** One row per device in the userdata database, on the connection open now. */
export const createDevicePresenceStore = (db: UserdataDatabase): DevicePresenceStore => {
  const devices = createJsonRowTable<PresenceRecord>(
    db, 'device_presence', ['device_id', 'presence_json'], acceptRecord,
  );
  return {
    read: () => db.transaction(() => devices.read()),
    write: (records) => db.transaction(() => { devices.write(records); }),
  };
};
