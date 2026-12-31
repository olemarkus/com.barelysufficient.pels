import { getDateKeyInTimeZone, shiftDateKey } from '../../packages/shared-domain/src/utils/dateUtils';
import {
  shouldUseGridTariffCache,
  type CachedGridTariffEntry,
  type GridTariffEntryWithSource,
} from './gridTariffUtils';
import {
  asFallbackRows,
  buildFriNettleieGridTariffDays,
  friNettleieFileFor,
  resolveGridTariffFallback,
  type GridTariffFallbackOutcome,
} from './gridTariffFallback';
import {
  fetchFriNettleieFile,
  readFriNettleieFile,
  readSavedFriNettleieFile,
  type SavedFriNettleieFile,
} from './friNettleieFetch';
import type { PriceDataStore } from './priceDataStore';
import type { PriceServiceLoggingSinks } from './priceServiceLoggingSinks';

const GRID_TARIFF_FAILURE_REASONS: Record<'keepCache' | 'clearStaleFallback' | 'noData', string> = {
  keepCache: 'Keeping cached tariff data (no live tariff)',
  clearStaleFallback: 'Cleared stale fallback (no live tariff, no saved tariff for current operator)',
  noData: 'No live tariff and no saved tariff for this operator',
};

/** The grid company whose tariff a refresh fetches, and the customer group. */
export type GridTariffRequest = {
  organizationNumber: string;
  tariffGroup: string;
};

type GridTariffStore = Pick<
  PriceDataStore, 'readNettleie' | 'writeNettleie' | 'readFriNettleieFile' | 'writeFriNettleieFile'
>;

/** Whether the combined prices need rebuilding on the stored tariff. */
export type GridTariffRefreshOutcome = 'rebuild' | 'unchanged';

const storeGridTariff = (
  data: Array<Record<string, unknown>>,
  logContext: string,
  store: GridTariffStore,
  sinks: PriceServiceLoggingSinks,
): GridTariffRefreshOutcome => {
  store.writeNettleie(data);
  sinks.structuredLog.info({ event: 'grid_tariff_stored', entryCount: data.length, context: logContext });
  return 'rebuild';
};

/**
 * The rows the saved file prices today and tomorrow on; `null` when it is not
 * `file` for this company, or has no period covering today.
 */
const savedFileRows = (
  saved: SavedFriNettleieFile | null,
  file: string | undefined,
  { organizationNumber, tariffGroup }: GridTariffRequest,
  todayDate: Date,
  timeZone: string,
): GridTariffEntryWithSource[] | null => {
  if (saved?.organizationNumber !== organizationNumber || saved.file !== file) return null;
  const read = readFriNettleieFile(saved.text, getDateKeyInTimeZone(todayDate, timeZone));
  const rows = read.kind === 'tariffs'
    ? buildFriNettleieGridTariffDays(read.tariffs, tariffGroup, todayDate, timeZone)
    : null;
  return rows ? asFallbackRows(rows) : null;
};

type LiveGridTariff =
  | { kind: 'live'; file: string; text: string; rows: Array<Record<string, unknown>> }
  | { kind: 'failed'; file?: string; reason: string };

const fetchLiveGridTariff = async (
  { organizationNumber, tariffGroup }: GridTariffRequest, todayDate: Date, timeZone: string,
): Promise<LiveGridTariff> => {
  const file = friNettleieFileFor(organizationNumber);
  if (file === undefined) return { kind: 'failed', reason: 'no tariff file for this grid company' };
  const fetched = await fetchFriNettleieFile(file, getDateKeyInTimeZone(todayDate, timeZone));
  if (fetched.kind === 'unavailable') return { kind: 'failed', file, reason: fetched.reason };
  const rows = buildFriNettleieGridTariffDays(fetched.tariffs, tariffGroup, todayDate, timeZone);
  return rows
    ? { kind: 'live', file, text: fetched.text, rows }
    : { kind: 'failed', file, reason: 'no period covers today' };
};

/**
 * No live tariff: keep real cached data that covers today; otherwise store the
 * rows the saved file prices today and tomorrow on, so prices still follow the
 * tariff until the source recovers (see `resolveGridTariffFallback`). They are
 * flagged so they never suppress the next live attempt (see
 * `shouldUseGridTariffCache`).
 */
