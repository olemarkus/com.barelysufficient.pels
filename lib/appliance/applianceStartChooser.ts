import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';
import type { ApplianceAdmissionRequest, ApplianceRoomRead } from '../ports/appliance';

const MINUTE_MS = 60_000;

/**
 * Whether the planner lets a start or resume go now (`notes/appliance-programs.md`):
 * - `admitted`: the latest measured plan admitted this very request, or no
 *   room check applies (no request: no Maximum power, or price-only control);
 * - `waiting`: the plan judged it and found no room, or there is no measured
 *   plan for this period;
 * - `unjudged`: no plan has seen this request yet.
 */
export type ApplianceRoom = 'admitted' | 'waiting' | 'unjudged';

const sameRequest = (left: ApplianceAdmissionRequest, right: ApplianceAdmissionRequest): boolean => (
  left.deviceId === right.deviceId && left.action === right.action && left.sinceMs === right.sinceMs
  && left.maximumW === right.maximumW && left.limitedAtMs === right.limitedAtMs
);

export function readApplianceRoom(request: ApplianceAdmissionRequest | null, room: ApplianceRoomRead): ApplianceRoom {
  if (request === null || room.kind === 'no_limit') return 'admitted';
  if (room.kind === 'unavailable') return 'waiting';
  const verdict = room.verdicts.find((candidate) => sameRequest(candidate.request, request));
  if (verdict === undefined) return 'unjudged';
  return verdict.admitted ? 'admitted' : 'waiting';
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
   * now and the planner has not admitted it (`capacity`: no room;
   * `room_check`: no plan has judged it yet). It starts as soon as it is.
   */
  | {
    kind: 'wait'; plannedStartMs: number | null;
    reason: 'cheaper_later' | 'prices_incomplete' | 'capacity' | 'room_check';
  };

/**
 * When to start a program that must be done by its ready-by time. The latest
 * start (ready-by less the program length) always wins. Before it, the start
 * with the cheapest average price over the whole program is chosen once
 * prices cover every start up to the latest one, and taken now only when the
 * planner admits it (`room`). Called again every tick, so a start chosen
 * later can move as prices arrive.
 */
export function chooseApplianceStart(
  nowMs: number,
  latestStartMs: number,
  programMinutes: number,
  prices: readonly PriceHorizonEntry[],
  room: ApplianceRoom,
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
  if (room === 'admitted') return { kind: 'start_now', reason: 'cheapest' };
  return { kind: 'wait', plannedStartMs: null, reason: room === 'waiting' ? 'capacity' : 'room_check' };
}
