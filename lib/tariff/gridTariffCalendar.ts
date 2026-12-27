import { isTariffCompanyOrgNo } from '../../packages/shared-domain/src/settings/swedenPrice';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { getLogger } from '../logging/logger';
import { getDateKeyStartMs, isCalendarDateKey } from '../../packages/shared-domain/src/utils/dateUtils';
import { createHash } from 'node:crypto';
import {
  compilePeakDaySegments, hasPeakDay, SWEDISH_TIME_ZONE,
  type ActivePeriod, type CalendarPattern, type DateWindow, type PricedPeakComponent, type PeakDaySegment,
} from './peakHoursDayPrices';
import { compareSwedishTextForDisplay, compareTextByCodeUnits } from '../../packages/shared-domain/src/textOrder';

const HOUR_MS = 3_600_000;
// Power transition searches may scan hourly within supported peak windows.
const MAX_POWER_VERSION_MS = 10 * 366 * 24 * HOUR_MS;
const MAX_VERSIONS_PER_NAME = 16;
const logger = getLogger('power/peak-hours-tariff');

export type TariffVersionIdentity = DateWindow & {
  companyOrgNo: string;
  tariffName: string;
};
type PowerFacet = { state: 'supported'; segments: PeakDaySegment[] } | { state: 'unsupported' };
export type EnergyCharge = DateWindow & { periods: ActivePeriod[] } & (
  | { kind: 'fixed'; priceExVat: number; priceIncVat: number }
  | { kind: 'spot'; multiplier: number }
);
type EnergyFacet = { state: 'supported'; charges: EnergyCharge[] } | { state: 'unsupported' };
/** Independently supported power and per-kWh facets of one dated provider version. */
export type GridTariffVersion = TariffVersionIdentity & {
  power: PowerFacet;
  energy: EnergyFacet;
  household: boolean;
  /** The company's own codes for this version, used to recognise it after a rename. */
  productCodes: readonly string[];
};
export type PeakHoursTariffVersion = TariffVersionIdentity & PowerFacet;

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

