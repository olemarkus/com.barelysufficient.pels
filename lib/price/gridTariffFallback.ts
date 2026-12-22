import { getDateKeyInTimeZone, shiftDateKey } from '../../packages/shared-domain/src/utils/dateUtils';
import { VAT_MULTIPLIER_STANDARD } from './priceComponents';
import {
  GRID_TARIFF_SOURCE_FALLBACK,
  gridTariffDatesOf,
  isGridTariffFallbackData,
  type GridTariffEntryWithSource,
} from './gridTariffUtils';
import type {
  FriNettleieException,
  FriNettleieTariffGroup,
  FriNettleieTariffPeriod,
  FriNettleieTariffs,
} from './friNettleieTariff';
import { FRI_NETTLEIE_FILE_BY_ORGNR } from './friNettleieFiles.generated';
import { isNorwayPublicHoliday } from './norwayPublicHolidays';

// Fri Nettleie tariff periods expanded into one grid-tariff row per local hour,
// the shape the price pipeline reads (only the per-day, per-hour
// `energyFeeExVat` is read downstream; see priceServiceNorway.ts). Used for the
// file fetched live and for the one saved from the last fetch.
//
// Each day is priced on the period valid that day, so an announced tariff
// change applies from its own date.

// Fri Nettleie gives the energy rate without any tax; the grid tariff the price
// pipeline reads carries the Enova fee (øre/kWh, ex VAT).
const ENOVA_FEE_EX_VAT = 1;

const DAY_NAME_TO_WEEKDAY: Readonly<Record<string, number>> = {
  mandag: 1, tirsdag: 2, onsdag: 3, torsdag: 4, fredag: 5, lørdag: 6, søndag: 0,
};

const matchesDayToken = (token: string, weekday: number, publicHoliday: boolean): boolean => {
  const weekend = weekday === 0 || weekday === 6;
  switch (token) {
    case 'ukedag':
      return !weekend;
    case 'virkedag':
      return !weekend && !publicHoliday;
    case 'helg':
      return weekend;
    case 'fridag':
      return weekend || publicHoliday;
    case 'helligdager':
      return publicHoliday;
    case 'alle':
      return true;
    default:
      return DAY_NAME_TO_WEEKDAY[token] === weekday;
  }
};

const exceptionAppliesToday = (
  exception: FriNettleieException,
  month: number,
  weekday: number,
  publicHoliday: boolean,
): boolean => {
  if (exception.months && !exception.months.includes(month)) return false;
  if (exception.dayTypes) {
    const matchesDay = exception.dayTypes.some((token) => matchesDayToken(token, weekday, publicHoliday));
    if (!matchesDay) return false;
  }
  return true;
};

// Resolve the energy fee (øre/kWh, ex VAT) for a single hour: `basePrice` unless
// an exception matches the month, day type and hour. Later matching exceptions
// override earlier ones (the prices are replacements, not additions).
const resolveHourFeeExVat = (
  period: FriNettleieTariffPeriod,
  month: number,
  weekday: number,
  publicHoliday: boolean,
  hour: number,
): number => period.exceptions.reduce(
  (fee, exception) => (
    exceptionAppliesToday(exception, month, weekday, publicHoliday) && exception.hours.includes(hour)
      ? exception.price
      : fee
  ),
  period.basePrice,
);

const selectPeriods = (
  tariffs: FriNettleieTariffs,
  tariffGroup: string,
): readonly FriNettleieTariffPeriod[] | undefined => {
  // Prefer the requested group; most operators file an identical tariff for
  // household and holiday-home, so falling back to whichever exists still gives
  // a sensible value rather than nothing.
  const requested = tariffs[tariffGroup as FriNettleieTariffGroup];
  if (requested) return requested;
  return tariffs.Husholdning ?? tariffs['Hytter og fritidshus'];
};

// The latest period started on or before `dateKey` and not yet ended.
const periodFor = (
  periods: readonly FriNettleieTariffPeriod[],
  dateKey: string,
): FriNettleieTariffPeriod | undefined => periods
  .filter((period) => period.from <= dateKey && (period.until === undefined || dateKey < period.until))
  .at(-1);

type GridTariffDayRow = Omit<GridTariffEntryWithSource, 'source'>;

