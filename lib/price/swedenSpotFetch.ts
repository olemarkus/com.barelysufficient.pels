import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import {
  isSwedenPriceArea, type SwedenPriceArea,
} from '../../packages/shared-domain/src/settings/swedenPrice';
import {
  getDateKeyStartMs, isCalendarDateKey, shiftDateKey,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { normalizeError } from '../utils/errorUtils';

export const SWEDEN_PRICE_TIME_ZONE = 'Europe/Stockholm';
const MINUTE_MS = 60_000;
// Current Stockholm publication days contain at most 25 hours, in quarter-hour slots.
const MAX_PERIODS_PER_DAY = 100;
const MAX_RESPONSE_BYTES = 128 * 1024;
const SPOT_API_BASE = 'https://www.elprisetjustnu.se/api/v1/prices';
const OFFSET_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export type SwedenSpotPeriod = {
  startsAtMs: number;
  durationMinutes: 15 | 60;
  spotPriceExVat: number;
};
export type SwedenSpotDay = readonly SwedenSpotPeriod[];

export type SwedenSpotCache = {
  area: SwedenPriceArea;
  days: Readonly<Record<string, SwedenSpotDay>>;
};

const isSpotDuration = (value: unknown): value is SwedenSpotPeriod['durationMinutes'] => value === 15 || value === 60;

function readInstant(value: unknown): number {
  if (typeof value !== 'string' || !OFFSET_TIMESTAMP.test(value) || !isCalendarDateKey(value.slice(0, 10))) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function readApiPeriod(raw: unknown): SwedenSpotPeriod | null {
  if (!isUnknownRecord(raw) || !isFiniteNumber(raw.SEK_per_kWh)) return null;
  const startsAtMs = readInstant(raw.time_start);
  const durationMinutes = (readInstant(raw.time_end) - startsAtMs) / MINUTE_MS;
  if (!isSpotDuration(durationMinutes)) return null;
  return { startsAtMs, durationMinutes, spotPriceExVat: raw.SEK_per_kWh };
}

const isStoredPeriod = (value: unknown): value is SwedenSpotPeriod => (
  isUnknownRecord(value) && isFiniteNumber(value.startsAtMs)
  && isSpotDuration(value.durationMinutes) && isFiniteNumber(value.spotPriceExVat)
);

function dayIsComplete(periods: SwedenSpotDay, dateKey: string): boolean {
  const duration = periods[0]?.durationMinutes;
  if (duration === undefined || !isCalendarDateKey(dateKey)) return false;
  const startMs = getDateKeyStartMs(dateKey, SWEDEN_PRICE_TIME_ZONE);
  const endMs = getDateKeyStartMs(shiftDateKey(dateKey, 1), SWEDEN_PRICE_TIME_ZONE);
  const stepMs = duration * MINUTE_MS;
  return endMs - startMs === periods.length * stepMs && periods.every((period, index) => (
    period.startsAtMs === startMs + index * stepMs && period.durationMinutes === duration
  ));
}

/** A day is accepted only as the contiguous published local day. Repeated
 * clock hours on DST days remain distinct because the provider gives offsets. */
export function parseSwedenSpotDay(raw: unknown, dateKey: string): SwedenSpotDay | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PERIODS_PER_DAY) return null;
  const periods = (raw as unknown[]).map(readApiPeriod);
  if (!periods.every((period): period is SwedenSpotPeriod => period !== null)) return null;
  // eslint-disable-next-line functional/immutable-data -- Sort the new parser result.
  periods.sort((left, right) => left.startsAtMs - right.startsAtMs);
  return dayIsComplete(periods, dateKey) ? periods : null;
}

/** Userdata is a persistence boundary too. One damaged day does not retire
 * the other still-valid days recorded for the same bidding area. */
export function readSwedenSpotCache(raw: unknown): SwedenSpotCache | null {
  if (!isUnknownRecord(raw) || !isSwedenPriceArea(raw.area) || !isUnknownRecord(raw.days)) return null;
  const days = Object.entries(raw.days);
  if (days.length > 3) return null;
  const accepted: Array<[string, SwedenSpotDay]> = days.flatMap(([dateKey, value]) => (
    Array.isArray(value) && value.length <= MAX_PERIODS_PER_DAY
      && (value as unknown[]).every(isStoredPeriod) && dayIsComplete(value as SwedenSpotDay, dateKey)
      ? [[dateKey, value as SwedenSpotDay]] : []
  ));
  return { area: raw.area, days: Object.fromEntries(accepted) };
}

export type SwedenSpotDayRead =
  | { kind: 'available'; periods: SwedenSpotDay }
  | { kind: 'not_published' }
  | { kind: 'unavailable'; error: Error };

async function readBoundedBody(response: Awaited<ReturnType<typeof fetch>>): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing Swedish spot price body');
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    const value = chunk.value as Uint8Array;
    bytes += value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('Swedish spot prices exceed the response limit');
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode()) as unknown;
}

export async function fetchSwedenSpotDay(dateKey: string, area: SwedenPriceArea): Promise<SwedenSpotDayRead> {
  const url = `${SPOT_API_BASE}/${dateKey.slice(0, 4)}/${dateKey.slice(5)}_${area}.json`;
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404) return { kind: 'not_published' };
      throw new Error(`Swedish spot prices returned HTTP ${response.status}`);
    }
    const periods = parseSwedenSpotDay(await readBoundedBody(response), dateKey);
    return periods
      ? { kind: 'available', periods }
      : { kind: 'unavailable', error: new Error('Incomplete Swedish spot price day') };
  } catch (error) {
    return { kind: 'unavailable', error: normalizeError(error) };
  }
}
