import { readSavedFriNettleieFile } from './friNettleieFetch';
import type { NorwayCapacityTariffRead } from '../../packages/contracts/src/norwayCapacityTariff';
import { readSavedNorwayCapacityTariff } from './norwayCapacityTariff';
import {
  calculateElectricitySupport,
  consumptionTaxNeedsMunicipality,
  getRegionalPricingRules,
  isConsumptionTaxExempt,
} from './priceComponents';
import {
  getDateKeyInTimeZone,
  getZonedParts,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { getNorgesprisTarget, getVatMultiplier } from '../../packages/shared-domain/src/price/norwayPrice';
import { NORWAY_PRICE_MODEL } from '../utils/settingsKeys';
import {
  DEFAULT_NORGESPRIS_HOURLY_USAGE_ESTIMATE_KWH,
  getNorgesprisMonthlyCapForTariffGroup,
} from './norwayPriceDefaults';
import {
  readNorgesprisCapUsage,
  type NorgesprisCapUsage,
  type TariffPowerRead,
} from './priceServiceNorgespris';
import type { PriceDataStore } from './priceDataStore';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { CombinedHourlyPrice, PriceScheme } from './priceTypes';
import type { NorwayPriceModelSetting } from '../../packages/contracts/src/settingsUi/prices';

/** Declared once, in contracts, beside the settings UI read that reports it. */
export type NorwayPriceModel = NorwayPriceModelSetting;

/**
 * The Norway source's settings keys, owned here so every reader that reports
 * on them (the series build, the price-setup read, the source resolution)
 * names the same keys.
 */
export const NORWAY_SETTING_KEYS = {
  priceArea: 'price_area',
  county: 'nettleie_fylke',
  organizationNumber: 'nettleie_orgnr',
  tariffGroup: 'nettleie_tariffgruppe',
  pricingModel: NORWAY_PRICE_MODEL,
  providerSurcharge: 'provider_surcharge',
} as const;

/**
 * The municipality the hub is in, which PELS finds and saves itself. Not one of
 * `NORWAY_SETTING_KEYS`: a written key there is the owner having set up the
 * Norway source, and the owner never writes this one.
 */
export const NORWAY_MUNICIPALITY = 'nettleie_kommune';

const MUNICIPALITY_CODE = /^\d{4}$/;

export const isNorwayMunicipalityCode = (value: unknown): value is string => (
  typeof value === 'string' && MUNICIPALITY_CODE.test(value)
);

/** Saves the municipality PELS found; `onChanged` runs only when it differs from the saved one. */
export const saveNorwayMunicipality = (
  settings: Pick<SettingsPort, 'get' | 'set'>, municipalityCode: string, onChanged: () => void,
): void => {
  if (settings.get(NORWAY_MUNICIPALITY) === municipalityCode) return;
  settings.set(NORWAY_MUNICIPALITY, municipalityCode);
  onChanged();
};

/** The Norway-scheme settings the combined-series build reads, with their defaults applied. */
export type NorwaySchemeSettings = {
  priceArea: string;
  countyCode: string;
  /** `null` until PELS has found the municipality the hub is in. */
  municipalityCode: string | null;
  organizationNumber: string | null;
  tariffGroup: string;
  norwayPriceModel: NorwayPriceModel;
};

/** Whether the county leaves the consumption tax open and the municipality that settles it is not found yet. */
export const missesNorwayMunicipality = (
  scheme: PriceScheme, { countyCode, municipalityCode }: NorwaySchemeSettings,
): boolean => scheme === 'norway' && municipalityCode === null && consumptionTaxNeedsMunicipality(countyCode);

const stringOr = (value: unknown, fallback: string): string => (
  typeof value === 'string' && value ? value : fallback
);

/**
 * Reads and defaults the Norway-scheme settings in one place, mirroring
 * `readExportPriceConfig`'s `{ getRaw }` shape so `PriceService` stays a caller
 * rather than an owner of these keys.
 *
 * NOTE for anyone adding a cache over the combined series: these four keys
 * (`price_area`, `nettleie_*`) have no entry in `lib/utils/settingsHandlers.ts`,
 * so changing them fires no `updateCombinedPrices()`. The live re-read on every
 * build is what makes a price-area or grid-operator change take effect, and it
 * is also what such a cache would remove — wire these keys to an invalidation
 * path before trading that re-read away for plan-rebuild CPU.
 */
export const readNorwaySchemeSettings = (read: {
  getRaw: (key: string) => unknown;
}): NorwaySchemeSettings => {
  // One read per key: this runs on the combined-series build, which is the hot
  // path the surrounding change exists to make cheaper.
  const organizationNumber = read.getRaw(NORWAY_SETTING_KEYS.organizationNumber);
  const municipality = read.getRaw(NORWAY_MUNICIPALITY);
  return {
    priceArea: stringOr(read.getRaw(NORWAY_SETTING_KEYS.priceArea), 'NO1'),
    countyCode: stringOr(read.getRaw(NORWAY_SETTING_KEYS.county), '03'),
    municipalityCode: isNorwayMunicipalityCode(municipality) ? municipality : null,
    // Empty string means "not configured", same as absent — the grid-tariff
    // fetch keys its skip on `null`.
    organizationNumber: typeof organizationNumber === 'string' && organizationNumber ? organizationNumber : null,
    tariffGroup: stringOr(read.getRaw(NORWAY_SETTING_KEYS.tariffGroup), 'Husholdning'),
    norwayPriceModel: read.getRaw(NORWAY_SETTING_KEYS.pricingModel) === 'norgespris' ? 'norgespris' : 'stromstotte',
  };
};

type SpotEntry = {
  startsAt: string;
  total?: number;
  spotPriceExVat?: number;
  totalExVat?: number;
};

type GridTariffEntry = {
  time?: number | string;
  dateKey?: string;
  energyFeeExVat?: number | null;
  energyFeeIncVat?: number | null;
};

type ZonedTimeInfo = {
  startsAtMs: number;
  hour: number;
  dateKey: string;
  monthKey: string;
};

const getNumber = (value: unknown): number | null => (
  typeof value === 'number' && Number.isFinite(value) ? value : null
);

const formatMonthKey = (year: number, month: number): string => (
  `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}`
);

const getZonedTimeInfo = (startsAt: string, timeZone: string): ZonedTimeInfo => {
  const startsAtMs = Date.parse(startsAt);
  if (!Number.isFinite(startsAtMs)) return { startsAtMs, hour: 0, dateKey: '', monthKey: '' };
  const date = new Date(startsAtMs);
  try {
    const parts = getZonedParts(date, timeZone);
    const monthKey = formatMonthKey(parts.year, parts.month);
    return {
      startsAtMs,
      hour: parts.hour,
      dateKey: `${monthKey}-${parts.day.toString().padStart(2, '0')}`,
      monthKey,
    };
  } catch {
    return {
      startsAtMs,
      hour: date.getUTCHours(),
      dateKey: date.toISOString().slice(0, 10),
      monthKey: formatMonthKey(date.getUTCFullYear(), date.getUTCMonth() + 1),
    };
  }
};

const sortByStartsAtMs = (aMs: number, bMs: number): number => {
  if (!Number.isFinite(aMs) && !Number.isFinite(bMs)) return 0;
  if (!Number.isFinite(aMs)) return 1;
  if (!Number.isFinite(bMs)) return -1;
  return aMs - bMs;
};

const normalizeSpotList = (
  spotPrices: unknown,
  timeZone: string,
): Array<{ spot: SpotEntry; timeInfo: ZonedTimeInfo }> => {
  const spotList = Array.isArray(spotPrices) ? spotPrices as SpotEntry[] : [];
  return spotList
    .map((spot) => ({ spot, timeInfo: getZonedTimeInfo(spot.startsAt, timeZone) }))
    .filter(({ timeInfo }) => Number.isFinite(timeInfo.startsAtMs))
    .sort((a, b) => sortByStartsAtMs(a.timeInfo.startsAtMs, b.timeInfo.startsAtMs));
};

/** The stored grid tariff, by local day (`YYYY-MM-DD`) and then hour of day. */
type GridTariffByDay = Map<string, Map<number, number>>;

const buildGridTariffByDay = (params: {
  gridTariffData: unknown;
  vatMultiplier: number;
}): GridTariffByDay => {
  const { gridTariffData, vatMultiplier } = params;
  const gridTariffList = Array.isArray(gridTariffData) ? gridTariffData as GridTariffEntry[] : [];
  const gridTariffByDay: GridTariffByDay = new Map();

  for (const entry of gridTariffList) {
    const hourValue = typeof entry.time === 'number' ? entry.time : parseInt(String(entry.time ?? ''), 10);
    if (!Number.isFinite(hourValue)) continue;
    const energyFeeExVat = getNumber(entry.energyFeeExVat);
    const energyFeeIncVat = getNumber(entry.energyFeeIncVat);
    const resolvedExVat = energyFeeExVat ?? (energyFeeIncVat !== null ? energyFeeIncVat / vatMultiplier : null);
    if (resolvedExVat === null) continue;
    const dayKey = typeof entry.dateKey === 'string' ? entry.dateKey.slice(0, 10) : '';
    const byHour = gridTariffByDay.get(dayKey) ?? new Map<number, number>();
    byHour.set(hourValue, resolvedExVat);
    gridTariffByDay.set(dayKey, byHour);
  }

  return gridTariffByDay;
};

/**
 * The tariff for a spot hour's local day: that day's own, else the latest
 * stored day before it (tomorrow on today's tariff when no period covers
 * tomorrow), else the earliest stored day.
 */
const resolveGridTariffForDay = (
  gridTariffByDay: GridTariffByDay,
  dateKey: string,
): Map<number, number> | undefined => {
  const own = gridTariffByDay.get(dateKey);
  if (own) return own;
  const days = [...gridTariffByDay.keys()].sort();
  const earlier = days.filter((day) => day < dateKey).at(-1);
  return gridTariffByDay.get(earlier ?? days[0] ?? '');
};

const resolveSpotPriceExVat = (entry: SpotEntry, vatMultiplier: number): number => {
  const exVat = getNumber(entry.spotPriceExVat ?? entry.totalExVat);
  if (exVat !== null) return exVat;
  const total = getNumber(entry.total);
  return total !== null ? total / vatMultiplier : 0;
};

const getCurrentHourStartMs = (now: Date): number => {
  const nowMs = now.getTime();
  return Number.isFinite(nowMs)
    ? Math.floor(nowMs / (60 * 60 * 1000)) * 60 * 60 * 1000
    : Number.NEGATIVE_INFINITY;
};

const resolveCurrentMonthKey = (now: Date, currentMonthKey: string | undefined, timeZone: string): string => {
  if (typeof currentMonthKey === 'string' && /^\d{4}-\d{2}$/.test(currentMonthKey)) return currentMonthKey;
  return getZonedTimeInfo(now.toISOString(), timeZone).monthKey;
};

const buildRemainingCapMap = (
  currentMonthKey: string,
  monthlyCapKwh: number,
  monthUsageKwh: number,
): Map<string, number> => {
  const remainingByMonth = new Map<string, number>();
  remainingByMonth.set(currentMonthKey, Math.max(0, monthlyCapKwh - monthUsageKwh));
  return remainingByMonth;
};

const getRemainingCap = (remainingByMonth: Map<string, number>, monthKey: string, monthlyCapKwh: number): number => {
  const existing = remainingByMonth.get(monthKey);
  if (typeof existing === 'number' && Number.isFinite(existing)) return existing;
  remainingByMonth.set(monthKey, monthlyCapKwh);
  return monthlyCapKwh;
};

export const buildCombinedHourlyPricesNorway = (params: {
  spotPrices: unknown;
  gridTariffData: unknown;
  providerSurchargeIncVat: number;
  priceArea: string;
  consumptionTaxExempt: boolean;
  tariffGroup: string;
  norwayPriceModel?: NorwayPriceModel;
  monthUsageKwh?: number;
  hourlyUsageEstimateKwh?: number;
  now?: Date;
  currentMonthKey?: string;
  timeZone?: string;
}): CombinedHourlyPrice[] => {
  const {
    spotPrices,
    gridTariffData,
    providerSurchargeIncVat,
    priceArea,
    consumptionTaxExempt,
    tariffGroup,
    norwayPriceModel = 'stromstotte',
    monthUsageKwh = 0,
    hourlyUsageEstimateKwh = DEFAULT_NORGESPRIS_HOURLY_USAGE_ESTIMATE_KWH,
    now = new Date(),
    currentMonthKey,
    timeZone = 'UTC',
  } = params;

  const normalizedTimeZone = typeof timeZone === 'string' && timeZone.trim() ? timeZone : 'UTC';
  const norgesprisEnabled = norwayPriceModel === 'norgespris';
  const monthlyCapKwh = getNorgesprisMonthlyCapForTariffGroup(tariffGroup);
  const validMonthUsageKwh = Number.isFinite(monthUsageKwh) && monthUsageKwh > 0 ? monthUsageKwh : 0;
  const validHourlyUsageEstimateKwh = Number.isFinite(hourlyUsageEstimateKwh) && hourlyUsageEstimateKwh > 0
    ? hourlyUsageEstimateKwh
    : DEFAULT_NORGESPRIS_HOURLY_USAGE_ESTIMATE_KWH;
  const vatMultiplier = getVatMultiplier(priceArea);
  const normalizedSpotList = normalizeSpotList(spotPrices, normalizedTimeZone);
  const providerSurchargeExVat = providerSurchargeIncVat / vatMultiplier;
  const gridTariffByDay = buildGridTariffByDay({ gridTariffData, vatMultiplier });
  const effectiveNow = Number.isFinite(now.getTime()) ? now : new Date();
  const currentHourStartMs = getCurrentHourStartMs(effectiveNow);
  const resolvedCurrentMonthKey = resolveCurrentMonthKey(effectiveNow, currentMonthKey, normalizedTimeZone);
  const remainingNorgesprisCapByMonth = buildRemainingCapMap(
    resolvedCurrentMonthKey,
    monthlyCapKwh,
    validMonthUsageKwh,
  );

  return normalizedSpotList.reduce<CombinedHourlyPrice[]>((prices, { spot, timeInfo }) => {
    const { hour, dateKey, monthKey, startsAtMs } = timeInfo;
    const rules = getRegionalPricingRules(priceArea, consumptionTaxExempt, startsAtMs);
    const spotPriceExVat = resolveSpotPriceExVat(spot, vatMultiplier);
    const gridTariffExVat = resolveGridTariffForDay(gridTariffByDay, dateKey)?.get(hour) || 0;
    // No separate Enova fee: the stored rates include it (`gridTariffFallback.ts`).
    const totalExVat = spotPriceExVat + gridTariffExVat + providerSurchargeExVat + rules.consumptionTaxExVat;
    const vatAmount = totalExVat * (vatMultiplier - 1);
    const spotPriceIncVat = spotPriceExVat * vatMultiplier;

    let electricitySupportExVat = 0;
    let electricitySupport = 0;
    let norgesprisAdjustment: number | undefined;
    let norgesprisAdjustmentExVat: number | undefined;
    let totalPrice = totalExVat * vatMultiplier;

    if (norgesprisEnabled) {
      const norgesprisTargetIncVat = getNorgesprisTarget(vatMultiplier, startsAtMs);
      const isHistoricalHour = Number.isFinite(startsAtMs) && startsAtMs < currentHourStartMs;
      const remainingNorgesprisKwh = getRemainingCap(remainingNorgesprisCapByMonth, monthKey, monthlyCapKwh);
      // Past hours always show full Norgespris eligibility (option a: static 1.0 for history).
      // The monthly cap at execution time was effectively the snapshot that governed each past
      // hour, and re-evaluating it against the live cap would produce misleading retroactive
      // adjustments. Only current and future hours derive eligibility from the forward cap
      // projection.
      const forwardLookingEligibleShare = remainingNorgesprisKwh <= 0
        ? 0
        : Math.min(1, remainingNorgesprisKwh / validHourlyUsageEstimateKwh);
      const eligibleShare = isHistoricalHour ? 1 : forwardLookingEligibleShare;
      norgesprisAdjustment = (norgesprisTargetIncVat - spotPriceIncVat) * eligibleShare;
      norgesprisAdjustmentExVat = norgesprisAdjustment / vatMultiplier;
      totalPrice += norgesprisAdjustment;
      if (!Number.isFinite(totalPrice)) return prices;
      // Past hours display the fixed-price model but do not consume the forward-looking cap
      // estimate; only current and future hours decrement remaining cap eligibility.
      if (!isHistoricalHour) {
        const updatedRemainingNorgesprisKwh = Math.max(0, remainingNorgesprisKwh - validHourlyUsageEstimateKwh);
        remainingNorgesprisCapByMonth.set(monthKey, updatedRemainingNorgesprisKwh);
      }
    } else {
      electricitySupportExVat = calculateElectricitySupport(
        spotPriceExVat,
        rules.supportThresholdExVat,
        rules.supportCoverage,
      );
      electricitySupport = electricitySupportExVat * vatMultiplier;
      totalPrice -= electricitySupport;
      if (!Number.isFinite(totalPrice)) return prices;
    }

    return [
      ...prices,
      {
      startsAt: spot.startsAt,
      spotPriceExVat,
      gridTariffExVat,
      providerSurchargeExVat,
      consumptionTaxExVat: rules.consumptionTaxExVat,
      vatMultiplier,
      vatAmount,
      electricitySupportExVat,
      electricitySupport,
      totalExVat,
      totalPrice,
      ...(typeof norgesprisAdjustmentExVat === 'number' ? { norgesprisAdjustmentExVat } : {}),
      ...(typeof norgesprisAdjustment === 'number' ? { norgesprisAdjustment } : {}),
      },
    ];
  }, []);
};

const HOUR_MS = 60 * 60 * 1000;

/**
 * The Norgespris cap usage (`NorgesprisCapUsage`) for the current hour, held
 * in memory so the hour's prices, and so its price level, do not move with the
 * meter. Plan building, the price level Flow and the price view all read the
 * series through `resolveNorwayHourlyPrices`, so they share this one answer.
 * The stored combined prices are a copy of that series; the price service
 * rebuilds them when the hold takes a new answer
 * (`PriceService.syncStoredPricesToHeldCapUsage`), so their readers share it
 * too.
 *
 * Recomputed only when an input that matters changes: the hour (and with it
 * the month), the time zone, a new spot series, the tariff group (which sets
 * the cap) or the pricing model. Usage within the hour is picked up at the
 * next hour. Nothing is persisted: after a restart the first read takes a
 * fresh answer, once the tracker's stored history has been read. Before that
 * the tracker holds only this run's usage, so an answer is computed on each
 * read and nothing is held.
 */
export class NorgesprisCapUsageHold {
  private held: { key: readonly unknown[]; usage: NorgesprisCapUsage } | null = null;
  private answers = 0;
  private provisional = false;

  /**
   * Counts the answers this hold has taken (and dropped), so a copy built on
   * one answer can tell that the hold has moved on since. `null` while the
   * answer is computed before the tracker's history is read: no copy is
   * built on that.
   */
  get revision(): number | null { return this.provisional ? null : this.answers; }

  /**
   * The held answer under Norgespris in a metered home; `null`, dropping it,
   * otherwise. Before the tracker's stored history is read
   * (`usageHistoryRead`), the answer is computed afresh and not held.
   */
  read(
    settings: NorwaySchemeSettings,
    powerTracker: TariffPowerRead,
    usageHistoryRead: boolean,
    spotPrices: unknown,
    timeZone: string,
    now: Date,
  ): NorgesprisCapUsage | null {
    if (settings.norwayPriceModel !== 'norgespris' || powerTracker === 'unmetered') {
      if (this.held || this.provisional) this.answers += 1;
      this.held = null;
      this.provisional = false;
      return null;
    }
    if (!usageHistoryRead) {
      this.held = null;
      this.provisional = true;
      return readNorgesprisCapUsage(powerTracker, timeZone, now);
    }
    this.provisional = false;
    const key = [Math.floor(now.getTime() / HOUR_MS), timeZone, settings.tariffGroup, spotPrices];
    const { held } = this;
    if (held && held.key.length === key.length && held.key.every((input, index) => Object.is(input, key[index]))) {
      return held.usage;
    }
    const usage = readNorgesprisCapUsage(powerTracker, timeZone, now);
    this.held = { key, usage };
    this.answers += 1;
    return usage;
  }
}

/**
 * The Norwegian series for a live home: the scheme's own settings, the cached
 * spot and tariff data, and — on Norgespris — the cap usage held for the hour
 * (`NorgesprisCapUsageHold`), resolved together.
 *
 * Its own function beside the builder it feeds, rather than glue inside
 * `PriceService`, for the same reason the Homey and Power by the Hour sources
 * have a module each: what a scheme needs to price a home is the scheme's
 * business, and the service's is choosing between them.
 */
export const resolveNorwayHourlyPrices = (
  settings: NorwaySchemeSettings,
  store: Pick<PriceDataStore, 'readSpotPrices' | 'readSpotPriceArea' | 'readNettleie'>,
  providerSurchargeIncVat: number,
  powerTracker: TariffPowerRead,
  usageHistoryRead: boolean,
  capUsageHold: NorgesprisCapUsageHold,
  timeZone: string,
): CombinedHourlyPrice[] => {
  const cachedArea = store.readSpotPriceArea();
  // A new area is chosen before its fetch finishes. Prices held without their
  // area stay usable until the refetch the spot cache decision asks for.
  if (typeof cachedArea === 'string' && cachedArea !== settings.priceArea) return [];
  const { norwayPriceModel } = settings;
  if (norwayPriceModel === 'norgespris' && powerTracker === 'unmetered') return [];
  const now = new Date();
  const spotPrices = store.readSpotPrices();
  const capUsage = capUsageHold.read(settings, powerTracker, usageHistoryRead, spotPrices, timeZone, now);
  return buildCombinedHourlyPricesNorway({
    spotPrices,
    gridTariffData: store.readNettleie(),
    providerSurchargeIncVat,
    priceArea: settings.priceArea,
    consumptionTaxExempt: isConsumptionTaxExempt(settings.countyCode, settings.municipalityCode),
    tariffGroup: settings.tariffGroup,
    norwayPriceModel,
    monthUsageKwh: capUsage?.monthUsageKwh ?? 0,
    hourlyUsageEstimateKwh: capUsage?.hourlyUsageEstimateKwh ?? 0,
    now,
    currentMonthKey: getDateKeyInTimeZone(now, timeZone).slice(0, 7),
    timeZone,
  });
};

// One immutable source/read pair per price store. No tariff YAML is parsed in the meter hot path.
const capacityTariffReads = new WeakMap<PriceDataStore, {
  key: string; text: string; read: NorwayCapacityTariffRead;
}>();

/** Capacity facts use the saved original tariff, independently of energy fees. */
export function readSchemeCapacityTariff(
  scheme: string, settings: NorwaySchemeSettings, store: PriceDataStore, monthKey: string,
): NorwayCapacityTariffRead {
  if (scheme !== 'norway') return { state: 'unsupported', reason: 'non_norway_scheme' };
  if (!settings.organizationNumber) return { state: 'unavailable', reason: 'no_grid_company' };
  try {
    const raw = store.readFriNettleieFile();
    const saved = readSavedFriNettleieFile(raw);
    const key = JSON.stringify([scheme, settings.organizationNumber, settings.tariffGroup, monthKey,
      saved?.organizationNumber, saved?.file]);
    const cached = capacityTariffReads.get(store);
    if (saved && cached?.key === key && cached.text === saved.text) return cached.read;
    const read = readSavedNorwayCapacityTariff(raw, settings.organizationNumber, settings.tariffGroup, monthKey);
    if (saved) capacityTariffReads.set(store, { key, text: saved.text, read });
    return read;
  } catch {
    return { state: 'unavailable', reason: 'tariff_read_failed' };
  }
}
