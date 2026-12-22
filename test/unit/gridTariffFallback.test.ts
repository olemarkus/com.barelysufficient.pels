import {
  describe, it, expect,
} from 'vitest';
import {
  GRID_TARIFF_SOURCE_FALLBACK,
  isGridTariffFallbackData,
  shouldUseGridTariffCache,
} from '../../lib/price/gridTariffUtils';
import {
  asFallbackRows, buildFriNettleieGridTariffDays, resolveGridTariffFallback,
} from '../../lib/price/gridTariffFallback';
import type { FriNettleieTariffs } from '../../lib/price/friNettleieTariff';

// Synthetic Fri Nettleie tariffs, as `readFriNettleieTariffs` reads a file, so
// the day/month/hour expansion logic can be tested deterministically.
const TARIFFS_BY_ORGNR: Record<string, FriNettleieTariffs> = {
    '111': {
        Husholdning: [{
          from: '2025-01-01',
          until: '2026-07-01',
          basePrice: 10,
          exceptions: [
            // Weekday daytime peak.
            { hours: [6, 7, 8], price: 20, dayTypes: ['virkedag'] },
            // Winter-only surcharge, all days.
            { hours: [22, 23], price: 5, months: [1, 2] },
            // Public holiday override.
            { hours: [12], price: 99, dayTypes: ['helligdager'] },
          ],
        }, {
          // A tariff change announced for 2026-07-01.
          from: '2026-07-01',
          basePrice: 30,
          exceptions: [],
        }],
    },
    '222': {
        'Hytter og fritidshus': [{ from: '2025-01-01', basePrice: 7, exceptions: [] }],
    },
};

// The fallback rows a saved file with `organizationNumber`'s tariffs gives.
const savedFileRowsFor = (params: {
  organizationNumber: string; tariffGroup: string; date: Date; timeZone: string;
}) => {
  const tariffs = TARIFFS_BY_ORGNR[params.organizationNumber];
  const rows = tariffs && buildFriNettleieGridTariffDays(tariffs, params.tariffGroup, params.date, params.timeZone);
  return rows ? asFallbackRows(rows) : null;
};

// Fri Nettleie rates leave out the Enova fee, which the fallback adds to match NVE.
const ENOVA = 1;

// The fees for the first day the fallback covers: the day of the given date.
const feesByHour = (entries: Array<{ time: number; energyFeeExVat: number; dateKey: string }>): number[] => {
  const fees = new Array<number>(24).fill(Number.NaN);
  for (const entry of entries) {
    if (entry.dateKey === entries[0]?.dateKey) fees[entry.time] = entry.energyFeeExVat;
  }
  return fees;
};

