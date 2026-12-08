import { getDateKeyInTimeZone } from '../../packages/shared-domain/src/utils/dateUtils';
import type { StructuredDebugEmitter } from '../logging/logger';
import { fetchAndNormalizeGridTariff, type GridTariffSettings } from './gridTariffUtils';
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
  // always stores both, but the prices can be held without their area: the
  // two legacy settings keys import independently, and the two cache writes are
  // separate. Prices whose area is not recorded are refetched rather than
  // served to an area they may not be for.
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

/** Norwegian spot has its own legacy area and hourly cache. True means the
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

  const todayPrices = await fetchSpotPricesForDate({ date: today, priceArea, errorLog: sinks.errorLog });
  const tomorrowPrices = await fetchSpotPricesForDate({ date: addDays(today, 1), priceArea, errorLog: sinks.errorLog });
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

export const subtractMonths = (date: Date, months: number): Date => {
  const target = new Date(date);
  const day = target.getDate();
  target.setDate(1);
  target.setMonth(target.getMonth() - months);
  const daysInMonth = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(day, daysInMonth));
  return target;
};

export const buildGridTariffFallbackDates = (baseDate: Date): Array<{ label: string; date: Date }> => {
  const yesterday = new Date(baseDate);
  yesterday.setDate(yesterday.getDate() - 1);

  const weekAgo = new Date(baseDate);
  weekAgo.setDate(weekAgo.getDate() - 7);

  const monthAgo = subtractMonths(baseDate, 1);

  return [
    { label: 'yesterday', date: yesterday },
    { label: 'week', date: weekAgo },
    { label: 'month', date: monthAgo },
  ];
};

export type GridTariffNveFetchResult = {
  data: Array<Record<string, unknown>> | null;
  attempts: Array<{ label: string; date: string }>;
  logContext: string;
};

// Ordered, de-duplicated dates to try against NVE: today first, then the
// historical fallbacks. Grid tariffs change rarely, so a recent day still yields
// a usable curve when today's data has not been published yet.
const buildGridTariffCandidateDates = (
  baseDate: Date,
  timeZone: string,
): Array<{ label: string; date: string }> => {
  const candidates = [
    { label: 'today', date: getDateKeyInTimeZone(baseDate, timeZone) },
    ...buildGridTariffFallbackDates(baseDate).map((fallback) => ({
      label: fallback.label,
      date: getDateKeyInTimeZone(fallback.date, timeZone),
    })),
  ];
  return candidates.filter((candidate, index) => (
    candidates.findIndex((other) => other.date === candidate.date) === index
  ));
};

// Try NVE for today and then each historical fallback date, stopping at the
// first non-empty response. Returns the data (or null), the dates attempted,
// and the log suffix describing which date succeeded.
export const fetchGridTariffWithDateFallback = async (params: {
  settings: GridTariffSettings;
  todayDate: Date;
  timeZone: string;
  structuredInfo: StructuredDebugEmitter;
  errorLog?: (...args: unknown[]) => void;
}): Promise<GridTariffNveFetchResult> => {
  const {
    settings, todayDate, timeZone, structuredInfo, errorLog,
  } = params;
  const candidates = buildGridTariffCandidateDates(todayDate, timeZone);
  for (const [index, candidate] of candidates.entries()) {
    const data = await fetchAndNormalizeGridTariff({
      date: candidate.date, settings, structuredInfo, errorLog,
    });
    if (data) {
      const logContext = index === 0 ? '' : ` (fallback ${candidate.label} ${candidate.date})`;
      return { data, attempts: candidates.slice(0, index + 1), logContext };
    }
  }
  return { data: null, attempts: candidates, logContext: '' };
};
