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
import type { SpotPriceEntry } from './spotPriceFetch';
import type { SwedenSpotCache } from './swedenSpotFetch';
import {
  DEFAULT_PERIOD_MINUTES,
  type FlowPricePayload,
  type FlowPricePeriod,
} from '../../packages/shared-domain/src/price/flowPriceUtils';
import { readPowerhourDeviceIdSetting } from '../../packages/shared-domain/src/settings/priceScheme';
import type {
  PowerhourCache, PowerhourCacheDevice, PowerhourCachedDay, PowerhourDay,
} from './powerhourScheme';
import type { CombinedPricesV2 } from './priceTypes';
import type { SavedFriNettleieFile } from './friNettleieFetch';
import type {
  ResolvedPriceScheme, SettingsUiPriceSourcePayloads,
} from '../../packages/contracts/src/settingsUi/prices';
import type { PriceCacheStore, PricePayloadKey } from './priceCacheStore';

/**
 * The persisted form of a priced period. The duration is omitted when the
 * period is an hour long, because that is exactly what the read boundary gives
 * a period that carries none (`normalizeFlowSlotEntries`) — so an hourly source
 * stores what it always stored, and only a sub-hourly source pays the bytes for
 * saying how long its periods are. A feed-in price is stored where the source
 * published one (Power by the Hour).
 */
type StoredFlowPricePeriod = {
  startsAt: string;
  totalPrice: number;
  durationMinutes?: number;
  exportPrice?: number;
};

type StoredFlowPricePayload = Omit<FlowPricePayload, 'pricesBySlot' | 'pricesByPeriod'> & {
  pricesBySlot?: StoredFlowPricePeriod[];
  pricesByPeriod?: StoredFlowPricePeriod[];
};

const toStoredPeriods = (periods: FlowPricePeriod[]): StoredFlowPricePeriod[] => (
  periods.map(({ startsAt, totalPrice, durationMinutes, exportPrice }) => ({
    startsAt,
    totalPrice,
    ...(durationMinutes === DEFAULT_PERIOD_MINUTES ? {} : { durationMinutes }),
    ...(exportPrice === undefined ? {} : { exportPrice }),
  }))
);

const toStoredFlowPayload = (payload: FlowPricePayload | null): StoredFlowPricePayload | null => {
  if (!payload) return payload;
  return {
    ...payload,
    ...(payload.pricesBySlot ? { pricesBySlot: toStoredPeriods(payload.pricesBySlot) } : {}),
    ...(payload.pricesByPeriod ? { pricesByPeriod: toStoredPeriods(payload.pricesByPeriod) } : {}),
  };
};

/** The Power by the Hour cache rows. */
type PowerhourRowKey =
  | typeof POWERHOUR_PRICES_TODAY | typeof POWERHOUR_PRICES_TOMORROW | typeof POWERHOUR_PRICES_DEVICE;

/**
 * One Power by the Hour cache row. The source MERGES into the day it already
 * holds, so "nothing came back" has to be told apart from "nothing is there":
 * a read that throws is `unreadable`, never an empty day.
 */
const readPowerhourRow = (
  cache: PriceCacheStore,
  key: PowerhourRowKey,
): { kind: 'stored'; value: unknown } | { kind: 'absent' } | { kind: 'unreadable' } => {
  try {
    const stored = cache.read(key);
    return stored === null ? { kind: 'absent' } : { kind: 'stored', value: stored };
  } catch {
    return { kind: 'unreadable' };
  }
};

const readCachedDay = (
  cache: PriceCacheStore,
  key: typeof POWERHOUR_PRICES_TODAY | typeof POWERHOUR_PRICES_TOMORROW,
): PowerhourCachedDay => {
  const row = readPowerhourRow(cache, key);
  return row.kind === 'stored' ? { kind: 'stored', payload: row.value } : row;
};

const readCacheDevice = (cache: PriceCacheStore): PowerhourCacheDevice => {
  const row = readPowerhourRow(cache, POWERHOUR_PRICES_DEVICE);
  if (row.kind !== 'stored') return row;
  const deviceId = readPowerhourDeviceIdSetting(row.value);
  return deviceId === null ? { kind: 'absent' } : { kind: 'device', deviceId };
};

const readPowerhourCacheFrom = (cache: PriceCacheStore): PowerhourCache => ({
  today: readCachedDay(cache, POWERHOUR_PRICES_TODAY),
  tomorrow: readCachedDay(cache, POWERHOUR_PRICES_TOMORROW),
  device: readCacheDevice(cache),
});

/** A stored currency label, or `null` when none is stored or it is blank. */
const readCurrency = (
  cache: PriceCacheStore,
  key: typeof HOMEY_PRICES_CURRENCY | typeof POWERHOUR_PRICES_CURRENCY,
): string | null => {
  const value = cache.read(key);
  return typeof value === 'string' && value.trim() !== '' ? value : null;
};

/**
 * Producer-side typed boundary for PriceService's cached price data
 * (spot prices, grid tariff, the flow/homey/powerhour flow-price slot payloads,
 * and the homey- and powerhour-prices currencies). Writes are typed so a wrong shape can't be persisted;
 * reads return the raw persisted value (callers validate/cast as before). The
 * flow methods are keyed because the same purge path serves both the
 * FLOW_PRICES_* and HOMEY_PRICES_* slot pairs.
 *
 * It also owns the COMBINED_PRICES producer read-back/write that PriceService
 * uses when rebuilding the cache. `readCombinedRaw` returns the persisted
 * COMBINED_PRICES value verbatim and un-pruned, because
 * PriceService fingerprints it and runs the transient-read data-safety guard
 * against the raw bytes (pruning is the separate combined-prices
 * reader's job for consumers). `writeCombined` persists the freshly-built V2
 * payload.
 */
