import type { ActiveCapacityTariffSelection } from '../../packages/contracts/src/capacityTariff';
import { peakHoursTargetKw } from '../../packages/shared-domain/src/settings/capacityTariff';
import { getDateKeyStartMs, getZonedParts, isCalendarDateKey } from '../../packages/shared-domain/src/utils/dateUtils';
import type { TariffCapacitySchedule } from './heldCapacityLimit';
import { createHash } from 'node:crypto';

const HOUR_MS = 3_600_000;
const SWEDISH_STANDARD_OFFSET_MS = HOUR_MS;
const SWEDISH_TIME_ZONE = 'Europe/Stockholm';
// Some providers publish multi-year versions. Bound pathological validity
// periods without assuming annual versions.
const MAX_VERSION_MS = 10 * 366 * 24 * HOUR_MS;
const MAX_VERSIONS_PER_NAME = 16;

export type PeakHoursTariffClock = 'standard' | 'local';
type DateWindow = { fromMs: number; toMs: number };
type CalendarPattern =
  | { frequency: 'weekly'; days: number[] }
  | { frequency: 'dated'; dates: string[]; holidays: boolean };
type ActivePeriod = {
  fromHour: number;
  toHour: number;
  include: CalendarPattern[];
  exclude: CalendarPattern[];
};
type PeakWindow = DateWindow & { periods: ActivePeriod[] };
type TariffVersionIdentity = DateWindow & {
  companyOrgNo: string;
  tariffName: string;
  clock: PeakHoursTariffClock;
};
/** One dated provider version; unsupported versions never grant ordinary capacity. */
export type PeakHoursTariffVersion = TariffVersionIdentity & (
  | { state: 'supported'; windows: PeakWindow[] }
  | { state: 'unsupported' }
);
type SupportedVersion = Extract<PeakHoursTariffVersion, { state: 'supported' }>;

const record = (raw: unknown): Record<string, unknown> => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Expected an object');
  return raw as Record<string, unknown>;
};

const list = (raw: unknown): unknown[] => {
  if (!Array.isArray(raw)) throw new Error('Expected an array');
  return raw as unknown[];
};

const optionalList = (raw: unknown): unknown[] => raw === undefined ? [] : list(raw);

const string = (raw: unknown): string => {
  if (typeof raw !== 'string' || raw.trim().length === 0) throw new Error('Expected a non-empty string');
  return raw;
};

const dateKey = (raw: unknown): string => {
  if (!isCalendarDateKey(raw)) throw new Error('Invalid date');
  return raw;
};

function startOfDate(raw: unknown, clock: PeakHoursTariffClock): number {
  const key = dateKey(raw);
  // Modern electricity tariffs use modern hourly Swedish clocks. Earlier
  // civil calendars need not share today's hour-aligned offset.
  if (key < '1970-01-01') throw new Error('Unsupported historical calendar date');
  return clock === 'standard'
    ? Date.parse(`${key}T00:00:00+01:00`)
    : getDateKeyStartMs(key, SWEDISH_TIME_ZONE);
}

function dateWindow(raw: unknown, clock: PeakHoursTariffClock): DateWindow {
  const period = record(raw);
  const fromMs = startOfDate(period.fromIncluding, clock);
  const toMs = startOfDate(period.toExcluding, clock);
  if (fromMs >= toMs || fromMs % HOUR_MS !== 0 || toMs % HOUR_MS !== 0) {
    throw new Error('Invalid hourly validity period');
  }
  return { fromMs, toMs };
}

const hour = (raw: unknown): number => {
  const value = string(raw);
  if (!/^([01]\d|2[0-3]):00:00$/.test(value)) throw new Error('Expected hourly settlement boundaries');
  return Number(value.slice(0, 2));
};