const buildDayRows = (
  tariffs: FriNettleieTariffs,
  tariffGroup: string,
  dateKey: string,
): GridTariffDayRow[] | null => {
  const periods = selectPeriods(tariffs, tariffGroup);
  const period = periods && periodFor(periods, dateKey);
  if (!period) return null;

  const [year, month, day] = dateKey.split('-').map((part) => Number.parseInt(part, 10));
  // A date key that does not split into three parts names no day, so there is no
  // tariff to build for it.
  if (year === undefined || month === undefined || day === undefined) return null;
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const publicHoliday = isNorwayPublicHoliday(dateKey);

  return Array.from({ length: 24 }, (_, time) => {
    const energyFeeExVat = resolveHourFeeExVat(period, month, weekday, publicHoliday, time) + ENOVA_FEE_EX_VAT;
    return {
      time,
      energyFeeExVat,
      // inc-VAT is cosmetic only (downstream reads ex-VAT); mainland VAT is a
      // fair nominal default and the value is unused for VAT-exempt areas.
      energyFeeIncVat: Math.round(energyFeeExVat * VAT_MULTIPLIER_STANDARD * 100) / 100,
      dateKey: `${dateKey}T00:00:00`,
    };
  });
};

/**
 * Grid-tariff rows for the local day of `date` and the day after it, priced on
 * `tariffs`, so tomorrow's spot prices are priced on tomorrow's day type and
 * period; `null` when no period covers today.
 */
export const buildFriNettleieGridTariffDays = (
  tariffs: FriNettleieTariffs,
  tariffGroup: string,
  date: Date,
  timeZone: string,
): GridTariffDayRow[] | null => {
  const today = getDateKeyInTimeZone(date, timeZone);
  const todayRows = buildDayRows(tariffs, tariffGroup, today);
  if (!todayRows) return null;
  const tomorrowRows = buildDayRows(tariffs, tariffGroup, shiftDateKey(today, 1));
  return [...todayRows, ...(tomorrowRows ?? [])];
};

/** The grid company's file in Fri Nettleie; `undefined` when it does not cover it. */
export const friNettleieFileFor = (organizationNumber: string): string | undefined => (
  FRI_NETTLEIE_FILE_BY_ORGNR[organizationNumber]
);

/** Rows to fall back on, flagged so they never suppress the next live attempt. */
export const asFallbackRows = (rows: readonly GridTariffDayRow[]): GridTariffEntryWithSource[] => (
  rows.map((row) => ({ ...row, source: GRID_TARIFF_SOURCE_FALLBACK }))
);

export type GridTariffFallbackOutcome =
  | { kind: 'store'; entries: GridTariffEntryWithSource[] }
  | { kind: 'keepCache' }
  | { kind: 'fallbackCurrent' }
  | { kind: 'clearStaleFallback' }
  | { kind: 'noData' };

// Decides what to do once every live attempt has failed, given `entries`: the
// rows the saved Fri Nettleie file prices today and tomorrow on, if any.
//  - real cached data covers today, or there are no entries → keep serving it.
//    A real cache from an earlier day yields to the entries, which price each
//    day on its own day type and dated period: the price pipeline would
//    otherwise price every later day on the last cached day while the source
//    stays down;
//  - fallback entries already cached match → keep them (no redundant cache
//    write while the sources stay down);
//  - entries that differ → store them;
//  - fallback data is cached but there are no entries now → on a forced
//    refresh, which a change of grid company starts, clear it so we never
//    serve another operator's tariff; otherwise keep serving it until a fetch
//    replaces it, rather than leave prices without a grid tariff;
//  - nothing cached and no entries → nothing to serve.
export const resolveGridTariffFallback = (
  existingData: Array<{ dateKey?: string; datoId?: string; source?: unknown }> | null,
  entries: GridTariffEntryWithSource[] | null,
  date: Date,
  timeZone: string,
  forceRefresh: boolean,
): GridTariffFallbackOutcome => {
  const existingIsFallback = isGridTariffFallbackData(existingData);
  if (!existingIsFallback && Array.isArray(existingData) && existingData.length > 0) {
    const coversToday = gridTariffDatesOf(existingData).has(getDateKeyInTimeZone(date, timeZone));
    if (coversToday || !entries) return { kind: 'keepCache' };
    return { kind: 'store', entries };
  }
  if (entries) {
    // Compare full content (not just the date) so an org-number change still
    // refreshes, while an unchanged day-over-day fallback skips the flash write.
    if (existingIsFallback && JSON.stringify(existingData) === JSON.stringify(entries)) {
      return { kind: 'fallbackCurrent' };
    }
    return { kind: 'store', entries };
  }
  if (!existingIsFallback) return { kind: 'noData' };
  return forceRefresh ? { kind: 'clearStaleFallback' } : { kind: 'keepCache' };
};
