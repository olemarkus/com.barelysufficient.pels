import { describe, expect, test, vi } from 'vitest';
import type { Mock } from 'vitest';
import {
  combinedPriceDataFromStore,
  flattenAllHours,
} from '../../lib/price/priceStore';
import { createCombinedPricesReader } from '../../lib/price/combinedPricesReader';
import type { CombinedPricesV2 } from '../../lib/price/priceTypes';
import type { PriceDataStore } from '../../lib/price/priceDataStore';
import { partialDouble } from '../helpers/partialDouble';

const TZ = 'Europe/Oslo';

// Each call builds a fresh reader (instance-scoped refetch guard) — equivalent
// to the production singleton for non-re-entrant reads. The re-entrancy test
// below deliberately reuses one reader instance.
const readStore = (settings: CombinedStoreStub, requestRefetch: () => void, now: Date, tz: string) =>
  createCombinedPricesReader(asPriceDataStore(settings), requestRefetch).readStore(now, tz);

const buildStore = (): CombinedPricesV2 => ({
  version: 2,
  days: {
    '2026-05-09': { hours: [{ startsAt: '2026-05-08T22:00:00.000Z', total: 1, isCheap: false, isExpensive: false }] },
    '2026-05-10': { hours: [{ startsAt: '2026-05-09T22:00:00.000Z', total: 2, isCheap: false, isExpensive: false }] },
    '2026-05-11': { hours: [{ startsAt: '2026-05-10T22:00:00.000Z', total: 3, isCheap: false, isExpensive: false }] },
  },
  avgPrice: 2,
  lowThreshold: 1,
  highThreshold: 3,
  priceScheme: 'norway',
  priceUnit: 'NOK/kWh',
  lastFetched: '2026-05-10T00:00:00.000Z',
});

/** The three price-data-store members the reader uses, spied, each with its own signature. */
type CombinedStoreStub = {
  readCombinedRaw: Mock<PriceDataStore['readCombinedRaw']>;
  writeCombined: Mock<PriceDataStore['writeCombined']>;
  clearCombined: Mock<PriceDataStore['clearCombined']>;
};

const asPriceDataStore = (stub: CombinedStoreStub): PriceDataStore => partialDouble<PriceDataStore>(stub);

/**
 * A LIVE store double: a write is visible to the next read, as the real price
 * cache is.
 */
const buildSettings = (initial: unknown): CombinedStoreStub => {
  let value = initial;
  return {
    readCombinedRaw: vi.fn(() => value),
    writeCombined: vi.fn((next) => { value = next; }),
    clearCombined: vi.fn(() => { value = null; }),
  };
};