function indexPatterns(raw: unknown): Map<string, Record<string, unknown>> {
  const patterns = new Map<string, Record<string, unknown>>();
  for (const unknownPattern of list(raw)) {
    const pattern = record(unknownPattern);
    const reference = string(pattern.reference);
    if (patterns.has(reference)) throw new Error('Duplicate calendar pattern');
    patterns.set(reference, pattern);
  }
  return patterns;
}

function parsePattern(pattern: Record<string, unknown>): CalendarPattern {
  const dates = optionalList(pattern.dates).map(dateKey);
  const days = optionalList(pattern.days).map((day) => {
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 7) {
      throw new Error('Invalid weekday');
    }
    return day;
  });
  if (pattern.frequency === 'P1W' && dates.length === 0 && days.length > 0) {
    return { frequency: 'weekly', days: [...new Set(days)].sort() };
  }
  if (pattern.frequency === 'P1Y' && days.length === 0) {
    // Dated exclusions are explicit dates, not annually repeated month/day rules.
    return {
      frequency: 'dated', dates: [...new Set(dates)].sort(),
      holidays: /^holidays?$/i.test(string(pattern.reference)),
    };
  }
  throw new Error('Unsupported calendar pattern');
}

function patternReferences(raw: unknown, patterns: Map<string, Record<string, unknown>>): CalendarPattern[] {
  return optionalList(raw).map((entry) => {
    const result = patterns.get(string(entry));
    if (!result) throw new Error('Unknown calendar reference');
    return parsePattern(result);
  });
}

function parseActivePeriod(raw: unknown, patterns: Map<string, Record<string, unknown>>): ActivePeriod {
  const period = record(raw);
  const fromHour = hour(period.fromIncluding);
  const toHour = hour(period.toExcluding) || 24;
  // Midnight-to-midnight denotes the full day. An overnight interval whose
  // date anchor is ambiguous must not grant extra capacity.
  if (fromHour >= toHour) throw new Error('Unsupported overnight window');
  const refs = record(period.calendarPatternReferences);
  const include = patternReferences(refs.include, patterns);
  const exclude = patternReferences(refs.exclude, patterns);
  return { fromHour, toHour, include, exclude };
}

function parseActivePeriods(raw: unknown, patterns: Map<string, Record<string, unknown>>): ActivePeriod[] {
  // A non-recurring peak component is the all-day base charge, not a windowed peak.
  if (raw === undefined || raw === null) return [];
  return list(raw).flatMap((entry) => {
    const recurring = record(entry);
    string(recurring.reference);
    if (recurring.frequency !== 'P1D' && recurring.frequency !== 'P1W') throw new Error('Unsupported recurrence');
    const periods = list(recurring.activePeriods).map((active) => parseActivePeriod(active, patterns));
    if (!periods.length) throw new Error('No active periods');
    return periods;
  });
}

const nonNegativeNumber = (value: unknown): value is number => (
  typeof value === 'number' && Number.isFinite(value) && value >= 0
);

function isPositiveStaticCharge(raw: unknown): boolean {
  const { priceIncVat, priceExVat, currency } = record(raw);
  if (currency !== 'SEK' || !nonNegativeNumber(priceExVat)
    || (priceIncVat !== undefined && (!nonNegativeNumber(priceIncVat) || (priceIncVat > 0) !== (priceExVat > 0)))) {
    throw new Error('Invalid peak charge');
  }
  return priceExVat > 0;
}

function parseComponent(
  raw: unknown, patterns: Map<string, Record<string, unknown>>, clock: PeakHoursTariffClock,
): PeakWindow | null {
  const component = record(raw);
  if (component.type !== 'peak') throw new Error('Unsupported non-static power component');
  const validity = dateWindow(component.validPeriod, clock);
  const positive = isPositiveStaticCharge(component.price);
  const periods = parseActivePeriods(component.recurringPeriods, patterns)
    .filter((period) => period.fromHour !== 0 || period.toHour !== 24);
  // The policy follows the union of positive, non-full-day windows. Base
  // charges and zero-rate windows do not define those hours; peak counting
  // and averaging metadata for a base component are irrelevant.
  if (!positive || !periods.length) return null;
  const identification = record(component.peakIdentificationSettings);
  // Older API versions can omit the unit; the explicit hourly peak duration
  // still establishes the settlement window. Reject a contradictory unit.
  if ((component.unit !== undefined && component.unit !== 'kW') || identification.peakDuration !== 'PT1H') {
    throw new Error('Unsupported peak settlement');
  }
  return { ...validity, periods };
}

