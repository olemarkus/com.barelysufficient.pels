import { getDebugEmitter } from '../logging/logger';

const emitPriceDebug = getDebugEmitter('price', 'price');

// Marks cached grid-tariff entries priced on a saved Fri Nettleie file rather
// than fetched live, so the cache layer can tell a real fetch from a stopgap.
// Older versions marked their bundled snapshot the same way.
export const GRID_TARIFF_SOURCE_FALLBACK = 'fallback' as const;

export type GridTariffEntryWithSource = {
  time: number;
  energyFeeExVat: number;
  energyFeeIncVat: number;
  dateKey: string;
  source: typeof GRID_TARIFF_SOURCE_FALLBACK;
};

// True when the cached tariff data is a fallback (the live source was
// unreachable). Such data must never block a fresh live attempt, nor count as a
// "real" cache worth preserving.
export const isGridTariffFallbackData = (
  existingData: Array<{ source?: unknown }> | null,
): boolean => (
  Array.isArray(existingData)
  && existingData.length > 0
  && existingData[0]?.source === GRID_TARIFF_SOURCE_FALLBACK
);

export type CachedGridTariffEntry = { dateKey?: string; source?: unknown };

/** The local dates (YYYY-MM-DD) cached grid-tariff rows cover. */
export const gridTariffDatesOf = (
  existingData: readonly CachedGridTariffEntry[],
): ReadonlySet<string | undefined> => new Set(existingData.map((entry) => entry.dateKey?.slice(0, 10)));

export const shouldUseGridTariffCache = (
  existingData: CachedGridTariffEntry[] | null,
  dates: { today: string; tomorrow: string },
): boolean => {
  // Fallback data serves prices but must not suppress the next live attempt:
  // every cycle tries again until a real tariff comes back.
  if (isGridTariffFallbackData(existingData)) return false;
  if (!existingData || !Array.isArray(existingData) || existingData.length === 0) return false;
  // Tomorrow's spot prices are priced on tomorrow's tariff, so a cache that
  // holds only today is refetched for tomorrow's rows.
  const storedDates = gridTariffDatesOf(existingData);
  if (!storedDates.has(dates.today) || !storedDates.has(dates.tomorrow)) return false;
  emitPriceDebug({ event: 'grid_tariff_cache_used', date: dates.today, entryCount: existingData.length });
  return true;
};

/**
 * Drop the tariff stored for a grid company the owner cleared (a new county
 * clears it): it is another company's, and with none chosen the prices leave
 * the grid tariff out, as the settings page says they do. Only an empty stored
 * company counts, which is how the settings page clears it; a saved company
 * that reads back nothing is a missed read, not a change. Answers whether a
 * tariff was dropped.
 */
export const dropClearedGridCompanyTariff = (
  storedOrganizationNumber: unknown,
  store: { readNettleie(): unknown; writeNettleie(data: Array<Record<string, unknown>>): void },
): boolean => {
  if (storedOrganizationNumber !== '') return false;
  const stored = store.readNettleie();
  if (!Array.isArray(stored) || stored.length === 0) return false;
  store.writeNettleie([]);
  return true;
};