const wallHour = (raw: unknown, resolutionMinutes: number): number => {
  const value = string(raw);
  if (!/^([01]\d|2[0-3]):[0-5]\d:00$/.test(value)) throw new Error('Unsupported settlement boundary');
  const minutes = Number(value.slice(3, 5));
  if (minutes % resolutionMinutes !== 0) throw new Error('Unsupported settlement boundary');
  return Number(value.slice(0, 2)) + minutes / 60;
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

function parseActivePeriod(
  raw: unknown, patterns: Map<string, CalendarPattern>, resolutionMinutes: number,
): ActivePeriod {
  const period = record(raw);
  const fromHour = wallHour(period.fromIncluding, resolutionMinutes);
  const toHour = wallHour(period.toExcluding, resolutionMinutes) || 24;
  const refs = record(period.calendarPatternReferences);
  const include = patternReferences(refs.include, patterns);
  const exclude = patternReferences(refs.exclude, patterns);
  // Overnight rates need two daily intervals: a wrapped interval has an ambiguous date.
  if (fromHour >= toHour) throw new Error('Unsupported overnight window');
  return { fromHour, toHour, include, exclude };
}

function parseActivePeriods(
  raw: unknown, patterns: Map<string, CalendarPattern>, resolutionMinutes = 60,
): ActivePeriod[] {
  // Without recurring periods, the component applies throughout its validity.
  const recurringPeriods = raw === undefined || raw === null ? [] : list(raw);
  if (recurringPeriods.length === 0) return [{ fromHour: 0, toHour: 24, include: [], exclude: [] }];
  return recurringPeriods.flatMap((entry) => {
    const recurring = record(entry);
    string(recurring.reference);
    if (recurring.frequency !== 'P1D' && recurring.frequency !== 'P1W') throw new Error('Unsupported recurrence');
    const periods = list(recurring.activePeriods)
      .map((active) => parseActivePeriod(active, patterns, resolutionMinutes));
    if (!periods.length) throw new Error('No active periods');
    return periods;
  });
}

const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const nonNegativeNumber = (value: unknown): value is number => finiteNumber(value) && value >= 0;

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

function clipToVersion<T extends DateWindow>(components: T[], identity: TariffVersionIdentity): T[] {
  return components.map((component) => ({
    ...component,
    fromMs: Math.max(component.fromMs, identity.fromMs),
    toMs: Math.min(component.toMs, identity.toMs),
  })).filter((component) => component.fromMs < component.toMs);
}

function parsePowerFacet(
  raw: unknown, identity: TariffVersionIdentity, patterns: Map<string, CalendarPattern>,
): PowerFacet {
  try {
    const components = raw === undefined ? [] : list(record(raw).components);
    const priced = clipToVersion(components.map((component) => parseComponent(component, patterns)), identity);
    return { state: 'supported', segments: compilePeakDaySegments(identity, priced) };
  } catch {
    // An unsupported dated power facet never grants ordinary capacity.
    return { state: 'unsupported' };
  }
}

function parseEnergyComponent(
  raw: unknown, patterns: Map<string, CalendarPattern>, sectionUnit: unknown,
): EnergyCharge {
  const component = record(raw);
  const unit = component.unit === undefined ? sectionUnit : component.unit;
  if (unit !== 'kWh') throw new Error('Unsupported energy charge unit');
  const validity = dateWindow(component.validPeriod);
  const periods = parseActivePeriods(component.recurringPeriods, patterns, 15);
  if (component.type === 'spot') {
    const { multiplier, currency } = record(component.spotPriceSettings);
    const hasFixedPrice = component.price !== undefined && Object.keys(record(component.price)).length > 0;
    if (currency !== 'SEK' || !finiteNumber(multiplier) || hasFixedPrice) {
      throw new Error('Invalid spot-based grid rate');
    }
    return { ...validity, periods, kind: 'spot', multiplier };
  }
  if (component.type !== 'fixed') throw new Error('Unsupported energy charge type');
  const { priceExVat, priceIncVat, currency } = record(component.price);
  if (currency !== 'SEK' || !finiteNumber(priceExVat) || !finiteNumber(priceIncVat)) {
    throw new Error('Invalid fixed per-kWh rate');
  }
  return { ...validity, periods, kind: 'fixed', priceExVat, priceIncVat };
}

function parseEnergyFacet(
  raw: unknown, identity: TariffVersionIdentity, patterns: Map<string, CalendarPattern>,
): EnergyFacet {
  try {
    // A missing energyPrice field (including a legacy cache projection) is
    // not evidence that this tariff charges nothing. An explicit empty list is.
    const { components, unit } = record(raw);
    const parsed = list(components).map((component) => parseEnergyComponent(component, patterns, unit));
    const charges = clipToVersion(parsed, identity);
    return { state: 'supported', charges };
  } catch {
    return { state: 'unsupported' };
  }
}

const catalogueDescription = (value: unknown): string | undefined => (
  typeof value === 'string' && value.length <= 1_000 ? value : undefined
);

/** The catalogue only publishes free-text connection descriptions today. Use
 * explicit fuse sizes or household terms to order choices, without restricting them. */
function householdConnection(text: string | undefined): boolean | undefined {
  if (text === undefined) return undefined;
  if (/högspänn|high voltage|tillfällig anslutning/iu.test(text)) return false;
  const ratings = [...text.matchAll(/(?:(över|over|above|>)\s*)?\b(\d+)\s*(?:A|ampere)\b/giu)];
  if (ratings.length) return ratings.every(([, above, amps]) => above === undefined && Number(amps) <= 63);
  if (/lägenhet|privatkund|småhus|villa|hushåll|apartment|household/iu.test(text)) return true;
  return undefined;
}

function parseVersion(
  tariff: Record<string, unknown>, identity: TariffVersionIdentity, patterns: Map<string, CalendarPattern>,
): GridTariffVersion {
  const household = householdConnection(catalogueDescription(tariff.description))
    ?? householdConnection(identity.tariffName) ?? false;
  const productCodes = hasTariffName(tariff.product) ? [tariff.product] : [];
  if (tariff.timeZone !== SWEDISH_TIME_ZONE) {
    return { ...identity, household, productCodes, power: { state: 'unsupported' }, energy: { state: 'unsupported' } };
  }
  return {
    ...identity, household, productCodes,
    power: identity.toMs - identity.fromMs <= MAX_POWER_VERSION_MS
      ? parsePowerFacet(tariff.powerPrice, identity, patterns) : { state: 'unsupported' },
    energy: parseEnergyFacet(tariff.energyPrice, identity, patterns),
  };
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

/** What PELS reads from a version. Its name, codes and description are not part of it. */
export const tariffTerms = ({ power, energy }: GridTariffVersion): string => JSON.stringify([power, energy]);

/** A company can publish one tariff twice under one name and period, with only
 * the product code differing. Those rows are one version; differing rows stay
 * apart, so their overlap still resolves to no version. */
function mergeIdenticalVersions(versions: readonly GridTariffVersion[]): GridTariffVersion[] {
  const merged = new Map<string, GridTariffVersion>();
  for (const version of versions) {
    const key = JSON.stringify([version.tariffName, version.fromMs, version.toMs, tariffTerms(version)]);
    const held = merged.get(key);
    merged.set(key, held
      ? { ...held, productCodes: [...new Set([...held.productCodes, ...version.productCodes])] } : version);
  }
  return [...merged.values()];
}

/** Validate the selected network company's consumption versions; shared endpoints may serve other companies. */
export function parseGridTariffCatalogue(
  raw: unknown, companyOrgNo: string, source: 'fetch' | 'restore' = 'fetch',
): GridTariffVersion[] {
  const catalogue = record(raw);
  const { patterns, skippedPatterns, ambiguousPatterns } = indexPatterns(catalogue.calendarPatterns);
  const { rows, skippedRows, droppedNames } = admitTariffRows(catalogue.tariffs, companyOrgNo);
  const versions = rows.map(({ tariff, identity }) => parseVersion(tariff, identity, patterns));
  const unsupportedVersions = versions.filter((version) => version.power.state === 'unsupported').length;
  const unsupportedEnergyVersions = versions.filter((version) => version.energy.state === 'unsupported').length;
  const skipped = skippedPatterns || ambiguousPatterns || skippedRows || droppedNames || unsupportedVersions
    || unsupportedEnergyVersions;
  if (source === 'fetch' && skipped) {
    logger.warn({
      event: 'peak_hours_catalogue_rows_skipped', companyOrgNo,
      skippedPatterns, ambiguousPatterns, skippedRows, droppedNames, unsupportedVersions, unsupportedEnergyVersions,
    });
  }
  // eslint-disable-next-line functional/immutable-data -- Sort the local parser result.
  return mergeIdenticalVersions(versions).sort((a, b) => (
    compareTextByCodeUnits(a.tariffName, b.tariffName) || a.fromMs - b.fromMs
  ));
}

/** Offer current and future versions with at least one day of higher-priced hours. */
export function selectablePeakHoursTariffNames(versions: readonly GridTariffVersion[], atMs: number): string[] {
  return [...new Set(versions.filter((version) => version.power.state === 'supported' && version.toMs > atMs
    && hasPeakDay(version.power.segments, atMs)).map((version) => version.tariffName))];
}

const CACHE_FORMAT = 'swedish-tariff-calendar-v2';

/** The provider-shaped cache needs only the selected company's calendar fields. */
export function projectGridTariffCache(raw: unknown, companyOrgNo: string, tariffNames?: readonly string[]) {
  const catalogue = record(raw);
  const tariffs = admitTariffRows(catalogue.tariffs, companyOrgNo).rows
    .filter(({ identity }) => tariffNames === undefined || tariffNames.includes(identity.tariffName))
    .map(({ tariff }) => ({
      companyOrgNo: tariff.companyOrgNo,
      direction: tariff.direction,
      timeZone: tariff.timeZone,
      name: tariff.name,
      product: tariff.product,
      description: catalogueDescription(tariff.description),
      validPeriod: tariff.validPeriod,
      powerPrice: tariff.powerPrice,
      energyPrice: tariff.energyPrice,
    }));
  return { cacheFormat: CACHE_FORMAT, tariffs, calendarPatterns: optionalList(catalogue.calendarPatterns) };
}

export const isProjectedGridTariffCache = (raw: unknown): boolean => (
  record(raw).cacheFormat === CACHE_FORMAT
);

export type GridTariffMarks = { power: string; energy: string };

/** Only the changed facet invalidates its consumer. */
export function gridTariffMarks(versions: readonly GridTariffVersion[]): GridTariffMarks {
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return {
    power: hash(versions.map(({ companyOrgNo, tariffName, fromMs, toMs, power }) => (
      { companyOrgNo, tariffName, fromMs, toMs, ...power }
    ))),
    energy: hash(versions.map(({ companyOrgNo, tariffName, fromMs, toMs, energy }) => (
      { companyOrgNo, tariffName, fromMs, toMs, ...energy }
    ))),
  };
}

/** The source picker offers energy-capable tariffs regardless of peak policy. */
export function selectableGridTariffs(versions: readonly GridTariffVersion[], atMs: number) {
  const peakNames = new Set(selectablePeakHoursTariffNames(versions, atMs));
  // Versions of each name arrive date-ordered. Take the current or earliest future
  // supported version's connection description for the ordering.
  const options = new Map<string, boolean>();
  for (const version of versions) {
    if (version.energy.state === 'supported' && version.toMs > atMs && !options.has(version.tariffName)) {
      options.set(version.tariffName, version.household);
    }
  }
  return [...options].sort(([a, aHousehold], [b, bHousehold]) => (
    Number(bHousehold) - Number(aHousehold) || compareSwedishTextForDisplay(a, b)
  )).map(([tariffName]) => ({ tariffName, hasPeakHours: peakNames.has(tariffName) }));
}