function parseVersion(
  tariff: Record<string, unknown>, identity: TariffVersionIdentity, patterns: Map<string, Record<string, unknown>>,
): PeakHoursTariffVersion {
  try {
    if (tariff.timeZone !== SWEDISH_TIME_ZONE || identity.toMs - identity.fromMs > MAX_VERSION_MS) {
      throw new Error('Unsupported tariff calendar');
    }
    const components = tariff.powerPrice === undefined ? [] : list(record(tariff.powerPrice).components);
    const windows = components.map((component) => parseComponent(component, patterns, identity.clock))
      .filter((window): window is PeakWindow => window !== null)
      .map((window) => ({
        fromMs: Math.max(window.fromMs, identity.fromMs),
        toMs: Math.min(window.toMs, identity.toMs),
        periods: window.periods,
      }))
      .filter((window) => window.fromMs < window.toMs);
    return { ...identity, state: 'supported', windows };
  } catch {
    // Do not interpret a newer but unsupported version as ordinary capacity.
    return { ...identity, state: 'unsupported' };
  }
}

const hasTariffName = (value: unknown): value is string => (
  typeof value === 'string' && value.trim().length > 0 && value.length <= 300
);

/** Validate the selected network company's consumption versions; shared endpoints may serve other companies. */
export function parsePeakHoursTariffCatalogue(
  raw: unknown, companyOrgNo: string, clock: PeakHoursTariffClock,
): PeakHoursTariffVersion[] {
  const catalogue = record(raw);
  const patterns = indexPatterns(catalogue.calendarPatterns);
  const tariffs = list(catalogue.tariffs).map(record).filter((tariff) => (
    tariff.companyOrgNo === companyOrgNo && tariff.direction === 'consumption' && hasTariffName(tariff.name)
  ));
  const counts = new Map<string, number>();
  const versions = tariffs.map((tariff) => {
    const tariffName = string(tariff.name);
    const count = (counts.get(tariffName) ?? 0) + 1;
    if (count > MAX_VERSIONS_PER_NAME) throw new Error('Too many versions for a tariff name');
    counts.set(tariffName, count);
    return parseVersion(tariff, {
      ...dateWindow(tariff.validPeriod, clock), companyOrgNo, tariffName, clock,
    }, patterns);
  });
  // eslint-disable-next-line functional/immutable-data -- Sort the local parser result.
  return versions.sort((a, b) => a.tariffName.localeCompare(b.tariffName) || a.fromMs - b.fromMs);
}

/** Proof of unconditional weekly coverage: explicit dated exclusions cannot
 * establish coverage, and explicit dated inclusions add no guaranteed weekday. */
function coversWeeklyHour(period: ActivePeriod, day: number, hourOfDay: number): boolean {
  if (hourOfDay < period.fromHour || hourOfDay >= period.toHour) return false;
  const includesDay = period.include.length === 0
    || period.include.some((pattern) => pattern.frequency === 'weekly' && pattern.days.includes(day));
  const excludesDay = period.exclude.some((pattern) => pattern.frequency === 'weekly'
    ? pattern.days.includes(day) : pattern.dates.length > 0);
  return includesDay && !excludesDay;
}

function coversEveryWeeklyHour(periods: readonly ActivePeriod[]): boolean {
  for (let day = 1; day <= 7; day += 1) {
    for (let hourOfDay = 0; hourOfDay < 24; hourOfDay += 1) {
      if (!periods.some((period) => coversWeeklyHour(period, day, hourOfDay))) return false;
    }
  }
  return true;
}

