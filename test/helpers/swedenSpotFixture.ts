import {
  getDateKeyStartMs, shiftDateKey,
} from '../../packages/shared-domain/src/utils/dateUtils';

export const SWEDEN_TEST_TIME_ZONE = 'Europe/Stockholm';

/** Synthetic day-ahead prices in the Elpriset just nu response shape. */
export function swedenSpotFixture(
  dateKey: string, minutes: 15 | 60 = 15, priceAtIndex: (index: number) => number = () => 1,
) {
  const startMs = getDateKeyStartMs(dateKey, SWEDEN_TEST_TIME_ZONE);
  const endMs = getDateKeyStartMs(shiftDateKey(dateKey, 1), SWEDEN_TEST_TIME_ZONE);
  const stepMs = minutes * 60_000;
  return Array.from({ length: (endMs - startMs) / stepMs }, (_, index) => ({
    SEK_per_kWh: priceAtIndex(index),
    time_start: new Date(startMs + index * stepMs).toISOString(),
    time_end: new Date(startMs + (index + 1) * stepMs).toISOString(),
  }));
}


/** A one-chunk response at the injected global-fetch boundary. */
export function swedenSpotResponse(text: string | null, status = 200) {
  let consumed = false;
  const read = async () => {
    if (consumed || text === null) return { done: true };
    consumed = true;
    return { done: false, value: new TextEncoder().encode(text) };
  };
  const cancel = async () => { consumed = true; };
  return { status, ok: status === 200, body: text === null ? null : { cancel, getReader: () => ({ read, cancel }) } };
}
