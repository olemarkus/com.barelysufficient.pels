import type { SwedenPriceSetup, SwedenPriceStatus } from '../../packages/contracts/src/settingsUi/prices';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import {
  isSwedenPriceArea, readSwedenTariffSetting, type SwedenPriceArea,
} from '../../packages/shared-domain/src/settings/swedenPrice';
import {
  getDateKeyInTimeZone, getZonedParts, shiftDateKey,
} from '../../packages/shared-domain/src/utils/dateUtils';
import { getLogger } from '../logging/logger';
import type { SettingsPort } from '../ports/homeyRuntime';
import { SWEDEN_PRICE_AREA, SWEDEN_PROVIDER_SURCHARGE, SWEDEN_TARIFF } from '../utils/settingsKeys';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import { applyBudgetPrices, type BudgetPriceInputs } from './budgetPrice';
import { applyExportPrices, type ExportPriceConfig } from './exportPrice';
import { toHourlyPrices } from './hourlyPriceProjection';
import type { PriceDataStore } from './priceDataStore';
import type { CombinedPricePeriod } from './priceTypes';
import type { ReadSwedishGridCharges, SwedishGridChargeRead } from './swedenGridCharges';
import {
  fetchSwedenSpotDay, readSwedenSpotCache, SWEDEN_PRICE_TIME_ZONE,
  type SwedenSpotCache, type SwedenSpotDay, type SwedenSpotPeriod,
} from './swedenSpotFetch';

const logger = getLogger('price/sweden');
const SPOT_VAT_MULTIPLIER = 1.25;
const MINUTE_MS = 60_000;
const NEXT_DAY_DUE_HOUR = 13;
export const SWEDEN_PRICE_UNIT = 'SEK/kWh';

type SwedenConfig = Omit<SwedenPriceSetup, 'status'>;
type AcceptedConfig = Partial<SwedenConfig>;
type SpotStore = Pick<PriceDataStore, 'readSwedenSpotCache' | 'writeSwedenSpotCache'>;
type SwedishGridCalendar = Extract<SwedishGridChargeRead, { kind: 'calendar' }>;
type SwedishPriceRead = {
  periods: CombinedPricePeriod[];
  setup: SwedenPriceSetup;
  /** Area, picked company/name and supplier amount that priced these periods. */
  identity?: string;
  gridFingerprint?: string;
  retainsTransientGap: boolean;
};

const NO_GRID_CHARGES: ReadSwedishGridCharges = () => ({ kind: 'unavailable', reason: 'not_selected' });

const localDateKey = (now: Date): string => getDateKeyInTimeZone(now, SWEDEN_PRICE_TIME_ZONE);
const nextDayDue = (now: Date): boolean => getZonedParts(now, SWEDEN_PRICE_TIME_ZONE).hour >= NEXT_DAY_DUE_HOUR;
const periodEnd = (period: SwedenSpotPeriod): number => period.startsAtMs + period.durationMinutes * MINUTE_MS;

const UNREAD = Symbol('unread Swedish price setting');

function readSetting(settings: SettingsPort, key: string): unknown {
  try { return settings.get(key); } catch { return UNREAD; }
}

/** A listed key that misses retains its last accepted value. A confirmed
 * absent area or tariff is different from a settings read that missed. */
