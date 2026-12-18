import { processClockZoneOffsetMinutes } from '../../lib/utils/processClockZoneOffsets';

// The date and time labels the app process builds must read exactly as the
// `Intl` formatters they replace did. Each reference below is the formatter
// call the label used before, so a drift in separators, padding, the 24-hour
// clock or an abbreviation shows up as a mismatch.

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const ZONES = ['Europe/Oslo', 'America/New_York', 'Asia/Kolkata'];

const loadLabels = async () => {
  const dateUtils = await import('../../packages/shared-domain/src/utils/dateUtils.js');
  const deadline = await import('../../packages/shared-domain/src/smartTaskDeadlineFormat.js');
  const history = await import('../../packages/shared-domain/src/deferredPlanHistory.js');
  const historyShared = await import('../../packages/shared-domain/src/deferredPlanHistoryShared.js');
  const overrideDraft = await import('../../packages/shared-domain/src/settings/deviceOverrideDraft.js');
  const scheduleDisplay = await import('../../lib/schedules/scheduleDisplay.js');
  return { dateUtils, deadline, history, historyShared, overrideDraft, scheduleDisplay };
};
type Labels = Awaited<ReturnType<typeof loadLabels>>;

// The references build one formatter per locale, zone and options, so the
// comparison over thousands of instants stays fast.
const referenceFormatters = new Map<string, Intl.DateTimeFormat>();
const referenceFormatter = (
  locale: string | undefined,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
  const key = `${locale ?? ''}|${timeZone}|${JSON.stringify(options)}`;
  let formatter = referenceFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { timeZone, ...options });
    referenceFormatters.set(key, formatter);
  }
  return formatter;
};
const intl = (locale: string, timeZone: string, options: Intl.DateTimeFormatOptions, atMs: number): string => (
  referenceFormatter(locale, timeZone, options).format(new Date(atMs))
);
// What `toLocaleTimeString([], options)` gives: the host's default locale.
const defaultLocaleTime = (timeZone: string, options: Intl.DateTimeFormatOptions, atMs: number): string => (
  referenceFormatter(undefined, timeZone, options).format(new Date(atMs))
);
const intlDayIndex = (atMs: number, timeZone: string): number => {
  const parts = referenceFormatter('en-CA', timeZone, {
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(atMs));
  const field = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  return Math.round(Date.UTC(field('year'), field('month') - 1, field('day')) / DAY_MS);
};

/** Every label as the replaced `Intl` calls built it. */
const intlLabels = (atMs: number, nowMs: number, timeZone: string): Record<string, string> => {
  const hhmm = intl('en-GB', timeZone, { hour: '2-digit', minute: '2-digit', hour12: false }, atMs);
  const dayDiff = intlDayIndex(atMs, timeZone) - intlDayIndex(nowMs, timeZone);
  let deadlineLong: string;
  if (dayDiff === 0) deadlineLong = `Today ${hhmm}`;
  else if (dayDiff === 1) deadlineLong = `Tomorrow ${hhmm}`;
  else if (dayDiff >= -6 && dayDiff <= 6) deadlineLong = `${intl('en-GB', timeZone, { weekday: 'short' }, atMs)} ${hhmm}`;
  else deadlineLong = `${intl('en-GB', timeZone, { day: 'numeric', month: 'short' }, atMs)} ${hhmm}`;
  const h23 = defaultLocaleTime(timeZone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, atMs);
  const hour12False = defaultLocaleTime(timeZone, { hour: '2-digit', minute: '2-digit', hour12: false }, atMs);
  const sameDay = intlDayIndex(atMs, timeZone) === intlDayIndex(nowMs, timeZone);
  return {
    localHHMM: hhmm,
    deadlineLong,
    listDateTime: `${intl('en-GB', timeZone, { weekday: 'short', day: 'numeric', month: 'short' }, atMs)} ${hour12False}`,
    reachedAt: `reached at ${h23}`,
    clockTime: hour12False,
    overrideEnd: sameDay ? h23 : `${intl('en-GB', timeZone, { weekday: 'short' }, atMs)} ${h23}`,
    scheduleTime: intl('en-GB', timeZone, {
      weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }, atMs),
  };
};

const builtLabels = (labels: Labels, atMs: number, nowMs: number, timeZone: string): Record<string, string> => ({
  localHHMM: labels.deadline.formatLocalHHMM(atMs, timeZone),
  deadlineLong: labels.deadline.formatSmartTaskDeadlineLong(atMs, nowMs, timeZone),
  listDateTime: labels.history.formatSmartTaskListDateTime(atMs, timeZone),
  reachedAt: labels.history.formatPlanHistoryReachedAtLine({ outcome: 'met', metAtMs: atMs }, timeZone) ?? '',
  clockTime: labels.historyShared.formatClockTime(atMs, timeZone) ?? '',
  overrideEnd: labels.overrideDraft.formatOverrideEnd(atMs, nowMs, timeZone),
  scheduleTime: labels.scheduleDisplay.formatScheduleTime(atMs, timeZone),
});

/**
 * Local midnight, noon and 23:59 on the first seven days of every month of
 * 2026 (every weekday in every month), and every 20 minutes through both Oslo
 * offset-change days.
 */
const instantsIn = (labels: Labels, timeZone: string): number[] => {
  const instants: number[] = [];
  for (let month = 1; month <= 12; month += 1) {
    for (let day = 1; day <= 7; day += 1) {
      const dateKey = `2026-${String(month).padStart(2, '0')}-0${day}`;
      const startMs = labels.dateUtils.getDateKeyStartMs(dateKey, timeZone);
      instants.push(startMs, startMs + 12 * HOUR_MS, startMs + 23 * HOUR_MS + 59 * MINUTE_MS);
    }
  }
  for (const dayStartMs of [Date.UTC(2026, 2, 29), Date.UTC(2026, 9, 25)]) {
    for (let atMs = dayStartMs - 6 * HOUR_MS; atMs < dayStartMs + 30 * HOUR_MS; atMs += 20 * MINUTE_MS) {
      instants.push(atMs);
    }
  }
  return instants;
};

// "now" offsets that reach every branch of the relative labels: today,
// tomorrow, the weekday range on both sides and the absolute date beyond it.
const NOW_OFFSETS_MS = [0, -DAY_MS, -3 * DAY_MS, 4 * DAY_MS, -10 * DAY_MS, 30 * DAY_MS];

const mismatchesAgainstIntl = (labels: Labels): string[] => {
  const mismatches: string[] = [];
  for (const timeZone of ZONES) {
    for (const atMs of instantsIn(labels, timeZone)) {
      for (const nowOffsetMs of NOW_OFFSETS_MS) {
        const nowMs = atMs + nowOffsetMs;
        const expected = intlLabels(atMs, nowMs, timeZone);
        const actual = builtLabels(labels, atMs, nowMs, timeZone);
        const differing = Object.keys(expected).filter((name) => actual[name] !== expected[name]);
        mismatches.push(...differing.map((name) => (
          `${name} ${timeZone} ${new Date(atMs).toISOString()}: "${actual[name]}" vs "${expected[name]}"`
        )));
      }
    }
  }
  return mismatches;
};

/** While `run` executes, counts every `Intl.DateTimeFormat` built or called. */
const countingDateTimeFormats = (run: () => void): number => {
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
    run();
  } finally {
    Intl.DateTimeFormat = original;
  }
  return built;
};

