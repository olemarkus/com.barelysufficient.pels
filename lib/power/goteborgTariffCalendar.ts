import type { GoteborgProductCode, CapacityTariffSelection } from '../../packages/contracts/src/capacityTariff';
import {
  GOTEBORG_PRODUCT_CEILINGS_KW, goteborgChargeableTargetKw, isGoteborgProductCode,
} from '../../packages/shared-domain/src/settings/capacityTariff';
import type { TariffCapacitySchedule } from './heldCapacityLimit';
import { createHash } from 'node:crypto';

const HOUR_MS = 3_600_000;
const STANDARD_TIME_OFFSET_MS = HOUR_MS;
// Contracted versions are annual today. Treat an unexpectedly long version
// as unsupported instead of scanning an untrusted multi-century calendar.
const MAX_VERSION_MS = 2 * 366 * 24 * HOUR_MS;
const MAX_VERSIONS_PER_PRODUCT = 16;
type DateWindow = { fromMs: number; toMs: number };
type CalendarPattern =
  | { frequency: 'weekly'; days: number[] }
  | { frequency: 'dated'; dates: string[] };
type ActivePeriod = {
  fromHour: number;
  toHour: number;
  include: CalendarPattern[];
  exclude: CalendarPattern[];
};
type PeakComponent = DateWindow & { chargeable: boolean; periods: ActivePeriod[] };
type TariffVersion = DateWindow & { productCode: GoteborgProductCode; components: PeakComponent[] };
type Selection = Extract<CapacityTariffSelection, { kind: 'goteborg' }>;
type CalendarClass = 'chargeable' | 'free' | 'uncovered';

const record = (raw: unknown): Record<string, unknown> => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Expected an object');
  return raw as Record<string, unknown>;
};

const list = (raw: unknown): unknown[] => {
  if (!Array.isArray(raw)) throw new Error('Expected an array');
  return raw as unknown[];
};

const string = (raw: unknown): string => {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error('Expected a non-empty string');
  return raw;
};

const dateKey = (raw: unknown): string => {
  const date = string(raw);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid date');
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) throw new Error('Invalid date');
  return date;
};

const dateWindow = (raw: unknown): DateWindow => {
  const period = record(raw);
  const fromMs = Date.parse(`${dateKey(period.fromIncluding)}T00:00:00+01:00`);
  const toMs = Date.parse(`${dateKey(period.toExcluding)}T00:00:00+01:00`);
  if (fromMs >= toMs) throw new Error('Invalid validity period');
  return { fromMs, toMs };
};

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
  const dates = list(pattern.dates).map(dateKey);
  const days = list(pattern.days).map((day) => {
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 7) {
      throw new Error('Invalid weekday');
    }
    return day;
  });
  if (pattern.frequency === 'P1W' && dates.length === 0 && days.length > 0) {
    return { frequency: 'weekly', days: [...new Set(days)].sort() };
  }
  if (pattern.frequency === 'P1Y' && days.length === 0) {
    // Dated exclusions in the catalogue are explicit dates, not annually repeated month/day rules.
    return { frequency: 'dated', dates: [...new Set(dates)].sort() };
  }
  throw new Error('Unsupported calendar pattern');
}

function patternReferences(raw: unknown, patterns: Map<string, Record<string, unknown>>): CalendarPattern[] {
  return list(raw).map((entry) => {
    const result = patterns.get(string(entry));
    if (!result) throw new Error('Unknown calendar reference');
    return parsePattern(result);
  });
}

function parseActivePeriods(raw: unknown, patterns: Map<string, Record<string, unknown>>): ActivePeriod[] {
  return list(raw).flatMap((entry) => {
    const recurring = record(entry);
    if (recurring.frequency !== 'P1D' || recurring.reference !== 'main') throw new Error('Unsupported recurrence');
    return list(recurring.activePeriods).map((active) => {
      const period = record(active);
      const fromHour = hour(period.fromIncluding);
      const toHour = hour(period.toExcluding) || 24;
      // The published calendar splits overnight windows at midnight.
      if (fromHour >= toHour) throw new Error('Unsupported overnight window');
      const refs = record(period.calendarPatternReferences);
      const include = patternReferences(refs.include, patterns);
      const exclude = patternReferences(refs.exclude, patterns);
      if (!include.length) throw new Error('No inclusion calendar');
      return { fromHour, toHour, include, exclude };
    });
  });
}

