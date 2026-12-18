import type { ModePreparationChainState } from '../../lib/objectives/deferredObjectives/modePreparationLifecycleStore';
import type { ModePreparationChainLink } from '../../lib/ports/modePreparation';
import type { UserdataDatabase } from '../../lib/store/userdataDatabase';

// Rows an earlier version stored for its mode preparation chain. The tables
// exist once `createModePreparationLifecycleStore` has opened the database.

export const writeEarlierPreparationChain = (db: UserdataDatabase, chain: ModePreparationChainState): void => {
  db.prepare('INSERT INTO mode_preparation_chain (id, state) VALUES (1, ?) '
    + 'ON CONFLICT (id) DO UPDATE SET state = excluded.state').run(JSON.stringify(chain));
};

export const writeEarlierPreparationTakeover = (
  db: UserdataDatabase, anchor: ModePreparationChainLink, deviceId: string, expiresAtMs: number,
): void => {
  const key = JSON.stringify([anchor.scheduleId, anchor.occurrenceKey, anchor.atMs, anchor.mode]);
  db.prepare('INSERT OR IGNORE INTO mode_preparation_takeovers (anchor, device_id, expires_at_ms) VALUES (?, ?, ?)')
    .run(key, deviceId, expiresAtMs);
};