/** Sufficient proof, not a guess based on relative prices. Split where the
 * component set changes, then prove all 168 weekday/hour combinations in each
 * remaining span instead of walking the years (including both DST occurrences).
 * Dated exceptions may prevent proof but can never hide a real ordinary hour. */
function coversEveryHour(version: SupportedVersion, atMs = version.fromMs): boolean {
  const startMs = Math.max(version.fromMs, atMs);
  if (startMs >= version.toMs) return false;
  const starts = new Set([startMs, ...version.windows.flatMap((window) => [window.fromMs, window.toMs])
    .filter((boundary) => boundary > startMs && boundary < version.toMs)]);
  return [...starts].every((start) => {
    const periods = version.windows.filter((window) => contains(window, start)).flatMap((window) => window.periods);
    return coversEveryWeeklyHour(periods);
  });
}

/** Offer current/future windowed versions that are not provably peak at every hour. */
export function selectablePeakHoursTariffNames(versions: readonly PeakHoursTariffVersion[], atMs: number): string[] {
  return [...new Set(versions.filter((version) => version.state === 'supported' && version.toMs > atMs
    && version.windows.length > 0 && !coversEveryHour(version, atMs))
    .map((version) => version.tariffName))];
}

const CACHE_FORMAT = 'peak-hours-calendar-v1';

/** The provider-shaped cache needs only the selected company's calendar fields. */
export function projectPeakHoursTariffCache(raw: unknown, companyOrgNo: string, tariffName?: string) {
  const catalogue = record(raw);
  const tariffs = list(catalogue.tariffs).map(record)
    .filter((tariff) => tariff.companyOrgNo === companyOrgNo && tariff.direction === 'consumption'
      && (tariffName === undefined || tariff.name === tariffName))
    .map((tariff) => ({
      companyOrgNo: tariff.companyOrgNo,
      direction: tariff.direction,
      timeZone: tariff.timeZone,
      name: tariff.name,
      validPeriod: tariff.validPeriod,
      powerPrice: tariff.powerPrice,
    }));
  return { cacheFormat: CACHE_FORMAT, tariffs, calendarPatterns: catalogue.calendarPatterns };
}

export const isProjectedPeakHoursTariffCache = (raw: unknown): boolean => (
  record(raw).cacheFormat === CACHE_FORMAT
);

export const peakHoursTariffCatalogueMark = (versions: readonly PeakHoursTariffVersion[]): string => (
  createHash('sha256').update(JSON.stringify(versions)).digest('hex')
);

const contains = (window: DateWindow, atMs: number): boolean => window.fromMs <= atMs && atMs < window.toMs;

function tariffClockDate(atMs: number, clock: PeakHoursTariffClock): Date {
  if (clock === 'standard') return new Date(atMs + SWEDISH_STANDARD_OFFSET_MS);
  const parts = getZonedParts(new Date(atMs), SWEDISH_TIME_ZONE);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
}

const matchPattern = (pattern: CalendarPattern, clockDate: Date): boolean => (
  pattern.frequency === 'weekly'
    ? pattern.days.includes(clockDate.getUTCDay() || 7)
    : pattern.dates.includes(clockDate.toISOString().slice(0, 10))
);

function matchActivePeriod(period: ActivePeriod, clockDate: Date): boolean {
  return clockDate.getUTCHours() >= period.fromHour && clockDate.getUTCHours() < period.toHour
    && (period.include.length === 0 || period.include.some((pattern) => matchPattern(pattern, clockDate)))
    && !period.exclude.some((pattern) => matchPattern(pattern, clockDate));
}

function supportedAt(versions: readonly PeakHoursTariffVersion[], atMs: number): SupportedVersion | undefined {
  const candidates = versions.filter((version) => contains(version, atMs));
  const [candidate] = candidates;
  return candidates.length === 1 && candidate?.state === 'supported' ? candidate : undefined;
}