function parseComponent(raw: unknown, patterns: Map<string, Record<string, unknown>>): PeakComponent {
  const component = record(raw);
  const identification = record(component.peakIdentificationSettings);
  if (component.type !== 'peak' || component.unit !== 'kW' || identification.peakDuration !== 'PT1H') {
    throw new Error('Unsupported peak settlement');
  }
  const { priceIncVat, priceExVat, currency } = record(component.price);
  if (currency !== 'SEK' || typeof priceIncVat !== 'number' || typeof priceExVat !== 'number'
    || !Number.isFinite(priceIncVat) || !Number.isFinite(priceExVat)
    || priceIncVat < 0 || priceExVat < 0 || (priceIncVat > 0) !== (priceExVat > 0)) {
    throw new Error('Invalid peak charge');
  }
  const periods = parseActivePeriods(component.recurringPeriods, patterns);
  if (!periods.length) throw new Error('No recurring periods');
  return { ...dateWindow(component.validPeriod), chargeable: priceExVat > 0, periods };
}

/** Validate the provider's public catalogue before admitting any calendar information. */
export function parseGoteborgTariffCatalogue(raw: unknown): TariffVersion[] {
  const catalogue = record(raw);
  const patterns = indexPatterns(catalogue.calendarPatterns);
  const versions: TariffVersion[] = [];
  for (const entry of list(catalogue.tariffs)) {
    const tariff = record(entry);
    if (!isGoteborgProductCode(tariff.product)) continue;
    if (tariff.companyOrgNo !== '556379-2729' || tariff.direction !== 'consumption'
      || tariff.timeZone !== 'Europe/Stockholm' || tariff.billingPeriod !== 'P1M') {
      throw new Error('Unsupported contracted tariff identity');
    }
    const validity = dateWindow(tariff.validPeriod);
    let components: PeakComponent[];
    try {
      if (validity.toMs - validity.fromMs > MAX_VERSION_MS) throw new Error('Unsupported version duration');
      components = list(record(tariff.powerPrice).components).map((component) => parseComponent(component, patterns));
    } catch {
      // A known product/version with unsupported components covers no hours. Do not
      // mistake an unsupported new version for the last known valid recurrence.
      components = [];
    }
    if (versions.filter((version) => version.productCode === tariff.product).length >= MAX_VERSIONS_PER_PRODUCT) {
      throw new Error('Too many contracted tariff versions');
    }
    // eslint-disable-next-line functional/immutable-data -- Local parser accumulator.
    versions.push({ fromMs: validity.fromMs, toMs: validity.toMs, productCode: tariff.product, components });
  }
  // eslint-disable-next-line functional/immutable-data -- Sort the local parser result, not its input.
  return versions.sort((a, b) => a.productCode.localeCompare(b.productCode) || a.fromMs - b.fromMs);
}

const CACHE_FORMAT = 'goteborg-static-calendar-v1';

/** The provider-shaped cache needs only the static products and calendar fields the parser consumes. */
export function projectGoteborgTariffCache(raw: unknown) {
  const catalogue = record(raw);
  const tariffs = list(catalogue.tariffs).map(record)
    .filter((tariff) => isGoteborgProductCode(tariff.product))
    .map((tariff) => ({
      companyOrgNo: tariff.companyOrgNo,
      direction: tariff.direction,
      timeZone: tariff.timeZone,
      billingPeriod: tariff.billingPeriod,
      product: tariff.product,
      validPeriod: tariff.validPeriod,
      powerPrice: tariff.powerPrice,
    }));
  return { cacheFormat: CACHE_FORMAT, tariffs, calendarPatterns: catalogue.calendarPatterns };
}

/** Older raw catalogue caches remain readable; migrate once on the next successful fetch. */
export const isProjectedGoteborgTariffCache = (raw: unknown): boolean => (
  record(raw).cacheFormat === CACHE_FORMAT
);

export const goteborgTariffCatalogueMark = (versions: readonly TariffVersion[]): string => (
  createHash('sha256').update(JSON.stringify(versions)).digest('hex')
);

const contains = (window: DateWindow, atMs: number): boolean => window.fromMs <= atMs && atMs < window.toMs;

const matchPattern = (pattern: CalendarPattern, standardTime: Date): boolean => (
  pattern.frequency === 'weekly'
    ? pattern.days.includes(standardTime.getUTCDay() || 7)
    : pattern.dates.includes(standardTime.toISOString().slice(0, 10))
);