describe('date and time labels built from zoned fields', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('read exactly as the Intl formatters they replace, where the zone offsets come from Intl', async () => {
    const labels = await loadLabels();
    expect(mismatchesAgainstIntl(labels)).toEqual([]);
  });

  it('read exactly as the Intl formatters they replace, with the process clock offset source', async () => {
    const labels = await loadLabels();
    labels.dateUtils.readZoneOffsetsFrom(processClockZoneOffsetMinutes);
    expect(mismatchesAgainstIntl(labels)).toEqual([]);
  });

  it('spell September as the current en-GB formatter does', async () => {
    const labels = await loadLabels();
    const atMs = Date.UTC(2026, 8, 4, 10, 0);
    expect(labels.scheduleDisplay.formatScheduleTime(atMs, 'Europe/Oslo')).toBe(
      intl('en-GB', 'Europe/Oslo', {
        weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }, atMs),
    );
  });

  it('build no Intl.DateTimeFormat in the app process', async () => {
    const labels = await loadLabels();
    labels.dateUtils.readZoneOffsetsFrom(processClockZoneOffsetMinutes);
    const atMs = Date.UTC(2026, 9, 25, 1, 30);
    const built = countingDateTimeFormats(() => {
      for (const timeZone of ZONES) {
        for (const nowOffsetMs of NOW_OFFSETS_MS) builtLabels(labels, atMs, atMs + nowOffsetMs, timeZone);
      }
      labels.deadline.formatLocalHHMM(atMs, null);
      labels.deadline.formatSmartTaskDeadlineLong(atMs, atMs + 10 * DAY_MS, null);
    });
    expect(built).toBe(0);
  });
});
