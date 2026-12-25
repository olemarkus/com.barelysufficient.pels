import { describe, expect, it } from 'vitest';
import {
  averagePriceAt, chooseApplianceStart, readApplianceRoom,
} from '../../lib/appliance/applianceStartChooser';
import type {
  ApplianceAdmissionRequest, ApplianceAdmissionVerdict, ApplianceRoomRead,
} from '../../lib/ports/appliance';
import type { PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';

const HOUR = 3_600_000;
const at = (hour: number, minute = 0) => Date.UTC(2026, 0, 10, hour, minute);
const PROGRAM = 180;

/** Hourly prices from `fromHour`, one per entry. */
const hourly = (fromHour: number, prices: number[]): PriceHorizonEntry[] => prices.map((price, index) => ({
  startMs: at(fromHour) + index * HOUR, endMs: at(fromHour) + (index + 1) * HOUR, price, moneyPrice: price,
}));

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
    expect(chooseApplianceStart(at(20), at(20) + 8 * HOUR, PROGRAM, prices, 'admitted'))
      .toEqual({ kind: 'wait', plannedStartMs: at(20) + 5 * HOUR, reason: 'cheaper_later' });
    expect(chooseApplianceStart(at(20) + 5 * HOUR, at(20) + 8 * HOUR, PROGRAM, prices, 'admitted'))
      .toEqual({ kind: 'start_now', reason: 'cheapest' });
  });

  it('prices the program, not its first half hour', () => {
    // A cheap first hour followed by dear ones loses to an even stretch.
    const prices = hourly(20, [1, 9, 9, 3, 3, 3]);
    expect(chooseApplianceStart(at(20), at(23), PROGRAM, prices, 'admitted'))
      .toEqual({ kind: 'wait', plannedStartMs: at(23), reason: 'cheaper_later' });
  });

  it('takes the earliest of equal windows', () => {
    expect(chooseApplianceStart(at(20), at(22), PROGRAM, hourly(20, [2, 2, 2, 2, 2]), 'admitted'))
      .toEqual({ kind: 'start_now', reason: 'cheapest' });
  });

  it('waits while prices do not cover the program from the latest start', () => {
    expect(chooseApplianceStart(at(20), at(22), PROGRAM, hourly(20, [2, 2, 2, 2]), 'admitted'))
      .toEqual({ kind: 'wait', plannedStartMs: null, reason: 'prices_incomplete' });
  });

  it('starts at the latest start whatever the prices and the capacity say', () => {
    expect(chooseApplianceStart(at(4), at(4), PROGRAM, [], 'waiting'))
      .toEqual({ kind: 'start_now', reason: 'latest_start' });
  });

  it('takes a cheapest start now only once the planner admits it', () => {
    const prices = hourly(20, [1, 1, 1, 1, 3]);
    expect(chooseApplianceStart(at(20), at(22), PROGRAM, prices, 'waiting'))
      .toEqual({ kind: 'wait', plannedStartMs: null, reason: 'capacity' });
    expect(chooseApplianceStart(at(20), at(22), PROGRAM, prices, 'unjudged'))
      .toEqual({ kind: 'wait', plannedStartMs: null, reason: 'room_check' });
    expect(chooseApplianceStart(at(20), at(22), PROGRAM, prices, 'admitted'))
      .toEqual({ kind: 'start_now', reason: 'cheapest' });
  });
});

describe('appliance room read', () => {
  const request: ApplianceAdmissionRequest = {
    deviceId: 'dw', name: 'Dishwasher', action: 'start', sinceMs: at(20), maximumW: 2000, limitedAtMs: null,
  };
  const judged = (...verdicts: ApplianceAdmissionVerdict[]): ApplianceRoomRead => ({ kind: 'judged', verdicts });

  it('admits with no request, or under price-only control', () => {
    expect(readApplianceRoom(null, { kind: 'unavailable' })).toBe('admitted');
    expect(readApplianceRoom(request, { kind: 'no_limit' })).toBe('admitted');
  });

  it('waits without a measured plan, and on a plan that refused this request', () => {
    expect(readApplianceRoom(request, { kind: 'unavailable' })).toBe('waiting');
    expect(readApplianceRoom(request, judged({ request, admitted: false }))).toBe('waiting');
    expect(readApplianceRoom(request, judged({ request, admitted: true }))).toBe('admitted');
  });

  it('reads a verdict on any other request as no judgement yet', () => {
    expect(readApplianceRoom(request, judged())).toBe('unjudged');
    for (const other of [
      { ...request, sinceMs: at(19) }, { ...request, maximumW: 2500 }, { ...request, action: 'resume' as const },
      { ...request, deviceId: 'other' },
    ]) {
      expect(readApplianceRoom(request, judged({ request: other, admitted: true }))).toBe('unjudged');
    }
  });
});
