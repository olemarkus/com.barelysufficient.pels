import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';
import type { ApplianceCapacityRead } from '../ports/appliance';

const MINUTE_MS = 60_000;

/**
 * The draw the capacity gate assumes a program starts with, and nothing else
 * uses: its first heating comes early, about 2 kW for up to 30 minutes.
 */
const ASSUMED_FIRST_HEATING = { kw: 2, minutes: 30 } as const;

/**
 * Whether the capacity period lets a program start or resume now: the room
 * the planner projects for it covers the part of the assumed first heating
 * that falls in this period. With Capacity limit off nothing holds it back;
 * without the planner's judgement nothing starts early.
 */
export function capacityAdmitsStart(capacity: ApplianceCapacityRead, nowMs: number): boolean {
  if (capacity.kind !== 'room') return capacity.kind === 'no_limit';
  const minutesLeft = Math.max(0, (capacity.periodEndMs - nowMs) / MINUTE_MS);
  return capacity.roomKWh >= (ASSUMED_FIRST_HEATING.kw * Math.min(ASSUMED_FIRST_HEATING.minutes, minutesLeft)) / 60;
}

/**
 * The average price over a program of `programMinutes` that starts at
 * `startMs`, as a flat load, or `undefined` when the price horizon does not
 * cover all of it.
 */
export function averagePriceAt(
  prices: readonly PriceHorizonEntry[], programMinutes: number, startMs: number,
): number | undefined {
  const endMs = startMs + programMinutes * MINUTE_MS;
  let coveredMs = 0;
  let weighted = 0;
  for (const period of prices) {
    const overlapMs = Math.min(endMs, period.endMs) - Math.max(startMs, period.startMs);
    if (overlapMs <= 0) continue;
    coveredMs += overlapMs;
    weighted += period.price * overlapMs;
  }
  return coveredMs >= endMs - startMs ? weighted / coveredMs : undefined;
}

/**
 * The starts worth pricing between `fromMs` and `latestStartMs`. Prices are
 * constant within a period, so the average changes direction only where the
 * program's start or end meets a period boundary.
 */
function candidateStarts(
  prices: readonly PriceHorizonEntry[], programMinutes: number, fromMs: number, latestStartMs: number,
): number[] {
  const programMs = programMinutes * MINUTE_MS;
  const boundaries = prices.flatMap(({ startMs, endMs }) => [startMs, endMs, startMs - programMs, endMs - programMs]);
  const inRange = boundaries.filter((atMs) => atMs > fromMs && atMs < latestStartMs);
  return [...new Set([fromMs, ...inRange, latestStartMs])].sort((a, b) => a - b);
}

export type ApplianceStartChoice =
  | { kind: 'start_now'; reason: 'cheapest' | 'latest_start' }
  /**
   * `plannedStartMs`: the cheapest start, or `null` while prices do not yet
   * cover the program from the latest start, and while the cheapest start is
   * now and the capacity period has no room (it starts as soon as there is).
   */
  | { kind: 'wait'; plannedStartMs: number | null; reason: 'cheaper_later' | 'prices_incomplete' | 'capacity' };

/**
 * When to start a program that must be done by its ready-by time. The latest
 * start (ready-by less the program length) always wins. Before it, the start
 * with the cheapest average price over the whole program is chosen once
 * prices cover every start up to the latest one, and taken now only when the
 * capacity period admits it. Called again every tick, so a start chosen later
 * can move as prices arrive.
 */
export function chooseApplianceStart(
  nowMs: number,
  latestStartMs: number,
  programMinutes: number,
  prices: readonly PriceHorizonEntry[],
  capacity: ApplianceCapacityRead,
): ApplianceStartChoice {
  if (nowMs >= latestStartMs) return { kind: 'start_now', reason: 'latest_start' };
  const priced = candidateStarts(prices, programMinutes, nowMs, latestStartMs)
    .map((startMs) => ({ startMs, price: averagePriceAt(prices, programMinutes, startMs) }));
  if (priced.some(({ price }) => price === undefined)) {
    return { kind: 'wait', plannedStartMs: null, reason: 'prices_incomplete' };
  }
  // Earliest of equal prices: the sooner a program is done, the better.
  const cheapest = priced.reduce((best, next) => ((next.price ?? 0) < (best.price ?? 0) - 1e-9 ? next : best));
  if (cheapest.startMs > nowMs) return { kind: 'wait', plannedStartMs: cheapest.startMs, reason: 'cheaper_later' };
  return capacityAdmitsStart(capacity, nowMs)
    ? { kind: 'start_now', reason: 'cheapest' }
    : { kind: 'wait', plannedStartMs: null, reason: 'capacity' };
}