function readConfig(settings: SettingsPort, prior: AcceptedConfig): AcceptedConfig {
  const areaRaw = readSetting(settings, SWEDEN_PRICE_AREA);
  const tariffRaw = readSetting(settings, SWEDEN_TARIFF);
  const surchargeRaw = readSetting(settings, SWEDEN_PROVIDER_SURCHARGE);
  const priceArea = isSwedenPriceArea(areaRaw) ? areaRaw : undefined;
  const tariffSetting = readSwedenTariffSetting(tariffRaw);
  const tariff = tariffSetting.kind === 'selected' ? tariffSetting.selection : undefined;
  const providerSurcharge = isFiniteNumber(surchargeRaw) ? surchargeRaw : undefined;
  if (priceArea && tariff && providerSurcharge !== undefined) return { priceArea, tariff, providerSurcharge };
  const keys = readSettingsKeyList(settings);
  const absent = (key: string, raw: unknown): boolean => (
    raw == null && keys.status === 'resolved' && !keys.keys.includes(key)
  );
  const tariffNone = tariffSetting.kind === 'none' || absent(SWEDEN_TARIFF, tariffRaw);
  return {
    priceArea: priceArea ?? (absent(SWEDEN_PRICE_AREA, areaRaw) ? null : prior.priceArea),
    tariff: tariff ?? (tariffNone ? null : prior.tariff),
    providerSurcharge: providerSurcharge
      ?? (absent(SWEDEN_PROVIDER_SURCHARGE, surchargeRaw) ? 0 : prior.providerSurcharge),
  };
}

const setupConfig = (read: AcceptedConfig): SwedenConfig => ({
  priceArea: read.priceArea ?? null, tariff: read.tariff ?? null, providerSurcharge: read.providerSurcharge ?? null,
});

const tariffIdentity = (config: SwedenConfig): string | null => (
  config.tariff?.tariffName ? JSON.stringify([config.tariff.companyOrgNo, config.tariff.tariffName]) : null
);

/** Spot-only prices (no tariff name) carry `null` where a tariff would be named. */
function configuredIdentity(config: SwedenConfig): string | undefined {
  if (!config.priceArea || config.providerSurcharge === null) return undefined;
  const tariff = config.tariff?.tariffName ? [config.tariff.companyOrgNo, config.tariff.tariffName] : [null, null];
  return JSON.stringify([config.priceArea, ...tariff, config.providerSurcharge]);
}

const NO_GRID_FEE = { fixedPriceExVat: 0, fixedPriceIncVat: 0, spotMultiplier: 0 };

/** Without a grid calendar the period is the spot price, VAT and supplier markup only. */
function priceOnePeriod(
  spot: SwedenSpotPeriod, markupInclVat: number, grid: SwedishGridCalendar | null,
): CombinedPricePeriod | null {
  const fee = grid === null ? NO_GRID_FEE : grid.rateAt(spot.startsAtMs, periodEnd(spot));
  if (!fee) return null;
  const spotIncVat = spot.spotPriceExVat * SPOT_VAT_MULTIPLIER;
  const gridTariffExVat = fee.fixedPriceExVat + spot.spotPriceExVat * fee.spotMultiplier;
  const gridTariffIncVat = fee.fixedPriceIncVat + spotIncVat * fee.spotMultiplier;
  const providerSurchargeExVat = markupInclVat / SPOT_VAT_MULTIPLIER;
  const totalExVat = spot.spotPriceExVat + gridTariffExVat + providerSurchargeExVat;
  const totalPrice = spotIncVat + gridTariffIncVat + markupInclVat;
  const vatAmount = totalPrice - totalExVat;
  if (!Number.isFinite(totalPrice) || !Number.isFinite(totalExVat) || !Number.isFinite(vatAmount)) return null;
  return {
    startsAt: new Date(spot.startsAtMs).toISOString(),
    durationMinutes: spot.durationMinutes,
    spotPriceExVat: spot.spotPriceExVat,
    gridTariffExVat,
    providerSurchargeExVat,
    vatMultiplier: SPOT_VAT_MULTIPLIER,
    vatAmount,
    totalExVat,
    totalPrice,
  };
}

/** Export is valued from the native wholesale spot, before the hourly
 * projection strips the cost components. Planning value is layered on once. */
export function projectSwedenPriceHours(
  periods: CombinedPricePeriod[],
  exportConfig: ExportPriceConfig,
  budgetInputs: BudgetPriceInputs | undefined,
  timeZone: string,
) {
  const hourly = toHourlyPrices(applyExportPrices(periods, exportConfig), timeZone, 'complete');
  return applyBudgetPrices(hourly, budgetInputs, timeZone);
}

