import type { PeakDayException, PeakDaySegment } from '../tariff/peakHoursDayPrices';

const formatHour = (value: number): string => `${String(value % 24).padStart(2, '0')}:00`;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function describeHours(mask: number): string {
  const windows: string[] = [];
  let start: number | undefined;
  for (let hour = 0; hour <= 24; hour += 1) {
    if (hour < 24 && (mask & (1 << hour))) {
      if (start === undefined) start = hour;
    } else if (start !== undefined) {
      // eslint-disable-next-line functional/immutable-data -- The local list of classified hour ranges.
      windows.push(`${formatHour(start)}–${formatHour(hour)}`);
      start = undefined;
    }
  }
  return windows.join(', ');
}

function describeWeekdays(days: number[]): string {
  if (days.length === 7) return 'daily';
  if (days.join(',') === '1,2,3,4,5') return 'weekdays';
  if (days.join(',') === '0,6') return 'weekends';
  return [1, 2, 3, 4, 5, 6, 0].filter((day) => days.includes(day)).map((day) => WEEKDAY_NAMES[day]).join(', ');
}

function wholeMonths(segment: PeakDaySegment): number[] | undefined {
  const from = new Date(segment.fromDay);
  const to = new Date(segment.toDay);
  if (from.getUTCDate() !== 1 || to.getUTCDate() !== 1) return undefined;
  const first = from.getUTCFullYear() * 12 + from.getUTCMonth();
  const last = to.getUTCFullYear() * 12 + to.getUTCMonth();
  return Array.from({ length: Math.min(12, last - first) }, (_, index) => (first + index) % 12);
}

function describeMonths(months: readonly number[]): string {
  if (!months.length || months.length === 12) return '';
  const start = months.find((month) => !months.includes((month + 11) % 12));
  if (start === undefined) return '';
  const contiguous = Array.from({ length: months.length }, (_, index) => (start + index) % 12);
  if (contiguous.every((month) => months.includes(month))) {
    const last = contiguous[contiguous.length - 1] ?? start;
    return last === start ? String(MONTH_NAMES[start]) : `${MONTH_NAMES[start]}–${MONTH_NAMES[last]}`;
  }
  return [...months].sort((a, b) => a - b).map((month) => MONTH_NAMES[month]).join(', ');
}

type Rule = { hours: string; months: number[] | undefined; exceptions: PeakDayException[]; shortDayDiffers: boolean };

function segmentRules(segment: PeakDaySegment): Rule[] {
  const masks = [...new Set(segment.weekly.map((profile) => profile.mask))].filter((mask) => mask !== 0);
  return masks.map((mask) => {
    const days = segment.weekly.flatMap((profile, day) => profile.mask === mask ? [day] : []);
    return {
      hours: `${describeHours(mask)} ${describeWeekdays(days)}`,
      months: wholeMonths(segment),
      exceptions: segment.exceptions.filter((exception) => days.includes(new Date(exception.day).getUTCDay())),
      shortDayDiffers: segment.weekly.some((profile) => (
        profile.mask === mask && profile.shortDayMask !== (mask & ~(1 << 2))
      )),
    };
  });
}

function describeExceptions(exceptions: PeakDayException[]): string {
  if (!exceptions.length) return '';
  if (exceptions.some((exception) => exception.mask !== 0)) return '; different peak hours on published dates';
  return exceptions.every((exception) => exception.holiday)
    ? '; except published holidays' : '; except published exclusions';
}

function describeRuleGroup(rules: Rule[]): string {
  const [first] = rules;
  if (!first) throw new Error('Peak rule group cannot be empty');
  const months = rules.every((rule) => rule.months !== undefined)
    ? describeMonths([...new Set(rules.flatMap((rule) => rule.months ?? []))]) : 'published dates';
  const exceptions = describeExceptions(rules.flatMap((rule) => rule.exceptions));
  const dst = rules.some((rule) => rule.shortDayDiffers) ? '; hours may differ on the spring clock change' : '';
  return `${first.hours}${months ? `, ${months}` : ''} (Swedish local time${exceptions}${dst})`;
}

/** Describe the classified hours, rather than listing individual price components. */
export function describePeakDays(segments: PeakDaySegment[]): string {
  const rules = segments.flatMap(segmentRules);
  const keys = [...new Set(rules.map((rule) => rule.hours))];
  const weeklyDescriptions = keys.map((key) => describeRuleGroup(rules.filter((rule) => rule.hours === key)));
  // An explicit date can introduce peak hours on an otherwise ordinary weekday.
  const extraMasks = new Set(segments.flatMap((segment) => segment.exceptions
    .filter((exception) => exception.mask !== 0 && segment.weekly[new Date(exception.day).getUTCDay()]!.mask === 0)
    .map((exception) => exception.mask)));
  const descriptions = [...weeklyDescriptions, ...[...extraMasks].map((mask) => (
    `${describeHours(mask)} on published dates (Swedish local time)`
  ))];
  if (!descriptions.length) return 'No peak hours in the published version.';
  const text = descriptions.slice(0, 4).join('; ');
  return descriptions.length > 4 ? `${text}; additional published windows apply.` : text;
}