describe('buildFriNettleieGridTariffDays', () => {
  it('expands weekday peak + winter surcharge for a January weekday', () => {
    // 2026-01-05 is a Monday.
    const entries = savedFileRowsFor({
      organizationNumber: '111',
      tariffGroup: 'Husholdning',
      date: new Date('2026-01-05T10:00:00Z'),
      timeZone: 'UTC',
    });
    expect(entries).not.toBeNull();
    // Today and tomorrow, a full day each.
    expect(entries).toHaveLength(48);
    expect(entries!.map((e) => e.time)).toEqual([...Array.from({ length: 24 }, (_, h) => h), ...Array.from({ length: 24 }, (_, h) => h)]);
    expect(entries![24]?.dateKey).toBe('2026-01-06T00:00:00');

    const fees = feesByHour(entries!);
    expect(fees[6]).toBe(20 + ENOVA); // weekday peak
    expect(fees[8]).toBe(20 + ENOVA);
    expect(fees[9]).toBe(10 + ENOVA); // base
    expect(fees[12]).toBe(10 + ENOVA);
    expect(fees[22]).toBe(5 + ENOVA); // winter surcharge
    expect(fees[23]).toBe(5 + ENOVA);

    const first = entries![0];
    expect(first.source).toBe(GRID_TARIFF_SOURCE_FALLBACK);
    expect(first.dateKey).toBe('2026-01-05T00:00:00');
    expect(first.energyFeeIncVat).toBeCloseTo(first.energyFeeExVat * 1.25, 5);
  });

  it('skips the weekday-only peak on a weekend but keeps all-day surcharges', () => {
    // 2026-01-04 is a Sunday.
    const fees = feesByHour(savedFileRowsFor({
      organizationNumber: '111',
      tariffGroup: 'Husholdning',
      date: new Date('2026-01-04T10:00:00Z'),
      timeZone: 'UTC',
    })!);
    expect(fees[6]).toBe(10 + ENOVA); // virkedag exception does not apply on Sunday
    expect(fees[22]).toBe(5 + ENOVA); // months-only exception still applies
  });

  it('prices tomorrow on its own day type', () => {
    // 2026-01-04 is a Sunday, so tomorrow is a Monday with the weekday peak.
    const entries = savedFileRowsFor({
      organizationNumber: '111',
      tariffGroup: 'Husholdning',
      date: new Date('2026-01-04T10:00:00Z'),
      timeZone: 'UTC',
    })!;
    const monday = entries.filter((entry) => entry.dateKey === '2026-01-05T00:00:00');
    expect(feesByHour(monday)[6]).toBe(20 + ENOVA);
    expect(feesByHour(entries)[6]).toBe(10 + ENOVA);
  });

  it('drops the winter surcharge outside its months', () => {
    // 2026-06-01 is a Monday in June (outside the Jan/Feb surcharge window).
    const fees = feesByHour(savedFileRowsFor({
      organizationNumber: '111',
      tariffGroup: 'Husholdning',
      date: new Date('2026-06-01T10:00:00Z'),
      timeZone: 'UTC',
    })!);
    expect(fees[6]).toBe(20 + ENOVA); // weekday peak still applies
    expect(fees[22]).toBe(10 + ENOVA); // surcharge gone in June
  });

  it('prices each day on the period valid that day', () => {
    // 2026-06-30 is a Tuesday; the new tariff applies from tomorrow, 2026-07-01.
    const entries = savedFileRowsFor({
      organizationNumber: '111',
      tariffGroup: 'Husholdning',
      date: new Date('2026-06-30T10:00:00Z'),
      timeZone: 'UTC',
    })!;
    expect(feesByHour(entries)[9]).toBe(10 + ENOVA);
    const july = entries.filter((entry) => entry.dateKey === '2026-07-01T00:00:00');
    expect(feesByHour(july).every((fee) => fee === 30 + ENOVA)).toBe(true);
  });

  it.each([
    { company: 'Elvia', firstPeakHour: 6, peakHours: 16, nightRate: 19.44, dayRate: 32.88 },
    { company: 'BKK', firstPeakHour: 8, peakHours: 12, nightRate: 15.68, dayRate: 39.68 },
  ])('prices all 24 hours on the new $company holiday rate on January 1', ({
    firstPeakHour, peakHours, nightRate, dayRate,
  }) => {
    // Both companies apply their peak rate only on working days.
    const tariffs: FriNettleieTariffs = {
      Husholdning: [{
        from: '2026-01-01',
        until: '2027-01-01',
        basePrice: 10,
        exceptions: [{ hours: [12], price: 20, dayTypes: ['virkedag'] }],
      }, {
        from: '2027-01-01',
        basePrice: nightRate,
        exceptions: [{
          hours: Array.from({ length: peakHours }, (_, offset) => firstPeakHour + offset),
          price: dayRate,
          dayTypes: ['virkedag'],
        }],
      }],
    };
    const rows = buildFriNettleieGridTariffDays(
      tariffs, 'Husholdning', new Date('2026-12-31T12:00:00+01:00'), 'Europe/Oslo',
    )!;
    expect(feesByHour(rows)[12]).toBe(20 + ENOVA);
    const januaryFirst = rows.filter((entry) => entry.dateKey === '2027-01-01T00:00:00');
    expect(januaryFirst.map((entry) => entry.energyFeeExVat)).toEqual(Array(24).fill(nightRate + ENOVA));

    const monday = buildFriNettleieGridTariffDays(
      tariffs, 'Husholdning', new Date('2027-01-04T12:00:00+01:00'), 'Europe/Oslo',
    )!;
    expect(feesByHour(monday)[12]).toBe(dayRate + ENOVA);
  });

  it.each([
    ['2027-03-25', [2, 3, 5]], // Maundy Thursday
    ['2027-03-27', [3, 4]], // Holy Saturday
    ['2027-03-28', [2, 3, 4]], // Easter Sunday
    ['2027-03-29', [2, 3, 5]], // Easter Monday
    ['2027-05-06', [2, 3, 5]], // Ascension Day
    ['2028-05-17', [2, 3, 5]], // Constitution Day
    ['2028-06-05', [2, 3, 5]], // Whit Monday
    ['2028-06-06', [1, 5]], // Ordinary Tuesday
  ])('matches only the applicable day tokens on %s', (date, matchingHours) => {
    const tariffs: FriNettleieTariffs = {
      Husholdning: [{
        from: '2027-01-01',
        basePrice: 10,
        exceptions: ['virkedag', 'helligdager', 'fridag', 'helg', 'ukedag'].map((token, index) => ({
          hours: [index + 1], price: 20, dayTypes: [token],
        })),
      }],
    };
    const rows = buildFriNettleieGridTariffDays(
      tariffs, 'Husholdning', new Date(`${date}T12:00:00Z`), 'Europe/Oslo',
    )!;
    expect(feesByHour(rows).flatMap((fee, hour) => fee === 20 + ENOVA ? [hour] : [])).toEqual(matchingHours);
  });

  it('returns null for a day before any period', () => {
    expect(savedFileRowsFor({
      organizationNumber: '111',
      tariffGroup: 'Husholdning',
      date: new Date('2024-12-31T10:00:00Z'),
      timeZone: 'UTC',
    })).toBeNull();
  });

  it('returns null for an unknown organization number', () => {
    expect(savedFileRowsFor({
      organizationNumber: '999',
      tariffGroup: 'Husholdning',
      date: new Date('2026-01-05T10:00:00Z'),
      timeZone: 'UTC',
    })).toBeNull();
  });

  it('falls back to an available tariff group when the requested one is missing', () => {
    // '222' only files a holiday-home tariff; a household request still resolves.
    const fees = feesByHour(savedFileRowsFor({
      organizationNumber: '222',
      tariffGroup: 'Husholdning',
      date: new Date('2026-01-05T10:00:00Z'),
      timeZone: 'UTC',
    })!);
    expect(fees.every((f) => f === 7 + ENOVA)).toBe(true);
  });
});