function isPeakHour(version: SupportedVersion, atMs: number): boolean {
  const windows = version.windows.filter((window) => contains(window, atMs));
  if (!windows.length) return false;
  const clockDate = tariffClockDate(atMs, version.clock);
  return windows.some((window) => window.periods.some((period) => matchActivePeriod(period, clockDate)));
}

const nextHour = (atMs: number): number => (Math.floor(atMs / HOUR_MS) + 1) * HOUR_MS;
const point = (atMs: number): DateWindow => ({ fromMs: atMs, toMs: atMs });

/** Candidate boundaries may be scanned only within actual peak windows; long
 * off-season spans and absent/unsupported years need no per-hour work. */
function boundarySources(versions: readonly PeakHoursTariffVersion[]): DateWindow[] {
  // eslint-disable-next-line functional/immutable-data -- Sort freshly constructed transition candidates.
  return versions.flatMap((version) => [
    point(version.fromMs), point(version.toMs),
    ...(version.state === 'supported' && !coversEveryHour(version) ? version.windows : []),
  ]).sort((a, b) => a.fromMs - b.fromMs);
}

const formatHour = (value: number): string => `${String(value % 24).padStart(2, '0')}:00`;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function describeWeekdays(period: ActivePeriod): string {
  if (period.include.some((pattern) => pattern.frequency === 'dated')) return 'published calendar days';
  const included = period.include.length === 0
    ? [1, 2, 3, 4, 5, 6, 7]
    : period.include.flatMap((pattern) => pattern.frequency === 'weekly' ? pattern.days : []);
  const excluded = period.exclude.flatMap((pattern) => pattern.frequency === 'weekly' ? pattern.days : []);
  const days = [...new Set(included)].filter((day) => !excluded.includes(day)).sort();
  if (days.length === 7) return 'daily';
  if (days.join(',') === '1,2,3,4,5') return 'weekdays';
  if (days.join(',') === '6,7') return 'weekends';
  return days.length > 0 ? days.map((day) => WEEKDAY_NAMES[day - 1]).join(', ') : 'published calendar days';
}

function describeExclusions(period: ActivePeriod): string {
  const dated = period.exclude.filter((pattern) => pattern.frequency === 'dated');
  if (!dated.length) return '';
  return dated.every((pattern) => pattern.holidays) ? 'except published holidays' : 'except published exclusions';
}

