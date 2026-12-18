/**
 * The weather history's rows in the userdata database, behind the port the
 * collector persists through.
 *
 * The state is one daily record per calendar day (two years of them — the
 * 180 kB that used to ride `homey.settings` as one blob) plus a handful of
 * small fields: the in-progress accumulators, the cached MET forecast, the
 * backfill markers, the latest fit and suggestion. Each record is one row and
 * each other field is one JSON row, so a persist writes the day that changed
 * and the fields that changed, not the two years around them. `read` answers
 * `null` when the store holds nothing — an affirmative answer, unlike the
 * settings blob's absence: only a throw is a transient here, and the
 * collector classifies that as absent so its grace window covers it.
 *
 * Rows come back as the raw objects that went in; the collector normalises
 * on read (`normalizeWeatherHistoryState`), which is where a malformed record
 * is dropped. A row that does not even parse is the store's own damage:
 * regenerable by ruling, it is deleted on read and said once, so it neither
 * costs the rows around it nor lingers to be re-logged on every boot.
 */
import type { WeatherDailyRecord, WeatherHistoryState } from '../../packages/contracts/src/weatherAdvisorTypes';
import { createJsonRowTable } from '../store/jsonRowTable';
import type { UserdataDatabase } from '../store/userdataDatabase';


/**
 * Port over the persisted weather history. The collector receives this typed
 * store and never touches persistence itself; `createWeatherHistoryStore`
 * below is its one production implementation.
 */
export type WeatherHistoryStore = {
  /** The stored state as raw rows, or `null` when the store holds nothing. Throws only on I/O. */
  read(): unknown;
  /** Persist `state`, touching only the rows that differ from what the store holds. */
  write(state: WeatherHistoryState): void;
};

export const createWeatherHistoryStore = (db: UserdataDatabase): WeatherHistoryStore => {
  const days = createJsonRowTable(
    db, 'weather_history_days', ['date_key', 'record_json'], (record) => record as WeatherDailyRecord,
  );
  const fields = createJsonRowTable(db, 'weather_history_fields', ['key', 'value_json'], (value) => value);
  const writeRows = (state: WeatherHistoryState): void => {
    days.write(new Map(state.records.map((record) => [record.dateKey, record])));
    fields.write(new Map(Object.entries(state).filter(([key, value]) => key !== 'records' && value !== undefined)));
  };
  return {
    read: () => db.transaction(() => {
      const records = [...days.read().values()];
      const stored = fields.read();
      if (records.length === 0 && stored.size === 0) return null;
      return { ...Object.fromEntries(stored), records };
    }),
    write: (state) => db.transaction(() => writeRows(state)),
  };
};