describe('resolveGridTariffFallback', () => {
  const date = new Date('2026-01-05T10:00:00Z');
  const savedRows = savedFileRowsFor({
    organizationNumber: '111', tariffGroup: 'Husholdning', date, timeZone: 'UTC',
  });
  const resolve = (
    existingData: Array<{ dateKey?: string; source?: unknown }> | null,
    entries = savedRows,
    forceRefresh = false,
  ) => resolveGridTariffFallback(existingData, entries, date, 'UTC', forceRefresh);

  it('keeps an undated real cache when there is no saved file', () => {
    expect(resolve([{ energyFeeExVat: 11 } as { source?: unknown }], null).kind).toBe('keepCache');
  });

  it('keeps a real cache that covers today over the saved file', () => {
    expect(resolve([{ dateKey: '2026-01-05T00:00:00' }]).kind).toBe('keepCache');
  });

  it('replaces a real cache from an earlier day with the saved file\'s rows for today', () => {
    // Cached Friday and Saturday; on Monday, Monday's own day type and period apply.
    expect(resolve([{ dateKey: '2026-01-02T00:00:00' }, { dateKey: '2026-01-03T00:00:00' }]))
      .toEqual({ kind: 'store', entries: savedRows });
  });

  it('keeps a real cache from an earlier day when there is no saved file', () => {
    expect(resolve([{ dateKey: '2026-01-02T00:00:00' }], null).kind).toBe('keepCache');
  });

  it('stores the saved file\'s rows with nothing cached', () => {
    expect(resolve(null).kind).toBe('store');
  });

  it('keeps existing fallback without rewriting when it already matches today', () => {
    expect(resolve(savedRows).kind).toBe('fallbackCurrent');
  });

  it('clears fallback data on a forced refresh with no saved file for the operator', () => {
    // Fallback cached for one operator, org number switched to another.
    expect(resolve([{ source: GRID_TARIFF_SOURCE_FALLBACK }], null, true).kind).toBe('clearStaleFallback');
  });

  it('keeps fallback data with no saved file until a fetch replaces it', () => {
    // The rows the 3.28.0 snapshot left, on a first boot of a later version
    // with every source down: prices keep the grid tariff meanwhile.
    expect(resolve([{ source: GRID_TARIFF_SOURCE_FALLBACK }], null).kind).toBe('keepCache');
  });

  it('reports noData with nothing cached and no saved file', () => {
    expect(resolve(null, null).kind).toBe('noData');
  });
});

describe('isGridTariffFallbackData', () => {
  it('detects fallback-sourced data', () => {
    expect(isGridTariffFallbackData([{ source: GRID_TARIFF_SOURCE_FALLBACK }])).toBe(true);
  });

  it('rejects real, empty, and null data', () => {
    expect(isGridTariffFallbackData([{ source: 'nve' }])).toBe(false);
    expect(isGridTariffFallbackData([{}])).toBe(false);
    expect(isGridTariffFallbackData([])).toBe(false);
    expect(isGridTariffFallbackData(null)).toBe(false);
  });
});

describe('shouldUseGridTariffCache with fallback data', () => {
  it('never short-circuits NVE retries when the cache is fallback-sourced', () => {
    const fallback = [{ dateKey: '2026-01-05T00:00:00', source: GRID_TARIFF_SOURCE_FALLBACK }];
    expect(shouldUseGridTariffCache(fallback, { today: '2026-01-05', tomorrow: '2026-01-06' })).toBe(false);
  });

  it('uses a real cache covering today and tomorrow and rejects stale real data', () => {
    const real = [{ dateKey: '2026-01-05T00:00:00' }, { dateKey: '2026-01-06T00:00:00' }];
    expect(shouldUseGridTariffCache(real, { today: '2026-01-05', tomorrow: '2026-01-06' })).toBe(true);
    expect(shouldUseGridTariffCache(real, { today: '2026-01-06', tomorrow: '2026-01-07' })).toBe(false);
  });

  it('refetches a real cache that holds only today', () => {
    const todayOnly = [{ dateKey: '2026-01-05T00:00:00' }];
    expect(shouldUseGridTariffCache(todayOnly, { today: '2026-01-05', tomorrow: '2026-01-06' })).toBe(false);
  });
});
