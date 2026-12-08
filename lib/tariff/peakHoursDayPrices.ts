import { getDateKeyStartMs, getZonedParts, shiftDateKey } from '../../packages/shared-domain/src/utils/dateUtils';

export const SWEDISH_TIME_ZONE = 'Europe/Stockholm';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export type DateWindow = { fromMs: number; toMs: number };
export type CalendarPattern =
  | { frequency: 'weekly'; days: number[] }
  | { frequency: 'dated'; dates: string[]; holidays: boolean };
export type ActivePeriod = {
  fromHour: number;
  toHour: number;
  include: CalendarPattern[];
  exclude: CalendarPattern[];
};
export type PricedPeakComponent = DateWindow & { periods: ActivePeriod[]; priceExVat: number };
type DayProfile = { mask: number; shortDayMask: number };
export type PeakDayException = { day: number; mask: number; holiday: boolean };
export type PeakDaySegment = DateWindow & {
  fromDay: number;
  toDay: number;
  /** Seven wall-hour masks, Sunday first. A set bit means a peak hour. */
  weekly: DayProfile[];
  exceptions: PeakDayException[];
};

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
export const contains = (window: DateWindow, atMs: number): boolean => window.fromMs <= atMs && atMs < window.toMs;

export function tariffClockDate(atMs: number): Date {
  const parts = getZonedParts(new Date(atMs), SWEDISH_TIME_ZONE);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
}

const dayOf = (clockDate: Date): number => Math.floor(clockDate.getTime() / DAY_MS) * DAY_MS;
const dayKey = (day: number): string => new Date(day).toISOString().slice(0, 10);
const weekday = (day: number): number => new Date(day).getUTCDay();

function matchesPattern(pattern: CalendarPattern, weekdayIndex: number, explicitDate?: string): boolean {
  return pattern.frequency === 'weekly' ? pattern.days.includes(weekdayIndex || 7)
    : explicitDate !== undefined && pattern.dates.includes(explicitDate);
}

function periodApplies(period: ActivePeriod, weekdayIndex: number, explicitDate?: string): boolean {
  const included = period.include.length === 0
    || period.include.some((pattern) => matchesPattern(pattern, weekdayIndex, explicitDate));
  return included && !period.exclude.some((pattern) => matchesPattern(pattern, weekdayIndex, explicitDate));
}

const withinHours = (period: ActivePeriod, hour: number): boolean => (
  hour >= period.fromHour && hour < period.toHour
);

/** Test an active provider period against a Stockholm wall-clock date. */
export function activePeriodAt(period: ActivePeriod, clock: Date): boolean {
  return periodApplies(period, clock.getUTCDay(), clock.toISOString().slice(0, 10))
    && withinHours(period, clock.getUTCHours() + clock.getUTCMinutes() / 60);
}

/** Compare published decimal prices exactly, rather than making a floating-point
 * rounding difference into a peak hour. The coefficients are transient. */
function decimalParts(price: number): { coefficient: bigint; exponent: number } {
  const [mantissa, exponent = '0'] = String(price).split('e');
  const [whole, fractional = ''] = mantissa!.split('.');
  return { coefficient: BigInt(whole! + fractional), exponent: Number(exponent) - fractional.length };
}

type ScaledComponent = PricedPeakComponent & { priceUnits: bigint };

function scalePrices(components: PricedPeakComponent[]): ScaledComponent[] {
  const parts = components.map((component) => ({ component, ...decimalParts(component.priceExVat) }));
  const exponent = Math.min(0, ...parts.map((part) => part.exponent));
  return parts.map((part) => ({
    ...part.component,
    priceUnits: part.coefficient * 10n ** BigInt(part.exponent - exponent),
  }));
}

function peakMask(prices: bigint[], shortDay: boolean): number {
  // Europe/Stockholm skips wall hour 02:00 on the short spring day. Repeating
  // an hour in autumn cannot change the minimum of that day's prices.
  let minimum = prices[0]!;
  for (const [hour, price] of prices.entries()) {
    if (shortDay && hour === 2) continue;
    if (price < minimum) minimum = price;
  }
  let mask = 0;
  for (const [hour, price] of prices.entries()) {
    if (shortDay && hour === 2) continue;
    if (price > minimum) mask |= 1 << hour;
  }
  return mask;
}

function dayProfile(components: ScaledComponent[], weekdayIndex: number, explicitDate?: string): DayProfile {
  const active = components.map((component) => ({
    price: component.priceUnits,
    periods: component.periods.filter((period) => periodApplies(period, weekdayIndex, explicitDate)),
  }));
  const prices = HOURS.map((hour) => {
    let sum = 0n;
    for (const component of active) {
      if (component.periods.some((period) => withinHours(period, hour))) sum += component.price;
    }
    return sum;
  });
  return { mask: peakMask(prices, false), shortDayMask: peakMask(prices, true) };
}

type DatedPattern = Extract<CalendarPattern, { frequency: 'dated' }>;

function datedPatterns(components: ScaledComponent[]): DatedPattern[] {
  return components.flatMap((component) => (
    component.periods.flatMap((period) => [...period.include, ...period.exclude])
  )).filter((pattern): pattern is DatedPattern => pattern.frequency === 'dated');
}

