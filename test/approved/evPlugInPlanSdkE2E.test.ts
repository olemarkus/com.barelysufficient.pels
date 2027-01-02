/**
 * SDK-boundary e2e: a charging task that exists before the car is plugged in books
 * the same quarters as one created afterwards.
 *
 * The task is there in the morning, with the car at its target. The car is then
 * driven and plugged in. The charger has already reached 16 A, and starts by itself
 * at 6 A; a car that has just been plugged in draws almost nothing for the first
 * seconds, which says nothing about what it will take.
 * The home is in `zaptecTeslaHome.ts`; assertions read the saved plan.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { leaveHome, startHome, TOP_QUARTER_KWH, useHomeClock } from './zaptecTeslaHome';

// Midnight in Stockholm. Times below are hours from here.
const MIDNIGHT = Date.UTC(2026, 0, 2, 23);

// Falls through the night to its lowest quarters at 03:15, and is dear again from 04:00.
const fallingPrice = (hour: number): number => {
  if (hour < 0 || hour >= 4) return 3;
  return hour >= 3.25 ? 2 : 2.8 - hour / 5;
};

// The two cheapest quarters come first; the next cheapest stands alone at 03:00.
const splitPrice = (hour: number): number => {
  if (hour >= 2 && hour < 2.5) return 1;
  if (hour >= 2.5 && hour < 3) return 1.2;
  return hour === 3 ? 1.1 : 3;
};

describe('charging task planned at plug-in', () => {
  beforeEach(useHomeClock);
  afterEach(leaveHome);

  it('books the quarters a task created after the plug-in books', async () => {
    const home = await startHome({ midnightMs: MIDNIGHT, startHour: -8, percent: 80, priceAt: fallingPrice });
    await home.addTask();
    await home.advanceMinutes(3);
    expect(home.bookings()).toEqual([]);

    home.driveTo(69);
    await home.advanceMinutes(5);
    home.plugIn();
    await home.advanceMinutes(3);
    const atPlugIn = home.bookings();
    await home.advanceMinutes(60);
    const afterHourlyReplan = home.bookings();
    // Another ready time and back again makes a new task, with the charger paused.
    await home.addTask('06:45');
    await home.advanceMinutes(1);
    await home.addTask();
    await home.advanceMinutes(3);
    const createdAfterwards = home.bookings();

    // 11 percentage points is 8.25 kWh: three quarters at 16 A, eight at 6 A.
    expect(createdAfterwards.map(({ hour }) => hour)).toEqual([3.25, 3.5, 3.75]);
    for (const { kWh } of createdAfterwards.slice(0, 2)) expect(kWh).toBeCloseTo(TOP_QUARTER_KWH, 2);
    expect({ atPlugIn, afterHourlyReplan })
      .toEqual({ atPlugIn: createdAfterwards, afterHourlyReplan: createdAfterwards });
  });

  it('joins a quarter added after a second drive to the charging run', async () => {
    const home = await startHome({ midnightMs: MIDNIGHT, startHour: -8, percent: 80, priceAt: splitPrice });
    await home.addTask();
    home.driveTo(73);
    await home.advanceMinutes(5);
    home.plugIn();
    await home.advanceMinutes(3);
    expect(home.bookings().map(({ hour }) => hour)).toEqual([2, 2.25]);

    await home.advanceMinutes(60);
    home.driveTo(69);
    await home.advanceMinutes(5);
    home.plugIn();
    await home.advanceMinutes(60);
    expect(home.bookings().map(({ hour }) => hour)).toEqual([2, 2.25, 2.5]);
  });
});
