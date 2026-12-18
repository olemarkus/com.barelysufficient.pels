import { processClockZoneOffsetMinutes } from '../../lib/utils/processClockZoneOffsets';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const loadDateUtils = () => import('../../packages/shared-domain/src/utils/dateUtils.js');

/** The offset `Intl` reports, from the wall-clock fields it formats. */
const intlOffsetMinutes = (atMs: number, timeZone: string): number => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(atMs));
  const field = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  const wallClockMs = Date.UTC(
    field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second'),
  );
  return Math.round((wallClockMs - Math.floor(atMs / 1000) * 1000) / MINUTE_MS);
};

const ZONES = [
  'Europe/Oslo', 'Europe/Amsterdam', 'Europe/London', 'Europe/Helsinki', 'America/New_York',
  'America/St_Johns', 'America/Sao_Paulo', 'Australia/Lord_Howe', 'Australia/Sydney', 'Asia/Kolkata',
  'Asia/Kathmandu', 'Asia/Tokyo', 'Pacific/Chatham', 'Pacific/Apia', 'UTC',
];

/** While `run` executes, counts every `Intl.DateTimeFormat` built or called. */
const countingDateTimeFormats = async (run: () => Promise<void>): Promise<number> => {
  const original = Intl.DateTimeFormat;
  let built = 0;
  Intl.DateTimeFormat = new Proxy(original, {
    construct(target, args, newTarget) {
      built += 1;
      return Reflect.construct(target, args, newTarget) as object;
    },
    apply(target, thisArg, args) {
      built += 1;
      return Reflect.apply(target, thisArg, args) as unknown;
    },
  });
  try {
    await run();
  } finally {
    Intl.DateTimeFormat = original;
  }
  return built;
};

