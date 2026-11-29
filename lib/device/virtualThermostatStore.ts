/**
 * What PELS holds for an on/off load it runs as a thermostat on an external
 * room sensor (`transport/externalTemperatureSensors.ts`): whether the
 * thermostat is on and the temperature it holds, each with when it was last
 * set. The rest of PELS reads and writes these as the device's `onoff` and
 * `target_temperature`.
 *
 * Ownership: the only module that knows how this state is laid out on disk,
 * and the only writer of its table. It is regenerable (a lost row restarts
 * the thermostat at the relay's state and the default target, and the plan
 * writes the mode target again), so it lives in the userdata database, not in
 * settings (`notes/settings-key-ownership.md` § "Which store"). A row that
 * does not parse is the store's own damage: it is deleted as read.
 */
import { getLogger } from '../logging/logger';
import type { UserdataDatabase } from '../store/userdataDatabase';
import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';

const storeLogger = getLogger('device/virtual-thermostat-store');

export type VirtualThermostatState = {
  on: boolean;
  onAtMs: number;
  targetC: number;
  targetAtMs: number;
};

export type VirtualThermostatStore = {
  /** Every saved thermostat by device ID. Throws only on I/O. */
  load(): Map<string, VirtualThermostatState>;
  save(deviceId: string, state: VirtualThermostatState): void;
  remove(deviceId: string): void;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS virtual_thermostat (
  device_id TEXT PRIMARY KEY NOT NULL, is_on INTEGER NOT NULL, on_at_ms INTEGER NOT NULL,
  target_c REAL NOT NULL, target_at_ms INTEGER NOT NULL
) WITHOUT ROWID;
`;

type Row = { device_id: string; is_on: unknown; on_at_ms: unknown; target_c: unknown; target_at_ms: unknown };

const parseRow = (row: Row): VirtualThermostatState | null => (
  (row.is_on === 0 || row.is_on === 1) && isFiniteNumber(row.on_at_ms)
    && isFiniteNumber(row.target_c) && isFiniteNumber(row.target_at_ms)
    ? { on: row.is_on === 1, onAtMs: row.on_at_ms, targetC: row.target_c, targetAtMs: row.target_at_ms }
    : null
);

export const createVirtualThermostatStore = (db: UserdataDatabase): VirtualThermostatStore => {
  db.exec(SCHEMA);
  const load = db.prepare('SELECT device_id, is_on, on_at_ms, target_c, target_at_ms FROM virtual_thermostat');
  const upsert = db.prepare('INSERT INTO virtual_thermostat (device_id, is_on, on_at_ms, target_c, target_at_ms) '
    + 'VALUES (?, ?, ?, ?, ?) ON CONFLICT (device_id) DO UPDATE SET is_on = excluded.is_on, '
    + 'on_at_ms = excluded.on_at_ms, target_c = excluded.target_c, target_at_ms = excluded.target_at_ms');
  const remove = db.prepare('DELETE FROM virtual_thermostat WHERE device_id = ?');
  return {
    load: () => {
      const states = new Map<string, VirtualThermostatState>();
      for (const row of load.all() as Row[]) {
        const state = parseRow(row);
        if (state === null) {
          storeLogger.error({ event: 'virtual_thermostat_row_quarantined', deviceId: row.device_id });
          remove.run(row.device_id);
          continue;
        }
        states.set(row.device_id, state);
      }
      return states;
    },
    save: (deviceId, state) => {
      upsert.run(deviceId, state.on ? 1 : 0, state.onAtMs, state.targetC, state.targetAtMs);
    },
    remove: (deviceId) => { remove.run(deviceId); },
  };
};
