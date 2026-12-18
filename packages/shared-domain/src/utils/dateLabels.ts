// English date and time label pieces built from zoned wall-clock fields.
//
// Why not `Intl.DateTimeFormat`: the first formatter built in the app process
// makes the runtime open every locale it ships and keep it resident (see
// `lib/utils/processClockZoneOffsets.ts`). `getZonedParts` answers without a
// formatter there, so labels built from its fields and these tables keep the
// app process free of locale data. In the browser `getZonedParts` falls back
// to `Intl`, so the same text comes out on both sides.
//
// The tables spell what `en-GB` prints today, including "Sept".

// The fields of `getZonedParts`; the host clock's fields fit too.
type ClockFields = { hour: number; minute: number };
type CalendarFields = { year: number; month: number; day: number };

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sept', 'Oct', 'Nov', 'Dec'] as const;

/** `07:05`: 24-hour clock, both fields zero-padded. */
export const formatHourMinute = (parts: ClockFields): string => (
  `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`
);

/** `Fri`: the weekday of the zoned calendar day. */
export const formatWeekdayShort = (parts: CalendarFields): string => (
  WEEKDAY_SHORT[new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay()] ?? ''
);

/** `18 Dec`: day of month without padding, then the short month. */
export const formatDayMonthShort = (parts: CalendarFields): string => (
  `${parts.day} ${MONTH_SHORT[parts.month - 1] ?? ''}`
);

/** `Fri 18 Dec`. */
export const formatWeekdayDayMonthShort = (parts: CalendarFields): string => (
  `${formatWeekdayShort(parts)} ${formatDayMonthShort(parts)}`
);
