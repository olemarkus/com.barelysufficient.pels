/**
 * The smart-task plan history's rows in the userdata database, behind the
 * load/save seam the recorder persists through.
 *
 * History holds up to 30 finalized runs per origin class. The database stores one row per run id,
 * so finalizing a run writes only the new row and removes the one it displaced.
 * Reads validate each row, upgrade legacy records in place and delete malformed
 * rows without discarding valid siblings. An empty store returns null.
 */
import type {
  DeferredObjectivePlanHistoryRecord,
  DeferredObjectivePlanHistoryV7,
} from '../../../packages/contracts/src/deferredObjectivePlanHistory';
import { isUnknownRecord } from '../../../packages/shared-domain/src/recordGuards';
import { getLogger } from '../../logging/logger';
import { createJsonRowTable, parseJsonRow, sameJson } from '../../store/jsonRowTable';
import type { UserdataDatabase } from '../../store/userdataDatabase';
import {
  DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION,
  parseDeferredObjectivePlanHistory,
} from './planHistorySettings';
import { historyKey } from './goalRun';
import {
  parsePersistedMeteredDeliveryState,
  migrateMeteredDeliveryState,
  type PersistedMeteredDeliveryState,
} from './planHistoryMeteredState';

const storeLogger = getLogger('deferred-objectives/plan-history-store');

export type PlanHistoryStore = {
  /** The stored history, or `null` when the store holds nothing. Throws only on I/O. */
  read(): DeferredObjectivePlanHistoryV7 | null;
  /** Persist `history`, touching only the rows that differ from what the store holds. */
  write(history: DeferredObjectivePlanHistoryV7): void;
  readMeteredDelivery(): PersistedMeteredDeliveryState[];
  writeMeteredDelivery(states: readonly PersistedMeteredDeliveryState[]): void;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS deferred_objective_plan_history (
  id TEXT PRIMARY KEY NOT NULL, finalized_at_ms INTEGER NOT NULL, entry_json TEXT NOT NULL
) WITHOUT ROWID;
`;

const prepareStatements = (db: UserdataDatabase) => ({
  upsert: db.prepare('INSERT INTO deferred_objective_plan_history (id, finalized_at_ms, entry_json) VALUES (?, ?, ?) '
    + 'ON CONFLICT (id) DO UPDATE SET finalized_at_ms = excluded.finalized_at_ms, entry_json = excluded.entry_json'),
  remove: db.prepare('DELETE FROM deferred_objective_plan_history WHERE id = ?'),
  load: db.prepare(
    'SELECT id, finalized_at_ms, entry_json FROM deferred_objective_plan_history ORDER BY finalized_at_ms, id',
  ),
});

type Held = Map<string, DeferredObjectivePlanHistoryRecord>;
const heldOf = (history: DeferredObjectivePlanHistoryV7): Held => (
  new Map(history.entries.map((entry) => [entry.id, entry]))
);

// Keep v7 readable by earlier builds, whose history read deletes unrecognized outcomes.
function encodeHistoryEntry(entry: DeferredObjectivePlanHistoryRecord) {
  return entry.outcome === 'recorded_before_upgrade'
    ? { ...entry, outcome: 'abandoned' as const, recordedBeforeUpgrade: true }
    : entry;
}

function decodeHistoryEntry(entry: DeferredObjectivePlanHistoryRecord): DeferredObjectivePlanHistoryRecord {
  if (!('recordedBeforeUpgrade' in entry)) return entry;
  const { recordedBeforeUpgrade, ...record } = entry;
  if (recordedBeforeUpgrade === true && record.outcome === 'abandoned' && record.discoveredFrom === 'observation'
    && record.preparation === undefined && !('run' in record)) {
    return { ...record, outcome: 'recorded_before_upgrade' };
  }
  return record;
}

export const createPlanHistoryStore = (db: UserdataDatabase): PlanHistoryStore => {
  db.exec(SCHEMA);
  const s = prepareStatements(db);
  let held: Held | null = null;
  const metered = createJsonRowTable(
    db, 'deferred_objective_metered_delivery', ['run_key', 'state_json'], (value, key) => {
      const parsed = parsePersistedMeteredDeliveryState(migrateMeteredDeliveryState(value));
      return parsed && historyKey(parsed) === key ? parsed : undefined;
    },
  );

  const writeEntry = (entry: DeferredObjectivePlanHistoryRecord): void => {
    const envelope = { version: DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION, entries: [encodeHistoryEntry(entry)] };
    s.upsert.run(entry.id, entry.finalizedAtMs, JSON.stringify(envelope));
  };

  /**
   * Runs inside a transaction: a row that does not parse, fails the strict
   * parser, or disagrees with its own key columns is deleted as read.
   */
  const load = (): DeferredObjectivePlanHistoryV7 | null => {
    const rows = s.load.all() as Array<{ id: string; finalized_at_ms: number; entry_json: string }>;
    if (rows.length === 0) return null;
    const entries = rows.flatMap((row) => {
      const raw = parseJsonRow(row.entry_json);
      // Unversioned rows used the v5 format, even when they carry newer fields.
      const envelope = isUnknownRecord(raw) && 'version' in raw ? raw : { version: 5, entries: [raw] };
      const parsed = parseDeferredObjectivePlanHistory(envelope);
      const entry = parsed.state === 'resolved' && parsed.snapshot.entries.length === 1
        ? parsed.snapshot.entries[0] : undefined;
      if (entry !== undefined && entry.id === row.id && entry.finalizedAtMs === row.finalized_at_ms) {
        const record = decodeHistoryEntry(entry);
        if (envelope.version !== DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION) writeEntry(record);
        return [record];
      }
      storeLogger.error({ event: 'deferred_objective_plan_history_row_quarantined', id: row.id });
      s.remove.run(row.id);
      return [];
    });
    return entries.length === 0 ? null : { version: DEFERRED_OBJECTIVE_PLAN_HISTORY_VERSION, entries };
  };

  const writeDiff = (next: Held, previous: Held | null): void => {
    for (const [id, entry] of next) {
      const before = previous?.get(id);
      if (before === undefined || !sameJson(before, entry)) writeEntry(entry);
    }
    for (const id of previous?.keys() ?? []) {
      if (!next.has(id)) s.remove.run(id);
    }
  };

  /** Make the rows hold `history`, inside the caller's transaction; the diff base follows once it commits. */
  const writeRows = (history: DeferredObjectivePlanHistoryV7): Held => {
    const next = heldOf(history);
    // A store that has neither read nor written diffs against its rows on
    // disk, so a write can always delete what `history` dropped.
    const previous = held ?? (() => {
      const stored = load();
      return stored === null ? null : heldOf(stored);
    })();
    writeDiff(next, previous);
    return next;
  };

  return {
    read: () => {
      const history = db.transaction(load);
      held = history === null ? null : heldOf(history);
      return history;
    },
    write: (history) => {
      held = db.transaction(() => writeRows(history));
    },
    readMeteredDelivery: () => db.transaction(() => [...metered.read().values()]),
    writeMeteredDelivery: (states) => db.transaction(() => (
      metered.write(new Map(states.map((state) => [historyKey(state), state])))
    )),
  };
};
