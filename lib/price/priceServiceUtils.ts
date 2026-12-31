import type { PriceDataStore } from './priceDataStore';
import { emitPriceDebug, type PriceServiceLoggingSinks } from './priceServiceLoggingSinks';
import { fetchSpotPricesForDate } from './spotPriceFetch';

type SpotPriceCacheDecisionParams = {
  cachedArea: unknown;
  priceArea: string;
  existingPrices: Array<{ startsAt?: string }> | null;
  dates: { todayStr: string; tomorrowStr: string };
  now: Date;
};

type SpotPriceCacheDecision = {
  useCache: boolean;
  shouldFetchTomorrow: boolean;
  areaChanged: boolean;
};

export const addDays = (date: Date, days: number): Date => {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
};

export const getSpotPriceDates = (today: Date): { todayStr: string; tomorrowStr: string } => {
  const todayStr = today.toISOString().slice(0, 10);
  const tomorrowStr = addDays(today, 1).toISOString().slice(0, 10);
  return { todayStr, tomorrowStr };
};

const shouldFetchTomorrowPrices = (now: Date, hasTomorrowPrices: boolean): boolean => {
  const currentHourUtc = now.getUTCHours();
  const currentMinuteUtc = now.getUTCMinutes();
  const isAfter1215Utc = currentHourUtc > 12 || (currentHourUtc === 12 && currentMinuteUtc >= 15);
  return isAfter1215Utc && !hasTomorrowPrices;
};

export const getSpotPriceCacheDecision = (params: SpotPriceCacheDecisionParams): SpotPriceCacheDecision => {
  const { cachedArea, priceArea, existingPrices, dates, now } = params;
  // Cached prices are only as good as the area they were fetched for. A fetch
  // always stores both, but the two cache writes are separate, so the prices
  // can be held without their area. Prices whose area is not recorded are
  // refetched rather than served to an area they may not be for.
  const areaKnown = typeof cachedArea === 'string';
  const areaChanged = areaKnown && cachedArea !== priceArea;
  if (!existingPrices || !Array.isArray(existingPrices) || existingPrices.length === 0 || !areaKnown || areaChanged) {
    return { useCache: false, shouldFetchTomorrow: false, areaChanged };
  }

  const hasTodayPrices = existingPrices.some((p) => p.startsAt?.startsWith(dates.todayStr));
  const hasTomorrowPrices = existingPrices.some((p) => p.startsAt?.startsWith(dates.tomorrowStr));
  const shouldFetchTomorrow = shouldFetchTomorrowPrices(now, hasTomorrowPrices);
  const useCache = hasTodayPrices && !shouldFetchTomorrow;
  return { useCache, shouldFetchTomorrow, areaChanged };
};

const shouldUseNorwaySpotCache = (params: SpotPriceCacheDecisionParams): boolean => {
  const { cachedArea, priceArea, existingPrices } = params;
  const decision = getSpotPriceCacheDecision(params);
  if (decision.areaChanged) {
    emitPriceDebug({ event: 'spot_price_area_changed', fromArea: cachedArea, toArea: priceArea });
  }
  if (decision.useCache) {
    emitPriceDebug({ event: 'spot_price_cache_used', entryCount: existingPrices?.length ?? 0 });
  } else if (decision.shouldFetchTomorrow) {
    emitPriceDebug({ event: 'spot_price_refresh_for_tomorrow' });
  }
  return decision.useCache;
};

/** Norwegian spot has its own area and hourly cache. True means the
 * caller can rebuild combined prices using a usable cached or fetched series. */
export async function refreshNorwaySpotPrices(
  forceRefresh: boolean, readArea: () => string, store: PriceDataStore, sinks: PriceServiceLoggingSinks,
): Promise<boolean> {
  const priceArea = readArea();
  const cachedArea = store.readSpotPriceArea();
  const today = new Date();
  if (!forceRefresh && shouldUseNorwaySpotCache({
    now: today, dates: getSpotPriceDates(today), priceArea, cachedArea,
    existingPrices: store.readSpotPrices() as Array<{ startsAt?: string }> | null,
  })) return true;

  const todayPrices = await fetchSpotPricesForDate(today, priceArea, sinks.errorLog);
  const tomorrowPrices = await fetchSpotPricesForDate(addDays(today, 1), priceArea, sinks.errorLog);
  const allPrices = [...todayPrices, ...tomorrowPrices];
  if (allPrices.length === 0) {
    sinks.structuredLog.info({ event: 'spot_prices_no_data' });
    return false;
  }
  if (readArea() !== priceArea) return false;
  store.writeSpotPrices(allPrices);
  store.writeSpotPriceArea(priceArea);
  sinks.structuredLog.info({ event: 'spot_prices_stored', priceCount: allPrices.length, priceArea });
  return true;
}