describe('readStore', () => {
  test('returns the V2 store, pruned in place', () => {
    const settings = buildSettings({ ...buildStore(), days: { ...buildStore().days, '2026-05-01': { hours: [] } } });
    const requestRefetch = vi.fn();
    const result = readStore(settings, requestRefetch, new Date('2026-05-10T12:00:00.000Z'), TZ);
    expect(result).not.toBeNull();
    expect(Object.keys(result!.days).sort()).toEqual(['2026-05-09', '2026-05-10', '2026-05-11']);
    expect(requestRefetch).not.toHaveBeenCalled();
  });

  // Regression for #646 review: a malformed-but-versioned payload like
  // `{ version: 2, days: { '...': null } }` previously passed `isCombinedPricesV2`
  // and then crashed `flattenAllHours` when it dereferenced `day.hours`.
  test('treats malformed V2 day entries as non-V2 and triggers recovery', () => {
    const settings = buildSettings({
      version: 2,
      days: { '2026-05-10': null },
      avgPrice: 1, lowThreshold: 0, highThreshold: 2,
      priceScheme: 'norway', priceUnit: 'NOK/kWh',
    });
    const requestRefetch = vi.fn();
    const result = readStore(settings, requestRefetch, new Date('2026-05-10T12:00:00.000Z'), TZ);
    expect(result).toBeNull();
    expect(settings.clearCombined).toHaveBeenCalledTimes(1);
    expect(requestRefetch).toHaveBeenCalledTimes(1);
  });

  test('treats V2 payload missing top-level metadata as non-V2', () => {
    const settings = buildSettings({ version: 2, days: {} });
    const requestRefetch = vi.fn();
    const result = readStore(settings, requestRefetch, new Date('2026-05-10T12:00:00.000Z'), TZ);
    expect(result).toBeNull();
    expect(requestRefetch).toHaveBeenCalledTimes(1);
  });

  test('drops a pre-V2 payload and requests a refetch, like a malformed one', () => {
    const legacy = {
      prices: [{ startsAt: '2026-05-09T22:00:00.000Z', total: 2, isCheap: false, isExpensive: false }],
      avgPrice: 2,
      lowThreshold: 1,
      highThreshold: 3,
      priceScheme: 'norway',
      priceUnit: 'NOK/kWh',
    };
    const settings = buildSettings(legacy);
    const requestRefetch = vi.fn();
    const result = readStore(settings, requestRefetch, new Date('2026-05-10T12:00:00.000Z'), TZ);

    expect(result).toBeNull();
    expect(settings.writeCombined).not.toHaveBeenCalled();
    expect(settings.clearCombined).toHaveBeenCalledTimes(1);
    expect(requestRefetch).toHaveBeenCalledTimes(1);
  });

  test('returns null and does not refetch when settings is null', () => {
    const settings = buildSettings(null);
    const requestRefetch = vi.fn();
    const result = readStore(settings, requestRefetch, new Date('2026-05-10T12:00:00.000Z'), TZ);
    expect(result).toBeNull();
    expect(settings.writeCombined).not.toHaveBeenCalled();
    expect(settings.clearCombined).not.toHaveBeenCalled();
    expect(requestRefetch).not.toHaveBeenCalled();
  });

  test('refetch guard prevents re-entrant refetch when malformed payload triggers it', () => {
    // A truly malformed payload (not V2 and not V1-shaped) must still drop and
    // request a refetch. The guard prevents recursion if the refetcher reads
    // synchronously.
    // NOT the live double: the recovery path writes `null` before it calls the
    // refetcher, so a live read would answer the re-entrant call with `null`
    // and return early — `guardedRequestRefetch` would never be re-entered and
    // this test would pass whether or not the guard existed. Answering the
    // malformed payload every time is what drives the re-entrant read back
    // into the refetch, leaving the guard as the only thing ending it.
    const settings: CombinedStoreStub = {
      readCombinedRaw: vi.fn(() => ({ unrelated: 'shape' })),
      writeCombined: vi.fn(),
      clearCombined: vi.fn(),
    };
    // Re-entrancy must go through the SAME reader instance for the guard to
    // engage (it is instance-scoped); production shares one reader on AppContext.
    const requestRefetch = vi.fn(() => {
      reader.readStore(new Date('2026-05-10T12:00:00.000Z'), TZ);
    });
    const reader = createCombinedPricesReader(asPriceDataStore(settings), requestRefetch);
    reader.readStore(new Date('2026-05-10T12:00:00.000Z'), TZ);
    expect(requestRefetch).toHaveBeenCalledTimes(1);
  });
});

describe('flatten helpers', () => {
  test('flattenAllHours concatenates and sorts', () => {
    const flat = flattenAllHours(buildStore());
    expect(flat.map((h) => h.total)).toEqual([1, 2, 3]);
  });

  test('combinedPriceDataFromStore preserves lastFetched and priceUnit', () => {
    const data = combinedPriceDataFromStore(buildStore());
    expect(data?.lastFetched).toBe('2026-05-10T00:00:00.000Z');
    expect(data?.priceUnit).toBe('NOK/kWh');
    expect(data?.prices).toHaveLength(3);
  });
});
