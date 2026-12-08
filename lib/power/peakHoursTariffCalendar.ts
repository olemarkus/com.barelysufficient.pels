import type { ActiveCapacityTariffSelection } from '../../packages/contracts/src/capacityTariff';
import { isTariffCompanyOrgNo, peakHoursTargetKw } from '../../packages/shared-domain/src/settings/capacityTariff';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { getLogger } from '../logging/logger';
import { getDateKeyStartMs, isCalendarDateKey } from '../../packages/shared-domain/src/utils/dateUtils';
import type { TariffCapacitySchedule } from './heldCapacityLimit';
import { createHash } from 'node:crypto';
import {
  compilePeakDaySegments, contains, hasPeakDay, isPeakHour, peakDayBoundarySources, SWEDISH_TIME_ZONE,
  type ActivePeriod, type CalendarPattern, type DateWindow, type PricedPeakComponent, type PeakDaySegment,
} from './peakHoursDayPrices';
import { describePeakDays } from './peakHoursTariffDescription';

const HOUR_MS = 3_600_000;
// Some providers publish multi-year versions. Bound pathological validity
// periods without assuming annual versions.
const MAX_VERSION_MS = 10 * 366 * 24 * HOUR_MS;
const MAX_VERSIONS_PER_NAME = 16;
const logger = getLogger('power/peak-hours-tariff');

type TariffVersionIdentity = DateWindow & {
  companyOrgNo: string;
  tariffName: string;
};
/** One dated provider version; unsupported versions never grant ordinary capacity. */
export type PeakHoursTariffVersion = TariffVersionIdentity & (
  | { state: 'supported'; segments: PeakDaySegment[] }
  | { state: 'unsupported' }
);
type SupportedVersion = Extract<PeakHoursTariffVersion, { state: 'supported' }>;