function compileSegment(window: DateWindow, components: ScaledComponent[]): PeakDaySegment {
  const fromDay = dayOf(tariffClockDate(window.fromMs));
  const toDay = dayOf(tariffClockDate(window.toMs));
  const weekly = Array.from({ length: 7 }, (_, day) => dayProfile(components, day));
  const patterns = datedPatterns(components);
  const dates = [...new Set(patterns.flatMap((pattern) => pattern.dates))].sort();
  const exceptions = dates.flatMap((date) => {
    const day = Date.parse(date);
    if (day < fromDay || day >= toDay) return [];
    const mask = maskForProfile(dayProfile(components, weekday(day), date), day);
    if (mask === maskForProfile(weekly[weekday(day)]!, day)) return [];
    return [{
      day, mask,
      holiday: patterns.filter((pattern) => pattern.dates.includes(date)).every((pattern) => pattern.holidays),
    }];
  });
  return { ...window, fromDay, toDay, weekly, exceptions };
}

/** All validity boundaries are local midnights. Compile each distinct set of
 * applicable charges into a compact weekly profile and explicit date overrides.
 * Flat spans have no peak hours and need no per-hour transition scan. */
export function compilePeakDaySegments(version: DateWindow, components: PricedPeakComponent[]): PeakDaySegment[] {
  const scaled = scalePrices(components.filter((component) => component.priceExVat > 0));
  const boundaries = [...new Set([version.fromMs, version.toMs, ...scaled.flatMap((component) => (
    [component.fromMs, component.toMs]
  ))])].sort((a, b) => a - b);
  const segments = boundaries.slice(0, -1).map((fromMs, index) => compileSegment(
    { fromMs, toMs: boundaries[index + 1]! }, scaled.filter((component) => contains(component, fromMs)),
  )).filter((segment) => hasPeakDay([segment], segment.fromMs));
  // Identical classified hours across seasonal price changes need one span.
  return mergeSegments(segments);
}

/* eslint-disable functional/immutable-data -- Merge locally owned compilation results. */
function mergeSegments(segments: PeakDaySegment[]): PeakDaySegment[] {
  const merged: PeakDaySegment[] = [];
  for (const segment of segments) {
    const previous = merged.at(-1);
    if (previous && previous.toMs === segment.fromMs
      && JSON.stringify(previous.weekly) === JSON.stringify(segment.weekly)) {
      previous.toMs = segment.toMs;
      previous.toDay = segment.toDay;
      for (const exception of segment.exceptions) previous.exceptions.push(exception);
    } else merged.push(segment);
  }
  return merged;
}
/* eslint-enable functional/immutable-data */

function maskForProfile(profile: DayProfile, day: number): number {
  if (profile.mask === profile.shortDayMask) return profile.mask;
  const date = dayKey(day);
  const dayLength = getDateKeyStartMs(shiftDateKey(date, 1), SWEDISH_TIME_ZONE)
    - getDateKeyStartMs(date, SWEDISH_TIME_ZONE);
  return dayLength === 23 * HOUR_MS ? profile.shortDayMask : profile.mask;
}

function maskForDay(segment: PeakDaySegment, day: number): number {
  return segment.exceptions.find((exception) => exception.day === day)?.mask
    ?? maskForProfile(segment.weekly[weekday(day)]!, day);
}

function exceptionWindow(exception: PeakDayException): DateWindow {
  const date = dayKey(exception.day);
  return {
    fromMs: getDateKeyStartMs(date, SWEDISH_TIME_ZONE),
    toMs: getDateKeyStartMs(shiftDateKey(date, 1), SWEDISH_TIME_ZONE),
  };
}

/** Skip quiet weeks and seasons when only explicitly dated prices have peaks. */
export function peakDayBoundarySources(segments: PeakDaySegment[]): DateWindow[] {
  return segments.flatMap((segment) => segment.weekly.some((profile) => profile.mask !== 0)
    ? [segment] : segment.exceptions.filter((exception) => exception.mask !== 0).map(exceptionWindow));
}

export function isPeakHour(segments: PeakDaySegment[], atMs: number): boolean {
  const segment = segments.find((candidate) => contains(candidate, atMs));
  if (!segment) return false;
  const clockDate = tariffClockDate(atMs);
  return (maskForDay(segment, dayOf(clockDate)) & (1 << clockDate.getUTCHours())) !== 0;
}

/** A tariff stays selectable through its last day with peak hours, and future
 * qualifying days are eligible even if today is outside their season. */
export function hasPeakDay(segments: PeakDaySegment[], atMs: number): boolean {
  for (const segment of segments) {
    if (segment.toMs <= atMs) continue;
    const startDay = atMs <= segment.fromMs ? segment.fromDay : dayOf(tariffClockDate(atMs));
    if (!segment.weekly.some((profile) => profile.mask !== 0)) {
      if (segment.exceptions.some((exception) => exception.day >= startDay && exception.mask !== 0)) return true;
      continue;
    }
    for (let day = startDay; day < segment.toDay; day += DAY_MS) {
      if (maskForDay(segment, day) !== 0) return true;
    }
  }
  return false;
}