function currentCoverageEnd(periods: CombinedPricePeriod[], nowMs: number): number | undefined {
  let coveredThrough = nowMs;
  for (const period of periods) {
    const startMs = Date.parse(period.startsAt);
    const endMs = startMs + period.durationMinutes * MINUTE_MS;
    if (endMs <= coveredThrough) continue;
    if (startMs > coveredThrough) break;
    coveredThrough = endMs;
  }
  return coveredThrough > nowMs ? coveredThrough : undefined;
}

function tariffStatus(grid: SwedishGridChargeRead, expectedIdentity: string): SwedenPriceStatus['kind'] | null {
  if (grid.kind === 'calendar') return grid.identity === expectedIdentity ? null : 'tariff_loading';
  if (grid.reason === 'removed' && grid.identity === expectedIdentity) return 'tariff_removed';
  return 'tariff_loading';
}

function result(
  config: SwedenConfig, status: SwedenPriceStatus, periods: CombinedPricePeriod[] = [],
): SwedishPriceRead {
  return {
    periods, setup: { ...config, status }, identity: configuredIdentity(config),
    retainsTransientGap: status.kind === 'spot_unavailable',
  };
}

/** Prices from this source have their own area-stamped userdata cache. A new
 * area never sees the old area's raw or combined data. */
export class SwedenPriceSource {
  private readGridCharges: ReadSwedishGridCharges = NO_GRID_CHARGES;
  private acceptedConfig: AcceptedConfig = {};
  private cacheRaw: unknown;
  private cache: SwedenSpotCache | null = null;

  constructor(private readonly settings: SettingsPort, private readonly store: SpotStore) {}

  connectGridCharges(read: ReadSwedishGridCharges): void {
    this.readGridCharges = read;
  }

  private readSelectedConfig(): AcceptedConfig {
    this.acceptedConfig = readConfig(this.settings, this.acceptedConfig);
    return this.acceptedConfig;
  }

  private readCache(area: SwedenPriceArea | null): SwedenSpotCache | null {
    if (area === null) return null;
    try {
      const raw = this.store.readSwedenSpotCache();
      if (this.cacheRaw !== raw) {
        this.cache = readSwedenSpotCache(raw);
        this.cacheRaw = raw;
      }
    } catch {
      // A failed userdata read is not an empty day.
    }
    return this.cache?.area === area ? this.cache : null;
  }

  readPlanningInputs(now = new Date()): unknown[] {
    const config = setupConfig(this.readSelectedConfig());
    const grid = this.readGridCharges();
    return [
      localDateKey(now), configuredIdentity(config), this.readCache(config.priceArea),
      ...(grid.kind === 'calendar' ? [grid.identity, grid.fingerprint] : [grid.reason]),
    ];
  }

  resolve(now = new Date()): SwedishPriceRead {
    const accepted = this.readSelectedConfig();
    const config = setupConfig(accepted);
    if (accepted.priceArea === undefined) return result(config, { kind: 'settings_unavailable' });
    if (!config.priceArea) return result(config, { kind: 'area_missing' });
    if (accepted.tariff === undefined) return result(config, { kind: 'settings_unavailable' });
    if (config.providerSurcharge === null) return result(config, { kind: 'settings_unavailable' });
    const selected = tariffIdentity(config);
    if (!selected) return this.priceCoveredPeriods(config, config.priceArea, config.providerSurcharge, null, now);
    const grid = this.readGridCharges();
    const issue = tariffStatus(grid, selected);
    if (issue !== null || grid.kind !== 'calendar') {
      const retainsTransientGap = grid.kind === 'unavailable' && grid.reason === 'loading'
        && grid.identity === selected;
      return { ...result(config, { kind: issue ?? 'tariff_loading' }), retainsTransientGap };
    }
    return this.priceCoveredPeriods(config, config.priceArea, config.providerSurcharge, grid, now);
  }

