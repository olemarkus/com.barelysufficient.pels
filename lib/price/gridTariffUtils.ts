import { getDebugEmitter, type StructuredDebugEmitter } from '../logging/logger';
import { httpRequest } from '../utils/httpRequest';

const emitPriceDebug = getDebugEmitter('price', 'price');

export type GridTariffSettings = {
  countyCode: string;
  organizationNumber: string;
  tariffGroup: string;
};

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

type CachedGridTariffEntry = { dateKey?: string; datoId?: string; source?: unknown };

/** The local dates (YYYY-MM-DD) cached grid-tariff rows cover. */
export const gridTariffDatesOf = (
  existingData: readonly CachedGridTariffEntry[],
): ReadonlySet<string | undefined> => new Set(existingData.map((entry) => (
  (typeof entry?.dateKey === 'string' ? entry.dateKey : entry?.datoId)?.slice(0, 10)
)));

export const shouldUseGridTariffCache = (
  existingData: CachedGridTariffEntry[] | null,
  dates: { today: string; tomorrow: string },
): boolean => {
  // Fallback data serves prices but must not suppress NVE retries — keep trying
  // the API every cycle until a real tariff comes back.
  if (isGridTariffFallbackData(existingData)) return false;
  if (!existingData || !Array.isArray(existingData) || existingData.length === 0) return false;
  // Tomorrow's spot prices are priced on tomorrow's tariff, so a cache that
  // holds only today is refetched for tomorrow's rows.
  const storedDates = gridTariffDatesOf(existingData);
  if (!storedDates.has(dates.today) || !storedDates.has(dates.tomorrow)) return false;
  emitPriceDebug({ event: 'grid_tariff_cache_used', date: dates.today, entryCount: existingData.length });
  return true;
};

export const buildGridTariffUrl = (params: {
  date: string;
  tariffGroup: string;
  countyCode: string;
  organizationNumber: string;
}): string => {
  const baseUrl = 'https://nettleietariffer.dataplattform.nve.no/v1/'
    + 'NettleiePerOmradePrTimeHusholdningFritidEffekttariffer';
  const search = new URLSearchParams({
    ValgtDato: params.date,
    Tariffgruppe: params.tariffGroup,
    FylkeNr: params.countyCode,
    OrganisasjonsNr: params.organizationNumber,
  });
  return `${baseUrl}?${search.toString()}`;
};

const GRID_TARIFF_TIMEOUT_MS = 5 * 60 * 1000;

export const fetchGridTariffData = async (
  url: string,
  errorLog?: (...args: unknown[]) => void,
): Promise<Array<Record<string, unknown>> | null> => {
  try {
    const response = await httpRequest(url, {
      headers: {
        Accept: 'application/json',
      },
      // The bound `fetch` applied on its own: five minutes for headers and for the body.
      signal: AbortSignal.timeout(GRID_TARIFF_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`NVE API returned ${response.status}: ${response.statusText}`);
    }
    const data = await response.json();
    if (!Array.isArray(data)) {
      errorLog?.('Grid tariff: Unexpected response format from NVE API');
      return null;
    }
    return data as Array<Record<string, unknown>>;
  } catch (error) {
    errorLog?.('Grid tariff: Failed to fetch NVE tariffs', error);
    return null;
  }
};

const hasEnergyFee = (entry: Record<string, unknown>): boolean => (
  [entry.energyFeeExVat, entry.energyFeeIncVat, entry.energileddEks, entry.energileddInk]
    .some((fee) => typeof fee === 'number' && Number.isFinite(fee))
);

/**
 * One tariff entry per day and hour: the last one that carries an energy fee,
 * or the last one given when none does. NVE answers with one row per hour per capacity
 * step, and the energy fee does not depend on the step, so a day came back as
 * 360 rows carrying 24 prices. Only the energy fee per day and hour is read, by
 * `buildGridTariffByDay`, which lets the last row of an hour with a fee win;
 * keeping that row changes no price and drops the rest.
 */
export const oneGridTariffEntryPerHour = (
  entries: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> => {
  const byHour = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    const hour = `${String(entry.dateKey ?? entry.datoId)}|${String(entry.time)}`;
    const held = byHour.get(hour);
    if (held === undefined || hasEnergyFee(entry) || !hasEnergyFee(held)) byHour.set(hour, entry);
  }
  return [...byHour.values()];
};

/**
 * The NVE rows for `date` in the shape the price module stores, dated with the
 * day they were requested for, since that is the day they price. The fixed fee
 * is per capacity step and nothing reads it, so it is not carried once the
 * rows are one per hour.
 */
export const normalizeGridTariffData = (
  data: Array<Record<string, unknown>>,
  date: string,
): Array<Record<string, unknown>> => (
  oneGridTariffEntryPerHour(data.map((entry) => ({
    time: entry.time,
    energyFeeExVat: entry.energileddEks,
    energyFeeIncVat: entry.energileddInk,
    dateKey: `${date}T00:00:00`,
  })))
);

export const fetchAndNormalizeGridTariff = async (params: {
  date: string;
  settings: GridTariffSettings;
  structuredInfo: StructuredDebugEmitter;
  errorLog?: (...args: unknown[]) => void;
}): Promise<Array<Record<string, unknown>> | null> => {
  const { date, settings, structuredInfo, errorLog } = params;
  const url = buildGridTariffUrl({
    date,
    countyCode: settings.countyCode,
    organizationNumber: settings.organizationNumber,
    tariffGroup: settings.tariffGroup,
  });
  structuredInfo({
    event: 'grid_tariff_fetch_started',
    date,
    countyCode: settings.countyCode,
    organizationNumber: settings.organizationNumber,
  });
  const gridTariffData = await fetchGridTariffData(url, errorLog);
  if (!gridTariffData) return null;
  const normalized = normalizeGridTariffData(gridTariffData, date);
  if (normalized.length === 0) {
    errorLog?.(
      'Grid tariff: NVE API returned 0 hourly tariff entries',
      {
        date,
        countyCode: settings.countyCode,
        organizationNumber: settings.organizationNumber,
        tariffGroup: settings.tariffGroup,
      },
    );
    return null;
  }
  return normalized;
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
