import type { ExportCost } from '../ports/exportCost';
import type { SettingsPort, ApiPort } from '../ports/homeyRuntime';
import {
  FLOW_PRICES_TODAY, FLOW_PRICES_TOMORROW, HOMEY_PRICES_TODAY, HOMEY_PRICES_TOMORROW,
  POWERHOUR_PRICES_TODAY, POWERHOUR_PRICES_TOMORROW, PRICE_THRESHOLD_PERCENT, PRICE_MIN_DIFF_ORE,
} from '../utils/settingsKeys';
import type {
  PriceLevelSummaryRead, ResolvedPriceScheme, SettingsUiTaskPricePeriod, SwedenPriceSetup,
} from '../../packages/contracts/src/settingsUi/prices';
import type { SettingsUiHubMarketRead } from '../../packages/contracts/src/settingsUi/webApp';
import { refreshNorwaySpotPrices } from './priceServiceUtils';
import { DEFAULT_PERIOD_MINUTES } from '../../packages/shared-domain/src/price/flowPriceUtils';
import { dropClearedGridCompanyTariff } from './gridTariffUtils';
import { refreshGridTariff } from './gridTariffRefresh';
import {
  buildHomeyEnergyDateInfo,
  fetchHomeyEnergyResults,
  logHomeyEnergyPayloadStatus,
  shouldUseHomeyEnergyCache,
  storeHomeyEnergyPayloads,
  updateHomeyEnergyCurrency,
} from './homeyEnergyRefresh';
import {
  buildCombinedPricePeriodsFromPayloads,
  rotateFlowPriceSlots,
  storeFlowPriceData as storeFlowPriceDataHelper,
  type PriceSourceLabel,
} from './priceServiceFlowHelpers';
import { toHourlyPrices } from './hourlyPriceProjection';
import { emitPriceDebug, type PriceServiceLoggingSinks } from './priceServiceLoggingSinks';
import {
  buildCombinedPricePayload,
  combinedRebuildLostActionableEntries,
  getCombinedPayloadLastFetched,
  toCombinedPayloadFingerprint,
} from './priceServiceCombined';
import type { TariffPowerRead } from './priceServiceNorgespris';
import {
  NORWAY_SETTING_KEYS, missesNorwayMunicipality, readSchemeCapacityTariff,
  readNorwaySchemeSettings,
  NorgesprisCapUsageHold,
  resolveNorwayHourlyPrices,
  type NorwaySchemeSettings,
} from './priceServiceNorway';
import {
  mirrorPowerhourPrices, resolvePowerhourSeries, type PowerhourAuthority, type PowerhourRetry,
  type PowerhourPresence, type PowerhourRead, type PowerhourSourceUiStatus,
} from './powerhourScheme';
import type { ExportPriceConfig } from './exportPrice';
import type { BudgetPriceInputs } from './budgetPrice';
import {
  applyPlanningPriceDecorations, readExportCostAt, ReusedPlanningSeries, type PlanningPricePeriods,
} from './pricePlanningSeries';
import { buildPriceTimeline, readPriceLevelSummary } from './priceTimeline';
import { buildPriceLevelSchedule } from './priceServiceClock';
import {
  keepsSwedenCombinedPrices, projectSwedenPriceHours, SwedenPriceSource, SWEDEN_PRICE_UNIT,
  swedenCombinedIdentityMatches, swedenCombinedProvenance,
} from './priceServiceSweden';
import type { ReadSwedishGridCharges } from './swedenGridCharges';
import {
  resolveCurrentPricePeriodLevel,
  resolvePriceLevelChangesWithin,
  type PriceLevelBand,
  type PriceLevelChangesRead,
  type PriceLevelLookahead,
  type PriceLevelSchedule,
} from './priceLevelUtils';
import type { PriceLevel } from './priceLevels';
import { PriceSchemeResolver, type PriceSourceSwitch } from './priceSchemeResolution';
import type { CombinedHourlyPrice, CombinedPriceFields, CombinedPricePeriod, PriceScheme } from './priceTypes';
import {
  keepsPersistedPrices, resolveExportConfigForScheme, resolveHomeySeries, syncHomeyPricing,
} from './homeyScheme';
import type { HomeyPriceResolution } from './homeyScheme';
import type { HomeyWebApiGet } from './homeyWebApiPort';
import type { PriceDataStore } from './priceDataStore';
import type { PricePayloadKey } from './priceCacheStore';
import type { HomeyEnergyApi } from '../utils/homeyEnergy';
import type { PriceTimelineRead } from '../../packages/contracts/src/priceTimeline';
import type { MeteredPricePeriod, PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';
import {
  buildMeteredPricePeriodsForScheme, buildPriceHorizonFromPeriods, buildTaskPricePeriodsForUi,
  nativeTaskPriceRevision, resolvePriceCostDisplay, retainServedMeteredPeriods,
} from './priceHorizon';

export default class PriceService {
  // eslint-disable-next-line max-params -- Direct owner collaborators, not an argument bag.
  constructor(
    private homey: { settings: SettingsPort; api: ApiPort },
    private readonly sinks: PriceServiceLoggingSinks,
    private getTimeZone: () => string,
    /** Homey Energy's day-ahead prices, for the Homey scheme. */
    private readonly homeyEnergyApi: HomeyEnergyApi,
    private readonly priceDataStore: PriceDataStore,
    /** The Main home's live power tracker, for the Norgespris usage estimates. */
    private readonly getPowerTracker: () => TariffPowerRead,
    /**
     * Reads Homey's own Web API, for the owner's price formula. Homey publishes
     * RAW SPOT per interval and keeps the tariff/tax/VAT expression on a
     * separate route, so without this the Homey scheme plans against wholesale
     * spot — see `lib/price/priceFormula.ts`.
     */
    private readonly homeyWebApiGet: HomeyWebApiGet,
    /**
     * Whether the Main tracker's stored usage history has been read. Before
     * that, the Norgespris cap answer is not held (`NorgesprisCapUsageHold`).
     */
    private readonly isUsageHistoryRead: () => boolean,
  ) {
    this.priceSchemeResolver = new PriceSchemeResolver(homey.settings, priceDataStore);
    this.swedenPrices = new SwedenPriceSource(homey.settings, priceDataStore);
    this.planningSeries = new ReusedPlanningSeries(
      homey.settings, priceDataStore, getTimeZone, (now) => this.swedenPrices.readPlanningInputs(now),
      (now) => this.norgesprisCapUsage.read(
        this.norwaySchemeSettings, this.getPowerTracker(), this.isUsageHistoryRead(),
        priceDataStore.readSpotPrices(), this.getTimeZone(), now,
      ),
    );
  }

  /** The Norgespris cap usage held for the hour; every Norway series build reads it. */
  private readonly norgesprisCapUsage = new NorgesprisCapUsageHold();
  /** The held answer's revision the stored combined prices were last built on; `null` if none was held. */
  private storedCapUsageRevision: number | null = this.norgesprisCapUsage.revision;

  /**
   * Rebuilds the stored combined prices when the Norgespris cap answer held
   * for the hour (`NorgesprisCapUsageHold`) has moved on since they were
   * built, as it does at each new hour, so the readers of the stored copy (the
   * daily budget, the price list Flow tag, the settings UI's combined prices
   * and the plan widget) see the answer the planner and the price level use.
   * It compares the answer the hold last took, so the caller reads the series
   * first (the price level Flow's schedule read does). Prices built before the
   * tracker's history was read are rebuilt on the first held answer. Off
   * Norway, and while the answer is unchanged, it does nothing.
   */
  syncStoredPricesToHeldCapUsage(): void {
    const { revision } = this.norgesprisCapUsage;
    if (revision !== null && revision === this.storedCapUsageRevision) return;
    if (this.getPriceScheme() !== 'norway') return;
    this.updateCombinedPrices();
  }

  private readonly priceSchemeResolver: PriceSchemeResolver;
  private readonly swedenPrices: SwedenPriceSource;

  connectSwedishGridCharges(read: ReadSwedishGridCharges): void { this.swedenPrices.connectGridCharges(read); }
  awaitsSwedenPublishedPrices(): boolean { return this.swedenPrices.awaitsPublishedDay(); }
  getSwedenPriceSetup(): SwedenPriceSetup { return this.swedenPrices.resolve().setup; }

  private onCombinedPricesUpdated?: (result: 'changed' | 'unchanged') => void;
  setOnCombinedPricesUpdated(listener: NonNullable<PriceService['onCombinedPricesUpdated']>): void {
    this.onCombinedPricesUpdated = listener;
  }
  // Forecast-surplus inputs for the planning price, injected by the wiring layer
  // (composed from the PV forecast minus the gross uncontrolled background). Unset
  // for non-prosumers ⇒ budgetPrice is never produced and behaviour is unchanged.
  // The last account of the Power by the Hour source, from the read the last
  // refresh made. `unknown` before any refresh has run — see
  // `getPowerhourSourceUiStatus`.
  private powerhourSourceStatus: PowerhourSourceUiStatus = { kind: 'unknown' };
  private budgetPriceInputs?: BudgetPriceInputs;
  private servedMeteredPeriods: MeteredPricePeriod[] = [];
  private readonly planningSeries: ReusedPlanningSeries;
  setBudgetPriceInputs(inputs: BudgetPriceInputs | undefined): void { this.budgetPriceInputs = inputs; }
  private getSettingValue(key: string): unknown { return this.homey.settings.get(key); }
  private getNumberSetting(key: string, fallback: number): number {
    const value = this.getSettingValue(key);
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }
  private emitRealtime(event: string, payload: unknown): void {
    const api = this.homey.api;
    if (!api?.realtime) return;
    api.realtime(event, payload).catch((err) => this.sinks.errorLog?.('Failed to emit realtime event', event, err));
  }

  // Public so the coordinator can gate boot-time work on the active scheme
  // (e.g. the flow-only combined-prices catch-up) without re-deriving the
  // PRICE_SCHEME→scheme mapping. Single source of truth for the early-returns
  // in refreshSpotPrices/getCombinedHourlyPrices.
  getPriceScheme(): PriceScheme { return this.priceSchemeResolver.resolve().scheme; }

  /** Capacity facts for the selected company's Oslo billing month. */
  getNorwayCapacityTariff(monthKey: string) {
    return readSchemeCapacityTariff(this.getPriceScheme(), this.norwaySchemeSettings, this.priceDataStore, monthKey);
  }

  /** The source in force and why: chosen by the owner, or assumed from the hub's country. */
  getResolvedPriceScheme(): ResolvedPriceScheme { return this.priceSchemeResolver.resolve(); }

  /** See `PriceSchemeResolver.readsPowerhour`. */
  readsPowerhourForPriceSource(): boolean { return this.priceSchemeResolver.readsPowerhour(); }

  /** Fresh reads of what the assumed source depends on, and any switch of source PELS makes by itself. */
  refreshPriceSource(
    market: SettingsUiHubMarketRead,
    powerhour: PowerhourPresence,
    devicesFollowPrices: boolean,
  ): PriceSourceSwitch {
    return this.priceSchemeResolver.refresh(market, powerhour, devicesFollowPrices);
  }

  // Public so app-level callers (e.g. the deferred-objective plan-preview cost
  // estimate) can label a currency without re-deriving the scheme→unit mapping.
  getPriceUnitLabel(): string {
    return this.priceUnitFor(this.getPriceScheme()) ?? 'price units';
  }

  private priceUnitFor(scheme: PriceScheme): string | null {
    if (scheme === 'norway') return 'øre/kWh';
    if (scheme === 'sweden') return SWEDEN_PRICE_UNIT;
    if (scheme === 'homey') return this.priceDataStore.readHomeyPricesCurrency();
    if (scheme === 'powerhour') return this.priceDataStore.readPowerhourCurrency();
    return null;
  }

  getPlanPriceCostDisplay() { return resolvePriceCostDisplay(this.getPriceScheme(), this.getPriceUnitLabel()); }

  async refreshSpotPrices(
    forceRefresh = false, authority: PowerhourAuthority = () => 'initial', read?: PowerhourRead,
  ): Promise<PowerhourRetry> {
    const scheme = this.getPriceScheme();
    this.retireInactiveSwedenPrices(scheme);
    if (scheme === 'flow') {
      emitPriceDebug({ event: 'spot_price_refresh_skipped', reason: 'flow_scheme_active' });
      return 'none';
    }
    if (scheme === 'homey') {
      await this.refreshHomeyEnergyPrices(forceRefresh);
      return 'none';
    }
    if (scheme === 'powerhour') {
      return this.refreshPowerhourPrices(authority, read);
    }
    if (scheme === 'sweden') {
      await this.refreshSwedenSpotPrices(forceRefresh, authority);
      return 'none';
    }
    if (await refreshNorwaySpotPrices(forceRefresh, () => this.norwaySchemeSettings.priceArea,
      this.priceDataStore, this.sinks)) this.updateCombinedPrices();
    return 'none';
  }
  /** Withdraw Swedish prices before refreshing any replacement source. */
  retireInactiveSwedenPrices(scheme = this.getPriceScheme()): void {
    if (scheme !== 'sweden' && !keepsSwedenCombinedPrices(null, this.priceDataStore.readCombinedRaw())) {
      this.updateCombinedPrices('invalidate');
    }
  }

  private async refreshSwedenSpotPrices(forceRefresh: boolean, authority: PowerhourAuthority): Promise<void> {
    const sweden = this.swedenPrices.resolve();
    // Retire a different source or selection before the network can block.
    const previous = this.priceDataStore.readCombinedRaw();
    if (!swedenCombinedIdentityMatches(sweden, previous) || sweden.setup.status.kind === 'tariff_removed') {
      this.updateCombinedPrices('invalidate');
    }
    if (sweden.setup.priceArea === null) return;
    const canAccept = () => authority() !== 'overtaken' && this.getPriceScheme() === 'sweden';
    if (await this.swedenPrices.refresh(forceRefresh, canAccept)) this.updateCombinedPrices();
  }

  async refreshGridTariffData(forceRefresh = false): Promise<void> {
    if (this.getPriceScheme() !== 'norway') {
      emitPriceDebug({ event: 'grid_tariff_refresh_skipped', reason: 'non_norway_scheme' });
      return;
    }
    const settings = this.norwaySchemeSettings;
    if (!settings.organizationNumber) {
      this.skipGridTariffWithoutCompany();
      return;
    }
    const { tariffGroup, organizationNumber } = settings;
    const outcome = await refreshGridTariff(
      { tariffGroup, organizationNumber },
      () => this.norwaySchemeSettings.organizationNumber,
      this.priceDataStore,
      this.getTimeZone(),
      this.sinks,
      forceRefresh,
    );
    if (outcome === 'rebuild') this.updateCombinedPrices();
  }

  /** Whether the consumption tax waits for the municipality the hub is in. */
  missesMunicipality(): boolean { return missesNorwayMunicipality(this.getPriceScheme(), this.norwaySchemeSettings); }

  /** No grid company, no grid tariff (see `dropClearedGridCompanyTariff`). */
  private skipGridTariffWithoutCompany(): void {
    this.sinks.structuredLog.info({ event: 'grid_tariff_skipped', reason: 'no_organization_number' });
    const stored = this.getSettingValue(NORWAY_SETTING_KEYS.organizationNumber);
    if (dropClearedGridCompanyTariff(stored, this.priceDataStore)) this.updateCombinedPrices();
  }

  updateCombinedPrices(previousPrices: 'retain' | 'invalidate' = 'retain'): void {
    const now = new Date();
    const timeZone = this.getTimeZone();
    const scheme = this.getPriceScheme();
    const sweden = scheme === 'sweden' ? this.swedenPrices.resolve(now) : null;
    const payload = this.buildCombinedPricesPayload(scheme, sweden, now, timeZone);
    this.storedCapUsageRevision = this.norgesprisCapUsage.revision;
    const existingPayload = this.priceDataStore.readCombinedRaw();
    // Data safety: never replace still-valid prices with an empty rebuild. A
    // missing/transiently-unreadable/invalid raw flow slot makes the rebuild
    // empty; its fingerprint differs from the populated cache, so the set()
    // below would otherwise clobber good today/tomorrow prices on a transient
    // read (boot catch-up, midnight rotation, every caller). Keep the cache.
    // ...unless the emptiness is a verdict rather than a gap: a home whose
    // price formula is unknown or unevaluable HAS no prices, and keeping the
    // cache would leave every persisted consumer spending against prices built
    // from a formula that no longer applies.
    const homeyPrices = scheme === 'homey' ? this.resolveHomeyPricePeriods() : null;
    const retainCache = previousPrices === 'retain' && !this.needsMonthlyUsage()
      && keepsSwedenCombinedPrices(sweden, existingPayload);
    if (retainCache && keepsPersistedPrices(homeyPrices, this.sinks, () => (
      combinedRebuildLostActionableEntries(existingPayload, payload, now, timeZone)
    ))) {
      this.emitRealtime('prices_updated', existingPayload);
      this.onCombinedPricesUpdated?.('unchanged');
      return;
    }
    if (toCombinedPayloadFingerprint(existingPayload) === toCombinedPayloadFingerprint(payload)) {
      const lastFetched = getCombinedPayloadLastFetched(payload);
      const updateStamp = Boolean(lastFetched && lastFetched !== getCombinedPayloadLastFetched(existingPayload));
      emitPriceDebug({ event: 'combined_prices_unchanged', lastFetchedUpdated: updateStamp });
      if (updateStamp) this.priceDataStore.writeCombined(payload);
      this.emitRealtime('prices_updated', payload);
      // Native quarters or the level band can change without changing the hourly fingerprint.
      this.onCombinedPricesUpdated?.('unchanged');
      return;
    }
    this.priceDataStore.writeCombined(payload);
    this.emitRealtime('prices_updated', payload);
    this.onCombinedPricesUpdated?.('changed');
  }

  private buildCombinedPricesPayload(
    scheme: PriceScheme, sweden: ReturnType<SwedenPriceSource['resolve']> | null, now: Date, timeZone: string,
  ) {
    return {
      ...buildCombinedPricePayload(
        sweden ? this.getSwedenHourlyPrices(sweden.periods) : this.getCombinedHourlyPrices(),
        scheme,
        this.getPriceUnitLabel(),
        this.getNumberSetting(PRICE_THRESHOLD_PERCENT, 25),
        this.getNumberSetting(PRICE_MIN_DIFF_ORE, 0),
        now,
        timeZone,
      ),
      ...swedenCombinedProvenance(sweden),
    };
  }

  /**
   * Rebuilt on every call, deliberately. Memoizing this is DECIDED AGAINST as
   * specified: an invalidation-based cache is unsafe while `price_area`,
   * `nettleie_fylke`, `nettleie_orgnr` and `nettleie_tariffgruppe` are written by
   * the settings UI (`packages/settings-ui/src/ui/priceConfig.ts`) but have no
   * entry in the `lib/utils/settingsHandlers.ts` routing table, so nothing calls
   * `updateCombinedPrices()` when they change. The live rebuild is what keeps a
   * price-area or grid-operator change visible; a cache invalidated at that
   * funnel would serve stale prices. Precondition for revisiting: route those
   * four keys through `refreshPriceDerivedState` first, which is a behaviour
   * change of its own since it makes them trigger a plan rebuild. The cost of
   * leaving it is about two builds (~50 ms) per rebuild.
   */
  getCombinedHourlyPrices(): CombinedHourlyPrice[] {
    if (this.getPriceScheme() === 'sweden') return this.getSwedenHourlyPrices(this.swedenPrices.resolve().periods);
    // Export (feed-in) pricing is kept separate from the import scheme and applied
    // scheme-independently to the import series — see `applyExportPrices`. The
    // planning price (budgetPrice) is then derived on top from the injected forecast
    // surplus — see `applyBudgetPrices` (no-op for non-prosumers).
    return this.withExportAndPlanningPrices(this.buildImportHourlyPrices());
  }

  private getSwedenHourlyPrices(periods: CombinedPricePeriod[]): CombinedHourlyPrice[] {
    return projectSwedenPriceHours(
      periods, this.resolveExportConfig(), this.meteredBudgetPriceInputs(), this.getTimeZone(),
    );
  }

  /**
   * Native periods with the import, export and solar-adjusted planning prices,
   * reused until an input changes (`ReusedPlanningSeries`).
   */
  private getPlanningPricePeriods(): PlanningPricePeriods {
    const build = (): CombinedPricePeriod[] => this.withExportAndPlanningPrices(this.buildImportPricePeriods());
    return this.planningSeries.read(
      this.getPriceScheme(), this.resolveExportConfig(), this.meteredBudgetPriceInputs(), build,
    );
  }

  getNativeTaskPriceRevision(basis?: 'planning' | 'import'): string {
    return nativeTaskPriceRevision(this.getPlanningPricePeriods(), basis);
  }

  buildPriceHorizon(startMs: number, endMs: number, basis: 'planning' | 'import' = 'planning'): PriceHorizonEntry[] {
    return buildPriceHorizonFromPeriods(this.getPlanningPricePeriods(), startMs, endMs, basis);
  }

  getTaskPricePeriodsForUi(): SettingsUiTaskPricePeriod[] {
    return buildTaskPricePeriodsForUi(this.getPlanningPricePeriods(), this.priceLevelBand);
  }

  /**
   * Import-price periods intersecting a delivery slice, with recorded currency.
   * Read off the planning series: it carries the same periods and import
   * prices, and is the one already built.
   * Includes periods served earlier whose day has since rolled out of the
   * series (`retainServedMeteredPeriods`), so a slice that straddles local
   * midnight is priced on both sides.
   */
  getMeteredPricePeriods(startMs: number, endMs: number): MeteredPricePeriod[] {
    const served = buildMeteredPricePeriodsForScheme(
      this.getPlanningPricePeriods(), this.priceLevelBand, this.getPriceScheme(), this.getPriceUnitLabel(),
    );
    const now = Date.now();
    const previous = this.needsMonthlyUsage()
      ? this.servedMeteredPeriods.filter(period => period.endMs <= now)
      : this.servedMeteredPeriods;
    this.servedMeteredPeriods = retainServedMeteredPeriods(previous, served, now);
    return this.servedMeteredPeriods.filter((period) => period.endMs > startMs && period.startMs < endMs);
  }

  /**
   * The same prices as {@link buildImportPricePeriods}, as whole hours.
   *
   * The daily budget and lowest-price Flow cards reason in hours, so
   * sub-hourly periods are projected here, in the producer, rather
   * than each consumer guessing how long a period lasts. The Norwegian series
   * is hourly at the source and carries the whole cost stack (spot price, grid
   * tariff, taxes, VAT) that the money surfaces read, so it is served as it is
   * built rather than round-tripped through a projection that would keep only
   * the price.
   */
  private buildImportHourlyPrices(): CombinedHourlyPrice[] {
    const scheme = this.getPriceScheme();
    if (scheme === 'norway') return this.getCombinedHourlyPricesNorway();
    return toHourlyPrices(this.buildImportPricePeriods(), this.getTimeZone());
  }

  /**
   * The price series at the periods the source published, for the one consumer
   * that asks what the price is *right now* rather than this hour: the price
   * level (and the temperature shift, the `price_level` trigger, the insights
   * capability and the price widget's timeline that follow it).
   *
   * The import price only: solar never changes a price level, so neither PELS's
   * export model nor the planning price is layered on here. A Homey series that
   * uses Homey's export terms still carries the export price its source
   * attached; the level never reads it.
   */
  getCombinedPricePeriods(): CombinedPricePeriod[] {
    return this.buildImportPricePeriods();
  }

  /** Current marginal export value, preserving the source's quarter-hour periods. */
  readExportCost(nowMs: number): ExportCost {
    return readExportCostAt(this.buildImportPricePeriods(), this.resolveExportConfig(), nowMs);
  }

  /**
   * The two decorations the planning series carries, in order: the feed-in
   * price, then the planning price derived on top of it. The period series the
   * price level reads stays on the import price alone.
   */
  private withExportAndPlanningPrices<T extends CombinedPriceFields>(series: T[]): T[] {
    return applyPlanningPriceDecorations(
      series,
      this.resolveExportConfig(),
      this.meteredBudgetPriceInputs(),
      this.getTimeZone(),
    );
  }

  private meteredBudgetPriceInputs(): BudgetPriceInputs | undefined {
    return this.budgetPriceInputs && this.getPowerTracker() !== 'unmetered' ? this.budgetPriceInputs : undefined;
  }

  private resolveExportConfig(): ExportPriceConfig {
    return resolveExportConfigForScheme(
      this.homey.settings,
      this.getPriceScheme(),
      (key) => this.getSettingValue(key),
      (key, fallback) => this.getNumberSetting(key, fallback),
    );
  }

  private buildImportPricePeriods(): CombinedPricePeriod[] {
    const scheme = this.getPriceScheme();
    if (scheme === 'flow') {
      return this.getPricePeriodsFromPayloads(FLOW_PRICES_TODAY, FLOW_PRICES_TOMORROW, 'Flow prices');
    }
    if (scheme === 'homey') return this.resolveHomeyPricePeriods().periods;
    if (scheme === 'sweden') return this.swedenPrices.resolve().periods;
    if (scheme === 'powerhour') {
      return resolvePowerhourSeries(
        this.getPricePeriodsFromPayloads(POWERHOUR_PRICES_TODAY, POWERHOUR_PRICES_TOMORROW, 'Power by the Hour prices'),
        this.homey.settings,
        scheme,
      );
    }
    // Norwegian spot prices are hourly, and each entry carries the whole cost
    // stack, so the hour IS the period here.
    return this.getCombinedHourlyPricesNorway()
      .map((entry) => ({ ...entry, durationMinutes: DEFAULT_PERIOD_MINUTES }));
  }

  /**
   * The Homey series, priced through the owner's formula.
   *
   * What Homey stores per period is wholesale spot; the owner's grid tariff,
   * taxes and VAT live in a separate expression Homey applies only inside its
   * own features, so resolving it here is what makes these the prices the owner
   * actually pays (`lib/price/priceFormula.ts`). One classifier answers both
   * "what are the prices" and "can this home be priced at all", so the two can
   * never disagree.
   */
  resolveHomeyPricePeriods(): HomeyPriceResolution {
    const raw = this.getPricePeriodsFromPayloads(HOMEY_PRICES_TODAY, HOMEY_PRICES_TOMORROW, 'Homey prices');
    return resolveHomeySeries(raw, this.homey.settings, this.getPriceScheme());
  }

  needsMonthlyUsage(): boolean {
    return this.getPriceScheme() === 'norway' && this.norwaySchemeSettings.norwayPriceModel === 'norgespris'
      && this.getPowerTracker() === 'unmetered';
  }

  private getCombinedHourlyPricesNorway(): CombinedHourlyPrice[] {
    return resolveNorwayHourlyPrices(
      this.norwaySchemeSettings, this.priceDataStore,
      this.getNumberSetting('provider_surcharge', 0),
      this.getPowerTracker(),
      this.isUsageHistoryRead(),
      this.norgesprisCapUsage,
      this.getTimeZone(),
    );
  }

  /**
   * The stored day payloads as the periods their source published, rotated for
   * the local date first. `buildImportPricePeriods` serves the price level from
   * these; `buildImportHourlyPrices` projects them onto hours for everything
   * else.
   */
  private getPricePeriodsFromPayloads(
    todaySettingKey: PricePayloadKey,
    tomorrowSettingKey: PricePayloadKey,
    label: PriceSourceLabel,
  ): CombinedPricePeriod[] {
    const now = new Date();
    const timeZone = this.getTimeZone();
    const { todayPayload, tomorrowPayload } = rotateFlowPriceSlots(
      this.priceDataStore, now, timeZone, todaySettingKey, tomorrowSettingKey, label,
    );
    return buildCombinedPricePeriodsFromPayloads({
      now,
      timeZone,
      todayPayload,
      tomorrowPayload,
      label,
    });
  }

  storeFlowPriceData(kind: 'today' | 'tomorrow', raw: unknown): ReturnType<typeof storeFlowPriceDataHelper> {
    return storeFlowPriceDataHelper({
      kind,
      raw,
      timeZone: this.getTimeZone(),
      writeFlowPayload: (key, payload) => this.priceDataStore.writeFlowPayload(key, payload),
      updateCombinedPrices: () => this.updateCombinedPrices(),
    });
  }

  private get priceLevelBand(): PriceLevelBand {
    return {
      thresholdPercent: this.getNumberSetting(PRICE_THRESHOLD_PERCENT, 25),
      minDiff: this.getNumberSetting(PRICE_MIN_DIFF_ORE, 0),
    };
  }

  /**
   * The RESOLVED price level in force, from a SINGLE series build. See
   * `resolveCurrentPricePeriodLevel` for what that build costs and why it has
   * no cache.
   */
  getCurrentHourPriceLevel(): PriceLevel {
    return resolveCurrentPricePeriodLevel(this.getCombinedPricePeriods(), this.priceLevelBand);
  }

  getPriceLevelSchedule(nowMs: number): PriceLevelSchedule {
    const scheme = this.getPriceScheme();
    return buildPriceLevelSchedule(
      this.getClockPricePeriods(scheme), this.priceLevelBand, nowMs, scheme,
      this.homey.settings, () => this.priceUnitFor(scheme),
    );
  }

  // Read these two sources before their optional export settings are applied.
  // An unreadable export setting must never cost us the import level.
  private getClockPricePeriods(scheme: PriceScheme): CombinedPricePeriod[] {
    if (scheme === 'homey') {
      return this.getPricePeriodsFromPayloads(HOMEY_PRICES_TODAY, HOMEY_PRICES_TOMORROW, 'Homey prices');
    }
    if (scheme === 'powerhour') {
      return this.getPricePeriodsFromPayloads(
        POWERHOUR_PRICES_TODAY, POWERHOUR_PRICES_TOMORROW, 'Power by the Hour prices',
      );
    }
    return this.getCombinedPricePeriods();
  }

  /**
   * The levels the price changes to inside `window`, from a SINGLE series
   * build. See `resolvePriceLevelChangesWithin`.
   */
  getPriceLevelChangesWithin(window: PriceLevelLookahead): PriceLevelChangesRead {
    return resolvePriceLevelChangesWithin(this.getCombinedPricePeriods(), this.priceLevelBand, window);
  }

  /**
   * Every period with its level and the lines that decided them, from a
   * SINGLE series build, for the price widget. The same series and classifier
   * as the current level, so the widget can never show a level the Flow cards
   * and devices disagree with. The export price rides along for display only.
   */
  getPriceTimeline(): PriceTimelineRead {
    const series = this.getCombinedPricePeriods();
    if (series.length === 0) return { state: 'unavailable', reason: 'no_prices' };
    return {
      state: 'ready',
      ...buildPriceTimeline(series, this.priceLevelBand, this.resolveExportConfig()),
      priceUnit: this.getPriceUnitLabel(),
    };
  }
  /** The band's lines over the known prices, for the threshold form; see `summarizePriceLevels`. */
  getPriceLevelSummary(): PriceLevelSummaryRead {
    return readPriceLevelSummary(this.getPriceTimeline(), () => this.priceLevelBand);
  }


  private get norwaySchemeSettings(): NorwaySchemeSettings {
    return readNorwaySchemeSettings({ getRaw: (key) => this.getSettingValue(key) });
  }

  /** Device selection and source health from the last refresh, shared by settings polls. */
  getPowerhourSourceUiStatus(): PowerhourSourceUiStatus {
    // Off the source the held verdict is about a home this one is not; the
    // union's own `unknown` is what the contract promises there.
    return this.getPriceScheme() === 'powerhour' ? this.powerhourSourceStatus : { kind: 'unknown' };
  }

  /** See `mirrorPowerhourPrices` for what one pass reads, writes and skips. */
  private async refreshPowerhourPrices(authority: PowerhourAuthority, read?: PowerhourRead): Promise<PowerhourRetry> {
    const mirror = await mirrorPowerhourPrices(
      this.homey.api, this.homey.settings, this.priceDataStore, this.getTimeZone(),
      () => rotateFlowPriceSlots(
        this.priceDataStore, new Date(), this.getTimeZone(),
        POWERHOUR_PRICES_TODAY, POWERHOUR_PRICES_TOMORROW, 'Power by the Hour prices',
      ), authority, read,
    );
    if (!mirror) return 'none';
    this.powerhourSourceStatus = mirror.status;
    if (mirror.level === 'info') this.sinks.structuredLog.info(mirror.record);
    else emitPriceDebug(mirror.record);
    if (mirror.change !== 'retained') {
      this.updateCombinedPrices(mirror.change === 'invalidated' ? 'invalidate' : 'retain');
    }
    return mirror.retry;
  }

  private async refreshHomeyEnergyPrices(forceRefresh: boolean): Promise<void> {
    if (this.getPriceScheme() !== 'homey') {
      emitPriceDebug({ event: 'homey_energy_refresh_skipped', reason: 'non_homey_scheme' });
      return;
    }
    // Before the cache check, because the cached path still rebuilds the
    // combined series: a formula the owner changed since the last refresh has
    // to be mirrored even on a day whose raw prices are already stored.
    if (await syncHomeyPricing(this.homeyWebApiGet, this.homey.settings, this.getPriceScheme(), this.sinks)) {
      this.updateCombinedPrices();
    }
    const info = buildHomeyEnergyDateInfo(this.getTimeZone());
    if (shouldUseHomeyEnergyCache(
      info,
      forceRefresh,
      (key) => this.priceDataStore.readFlowPayload(key),
      () => this.updateCombinedPrices(),
    )) {
      return;
    }

    const results = await fetchHomeyEnergyResults(this.homeyEnergyApi, info);
    if (!results) return;

    logHomeyEnergyPayloadStatus(info, results);

    updateHomeyEnergyCurrency(results, (unit) => this.priceDataStore.writeHomeyPricesCurrency(unit));
    const stored = storeHomeyEnergyPayloads({
      results,
      writeFlowPayload: (key, payload) => this.priceDataStore.writeFlowPayload(key, payload),
    });
    if (stored === 0) {
      this.sinks.structuredLog.info({ event: 'homey_prices_no_data' });
      return;
    }
    this.sinks.structuredLog.info({ event: 'homey_prices_stored', dayCount: stored });
    this.updateCombinedPrices();
  }
}
