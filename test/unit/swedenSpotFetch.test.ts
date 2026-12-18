import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchSwedenSpotDay, parseSwedenSpotDay, readSwedenSpotCache } from '../../lib/price/swedenSpotFetch';
import { swedenSpotFixture, swedenSpotResponse } from '../helpers/swedenSpotFixture';
import { stubHttpRequest } from '../helpers/httpRequestStub';
import { HttpResponseTooLargeError } from '../../lib/utils/httpRequest';

const DAY = '2026-12-08';

describe('Swedish day-ahead spot boundary', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['2026-03-29', 15, 92], [DAY, 15, 96], ['2026-10-25', 15, 100],
    ['2025-03-30', 60, 23], ['2025-01-15', 60, 24], ['2024-10-27', 60, 25],
  ] as const)('retains every published interval on %s (%i min, %i periods)', (dateKey, duration, count) => {
    const fixture = swedenSpotFixture(dateKey, duration, (index) => index - 1);
    const day = parseSwedenSpotDay(fixture, dateKey);
    expect(day).toHaveLength(count);
    expect(day?.[0]).toEqual({
      startsAtMs: Date.parse(fixture[0].time_start), durationMinutes: duration, spotPriceExVat: -1,
    });
    expect(readSwedenSpotCache({ area: 'SE3', days: { [dateKey]: day } }))
      .toEqual({ area: 'SE3', days: { [dateKey]: day } });
  });

  it('keeps the two fall-back occurrences of the same local clock time as separate periods', () => {
    const dateKey = '2026-10-25';
    const fixture = swedenSpotFixture(dateKey);
    fixture[8] = { SEK_per_kWh: 1, time_start: '2026-10-25T02:00:00+02:00', time_end: '2026-10-25T02:15:00+02:00' };
    fixture[12] = { SEK_per_kWh: 2, time_start: '2026-10-25T02:00:00+01:00', time_end: '2026-10-25T02:15:00+01:00' };
    const day = parseSwedenSpotDay(fixture, dateKey);
    expect(day?.[8]).toMatchObject({ startsAtMs: Date.parse('2026-10-25T00:00:00Z'), spotPriceExVat: 1 });
    expect(day?.[12]).toMatchObject({ startsAtMs: Date.parse('2026-10-25T01:00:00Z'), spotPriceExVat: 2 });
  });

  it('rejects incomplete, duplicate, wrong-day or invalid intervals instead of filling missing prices', () => {
    const fixture = swedenSpotFixture(DAY);
    const [first, ...rest] = fixture;
    for (const invalid of [
      rest, [fixture[1], ...rest], [...rest, null], [{ ...first, SEK_per_kWh: '1' }, ...rest],
      [{ ...first, SEK_per_kWh: Number.POSITIVE_INFINITY }, ...rest],
      [{ ...first, time_start: first.time_start.replace(/Z$/, '') }, ...rest],
      [{ ...first, time_end: first.time_start }, ...rest],
      swedenSpotFixture('2026-12-09'),
    ]) expect(parseSwedenSpotDay(invalid, DAY)).toBeNull();
    expect(parseSwedenSpotDay([...fixture].reverse(), DAY)).toEqual(parseSwedenSpotDay(fixture, DAY));
  });

  it('distinguishes not published from a failed provider read', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(swedenSpotResponse('', 404))
      .mockResolvedValueOnce(swedenSpotResponse('', 503));
    stubHttpRequest(request);
    await expect(fetchSwedenSpotDay(DAY, 'SE3')).resolves.toEqual({ kind: 'not_published' });
    await expect(fetchSwedenSpotDay(DAY, 'SE3')).resolves.toMatchObject({
      kind: 'unavailable', error: expect.objectContaining({ message: expect.stringContaining('HTTP 503') }),
    });
    expect(request).toHaveBeenCalledWith(
      'https://www.elprisetjustnu.se/api/v1/prices/2026/12-08_SE3.json',
      expect.objectContaining({ rejectRedirects: true, maxBodyBytes: 128 * 1024, signal: expect.any(AbortSignal) }),
    );
  });

  it('reads a response over the size cap as unavailable', async () => {
    stubHttpRequest(vi.fn().mockRejectedValue(new HttpResponseTooLargeError(128 * 1024)));
    await expect(fetchSwedenSpotDay(DAY, 'SE3')).resolves.toMatchObject({
      kind: 'unavailable', error: expect.objectContaining({ message: expect.stringContaining('response limit') }),
    });
  });
});