describe('zone offsets read through the process clock', () => {
  it('agrees with Intl across zones, every 31 hours over five years', () => {
    const mismatches: string[] = [];
    for (const timeZone of ZONES) {
      for (let atMs = Date.UTC(2024, 0, 1); atMs < Date.UTC(2029, 0, 1); atMs += 31 * HOUR_MS + 17 * MINUTE_MS) {
        const read = processClockZoneOffsetMinutes(atMs, timeZone);
        const expected = intlOffsetMinutes(atMs, timeZone);
        if (read !== expected) mismatches.push(`${timeZone} ${new Date(atMs).toISOString()}: ${read} vs ${expected}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('agrees with Intl minute by minute through the days that change offset', () => {
    const changeDays: Array<[zone: string, dayStartMs: number]> = [
      ['Europe/Oslo', Date.UTC(2026, 2, 29)], ['Europe/Oslo', Date.UTC(2026, 9, 25)],
      ['America/New_York', Date.UTC(2026, 2, 8)], ['America/New_York', Date.UTC(2026, 10, 1)],
      ['Australia/Lord_Howe', Date.UTC(2026, 3, 4)], ['Australia/Lord_Howe', Date.UTC(2026, 9, 3)],
      ['Pacific/Chatham', Date.UTC(2026, 3, 4)], ['America/St_Johns', Date.UTC(2026, 2, 8)],
    ];
    const mismatches: string[] = [];
    for (const [timeZone, dayStartMs] of changeDays) {
      const offsets = new Set<number | undefined>();
      for (let atMs = dayStartMs - 12 * HOUR_MS; atMs < dayStartMs + 36 * HOUR_MS; atMs += MINUTE_MS) {
        const read = processClockZoneOffsetMinutes(atMs, timeZone);
        offsets.add(read);
        const expected = intlOffsetMinutes(atMs, timeZone);
        if (read !== expected) mismatches.push(`${timeZone} ${new Date(atMs).toISOString()}: ${read} vs ${expected}`);
      }
      // The window really does hold an offset change, so the comparison crosses it.
      expect(offsets.size).toBe(2);
    }
    expect(mismatches).toEqual([]);
  });

  it('places an offset change on its exact second', () => {
    // Oslo goes from +01:00 to +02:00 at 01:00:00 UTC on 2026-03-29.
    const changeMs = Date.UTC(2026, 2, 29, 1, 0, 0);
    expect(processClockZoneOffsetMinutes(changeMs - 1000, 'Europe/Oslo')).toBe(60);
    expect(processClockZoneOffsetMinutes(changeMs, 'Europe/Oslo')).toBe(120);
    // And back at 01:00:00 UTC on 2026-10-25.
    const backMs = Date.UTC(2026, 9, 25, 1, 0, 0);
    expect(processClockZoneOffsetMinutes(backMs - 1000, 'Europe/Oslo')).toBe(120);
    expect(processClockZoneOffsetMinutes(backMs, 'Europe/Oslo')).toBe(60);
  });

  it('leaves the process clock in the zone it had', () => {
    const zoneBefore = process.env.TZ;
    const summerOffsetBefore = new Date(Date.UTC(2026, 6, 1)).getTimezoneOffset();
    const winterOffsetBefore = new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset();

    expect(processClockZoneOffsetMinutes(Date.UTC(2031, 6, 1), 'Pacific/Auckland')).toBe(12 * 60);
    expect(processClockZoneOffsetMinutes(Date.UTC(2031, 6, 1), 'America/Anchorage')).toBe(-8 * 60);

    expect(process.env.TZ).toBe(zoneBefore);
    expect(new Date(Date.UTC(2026, 6, 1)).getTimezoneOffset()).toBe(summerOffsetBefore);
    expect(new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()).toBe(winterOffsetBefore);
  });

  it('answers zero for the names of UTC', () => {
    expect(processClockZoneOffsetMinutes(Date.UTC(2026, 6, 1), 'UTC')).toBe(0);
    expect(processClockZoneOffsetMinutes(Date.UTC(2026, 6, 1), 'Etc/UTC')).toBe(0);
  });

  it('refuses a zone it cannot tell from an unknown one', () => {
    // An unknown zone reads as UTC all year, and so does a real zone on UTC all year.
    expect(processClockZoneOffsetMinutes(Date.UTC(2026, 6, 1), 'Invalid/Zone')).toBeUndefined();
    expect(processClockZoneOffsetMinutes(Date.UTC(2026, 6, 1), 'Atlantic/Reykjavik')).toBeUndefined();
  });

  it.each([
    'UTC+2', 'XYZ5', 'UTC+2/3', '<+03>-3', 'CST6CDT5,J129,J131/19:30', '', ' Europe/Oslo',
  ])('refuses %j, which the operating system would read as an offset rule or its own zone', (timeZone) => {
    expect(processClockZoneOffsetMinutes(Date.UTC(2026, 6, 1), timeZone)).toBeUndefined();
    expect(() => new Intl.DateTimeFormat('en-US', { timeZone })).toThrow(RangeError);
  });

  it('leaves the legacy one-word zone names to Intl', () => {
    expect(processClockZoneOffsetMinutes(Date.UTC(2026, 6, 1), 'CET')).toBeUndefined();
    expect(processClockZoneOffsetMinutes(Date.UTC(2026, 6, 1), 'EST5EDT')).toBeUndefined();
  });

  it('refuses an instant that is not a finite time', () => {
    expect(processClockZoneOffsetMinutes(Number.NaN, 'Europe/Oslo')).toBeUndefined();
    expect(processClockZoneOffsetMinutes(Number.POSITIVE_INFINITY, 'Europe/Oslo')).toBeUndefined();
    expect(processClockZoneOffsetMinutes(9e15, 'Europe/Oslo')).toBeUndefined();
  });
});

describe('date helpers reading offsets from the process clock', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('draws the same boundaries as the Intl path, without building a formatter', async () => {
    const viaIntl = await loadDateUtils();
    vi.resetModules();
    const viaClock = await loadDateUtils();
    viaClock.readZoneOffsetsFrom(processClockZoneOffsetMinutes);

    const instants: number[] = [];
    for (let atMs = Date.UTC(2026, 2, 27); atMs < Date.UTC(2026, 2, 31); atMs += 20 * MINUTE_MS) instants.push(atMs);
    for (let atMs = Date.UTC(2026, 9, 23); atMs < Date.UTC(2026, 9, 27); atMs += 20 * MINUTE_MS) instants.push(atMs);
    const zones = ['Europe/Oslo', 'America/New_York', 'Australia/Lord_Howe', 'Asia/Kolkata', 'UTC'];
    type Reads = Awaited<ReturnType<typeof loadDateUtils>>;
    const read = (utils: Reads, timeZone: string) => instants.map((atMs) => {
      const date = new Date(atMs);
      const dayStartMs = utils.getStartOfDayInTimeZone(date, timeZone);
      return {
        parts: utils.getZonedParts(date, timeZone),
        offset: utils.getTimeZoneOffsetMinutes(date, timeZone),
        dateKey: utils.getDateKeyInTimeZone(date, timeZone),
        dayStartMs,
        weekStartMs: utils.getWeekStartInTimeZone(date, timeZone),
        monthStartMs: utils.getMonthStartInTimeZone(date, timeZone),
        buckets: utils.buildLocalDayBuckets({
          dayStartUtcMs: dayStartMs,
          nextDayStartUtcMs: utils.getNextLocalDayStartUtcMs(dayStartMs, timeZone),
          timeZone,
        }),
      };
    });

    const expected = new Map(zones.map((timeZone) => [timeZone, read(viaIntl, timeZone)]));
    const actual = new Map<string, ReturnType<typeof read>>();
    const formattersBuilt = await countingDateTimeFormats(async () => {
      for (const timeZone of zones) actual.set(timeZone, read(viaClock, timeZone));
      expect(viaClock.isKnownTimeZone('Europe/Oslo')).toBe(true);
    });

    expect(formattersBuilt).toBe(0);
    for (const timeZone of zones) expect(actual.get(timeZone)).toEqual(expected.get(timeZone));
  });

  it('labels the hours of a 23-hour and a 25-hour day', async () => {
    const utils = await loadDateUtils();
    utils.readZoneOffsetsFrom(processClockZoneOffsetMinutes);
    const labelsOf = (dateKey: string): string[] => {
      const dayStartUtcMs = utils.getDateKeyStartMs(dateKey, 'Europe/Oslo');
      return utils.buildLocalDayBuckets({
        dayStartUtcMs,
        nextDayStartUtcMs: utils.getNextLocalDayStartUtcMs(dayStartUtcMs, 'Europe/Oslo'),
        timeZone: 'Europe/Oslo',
      }).bucketStartLocalLabels;
    };

    const springForward = labelsOf('2026-03-29');
    expect(springForward).toHaveLength(23);
    expect(springForward.slice(0, 4)).toEqual(['00:00', '01:00', '03:00', '04:00']);

    const fallBack = labelsOf('2026-10-25');
    expect(fallBack).toHaveLength(25);
    expect(fallBack.slice(0, 5)).toEqual(['00:00', '01:00', '02:00', '02:00', '03:00']);
  });

  it('still leaves an unknown zone and a UTC-all-year zone to Intl', async () => {
    const utils = await loadDateUtils();
    utils.readZoneOffsetsFrom(processClockZoneOffsetMinutes);
    const reported: string[] = [];
    utils.reportTimeZoneOffsetFailuresTo((failure) => reported.push(failure.timeZone));
    const date = new Date('2026-07-01T12:00:00.000Z');

    expect(utils.isKnownTimeZone('Invalid/Zone')).toBe(false);
    expect(() => utils.getZonedParts(date, 'Invalid/Zone')).toThrow(RangeError);
    expect(utils.getTimeZoneOffsetMinutes(date, 'Invalid/Zone')).toBe(0);
    expect(reported).toEqual(['Invalid/Zone']);

    expect(utils.isKnownTimeZone('Atlantic/Reykjavik')).toBe(true);
    expect(utils.getZonedParts(date, 'Atlantic/Reykjavik').hour).toBe(12);

    expect(utils.isKnownTimeZone('UTC+2')).toBe(false);
    expect(utils.getZonedParts(date, 'CET').hour).toBe(14);
  });
});
