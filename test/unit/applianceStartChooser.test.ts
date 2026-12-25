import { describe, expect, it } from 'vitest';
import {
  averagePriceAt, capacityAdmitsStart, chooseApplianceStart,
} from '../../lib/appliance/applianceStartChooser';
import type { ApplianceCapacityRead } from '../../lib/ports/appliance';
import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const at = (hour: number, minute = 0) => Date.UTC(2026, 0, 10, hour, minute);
const PROGRAM = 180;

/** Hourly prices from `fromHour`, one per entry. */
const hourly = (fromHour: number, prices: number[]): PriceHorizonEntry[] => prices.map((price, index) => ({
  startMs: at(fromHour) + index * HOUR, endMs: at(fromHour) + (index + 1) * HOUR, price, moneyPrice: price,
}));

const room = (nowMs: number, roomKWh: number): ApplianceCapacityRead => ({
  kind: 'room', periodEndMs: Math.floor(nowMs / HOUR) * HOUR + HOUR, roomKWh,
});

describe('appliance start chooser', () => {
  it('prices the whole program as a flat load over the periods it spans, and nothing it cannot cover', () => {
    const prices = hourly(20, [1, 3, 2]);
    expect(averagePriceAt(prices, 120, at(20, 30))).toBeCloseTo((0.5 * 1 + 3 + 0.5 * 2) / 2);
    expect(averagePriceAt(prices, 120, at(21, 30))).toBeUndefined();
  });

  it('waits for the cheapest window across midnight', () => {
    // Prices 20:00 to 07:00. Ready by 07:00 with a 180 min program: latest start 04:00.
    // The cheapest three hours are 01:00 to 04:00.
    const prices = hourly(20, [5, 5, 4, 4, 3, 2, 1, 2, 4, 5, 5]);
    expect(chooseApplianceStart(at(20), at(20) + 8 * HOUR, PROGRAM, prices, { kind: 'no_limit' }))
      .toEqual({ kind: 'wait', plannedStartMs: at(20) + 5 * HOUR, reason: 'cheaper_later' });
    expect(chooseApplianceStart(at(20) + 5 * HOUR, at(20) + 8 * HOUR, PROGRAM, prices, { kind: 'no_limit' }))
      .toEqual({ kind: 'start_now', reason: 'cheapest' });
  });

  it('prices the program, not its first half hour', () => {
    // A cheap first hour followed by dear ones loses to an even stretch.
    const prices = hourly(20, [1, 9, 9, 3, 3, 3]);
    expect(chooseApplianceStart(at(20), at(23), PROGRAM, prices, { kind: 'no_limit' }))
      .toEqual({ kind: 'wait', plannedStartMs: at(23), reason: 'cheaper_later' });
  });

  it('takes the earliest of equal windows', () => {
    expect(chooseApplianceStart(at(20), at(22), PROGRAM, hourly(20, [2, 2, 2, 2, 2]), { kind: 'no_limit' }))
      .toEqual({ kind: 'start_now', reason: 'cheapest' });
  });

  it('waits while prices do not cover the program from the latest start', () => {
    expect(chooseApplianceStart(at(20), at(22), PROGRAM, hourly(20, [2, 2, 2, 2]), { kind: 'no_limit' }))
      .toEqual({ kind: 'wait', plannedStartMs: null, reason: 'prices_incomplete' });
  });

  it('starts at the latest start whatever the prices and the capacity say', () => {
    expect(chooseApplianceStart(at(4), at(4), PROGRAM, [], { kind: 'unavailable' }))
      .toEqual({ kind: 'start_now', reason: 'latest_start' });
  });

  it('holds a cheapest start late in an hour with a tight budget', () => {
    const nowMs = at(21, 50);
    const prices = hourly(21, [1, 1, 1, 1, 3]);
    // 0.15 kWh of room; the assumed heating's 10 minutes here need 0.33.
    expect(chooseApplianceStart(nowMs, at(22), PROGRAM, prices, room(nowMs, 0.15)))
      .toEqual({ kind: 'wait', plannedStartMs: null, reason: 'capacity' });
    // With room the same start goes.
    expect(chooseApplianceStart(nowMs, at(22), PROGRAM, prices, room(nowMs, 2)))
      .toEqual({ kind: 'start_now', reason: 'cheapest' });
  });

  it('admits on the room covering the assumed heating that falls in this period', () => {
    const nowMs = at(21, 30);
    // 30 min left: the assumed heating needs 2 * 0.5 = 1 kWh.
    expect(capacityAdmitsStart(room(nowMs, 1), nowMs)).toBe(true);
    expect(capacityAdmitsStart(room(nowMs, 0.9), nowMs)).toBe(false);
    expect(capacityAdmitsStart({ kind: 'no_limit' }, nowMs)).toBe(true);
    expect(capacityAdmitsStart({ kind: 'unavailable' }, nowMs)).toBe(false);
    // 5 min left: the assumed heating's 5 minutes here need 0.17 kWh.
    expect(capacityAdmitsStart(room(nowMs, 0.2), nowMs + 25 * MINUTE)).toBe(true);
    expect(capacityAdmitsStart(room(nowMs, 0.1), nowMs + 25 * MINUTE)).toBe(false);
  });
});