const settleWithoutLiveTariff = (
  request: GridTariffRequest,
  live: Extract<LiveGridTariff, { kind: 'failed' }>,
  todayDate: Date,
  store: GridTariffStore,
  timeZone: string,
  sinks: PriceServiceLoggingSinks,
  forceRefresh: boolean,
): GridTariffRefreshOutcome => {
  const failure = { source: 'fri-nettleie', file: live.file, reason: live.reason };
  const saved = readSavedFriNettleieFile(store.readFriNettleieFile());
  const savedRows = savedFileRows(saved, live.file, request, todayDate, timeZone);
  // Read the stored tariff now, not before the fetch: a refresh that overlapped
  // this one may have stored a live tariff for today meanwhile, and a stale read
  // would let this fallback replace it.
  const stored = store.readNettleie() as CachedGridTariffEntry[] | null;
  // A forced refresh, which a change of grid company starts, with the previous
  // company's file still the saved one: the stored tariff is that company's.
  const storedForPreviousCompany = forceRefresh && saved !== null
    && saved.organizationNumber !== request.organizationNumber;
  const outcome: GridTariffFallbackOutcome = storedForPreviousCompany
    ? { kind: 'clearStaleFallback' }
    : resolveGridTariffFallback(stored, savedRows, todayDate, timeZone, forceRefresh);
  switch (outcome.kind) {
    case 'store':
    case 'fallbackCurrent':
      // Prices follow the saved file, so the live fetch's failure is logged
      // here or nowhere.
      sinks.structuredLog.warn({
        event: 'grid_tariff_saved_file_used', ...failure, ...request,
        savedFetchedAt: saved?.fetchedAt, stored: outcome.kind === 'store',
      });
      // Fallback already matches today: recompute combined prices in memory but
      // skip the redundant cache write while the source stays down.
      if (outcome.kind === 'fallbackCurrent') return 'rebuild';
      return storeGridTariff(
        outcome.entries, ` (saved Fri Nettleie file, fetched ${saved?.fetchedAt ?? 'earlier'}; no live tariff)`,
        store, sinks,
      );
    default:
      sinks.errorLog?.(`Grid tariff: ${GRID_TARIFF_FAILURE_REASONS[outcome.kind]}`, { ...failure, ...request });
      if (outcome.kind !== 'clearStaleFallback') return 'unchanged';
      // Clear it so combined prices don't keep using another operator's tariff.
      store.writeNettleie([]);
      return 'rebuild';
  }
};

/**
 * Fetch the grid company's tariff for today and tomorrow, or keep the cached
 * one while it still covers both: tomorrow's spot prices are priced on
 * tomorrow's tariff, which differs from today's across a weekend or a tariff
 * change.
 *
 * The tariff is the company's Fri Nettleie file, with its dated periods, and
 * the file is saved. While it cannot be fetched, the saved file prices each day
 * on its own day type and period.
 */
export const refreshGridTariff = async (
  request: GridTariffRequest,
  readCurrentCompany: () => string | null,
  store: GridTariffStore,
  timeZone: string,
  sinks: PriceServiceLoggingSinks,
  forceRefresh: boolean,
): Promise<GridTariffRefreshOutcome> => {
  const todayDate = new Date();
  const today = getDateKeyInTimeZone(todayDate, timeZone);
  const tomorrow = shiftDateKey(today, 1);
  const stored = store.readNettleie() as CachedGridTariffEntry[] | null;
  if (!forceRefresh && shouldUseGridTariffCache(stored, { today, tomorrow })) return 'rebuild';

  const live = await fetchLiveGridTariff(request, todayDate, timeZone);
  // The owner chose another grid company, or cleared it, while the source
  // answered: the stored tariff is not this refresh's to change, and the refresh
  // their change started settles it.
  if (readCurrentCompany() !== request.organizationNumber) return 'unchanged';
  if (live.kind === 'failed') {
    return settleWithoutLiveTariff(request, live, todayDate, store, timeZone, sinks, forceRefresh);
  }
  store.writeFriNettleieFile({
    organizationNumber: request.organizationNumber,
    file: live.file,
    text: live.text,
    fetchedAt: todayDate.toISOString(),
  });
  return storeGridTariff(live.rows, ` (Fri Nettleie ${live.file})`, store, sinks);
};