  private priceCoveredPeriods(
    config: SwedenConfig, area: SwedenPriceArea, markupInclVat: number, grid: SwedishGridCalendar | null, now: Date,
  ): SwedishPriceRead {
    const cache = this.readCache(area);
    const today = localDateKey(now);
    const todayPeriods = cache?.days[today] ?? [];
    const tomorrowPeriods = cache?.days[shiftDateKey(today, 1)] ?? [];
    const periods = [...todayPeriods, ...tomorrowPeriods]
      .map((spot) => priceOnePeriod(spot, markupInclVat, grid))
      .filter((period): period is CombinedPricePeriod => period !== null);
    const coverageEndsAtMs = currentCoverageEnd(periods, now.getTime());
    const status: SwedenPriceStatus = coverageEndsAtMs === undefined
      ? { kind: todayPeriods.length > 0 ? 'tariff_uncovered' : 'spot_unavailable' }
      : { kind: 'ready', coverageEndsAtMs };
    return { ...result(config, status, periods), ...(grid && { gridFingerprint: grid.fingerprint }) };
  }

  awaitsPublishedDay(now = new Date()): boolean {
    const area = this.readSelectedConfig().priceArea;
    if (!area) return false;
    const today = localDateKey(now);
    const days = this.readCache(area)?.days;
    return !days?.[today] || (nextDayDue(now) && !days[shiftDateKey(today, 1)]);
  }

  async refresh(force: boolean, canAccept: () => boolean, now = new Date()): Promise<boolean> {
    const area = this.readSelectedConfig().priceArea;
    if (!area) return canAccept();
    const cache = this.readCache(area);
    const today = localDateKey(now);
    const tomorrow = shiftDateKey(today, 1);
    const due = force || nextDayDue(now) ? [today, tomorrow] : [today];
    const requests = due.filter((dateKey) => force || !cache?.days[dateKey]);
    const fetched = await Promise.all(requests.map(async (dateKey) => ({
      dateKey, read: await fetchSwedenSpotDay(dateKey, area),
    })));
    if (!canAccept() || this.readSelectedConfig().priceArea !== area) return false;

    const merged = new Map<string, SwedenSpotDay>(Object.entries(this.readCache(area)?.days ?? {}));
    for (const { dateKey, read } of fetched) {
      if (read.kind === 'available') merged.set(dateKey, read.periods);
      if (read.kind === 'unavailable') {
        logger.warn({ event: 'sweden_spot_day_unavailable', dateKey, area, err: read.error });
      }
    }
    const allowed = [shiftDateKey(today, -1), today, tomorrow];
    const days = Object.fromEntries([...merged].filter(([dateKey]) => allowed.includes(dateKey)));
    this.store.writeSwedenSpotCache({ area, days });
    return true;
  }
}

/** Persisted prices only bridge a same-identity transient gap. Removed or
 * unsupported coverage and changed source inputs are authoritative. */
export function keepsSwedenCombinedPrices(read: SwedishPriceRead | null, previous: unknown): boolean {
  if (read === null) return !isUnknownRecord(previous) || previous.priceScheme !== 'sweden';
  return read.identity !== undefined && read.retainsTransientGap && swedenCombinedIdentityMatches(read, previous);
}

export function swedenCombinedIdentityMatches(read: SwedishPriceRead, previous: unknown): boolean {
  return isUnknownRecord(previous) && previous.priceScheme === 'sweden'
    && previous.swedenSourceIdentity === read.identity
    && (read.gridFingerprint === undefined || previous.swedenGridFingerprint === read.gridFingerprint);
}

export function swedenCombinedProvenance(read: SwedishPriceRead | null) {
  if (read?.identity === undefined) return {};
  return {
    swedenSourceIdentity: read.identity,
    ...(read.gridFingerprint === undefined ? {} : { swedenGridFingerprint: read.gridFingerprint }),
  };
}
