import { describe, expect, it } from 'vitest';
import { bookContinuousHeating, isRoomHeatingGoal } from '../../lib/objectives/deferredObjectives/continuousHeating';

const HOUR = 3_600_000;
// One bucket per price; `energy` lists the hours with booked energy.
const hours = (prices: readonly number[], energy: Readonly<Record<number, number>>) => prices.map((price, index) => ({
  id: `${index}`, sourceBucketId: `${index}`, startMs: index * HOUR, endMs: (index + 1) * HOUR, durationHours: 1,
  price, reserve: index === prices.length - 1, current: index === 0, usefulEnergyCapacityKWh: 2,
  plannedUsefulEnergyKWh: energy[index] ?? 0, booked: energy[index] !== undefined,
}));
const booked = (...args: Parameters<typeof bookContinuousHeating>): number[] => bookContinuousHeating(...args)
  .flatMap((bucket, index) => bucket.booked ? [index] : []);

describe('room heating runs in one stretch', () => {
  it('projects the stretch from the first booking to the deadline, including the reserve', () => {
    expect(booked(hours([5, 5, 5, 5, 5], { 1: 2 }), 'not_started', true)).toEqual([1, 2, 3, 4]);
    expect(booked(hours([5, 5, 5, 5, 5], { 1: 2 }), 'started', true)).toEqual([0, 1, 2, 3, 4]);
    expect(booked(hours([5, 5, 5], {}), 'not_started', true)).toEqual([]);
  });

  it('pauses for booked energy at least 15 % cheaper', () => {
    expect(booked(hours([100, 100, 90, 100], { 0: 1, 2: 1 }), 'started', true)).toEqual([0, 1, 2, 3]);
    expect(booked(hours([100, 100, 85, 100], { 0: 1, 2: 1 }), 'started', true)).toEqual([0, 2, 3]);
    // A cheap period without energy ahead is no reason to pause.
    expect(booked(hours([100, 100, 50, 100], { 0: 1 }), 'started', true)).toEqual([0, 1, 2, 3]);
  });

  it('never pauses when the bookings cannot finish the need', () => {
    expect(booked(hours([100, 100, 50, 100], { 0: 1, 2: 1 }), 'started', false)).toEqual([0, 1, 2, 3]);
  });

  it('leaves the booked energy and every other goal alone', () => {
    const buckets = hours([100, 100, 100], { 0: 2 });
    expect(bookContinuousHeating(buckets, 'started', true).map((bucket) => bucket.plannedUsefulEnergyKWh)).toEqual([2, 0, 0]);
    expect(bookContinuousHeating(buckets, 'off', true)).toBe(buckets);
  });

  it('applies to heating below the storage-heater operating point', () => {
    const goal = (targetTemperatureC: number) => ({
      enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC, deadlineAtMs: HOUR,
    } as const);
    expect(isRoomHeatingGoal({ thermalDirection: 'heating' }, goal(34.5))).toBe(true);
    expect(isRoomHeatingGoal({ thermalDirection: 'heating' }, goal(35))).toBe(false);
    expect(isRoomHeatingGoal({ thermalDirection: 'cooling' }, goal(22))).toBe(false);
  });
});