export type PriceDataStore = {
  readSpotPrices(): unknown;
  writeSpotPrices(prices: SpotPriceEntry[]): void;
  readSpotPriceArea(): unknown;
  writeSpotPriceArea(area: string): void;
  readSwedenSpotCache(): unknown;
  writeSwedenSpotCache(cache: SwedenSpotCache): void;
  /** The price source last in force, so a boot whose first reads fail starts from it. */
  readPriceSchemeResolution(): unknown;
  writePriceSchemeResolution(resolution: ResolvedPriceScheme): void;
  readNettleie(): unknown;
  writeNettleie(data: Array<Record<string, unknown>>): void;
  /** The Fri Nettleie file last fetched, as stored; read it with `readSavedFriNettleieFile`. */
  readFriNettleieFile(): unknown;
  writeFriNettleieFile(file: SavedFriNettleieFile): void;
  readFlowPayload(key: PricePayloadKey): unknown;
  writeFlowPayload(key: PricePayloadKey, payload: FlowPricePayload | null): void;
  readHomeyPricesCurrency(): string | null;
  writeHomeyPricesCurrency(unit: string): void;
  readPowerhourCurrency(): string | null;
  writePowerhourCurrency(unit: string | null): void;
  /** Everything already stored from the Power by the Hour source, as one concept. */
  readPowerhourCache(): PowerhourCache;
  writePowerhourDay(day: PowerhourDay, payload: FlowPricePayload | null): void;
  writePowerhourCacheDevice(deviceId: string | null): void;
  readCombinedRaw(): unknown;
  writeCombined(payload: CombinedPricesV2): void;
  /** Drop the stored combined prices, for a payload no reader can use. */
  clearCombined(): void;
  /** Retire combined prices from a source or device that no longer applies. */
  invalidateCombined(): void;
};

/**
 * The {@link PriceDataStore} over the userdata price cache. It lives beside the
 * port it implements because the reads and the keys they use are the price
 * module's own: `setup/` hands over the cache and knows nothing about which row
 * backs which field. Every price cache, the combined prices included, is in the
 * userdata store (`priceCacheStore.ts`).
 */
export const createPriceDataStore = (cache: PriceCacheStore): PriceDataStore => ({
  readSpotPrices: () => cache.read('spot_prices'),
  writeSpotPrices: (prices) => cache.write('spot_prices', prices),
  readSpotPriceArea: () => cache.read('spot_price_area'),
  writeSpotPriceArea: (area) => cache.write('spot_price_area', area),
  readSwedenSpotCache: () => cache.read('sweden_spot'),
  writeSwedenSpotCache: (value) => cache.write('sweden_spot', value),
  readPriceSchemeResolution: () => cache.read('price_scheme_resolution'),
  writePriceSchemeResolution: (resolution) => cache.write('price_scheme_resolution', resolution),
  readNettleie: () => cache.read('grid_tariff'),
  writeNettleie: (data) => cache.write('grid_tariff', data),
  readFriNettleieFile: () => cache.read('fri_nettleie_file'),
  writeFriNettleieFile: (file) => cache.write('fri_nettleie_file', file),
  readFlowPayload: (key) => cache.read(key),
  // A cleared day or marker is no row at all, never a stored `null`.
  writeFlowPayload: (key, payload) => (
    payload === null ? cache.remove(key) : cache.write(key, toStoredFlowPayload(payload))
  ),
  readHomeyPricesCurrency: () => readCurrency(cache, HOMEY_PRICES_CURRENCY),
  writeHomeyPricesCurrency: (unit) => cache.write(HOMEY_PRICES_CURRENCY, unit),
  readPowerhourCurrency: () => readCurrency(cache, POWERHOUR_PRICES_CURRENCY),
  writePowerhourCurrency: (unit) => (
    unit === null ? cache.remove(POWERHOUR_PRICES_CURRENCY) : cache.write(POWERHOUR_PRICES_CURRENCY, unit)
  ),
  readPowerhourCache: () => readPowerhourCacheFrom(cache),
  writePowerhourDay: (day, payload) => {
    const key = day === 'today' ? POWERHOUR_PRICES_TODAY : POWERHOUR_PRICES_TOMORROW;
    if (payload === null) cache.remove(key);
    else cache.write(key, toStoredFlowPayload(payload));
  },
  writePowerhourCacheDevice: (deviceId) => (
    deviceId === null ? cache.remove(POWERHOUR_PRICES_DEVICE) : cache.write(POWERHOUR_PRICES_DEVICE, deviceId)
  ),
  readCombinedRaw: () => cache.read(COMBINED_PRICES),
  writeCombined: (payload) => cache.write(COMBINED_PRICES, payload),
  clearCombined: () => cache.remove(COMBINED_PRICES),
  invalidateCombined: () => cache.remove(COMBINED_PRICES),
});

/** The payload-fed sources' stored day payloads and currencies for the UI. */
export const readPriceSourcePayloads = (store: PriceDataStore): SettingsUiPriceSourcePayloads => ({
  flowToday: store.readFlowPayload(FLOW_PRICES_TODAY),
  flowTomorrow: store.readFlowPayload(FLOW_PRICES_TOMORROW),
  homeyCurrency: store.readHomeyPricesCurrency(),
  homeyToday: store.readFlowPayload(HOMEY_PRICES_TODAY),
  homeyTomorrow: store.readFlowPayload(HOMEY_PRICES_TOMORROW),
  powerhourCurrency: store.readPowerhourCurrency(),
  powerhourToday: store.readFlowPayload(POWERHOUR_PRICES_TODAY),
  powerhourTomorrow: store.readFlowPayload(POWERHOUR_PRICES_TOMORROW),
});
