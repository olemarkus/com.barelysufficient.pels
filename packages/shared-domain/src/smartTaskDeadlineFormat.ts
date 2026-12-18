// Browser-safe long deadline label for smart-task surfaces: "Today 16:00",
// "Tomorrow 07:00", "Sat 16:00" for the rest of this week, "16 May 16:00" past
// that. Every piece is read from the zoned wall-clock fields, never from Date
// arithmetic across DST, so it is safe in both the app process (widget API
// handlers) and the browser, and builds no `Intl` formatter in the app process
// (see `utils/dateLabels.ts`). The day word is derived by comparing
// calendar-day indices in the SAME timezone the time half is read in, which
// keeps "Today"/"Tomorrow" consistent with the "HH:MM" regardless of the
// host's own zone.
import {
  formatDayMonthShort,
  formatHourMinute,
  formatWeekdayShort,
} from './utils/dateLabels';
import { getZonedParts } from './utils/dateUtils';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const formatLocalHHMMFallback = (date: Date): string => (
  `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
);

type WallClock = { year: number; month: number; day: number; hour: number; minute: number };

// The wall clock in `timeZone`, or the host's when no zone is given (what
// `Intl` did with an undefined `timeZone`). Throws for a zone the runtime does
// not know; callers then fall back to the host clock.
const readWallClock = (date: Date, timeZone: string | null): WallClock => {
  if (timeZone !== null) return getZonedParts(date, timeZone);
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
  };
};

// Exported so the create-smart-task widget can render its scheduled-hour window
// ("02:00–04:00") and the resolved ready-by echo from the same formatter the
// deadline-long label uses: one source for "HH:MM" across the widget, the
// settings UI, and runtime log breadcrumbs.
export const formatLocalHHMM = (ms: number, timeZone: string | null): string => {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return formatHourMinute(readWallClock(date, timeZone));
  } catch {
    return formatLocalHHMMFallback(date);
  }
};

// The calendar day `ms` falls on in `timeZone`, as days since the Unix epoch;
// comparing calendar days (not durations) is DST-safe. NaN when the zone's
// fields are not finite: the caller then gives the absolute "16 May 16:00"
// label, which is right in any zone, rather than a "Today"/"Tomorrow" read off
// another zone's calendar. The host calendar is used only when the zone is
// rejected outright, where `formatLocalHHMM` falls back to the host clock too,
// so both halves still name one zone.
const calendarDayIndex = (ms: number, timeZone: string | null): number => {
  let parts: WallClock;
  try {
    parts = readWallClock(new Date(ms), timeZone);
  } catch {
    const date = new Date(ms);
    return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS);
  }
  const { year, month, day } = parts;
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return Number.NaN;
  return Math.round(Date.UTC(year, month - 1, day) / DAY_MS);
};

export const formatSmartTaskDeadlineLong = (
  ms: number,
  nowMs: number,
  timeZone: string | null,
): string => {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  const timePart = formatLocalHHMM(ms, timeZone);
  const dayDiff = calendarDayIndex(ms, timeZone) - calendarDayIndex(nowMs, timeZone);
  if (dayDiff === 0) return `Today ${timePart}`;
  if (dayDiff === 1) return `Tomorrow ${timePart}`;
  try {
    const parts = readWallClock(date, timeZone);
    if (dayDiff >= -6 && dayDiff <= 6) return `${formatWeekdayShort(parts)} ${timePart}`;
    return `${formatDayMonthShort(parts)} ${timePart}`;
  } catch {
    return formatLocalHHMMFallback(date);
  }
};

export type ScheduledHourLike = { startsAtMs: number; endsAtMs: number };

// Merge touching periods into ranges; separated quarters remain separate ranges.
export const formatScheduledHoursWindow = (
  scheduledHours: readonly ScheduledHourLike[],
  timeZone: string | null,
): string | null => {
  const ranges: ScheduledHourLike[] = [];
  for (const period of scheduledHours) {
    const previous = ranges[ranges.length - 1];
    if (previous && period.startsAtMs <= previous.endsAtMs) {
      previous.endsAtMs = Math.max(previous.endsAtMs, period.endsAtMs);
    }
    else ranges.push({ ...period });
  }
  return ranges.length === 0 ? null : ranges.map((range) => (
    `${formatLocalHHMM(range.startsAtMs, timeZone)}–${formatLocalHHMM(range.endsAtMs, timeZone)}`
  )).join(', ');
};

// Stitch a pre-formatted scheduled-hours window (already localised by the
// PRODUCER — e.g. the preview API formats it in the Homey timezone) with the
// pre-formatted ready-by label into the same "Scheduled 02:00–04:00 · Ready by
// Tomorrow 07:00" line. String-only: it does no timestamp/timezone math, so the
// consumer (widget) cannot drift the scheduled window into the browser's zone.
// `scheduledWindowLabel` null collapses to just the ready-by part.
export const composeSmartTaskScheduledLine = (params: {
  scheduledWindowLabel: string | null;
  deadlineLabel: string;
  scheduledLabel: string;
  readyByLabel: string;
}): string => {
  const readyByPart = `${params.readyByLabel} ${params.deadlineLabel}`;
  if (params.scheduledWindowLabel === null) return readyByPart;
  return `${params.scheduledLabel} ${params.scheduledWindowLabel} · ${readyByPart}`;
};

// Cost-headline subtext making the implicit "why these hours" explicit:
// "cheapest hours before 07:00". Pulls the time half off the pre-formatted long
// deadline label ("Tomorrow 07:00" → "07:00") so the subtext stays in lock-step
// with the ready-by the user picked, without re-deriving locale from the
// timestamp. ("hours" is plural by intent — it names the cheap-window concept,
// not a specific scheduled count.)
export const formatCheapestHoursSubtext = (deadlineLabel: string): string => {
  const timePart = deadlineLabel.match(/(\d{1,2}:\d{2})\s*$/);
  const tail = timePart ? `before ${timePart[1]}` : 'before the deadline';
  return `lowest prices ${tail}`;
};