const record = (raw: unknown): Record<string, unknown> => {
  if (!isUnknownRecord(raw)) throw new Error('Expected an object');
  return raw;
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

function startOfDate(raw: unknown): number {
  const key = dateKey(raw);
  // Modern electricity tariffs use modern hourly Swedish clocks. Earlier
  // civil calendars need not share today's hour-aligned offset.
  if (key < '1970-01-01') throw new Error('Unsupported historical calendar date');
  return getDateKeyStartMs(key, SWEDISH_TIME_ZONE);
}

function dateWindow(raw: unknown): DateWindow {
  const period = record(raw);
  const fromMs = startOfDate(period.fromIncluding);
  const toMs = startOfDate(period.toExcluding);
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

function indexPatterns(raw: unknown) {
  const patterns = new Map<string, CalendarPattern>();
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  let skippedPatterns = 0;
  for (const entry of optionalList(raw)) {
    if (!isUnknownRecord(entry) || typeof entry.reference !== 'string' || !entry.reference.trim()) {
      skippedPatterns += 1;
      continue;
    }
    const reference = entry.reference;
    if (seen.has(reference)) {
      ambiguous.add(reference);
      patterns.delete(reference);
      continue;
    }
    seen.add(reference);
    try {
      patterns.set(reference, parsePattern(entry));
    } catch {
      skippedPatterns += 1;
    }
  }
  return { patterns, skippedPatterns, ambiguousPatterns: ambiguous.size };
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

function patternReferences(raw: unknown, patterns: Map<string, CalendarPattern>): CalendarPattern[] {
  return optionalList(raw).map((entry) => {
    const result = patterns.get(string(entry));
    if (!result) throw new Error('Unknown calendar reference');
    return result;
  });
}

function parseActivePeriod(raw: unknown, patterns: Map<string, CalendarPattern>): ActivePeriod {
  const period = record(raw);
  const fromHour = hour(period.fromIncluding);
  const toHour = hour(period.toExcluding) || 24;
  const refs = record(period.calendarPatternReferences);
  const include = patternReferences(refs.include, patterns);
  const exclude = patternReferences(refs.exclude, patterns);
  // Overnight rates need two daily intervals: a wrapped interval has an ambiguous date.
  if (fromHour >= toHour) throw new Error('Unsupported overnight window');
  return { fromHour, toHour, include, exclude };
}

function parseActivePeriods(raw: unknown, patterns: Map<string, CalendarPattern>): ActivePeriod[] {
  // Without recurring periods, the component applies throughout its validity.
  const recurringPeriods = raw === undefined || raw === null ? [] : list(raw);
  if (recurringPeriods.length === 0) return [{ fromHour: 0, toHour: 24, include: [], exclude: [] }];
  return recurringPeriods.flatMap((entry) => {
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

function staticCharge(raw: unknown): number {
  const { priceIncVat, priceExVat, currency } = record(raw);
  if (currency !== 'SEK' || !nonNegativeNumber(priceExVat)
    || (priceIncVat !== undefined && (!nonNegativeNumber(priceIncVat) || (priceIncVat > 0) !== (priceExVat > 0)))) {
    throw new Error('Invalid peak charge');
  }
  return priceExVat;
}

function parseComponent(
  raw: unknown, patterns: Map<string, CalendarPattern>,
): PricedPeakComponent {
  const component = record(raw);
  if (component.type !== 'peak') throw new Error('Unsupported non-static power component');
  const validity = dateWindow(component.validPeriod);
  const priceExVat = staticCharge(component.price);
  const periods = parseActivePeriods(component.recurringPeriods, patterns);
  const windowed = periods.some((period) => period.fromHour !== 0 || period.toHour !== 24);
  const identification = component.peakIdentificationSettings === undefined
    ? undefined : record(component.peakIdentificationSettings);
  // A non-hourly rate is not comparable to an hourly rate. Some all-day base
  // charges omit settlement metadata; the constant price is still usable.
  if ((component.unit !== undefined && component.unit !== 'kW')
    || (identification !== undefined && identification.peakDuration !== 'PT1H')
    || (windowed && priceExVat > 0 && identification === undefined)) {
    throw new Error('Unsupported peak settlement');
  }
  return { ...validity, periods, priceExVat };
}

function parseVersion(
  tariff: Record<string, unknown>, identity: TariffVersionIdentity, patterns: Map<string, CalendarPattern>,
): PeakHoursTariffVersion {
  try {
    if (tariff.timeZone !== SWEDISH_TIME_ZONE || identity.toMs - identity.fromMs > MAX_VERSION_MS) {
      throw new Error('Unsupported tariff calendar');
    }
    const components = tariff.powerPrice === undefined ? [] : list(record(tariff.powerPrice).components);
    const priced = components.map((component) => parseComponent(component, patterns))
      .map((component) => ({
        ...component,
        fromMs: Math.max(component.fromMs, identity.fromMs),
        toMs: Math.min(component.toMs, identity.toMs),
      }))
      .filter((component) => component.fromMs < component.toMs);
    return { ...identity, state: 'supported', segments: compilePeakDaySegments(identity, priced) };
  } catch {
    // Do not interpret a newer but unsupported version as ordinary capacity.
    return { ...identity, state: 'unsupported' };
  }
}

const hasTariffName = (value: unknown): value is string => (
  typeof value === 'string' && value.trim().length > 0 && value.length <= 300
);

type AdmittedTariffRow = { tariff: Record<string, unknown>; identity: TariffVersionIdentity };
type TariffRowRead =
  | { kind: 'unidentifiable' | 'unrelated' | 'malformed' }
  | { kind: 'dated'; row: AdmittedTariffRow };

function readTariffRow(raw: unknown, companyOrgNo: string): TariffRowRead {
  if (!isUnknownRecord(raw) || !isTariffCompanyOrgNo(raw.companyOrgNo)) return { kind: 'unidentifiable' };
  // Shared endpoints include other companies, and production is intentionally ignored.
  if (raw.companyOrgNo !== companyOrgNo || raw.direction === 'production') return { kind: 'unrelated' };
  if (raw.direction !== 'consumption' || !hasTariffName(raw.name)) return { kind: 'malformed' };
  try {
    const identity = { ...dateWindow(raw.validPeriod), companyOrgNo, tariffName: raw.name };
    return { kind: 'dated', row: { tariff: raw, identity } };
  } catch {
    // Without dates this row cannot establish an applicable or overlapping version.
    return { kind: 'malformed' };
  }
}

function addTariffRow(
  row: AdmittedTariffRow, byName: Map<string, AdmittedTariffRow[]>, dropped: Set<string>,
): void {
  const { tariffName } = row.identity;
  if (dropped.has(tariffName)) return;
  const versions = byName.get(tariffName) ?? [];
  if (versions.length >= MAX_VERSIONS_PER_NAME) {
    // A truncated set could silently omit the applicable or overlapping version.
    dropped.add(tariffName);
    byName.delete(tariffName);
    return;
  }
  byName.set(tariffName, [...versions, row]);
}

/** Isolate unreadable rows and bound each distinct name independently. The same
 * admission runs before cache projection, so offline restores see the same rows. */
function admitTariffRows(raw: unknown, companyOrgNo: string) {
  const entries = list(raw);
  const byName = new Map<string, AdmittedTariffRow[]>();
  const dropped = new Set<string>();
  let recognizableRows = 0;
  let skippedRows = 0;
  let malformedOwnRows = 0;
  let datedOwnRows = 0;
  for (const entry of entries) {
    const parsed = readTariffRow(entry, companyOrgNo);
    if (parsed.kind !== 'unidentifiable') recognizableRows += 1;
    if (parsed.kind === 'unrelated') continue;
    if (parsed.kind === 'dated') {
      datedOwnRows += 1;
      addTariffRow(parsed.row, byName, dropped);
      continue;
    }
    skippedRows += 1;
    if (parsed.kind === 'malformed') malformedOwnRows += 1;
  }
  // A fully unreadable nonempty response is a fetch failure, not an empty catalogue.
  if ((entries.length > 0 && recognizableRows === 0) || (malformedOwnRows > 0 && datedOwnRows === 0)) {
    throw new Error('Unreadable tariff versions');
  }
  return { rows: [...byName.values()].flat(), skippedRows, droppedNames: dropped.size };
}

/** Validate the selected network company's consumption versions; shared endpoints may serve other companies. */
export function parsePeakHoursTariffCatalogue(
  raw: unknown, companyOrgNo: string, source: 'fetch' | 'restore',
): PeakHoursTariffVersion[] {
  const catalogue = record(raw);
  const { patterns, skippedPatterns, ambiguousPatterns } = indexPatterns(catalogue.calendarPatterns);
  const { rows, skippedRows, droppedNames } = admitTariffRows(catalogue.tariffs, companyOrgNo);
  const versions = rows.map(({ tariff, identity }) => parseVersion(tariff, identity, patterns));
  const unsupportedVersions = versions.filter((version) => version.state === 'unsupported').length;
  const skipped = skippedPatterns || ambiguousPatterns || skippedRows || droppedNames || unsupportedVersions;
  if (source === 'fetch' && skipped) {
    logger.warn({
      event: 'peak_hours_catalogue_rows_skipped', companyOrgNo,
      skippedPatterns, ambiguousPatterns, skippedRows, droppedNames, unsupportedVersions,
    });
  }
  // eslint-disable-next-line functional/immutable-data -- Sort the local parser result.
  return versions.sort((a, b) => a.tariffName.localeCompare(b.tariffName) || a.fromMs - b.fromMs);
}

/** Offer current and future versions with at least one day of higher-priced hours. */
export function selectablePeakHoursTariffNames(versions: readonly PeakHoursTariffVersion[], atMs: number): string[] {
  return [...new Set(versions.filter((version) => version.state === 'supported' && version.toMs > atMs
    && hasPeakDay(version.segments, atMs)).map((version) => version.tariffName))];
}

const CACHE_FORMAT = 'peak-hours-calendar-v1';

/** The provider-shaped cache needs only the selected company's calendar fields. */
export function projectPeakHoursTariffCache(raw: unknown, companyOrgNo: string, tariffName?: string) {
  const catalogue = record(raw);
  const tariffs = admitTariffRows(catalogue.tariffs, companyOrgNo).rows
    .filter(({ identity }) => tariffName === undefined || identity.tariffName === tariffName)
    .map(({ tariff }) => ({
      companyOrgNo: tariff.companyOrgNo,
      direction: tariff.direction,
      timeZone: tariff.timeZone,
      name: tariff.name,
      validPeriod: tariff.validPeriod,
      powerPrice: tariff.powerPrice,
    }));
  return { cacheFormat: CACHE_FORMAT, tariffs, calendarPatterns: optionalList(catalogue.calendarPatterns) };
}

export const isProjectedPeakHoursTariffCache = (raw: unknown): boolean => (
  record(raw).cacheFormat === CACHE_FORMAT
);

export const peakHoursTariffCatalogueMark = (versions: readonly PeakHoursTariffVersion[]): string => (
  createHash('sha256').update(JSON.stringify(versions)).digest('hex')
);

function supportedAt(versions: readonly PeakHoursTariffVersion[], atMs: number): SupportedVersion | undefined {
  const candidates = versions.filter((version) => contains(version, atMs));
  const [candidate] = candidates;
  return candidates.length === 1 && candidate?.state === 'supported' ? candidate : undefined;
}

const nextHour = (atMs: number): number => (Math.floor(atMs / HOUR_MS) + 1) * HOUR_MS;
const point = (atMs: number): DateWindow => ({ fromMs: atMs, toMs: atMs });

/** Candidate boundaries may be scanned only within segments with peak hours; long
 * off-season spans and absent/unsupported years need no per-hour work. */
function boundarySources(versions: readonly PeakHoursTariffVersion[]): DateWindow[] {
  // eslint-disable-next-line functional/immutable-data -- Sort freshly constructed transition candidates.
  return versions.flatMap((version) => [
    point(version.fromMs), point(version.toMs),
    ...(version.state === 'supported' ? peakDayBoundarySources(version.segments) : []),
  ]).sort((a, b) => a.fromMs - b.fromMs);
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
    return version && !isPeakHour(version.segments, atMs) ? this.ordinaryLimitKw : this.peakLimitKw;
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
    return version ? describePeakDays(version.segments) : null;
  }
}
