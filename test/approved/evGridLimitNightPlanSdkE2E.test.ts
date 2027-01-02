/**
 * SDK-boundary e2e: a night's charging task in a home limited only by its grid
 * import limit.
 *
 * The house draws 2.5 kW, so 16 A on three phases fits beside it under 17.25 kW.
 * The task books 16 A in the cheapest quarters, the charger stays off until the
 * first of them and then charges in one run until the car reaches its target.
 * The home is in `zaptecTeslaHome.ts`; assertions read the saved plan and the
 * charger PELS controls.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { leaveHome, startHome, TOP_A, TOP_QUARTER_KWH, useHomeClock } from './zaptecTeslaHome';

// Midnight in Stockholm of the night the car charges in. Times below are hours from here.
const NIGHT = Date.UTC(2026, 0, 2, 23);
const TARGET_PERCENT = 80;

// Dear until midnight and from 05:00, a middle price from 00:00 and from 04:00,
// and the cheapest block from 02:00 to 04:00.
const priceAt = (hour: number): number => {
  if (hour >= 2 && hour < 4) return 2;
  if (hour >= 0 && hour < 5) return 2.5;
  return 3;
};

type Home = Awaited<ReturnType<typeof startHome>>;
type Minute = { hour: number; charging: boolean; amps: number };

const recordUntil = async (home: Home, untilHour: number): Promise<Minute[]> => {
  const minutes: Minute[] = [];
  while (home.hour() < untilHour) {
    const { charging, amps } = home.read();
    minutes.push({ hour: home.hour(), charging, amps });
    await home.advanceMinutes(1);
  }
  return minutes;
};

describe('night charging task under a grid import limit only', () => {
  beforeEach(useHomeClock);
  afterEach(leaveHome);

  it.each([
    {
      // 26 percentage points is 19.5 kWh: seven quarters at 16 A and a little more.
      name: 'a need the cheapest block holds stays inside it',
      plugInHour: 1.1, percent: 54, firstBookedHour: 2, lastBookedHour: 3.75, lastBookingKWh: 0.18, untilHour: 4,
    },
    {
      // 68 percentage points is 51 kWh: the cheapest block and most of the middle-priced quarters.
      name: 'a larger need adds the middle-priced quarters and never the dear evening',
      plugInHour: -0.9, percent: 12, firstBookedHour: 0, lastBookedHour: 4.5, lastBookingKWh: 1.32, untilHour: 4.75,
    },
  ])('books 16 A in the cheapest quarters and charges there in one run: $name', async ({
    plugInHour, percent, firstBookedHour, lastBookedHour, lastBookingKWh, untilHour,
  }) => {
    const home = await startHome({ midnightMs: NIGHT, startHour: plugInHour - 0.1, percent, priceAt });
    await home.addTask();
    home.plugIn();
    await home.advanceMinutes(3);

    // One unbroken run of quarters, each at the charger's 16 A, the last one holding the rest.
    const booked = home.bookings();
    const quarterCount = (lastBookedHour - firstBookedHour) * 4 + 1;
    expect(booked.map((booking) => booking.hour))
      .toEqual(Array.from({ length: quarterCount }, (_, index) => firstBookedHour + index / 4));
    for (const booking of booked.slice(0, -1)) expect(booking.kWh).toBeCloseTo(TOP_QUARTER_KWH, 2);
    expect(booked.at(-1)?.kWh).toBeCloseTo(lastBookingKWh, 1);

    const minutes = await recordUntil(home, untilHour);
    expect(home.read().percent).toBeGreaterThanOrEqual(TARGET_PERCENT);

    // Off until the first booked quarter, then one run: the charger starts once and
    // is at 16 A from the second booked quarter until the car reaches its target.
    const beforeRun = minutes.filter((minute) => minute.hour < firstBookedHour);
    expect(beforeRun.length).toBeGreaterThan(0);
    expect(beforeRun.every((minute) => !minute.charging)).toBe(true);
    const starts = minutes.filter((minute, index) => minute.charging && !minutes[index - 1]?.charging);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.hour).toBeLessThan(firstBookedHour + 2 / 60);
    const lastChargingHour = Math.max(...minutes.filter((minute) => minute.charging).map((minute) => minute.hour));
    const settledRun = minutes.filter((minute) => (
      minute.hour >= firstBookedHour + 0.25 && minute.hour <= lastChargingHour
    ));
    expect(settledRun.every((minute) => minute.charging && minute.amps === TOP_A)).toBe(true);
    expect(minutes.at(-1)?.charging).toBe(false);
  });
});