function wholeMonths(window: DateWindow, clock: PeakHoursTariffClock): number[] | undefined {
  const from = tariffClockDate(window.fromMs, clock);
  const to = tariffClockDate(window.toMs, clock);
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

type DescribedPeakRule = { hours: string; exceptions: string; months: number[] | undefined };

function describeRuleGroup(rules: readonly DescribedPeakRule[], clock: PeakHoursTariffClock): string {
  const [first] = rules;
  if (!first) throw new Error('Peak rule group cannot be empty');
  const wholeMonthWindows = rules.every((rule) => rule.months !== undefined);
  const months = wholeMonthWindows
    ? describeMonths([...new Set(rules.flatMap((rule) => rule.months ?? []))]) : 'published dates';
  const exception = first.exceptions ? `; ${first.exceptions}` : '';
  const clockLabel = clock === 'standard' ? 'Swedish standard time, UTC+1' : 'Swedish local time';
  return `${first.hours}${months ? `, ${months}` : ''} (${clockLabel}${exception})`;
}

function describePeakWindows(version: SupportedVersion): string {
  if (!version.windows.length) return 'No peak hours in the published version.';
  if (coversEveryHour(version)) return 'Peak hours apply throughout the published calendar.';
  const rules = version.windows.flatMap((window) => window.periods.map((period) => ({
    hours: `${formatHour(period.fromHour)}–${formatHour(period.toHour)} ${describeWeekdays(period)}`,
    exceptions: describeExclusions(period),
    months: wholeMonths(window, version.clock),
  })));
  const groupKey = (rule: DescribedPeakRule): string => JSON.stringify([rule.hours, rule.exceptions]);
  const keys = [...new Set(rules.map(groupKey))];
  const descriptions = keys.slice(0, 4).map((key) => (
    describeRuleGroup(rules.filter((rule) => groupKey(rule) === key), version.clock)
  ));
  if (keys.length > descriptions.length) return `${descriptions.join('; ')}; additional published windows apply.`;
  return descriptions.join('; ');
}

/** Immutable effective hard targets under one selected provider calendar. */
export class PeakHoursTariffSchedule implements TariffCapacitySchedule {
  readonly fingerprint: string;
  private readonly versions: readonly PeakHoursTariffVersion[];
  private readonly ordinaryLimitKw: number;
  private readonly peakLimitKw: number;
  private readonly sources: readonly DateWindow[];
  private readonly lastEndMs: number;

  constructor(
    versions: readonly PeakHoursTariffVersion[], selection: ActiveCapacityTariffSelection, ordinaryLimitKw: number,
  ) {
    this.versions = versions.filter((version) => version.companyOrgNo === selection.companyOrgNo
      && version.tariffName === selection.tariffName);
    this.sources = boundarySources(this.versions);
    this.lastEndMs = Math.max(Number.NEGATIVE_INFINITY, ...this.versions
      .filter((version) => version.state === 'supported').map((version) => version.toMs));
    this.ordinaryLimitKw = ordinaryLimitKw;
    this.peakLimitKw = peakHoursTargetKw(ordinaryLimitKw, selection);
    this.fingerprint = createHash('sha256').update(JSON.stringify([
      selection.companyOrgNo, selection.tariffName, this.ordinaryLimitKw, this.peakLimitKw, this.versions,
    ])).digest('hex');
  }

  at = (atMs: number): number => {
    const version = supportedAt(this.versions, atMs);
    return version && !isPeakHour(version, atMs) ? this.ordinaryLimitKw : this.peakLimitKw;
  };

  private *boundaries(startMs: number, endMs: number): Generator<number> {
    let lastVisitedMs = startMs;
    for (const source of this.sources) {
      const first = Math.max(nextHour(lastVisitedMs), source.fromMs);
      const last = Math.min(endMs - 1, source.toMs);
      for (let boundary = first; boundary <= last; boundary += HOUR_MS) {
        yield boundary;
        lastVisitedMs = boundary;
      }
    }
  }

  transitions = (startMs: number, endMs: number): number[] => {
    if (this.ordinaryLimitKw === this.peakLimitKw) return [];
    const changes: number[] = [];
    for (const atMs of this.boundaries(startMs, endMs)) {
      if (this.at(atMs) !== this.at(atMs - 1)) changes.push(atMs);
    }
    return changes;
  };

  coverage(atMs: number): { kind: 'covered'; endsAtMs: number } | { kind: 'uncovered' } {
    if (!supportedAt(this.versions, atMs)) return { kind: 'uncovered' };
    const versionBoundaries = [...new Set(this.versions.flatMap((version) => [version.fromMs, version.toMs]))]
      .filter((boundary) => boundary > atMs).sort((a, b) => a - b);
    for (const boundary of versionBoundaries) {
      if (!supportedAt(this.versions, boundary)) return { kind: 'covered', endsAtMs: boundary };
    }
    return { kind: 'covered', endsAtMs: this.lastEndMs };
  }

  nextTransition(atMs: number): { atMs: number; limitKw: number } | null {
    if (!this.versions.length || this.ordinaryLimitKw === this.peakLimitKw) return null;
    const current = this.at(atMs);
    for (const boundary of this.boundaries(atMs, this.lastEndMs + 1)) {
      const limitKw = this.at(boundary);
      if (limitKw !== current) return { atMs: boundary, limitKw };
    }
    return null;
  }

  peakHoursDescription(atMs: number): string | null {
    const version = supportedAt(this.versions, atMs);
    return version ? describePeakWindows(version) : null;
  }
}