function matchActivePeriod(period: ActivePeriod, standardTime: Date): boolean {
  return standardTime.getUTCHours() >= period.fromHour && standardTime.getUTCHours() < period.toHour
    && period.include.some((pattern) => matchPattern(pattern, standardTime))
    && !period.exclude.some((pattern) => matchPattern(pattern, standardTime));
}

function classifyAt(versions: readonly TariffVersion[], atMs: number): CalendarClass {
  const candidates = versions.filter((version) => contains(version, atMs));
  const [candidate] = candidates;
  if (!candidate || candidates.length !== 1) return 'uncovered';
  const standardTime = new Date(atMs + STANDARD_TIME_OFFSET_MS);
  const components = candidate.components.filter((component) => (
    contains(component, atMs) && component.periods.some((period) => matchActivePeriod(period, standardTime))
  ));
  const [component] = components;
  if (!component || components.some((entry) => entry.chargeable !== component.chargeable)) {
    return 'uncovered';
  }
  return component.chargeable ? 'chargeable' : 'free';
}

const nextHour = (atMs: number): number => (Math.floor(atMs / HOUR_MS) + 1) * HOUR_MS;

/** All rules are hour-aligned in fixed UTC+1, including validity boundaries. */
export class GoteborgTariffSchedule implements TariffCapacitySchedule {
  readonly fingerprint: string;
  private readonly versions: readonly TariffVersion[];
  private readonly ordinaryLimitKw: number;
  private readonly chargeableLimitKw: number;
  private readonly lastEndMs: number;

  constructor(versions: readonly TariffVersion[], selection: Selection, ordinaryLimitKw: number) {
    this.versions = versions.filter((version) => version.productCode === selection.productCode);
    this.lastEndMs = Math.max(Number.NEGATIVE_INFINITY, ...this.versions
      .filter((version) => version.components.length > 0).map((version) => version.toMs));
    this.ordinaryLimitKw = Math.min(ordinaryLimitKw, GOTEBORG_PRODUCT_CEILINGS_KW[selection.productCode]);
    this.chargeableLimitKw = goteborgChargeableTargetKw(ordinaryLimitKw, selection);
    this.fingerprint = createHash('sha256').update(JSON.stringify([
      selection.productCode, this.ordinaryLimitKw, this.chargeableLimitKw, this.versions,
    ])).digest('hex');
  }

  at = (atMs: number): number => classifyAt(this.versions, atMs) === 'free'
    ? this.ordinaryLimitKw : this.chargeableLimitKw;

  /** Candidate boundaries of supported versions, skipping uncovered gaps. */
  private *boundaries(startMs: number, endMs: number): Generator<number> {
    let lastVisitedMs = startMs;
    for (const version of this.versions) {
      if (!version.components.length) continue;
      const first = Math.max(nextHour(lastVisitedMs), version.fromMs);
      const last = Math.min(endMs - 1, version.toMs);
      for (let boundary = first; boundary <= last; boundary += HOUR_MS) {
        yield boundary;
        lastVisitedMs = boundary;
      }
    }
  }

  transitions = (startMs: number, endMs: number): number[] => {
    if (this.ordinaryLimitKw === this.chargeableLimitKw) return [];
    const changes: number[] = [];
    for (const atMs of this.boundaries(startMs, endMs)) {
      if (this.at(atMs) !== this.at(atMs - 1)) changes.push(atMs);
    }
    return changes;
  };

  coverage(atMs: number): { kind: 'covered'; endsAtMs: number } | { kind: 'uncovered' } {
    if (classifyAt(this.versions, atMs) === 'uncovered') return { kind: 'uncovered' };
    for (const boundary of this.boundaries(atMs, this.lastEndMs)) {
      if (classifyAt(this.versions, boundary) === 'uncovered') return { kind: 'covered', endsAtMs: boundary };
    }
    return { kind: 'covered', endsAtMs: this.lastEndMs };
  }

  nextTransition(atMs: number): { atMs: number; limitKw: number } | null {
    if (!this.versions.length || this.ordinaryLimitKw === this.chargeableLimitKw) return null;
    const current = this.at(atMs);
    for (const boundary of this.boundaries(atMs, this.lastEndMs + 1)) {
      const limitKw = this.at(boundary);
      if (limitKw !== current) return { atMs: boundary, limitKw };
    }
    return null;
  }
}
