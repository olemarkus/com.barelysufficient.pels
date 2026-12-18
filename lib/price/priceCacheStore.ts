/**
 * The price module's caches in the userdata database: one JSON row per cache.
 *
 * A cache is fetched or derived data the module can always rebuild, so it does
 * not belong in `homey.settings`, where every byte is shipped to Homey core on
 * every write of any key (`notes/settings-key-ownership.md` § "Which store a
 * key lives in"). Here a write costs the bytes written and nothing else.
 *
 * The parsed value is held in memory after the first read or write, and only
 * the parsed value: its JSON text is not kept beside it. The store is the only
 * writer of its rows, so memory and disk agree, and the grid tariff is read on
 * every combined-price build: parsing it from disk each time would put a JSON
 * parse on every plan rebuild. A write is rare (a fetch or a price change) and
 * serializes the held value to compare it. Callers treat the value as
 * read-only.
 *
 * A row that does not parse is the store's own damage: regenerable by
 * definition, it is deleted on read and said once, and the cache reads as
 * empty until the next fetch fills it.
 */
import { getLogger } from '../logging/logger';
import type { UserdataDatabase } from '../store/userdataDatabase';
import {
  COMBINED_PRICES,
  FLOW_PRICES_TODAY,
  FLOW_PRICES_TOMORROW,
  HOMEY_PRICES_CURRENCY,
  HOMEY_PRICES_TODAY,
  HOMEY_PRICES_TOMORROW,
  POWERHOUR_PRICES_CURRENCY,
  POWERHOUR_PRICES_DEVICE,
  POWERHOUR_PRICES_TODAY,
  POWERHOUR_PRICES_TOMORROW,
} from '../utils/settingsKeys';

const storeLogger = getLogger('price/cache-store');

/**
 * The day payloads a payload-fed price source stores (Flow, Homey Energy,
 * Power by the Hour). Each row keeps the name its settings key had, as do the
 * currency and device-marker rows stored beside them.
 */
export type PricePayloadKey =
  | typeof FLOW_PRICES_TODAY | typeof FLOW_PRICES_TOMORROW
  | typeof HOMEY_PRICES_TODAY | typeof HOMEY_PRICES_TOMORROW
  | typeof POWERHOUR_PRICES_TODAY | typeof POWERHOUR_PRICES_TOMORROW;

/** The caches this store holds, one row each. */
export type PriceCacheKey =
  | 'grid_tariff' | 'fri_nettleie_file' | 'spot_prices' | 'spot_price_area' | 'sweden_spot' | 'price_scheme_resolution'
  | typeof COMBINED_PRICES
  | PricePayloadKey
  | typeof HOMEY_PRICES_CURRENCY | typeof POWERHOUR_PRICES_CURRENCY | typeof POWERHOUR_PRICES_DEVICE;

export type PriceCacheStore = {
  /** The cached value, or `null` when the store holds none. Throws only on I/O. */
  read(key: PriceCacheKey): unknown;
  /** Replace the cached value. A value equal to the one held writes nothing. */
  write(key: PriceCacheKey, value: unknown): void;
  /** Drop the cached value, so a read answers `null`. */
  remove(key: PriceCacheKey): void;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS price_cache (
  key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL
) WITHOUT ROWID;
`;

export const createPriceCacheStore = (db: UserdataDatabase): PriceCacheStore => {
  db.exec(SCHEMA);
  const s = {
    load: db.prepare('SELECT value_json FROM price_cache WHERE key = ?'),
    upsert: db.prepare('INSERT INTO price_cache (key, value_json) VALUES (?, ?) '
      + 'ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json'),
    remove: db.prepare('DELETE FROM price_cache WHERE key = ?'),
  };
  /** Each loaded key's parsed value; `undefined` (which no JSON text parses to) when the store holds none. */
  const held = new Map<PriceCacheKey, unknown>();

  const load = (key: PriceCacheKey): unknown => {
    const row = s.load.get(key) as { value_json: string } | undefined;
    if (row === undefined) return undefined;
    try {
      return JSON.parse(row.value_json) as unknown;
    } catch {
      storeLogger.error({ event: 'price_cache_row_quarantined', key });
      s.remove.run(key);
      return undefined;
    }
  };

  const heldFor = (key: PriceCacheKey): unknown => {
    if (!held.has(key)) held.set(key, load(key));
    return held.get(key);
  };

  return {
    read: (key) => heldFor(key) ?? null,
    write: (key, value) => {
      const json = JSON.stringify(value);
      const current = heldFor(key);
      if (current !== undefined && JSON.stringify(current) === json) return;
      s.upsert.run(key, json);
      held.set(key, JSON.parse(json) as unknown);
    },
    remove: (key) => {
      if (held.has(key) && held.get(key) === undefined) return;
      s.remove.run(key);
      held.set(key, undefined);
    },
  };
};
