import type { HttpResponse } from '../../lib/utils/httpRequest';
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


/** A response at the runtime HTTP boundary (`lib/utils/httpRequest.ts`). */
export function swedenSpotResponse(body: string | null, status = 200): HttpResponse {
  const text = body ?? '';
  return {
    status,
    ok: status === 200,
    statusText: '',
    headers: { get: () => null },
    text: async () => text,
    json: async () => JSON.parse(text) as unknown,
  };
}
