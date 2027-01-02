import type { ExportCost } from '../ports/exportCost';
import { tariffPowerTracker, type PowerTrackerReadout } from './priceServiceNorgespris';
import type { NorwayCapacityTariffRead } from '../../packages/contracts/src/norwayCapacityTariff';
/**
 * Orchestrates refresh and rotation of the combined-prices store and notifies
 * consumers when it changes — the 3-hour spot/grid-tariff refresh loop and the
 * per-local-midnight rotation (plus its boot catch-up for flow-scheme users).
 * Consumers are notified through `onCombinedPricesUpdated`; they receive
 * resolved flat values (hourly prices, levels, cheap/expensive verdicts), read
 * at the next plan rebuild, and never branch on which source (spot / flow / Homey Energy /
 * Power by the Hour) produced them — source resolution stays inside `PriceService`.
 *
 * All cached price-data persistence goes through the typed stores
 * (`priceDataStore`, the combined-prices store) — never read or write a
 * price payload through `settings` directly here. Module invariants (leaf rule,
 * store boundaries): `lib/price/AGENTS.md`.
 */
import type { SettingsPort, ApiPort, FlowPort } from '../ports/homeyRuntime';
import type { CurrentPriceLevels } from './currentPriceLevels';
import { PriceLevelFlowPublisher } from './priceLevelFlowPublisher';
import { PriceLevel } from './priceLevels';
import type { PriceLevelChangesRead, PriceLevelLookahead, PriceLevelSchedule } from './priceLevelUtils';
import type { PriceTimelineRead } from '../../packages/contracts/src/priceTimeline';
import PriceService from './priceService';
import { saveNorwayMunicipality } from './priceServiceNorway';
import { buildHomeyEnergyDateInfo, isHomeyNextDayOutstanding } from './homeyEnergyRefresh';
import { createHomeyEnergyWebApi } from './homeyEnergyPriceFetch';
import { resolveHomeyPriceFormulaUiStatus } from './homeyScheme';
import type {
  HomeyPriceFormulaUiStatus,
  PowerhourSourceUiStatus,
  PriceLevelSummaryRead,
  PriceSetupRead,
  PriceSetupSuggestion,
  SettingsUiPriceSourcePayloads,
  SettingsUiTaskPricePeriod,
} from '../../packages/contracts/src/settingsUi/prices';
import type { SettingsUiHubMarketRead } from '../../packages/contracts/src/settingsUi/webApp';
import {
  NO_NORWAY_PRICE_SETUP_SUGGESTION,
  NorwayPriceSetupSuggester,
  type HubLocationRead,
} from './norwayPriceSetupSuggestion';
import { fetchPowerhourPrices } from './powerhourPriceFetch';
import {
  readPowerhourPresence, type PowerhourInventory, type PowerhourPresence, type PowerhourRetry,
} from './powerhourScheme';
import { readPriceSetup } from './priceSetupRead';
import { readExportPriceSetup, type ExportPriceSetupRead } from './exportPriceSetupRead';
import type { PriceSourceSwitch } from './priceSchemeResolution';
import type { BudgetPriceInputs } from './budgetPrice';
import type { CombinedHourlyPrice } from './priceTypes';
import type { MeteredPricePeriod, PriceHorizonEntry } from '../../packages/planner-types/src/priceHorizon';
import { shouldCatchUpCombinedPricesRotation } from './priceServiceCombined';
import type {
  PriceOptimizationDeviceSettings, PriceOptimizationSettingsStore,
} from './priceOptimizationSettingsStore';
import type {
  PriceOptimizationConfigMapRead, PriceOptimizationSetupRead,
} from '../../packages/contracts/src/priceOptimizationSettings';
import { readPriceSourcePayloads, type PriceDataStore } from './priceDataStore';
import type { ReadSwedishGridCharges } from './swedenGridCharges';
import { createCombinedPricesReader, type CombinedPricesReader } from './combinedPricesReader';
import { startRuntimeSpan, traceRuntimeWork } from '../utils/runtimeTrace';
import { getNextLocalDayStartUtcMs } from '../../packages/shared-domain/src/utils/dateUtils';
import { normalizeError } from '../utils/errorUtils';
import { getDebugEmitter, getLogger, type Logger as PinoLogger } from '../logging/logger';

const emitPriceDebug = getDebugEmitter('price', 'price');

const NO_POWERHOUR: PriceSetupSuggestion['powerhour'] = { kind: 'none' };

const moduleLogger = getLogger('price/coordinator');

// Fire shortly after local midnight so the local-day key has rolled over before
// the rotation reads it. 30s leaves room for clock skew and timer drift.
const MIDNIGHT_ROTATION_OFFSET_MS = 30 * 1000;
// Floor on the scheduled delay to avoid scheduling tight back-to-back timers
// if the previous fire ran slightly early (e.g. 23:59:59.998 local).
const MIDNIGHT_ROTATION_MIN_DELAY_MS = 1000;
// How often to ask again when a day should be available but is missing.
const MISSING_DAY_RETRY_INTERVAL_MS = 30 * 60 * 1000;
const POWERHOUR_RECOVERY_DELAY_MS = 5 * 60 * 1000;

export type PriceCoordinatorDeps = {
  homey: { settings: SettingsPort; api: ApiPort };
  priceOptimizationSettingsStore: PriceOptimizationSettingsStore;
  priceDataStore: PriceDataStore;
  readSwedishGridCharges: ReadSwedishGridCharges;
  getTimeZone: () => string;
  /** The Main home's live power tracker, for the Norgespris usage estimates. */
  getPowerTracker: () => PowerTrackerReadout;
  /** Whether the Main tracker's stored usage history has been read (`HomeTrackerPersistence.isHistoryRead`). */
  isPowerHistoryRead: () => boolean;
  usesHouseholdMeter: () => boolean;
  /**
   * Reads Homey's own Web API, for the owner's price formula and Homey
   * Energy's day-ahead prices (see `PriceService`); supplied by the wiring
   * layer's `homeyWebApiGet`.
   */
  homeyWebApiGet: import('./homeyPriceFormula').HomeyWebApiGet;
  /**
   * Where the hub is, from Homey's location-derived country. It decides the
   * price source PELS assumes while the owner has not chosen one.
   */
  readHubMarket: () => Promise<SettingsUiHubMarketRead>;
  /** Where the hub is on the map, for the Norway settings suggested from it. */
  readHubLocation: () => Promise<HubLocationRead>;
  error: (...args: unknown[]) => void;
  structuredLog: PinoLogger;
  onCombinedPricesUpdated?: (reason: string) => void;
  onPricePeriod?: () => void;
  currentPriceLevels?: CurrentPriceLevels;
  flow?: Pick<FlowPort, 'getTriggerCard'>;
};

export class PriceCoordinator {
  private lastGoodHourPriceLevel: PriceLevel = PriceLevel.UNKNOWN;

  private priceService: PriceService;
  private readonly priceLevelFlow?: PriceLevelFlowPublisher;
  private priceRefreshInterval?: ReturnType<typeof setInterval>;
  private midnightRotationTimeout?: ReturnType<typeof setTimeout>;
  private powerhourRecoveryTimeout?: ReturnType<typeof setTimeout>;
  private missingDayRetryInterval?: ReturnType<typeof setInterval>;
  // Guards midnight-rotation re-entry. A pending setTimeout may still fire
  // briefly after stop() before clearTimeout takes effect; without this flag
  // the callback would call updateCombinedPrices and reschedule itself.
  private stopped = false;
  private priceOptimizationEnabled = true;
  // Counts spot refreshes, so one whose reads were overtaken by a later
  // refresh's leaves the source to that one (see `refreshSpotPrices`).
  private spotRefreshCount = 0;
  private priceOptimizationSettings: PriceOptimizationDeviceSettings = {};

  /**
   * The read boundary every combined-prices consumer uses, over this
   * coordinator's own price data store: the cache behind it holds its rows in
   * memory, so a second store would read a stale copy. A malformed payload asks
   * this coordinator to rebuild.
   */
  readonly combinedPricesReader: CombinedPricesReader;

  private readonly norwayPriceSetupSuggester: NorwayPriceSetupSuggester;
  private readingPriceLevelSchedule = false;

  constructor(private deps: PriceCoordinatorDeps) {
    this.combinedPricesReader = createCombinedPricesReader(deps.priceDataStore, () => this.updateCombinedPrices());
    this.norwayPriceSetupSuggester = new NorwayPriceSetupSuggester(deps, (municipalityCode) => (
      saveNorwayMunicipality(deps.homey.settings, municipalityCode, () => this.updateCombinedPrices())
    ));
    this.priceService = new PriceService(
      deps.homey,
      {
        errorLog: deps.error,
        structuredLog: deps.structuredLog,
      },
      deps.getTimeZone,
      createHomeyEnergyWebApi(deps.homeyWebApiGet),
      deps.priceDataStore,
      () => tariffPowerTracker(deps.usesHouseholdMeter(), deps.getPowerTracker()),
      deps.homeyWebApiGet,
      deps.isPowerHistoryRead,
    );
    this.priceService.connectSwedishGridCharges(deps.readSwedishGridCharges);
    if (deps.flow) {
      this.priceLevelFlow = new PriceLevelFlowPublisher(
        deps.flow, (nowMs) => this.readPriceLevelSchedule(nowMs), deps.onPricePeriod,
        deps.currentPriceLevels,
      );
    }
    this.priceService.setOnCombinedPricesUpdated((result) => {
      // A rebuild made by the level Flow's own schedule read leaves the Flow
      // and its planner wake to that read, so a boundary wakes the planner once.
      if (!this.readingPriceLevelSchedule) this.priceLevelFlow?.update(result === 'changed');
      if (result === 'changed') deps.onCombinedPricesUpdated?.(result);
    });
  }

  getPriceOptimizationEnabled(): boolean {
    return this.priceOptimizationEnabled;
  }

  getPriceOptimizationSettings(): PriceOptimizationDeviceSettings {
    return this.priceOptimizationSettings;
  }

  readPriceOptimizationSettings(): PriceOptimizationConfigMapRead {
    return this.deps.priceOptimizationSettingsStore.readDeviceSettings();
  }

  readPriceOptimizationSetup(): PriceOptimizationSetupRead {
    return this.deps.priceOptimizationSettingsStore.readSetup();
  }

  /** The price source and Norway settings in force, each marked chosen or assumed. */
  /** Selected grid company's capacity tariff for the requested Oslo calendar month. */
  getNorwayCapacityTariff(monthKey: string): NorwayCapacityTariffRead {
    return this.priceService.getNorwayCapacityTariff(monthKey);
  }

  readPriceSetup(): PriceSetupRead {
    const read = readPriceSetup(this.deps.homey.settings, this.priceService.getResolvedPriceScheme());
    if (read.state === 'resolved' && read.setup.source.scheme === 'sweden') {
      return { state: 'resolved', setup: { ...read.setup, sweden: this.priceService.getSwedenPriceSetup() } };
    }
    if (read.state === 'resolved' && this.priceService.needsMonthlyUsage()) {
      return { state: 'resolved', setup: { ...read.setup, unavailableReason: 'monthly_usage_required' } };
    }
    return read;
  }

  /** The export price in force on the price source PELS runs on, for diagnostics. */
  readExportPriceSetup(): ExportPriceSetupRead {
    return readExportPriceSetup(this.deps.homey.settings, this.priceService.getResolvedPriceScheme().scheme);
  }

  /**
   * What the settings UI can offer for the price setup, looked up when it asks
   * and only for the source in force: on Norway, the settings for the hub's
   * location the owner has not chosen; on Homey Energy, whether Power by the
   * Hour has a price device to read prices from instead. Without the settings
   * read nothing is looked up, since every part might already be chosen.
   */
  async suggestPriceSetup(): Promise<PriceSetupSuggestion> {
    const read = this.readPriceSetup();
    if (read.state !== 'resolved') return { ...NO_NORWAY_PRICE_SETUP_SUGGESTION, powerhour: NO_POWERHOUR };
    const { scheme } = read.setup.source;
    const [norway, powerhour, swedenPriceArea] = await Promise.all([
      scheme === 'norway'
        ? this.norwayPriceSetupSuggester.suggest(read.setup.norway)
        : NO_NORWAY_PRICE_SETUP_SUGGESTION,
      scheme === 'homey' ? this.probePowerhourPriceDevice() : NO_POWERHOUR,
      scheme === 'sweden' && read.setup.sweden?.priceArea === null
        ? this.norwayPriceSetupSuggester.suggestSwedenArea() : undefined,
    ]);
    return { ...norway, powerhour, ...(swedenPriceArea === undefined ? {} : { swedenPriceArea }) };
  }

  // A local app-to-app read: Power by the Hour answers from the Homey itself.
  // Homey's answer that the app is not running is worth suggesting it; a read
  // that failed says nothing about the app, so it suggests nothing.
  private async probePowerhourPriceDevice(): Promise<PriceSetupSuggestion['powerhour']> {
    const read = await fetchPowerhourPrices(this.deps.homey.api);
    if (read.kind === 'unavailable') {
      return read.reason === 'app_unavailable' ? { kind: 'app_unavailable' } : NO_POWERHOUR;
    }
    if (read.kind === 'resolved' && read.devices.length === 0) return { kind: 'no_price_device' };
    return read.devices.some((device) => device.slots.length > 0) ? { kind: 'has_price_device' } : NO_POWERHOUR;
  }

  updatePriceOptimizationEnabled(logChange = false): void {
    this.priceOptimizationEnabled = this.deps.priceOptimizationSettingsStore.isEnabled();
    if (logChange) {
      this.deps.structuredLog.info({
        event: 'price_optimization_enabled_changed',
        enabled: this.priceOptimizationEnabled,
      });
    }
  }

  loadPriceOptimizationSettings(): void {
    const read = this.deps.priceOptimizationSettingsStore.readDeviceSettings();
    if (read.state === 'resolved') {
      this.priceOptimizationSettings = read.settings;
    }
  }

  stop(): void {
    this.stopped = true;
    this.priceLevelFlow?.stop();
    this.spotRefreshCount += 1;
    this.clearPowerhourRecovery();
    if (this.priceRefreshInterval) {
      clearInterval(this.priceRefreshInterval);
      this.priceRefreshInterval = undefined;
    }
    if (this.midnightRotationTimeout) {
      clearTimeout(this.midnightRotationTimeout);
      this.midnightRotationTimeout = undefined;
    }
    if (this.missingDayRetryInterval) {
      clearInterval(this.missingDayRetryInterval);
      this.missingDayRetryInterval = undefined;
    }
  }

  startPriceRefresh(): void {
    this.stopped = false;
    // Refresh prices every 3 hours
    const refreshIntervalMs = 3 * 60 * 60 * 1000;

    if (this.priceRefreshInterval) {
      clearInterval(this.priceRefreshInterval);
    }
    this.priceRefreshInterval = setInterval(() => {
      this.refreshSpotPrices().catch(() => {});
      this.refreshGridTariffData().catch(() => {});
    }, refreshIntervalMs);
    // Retry missing Swedish prices for today and either source's prices for
    // tomorrow once they are due.
    if (this.missingDayRetryInterval) {
      clearInterval(this.missingDayRetryInterval);
    }
    this.missingDayRetryInterval = setInterval(() => {
      if (!this.awaitsPublishedPrices()) return;
      this.refreshSpotPrices().catch(() => {});
    }, MISSING_DAY_RETRY_INTERVAL_MS);
    // If the app boots after local midnight, the rotation scheduled below only fires at the
    // NEXT midnight. In flow mode the periodic refresh is a no-op, so a prior-day combined_prices
    // payload keeps yesterday's tier classification all day. Catch up once on boot, but only when
    // the persisted payload is genuinely from an earlier local day (see PriceService).
    this.catchUpCombinedPricesRotation();
    this.priceLevelFlow?.start();
    // Flow-scheme price slots only rotate when an external trigger (push, settings change,
    // UI fetch) calls updateCombinedPrices. Without a midnight nudge, COMBINED_PRICES keeps
    // yesterday's isCheap/isExpensive classification until the next push, so flow-only users
    // see stale price tiers post-midnight. Schedule a one-shot nudge per local midnight.
    this.scheduleNextMidnightRotation();
  }

  private awaitsPublishedPrices(): boolean {
    const scheme = this.priceService.getPriceScheme();
    if (scheme === 'sweden') return this.priceService.awaitsSwedenPublishedPrices();
    if (scheme !== 'homey') return false;
    return isHomeyNextDayOutstanding({
      info: buildHomeyEnergyDateInfo(this.deps.getTimeZone()),
      readCachedPayload: (key) => this.deps.priceDataStore.readFlowPayload(key),
    });
  }

  private scheduleNextMidnightRotation(): void {
    if (this.stopped) return;
    if (this.midnightRotationTimeout) {
      clearTimeout(this.midnightRotationTimeout);
      this.midnightRotationTimeout = undefined;
    }
    const delayMs = this.computeMidnightRotationDelayMs(new Date());
    this.midnightRotationTimeout = setTimeout(() => {
      this.midnightRotationTimeout = undefined;
      if (this.stopped) return;
      try {
        this.updateCombinedPrices();
      } catch (error) {
        this.deps.structuredLog.error({
          event: 'midnight_price_rotation_failed',
          err: normalizeError(error),
        });
      } finally {
        this.scheduleNextMidnightRotation();
      }
    }, delayMs);
  }

  private computeMidnightRotationDelayMs(now: Date): number {
    const timeZone = this.deps.getTimeZone();
    const targetMs = getNextLocalDayStartUtcMs(now.getTime(), timeZone) + MIDNIGHT_ROTATION_OFFSET_MS;
    return Math.max(MIDNIGHT_ROTATION_MIN_DELAY_MS, targetMs - now.getTime());
  }

  async refreshSpotPrices(forceRefresh = false): Promise<void> {
    this.priceService.retireInactiveSwedenPrices();
    this.clearPowerhourRecovery();
    await this.runSpotRefresh(forceRefresh, 'initial');
  }

  private clearPowerhourRecovery(): void {
    clearTimeout(this.powerhourRecoveryTimeout);
    this.powerhourRecoveryTimeout = undefined;
  }

  private async runSpotRefresh(
    forceRefresh: boolean,
    pass: 'initial' | 'recover' | 'confirm_empty',
  ): Promise<void> {
    const inventory: PowerhourInventory = pass === 'confirm_empty' ? pass : 'initial';
    const stopSpan = startRuntimeSpan('price_refresh_spot');
    try {
      if (pass !== 'initial' && this.priceService.getPriceScheme() !== 'powerhour') return;
      // The hub's country and Power by the Hour first: on a home whose owner
      // never chose a source they decide which source this refresh fetches from.
      // Refreshes can overlap (the three-hourly cycle, the owner's Refresh
      // prices), and reads that a later refresh has overtaken are older news
      // than the reads it decides on, so they move no source.
      this.spotRefreshCount += 1;
      const refresh = this.spotRefreshCount;
      // Not asked, Power by the Hour is `unread`, which moves no source.
      const checksPowerhour = this.priceService.readsPowerhourForPriceSource();
      const readsPowerhour = checksPowerhour || this.priceService.getPriceScheme() === 'powerhour';
      const [market, read] = await Promise.all([
        this.deps.readHubMarket(),
        readsPowerhour ? fetchPowerhourPrices(this.deps.homey.api) : undefined,
      ]);
      if (refresh !== this.spotRefreshCount) return;
      const powerhour = checksPowerhour && read
        ? readPowerhourPresence(read, this.deps.homey.settings, inventory)
        : 'unread';
      const sourceSwitched = this.refreshPriceSource(market, powerhour);
      const retry = await this.priceService.refreshSpotPrices(
        forceRefresh || sourceSwitched,
        () => refresh === this.spotRefreshCount ? inventory : 'overtaken',
        read,
      );
      if (this.stopped) return;
      if (sourceSwitched) this.priceService.updateCombinedPrices('invalidate');
      if (pass === 'initial' && refresh === this.spotRefreshCount) this.schedulePowerhourRecovery(retry);
    } catch (error) {
      throw this.reportPriceFetchFailure('spot', error);
    } finally {
      stopSpan();
    }
  }

  private schedulePowerhourRecovery(retry: PowerhourRetry): void {
    if (retry === 'none') return;
    this.powerhourRecoveryTimeout = setTimeout(() => {
      this.powerhourRecoveryTimeout = undefined;
      if (this.stopped) return;
      this.runSpotRefresh(false, retry === 'empty_inventory' ? 'confirm_empty' : 'recover').catch(() => {});
    }, POWERHOUR_RECOVERY_DELAY_MS);
  }

  async refreshGridTariffData(forceRefresh = false): Promise<void> {
    const stopSpan = startRuntimeSpan('price_refresh_tariff');
    try {
      const municipality = this.priceService.missesMunicipality()
        && this.norwayPriceSetupSuggester.findMunicipality();
      await Promise.all([this.priceService.refreshGridTariffData(forceRefresh), municipality]);
    } catch (error) {
      throw this.reportPriceFetchFailure('grid_tariff', error);
    } finally {
      stopSpan();
    }
  }

  updateCombinedPrices(): void {
    traceRuntimeWork('combined_prices_update', () => this.priceService.updateCombinedPrices());
  }

  /**
   * The level Flow's schedule, read at every price period boundary. On Norway
   * the Norgespris cap answer moves at the hour, so the stored combined prices
   * are then brought onto the answer this read took
   * (`PriceService.syncStoredPricesToHeldCapUsage`): they are current before
   * the Flow's planner wake, and before anything reads them in the new hour.
   */
  private readPriceLevelSchedule(nowMs: number): PriceLevelSchedule {
    const schedule = this.priceService.getPriceLevelSchedule(nowMs);
    this.readingPriceLevelSchedule = true;
    try {
      this.priceService.syncStoredPricesToHeldCapUsage();
    } catch (error) {
      // The level itself does not read the stored copy; publish it regardless.
      moduleLogger.warn({ event: 'stored_prices_sync_failed', err: normalizeError(error) });
    } finally {
      this.readingPriceLevelSchedule = false;
    }
    return schedule;
  }

  /** Answers whether PELS switched source, the cue to fetch prices from the new one. */
  private refreshPriceSource(market: SettingsUiHubMarketRead, powerhour: PowerhourPresence): boolean {
    const logger = this.deps.structuredLog;
    let sourceSwitch: PriceSourceSwitch;
    try {
      sourceSwitch = this.priceService.refreshPriceSource(
        market,
        powerhour,
        this.deps.priceOptimizationSettingsStore.devicesFollowPrices(),
      );
    } catch (error) {
      logger.error({ event: 'price_source_switch_failed', err: normalizeError(error) });
      return false;
    }
    if (sourceSwitch.kind === 'held') {
      logger.warn({ event: 'price_source_switch_held', ...sourceSwitch.resolution });
      return false;
    }
    if (sourceSwitch.kind === 'none') return false;
    logger.info({ event: 'price_source_switched', ...sourceSwitch.resolution });
    if (sourceSwitch.exportPlan !== 'none') {
      logger.info({ event: 'export_price_settled_for_source_change', plan: sourceSwitch.exportPlan });
    }
    return true;
  }

  /**
   * Boot catch-up for the flow-scheme midnight rotation. `startPriceRefresh`
   * only schedules the *next* local midnight, and in flow mode the periodic
   * refresh is a no-op, so an app that boots after local midnight would keep
   * the prior day's classification until the following midnight. Rotate once
   * when the persisted payload is from an earlier local day.
   *
   * Conditional by design: an unconditional boot rotation would rebuild and
   * push the prices on every boot for nothing (it once broke the
   * set_temperature throttle plan test); a missing or same-day payload is left
   * untouched.
   *
   * Payload-fed schemes only (Flow, Homey Energy, Power by the Hour): their
   * day payloads rotate inside a price build, and a restart across midnight
   * can leave combined_prices built from yesterday until a refresh that may
   * fail. The payloads are local (the userdata price cache), so the rebuild
   * reads no transient source, and `updateCombinedPrices` keeps persisted
   * prices over an empty rebuild. The Norwegian scheme's periodic refresher
   * rebuilds on its own.
   */
  catchUpCombinedPricesRotation(): void {
    if (this.priceService.getPriceScheme() === 'norway') return;
    const existingPayload = this.deps.priceDataStore.readCombinedRaw();
    const timeZone = this.deps.getTimeZone();
    if (!shouldCatchUpCombinedPricesRotation(existingPayload, new Date(), timeZone)) return;
    emitPriceDebug({ event: 'combined_prices_catchup_rotating', reason: 'payload_predates_today' });
    // Boot must not abort if rotation throws; mirror the midnight timer's guard.
    try {
      this.updateCombinedPrices();
    } catch (error) {
      this.deps.structuredLog.error({
        event: 'combined_prices_catchup_rotation_failed',
        err: normalizeError(error),
      });
    }
  }

  storeFlowPriceData(kind: 'today' | 'tomorrow', raw: unknown): {
    dateKey: string;
    storedCount: number;
    missingHours: number[];
  } {
    return this.priceService.storeFlowPriceData(kind, raw);
  }

  /**
   * Why the settings UI may be showing no prices: the live verdict from the
   * series the planner is actually using, not merely whether the owner's
   * formula parsed.
   */
  getHomeyPriceFormulaUiStatus(): HomeyPriceFormulaUiStatus {
    return resolveHomeyPriceFormulaUiStatus(
      this.deps.homey.settings,
      this.priceService.getPriceScheme(),
      this.priceService.resolveHomeyPricePeriods(),
    );
  }

  /**
   * The settings UI's account of the Power by the Hour source: whether the app
   * answered, which of its price devices this home can be priced from, and
   * which one is in force.
   */
  getPowerhourSourceUiStatus(): PowerhourSourceUiStatus {
    return this.priceService.getPowerhourSourceUiStatus();
  }

  /** The payload-fed sources' stored days and currencies, for the settings UI. */
  getPriceSourcePayloadsForUi(): SettingsUiPriceSourcePayloads {
    return readPriceSourcePayloads(this.deps.priceDataStore);
  }

  /**
   * The stored combined prices as they are, for the settings UI and the plan
   * widget, whose own readers accept both the V1 and V2 shapes; `null` before
   * the first build.
   */
  getCombinedPricesForUi(): unknown {
    return this.deps.priceDataStore.readCombinedRaw();
  }

  readExportCost(nowMs: number): ExportCost {
    try {
      return this.priceService.readExportCost(nowMs);
    } catch (error) {
      moduleLogger.warn({ event: 'export_costly_read_failed', err: normalizeError(error) });
      return 'unavailable';
    }
  }

  getCombinedHourlyPrices(): CombinedHourlyPrice[] {
    return this.priceService.getCombinedHourlyPrices();
  }

  getNativeTaskPriceRevision(basis?: 'planning' | 'import'): string {
    return this.priceService.getNativeTaskPriceRevision(basis);
  }

  buildPriceHorizon(startMs: number, endMs: number, basis: 'planning' | 'import' = 'planning'): PriceHorizonEntry[] {
    return this.priceService.buildPriceHorizon(startMs, endMs, basis);
  }

  getTaskPricePeriodsForUi(): SettingsUiTaskPricePeriod[] {
    return this.priceService.getTaskPricePeriodsForUi();
  }

  getMeteredPricePeriods(startMs: number, endMs: number): MeteredPricePeriod[] {
    return this.priceService.getMeteredPricePeriods(startMs, endMs);
  }

  /** Inject (or clear) the forecast-surplus inputs that derive the planning price. */
  setBudgetPriceInputs(inputs: BudgetPriceInputs | undefined): void {
    this.priceService.setBudgetPriceInputs(inputs);
  }

  getPlanPriceCostDisplay() { return this.priceService.getPlanPriceCostDisplay(); }

  getPriceUnitLabel(): string {
    return this.priceService.getPriceUnitLabel();
  }

  /**
   * The resolved level from one combined-series build — see
   * `PriceService.getCurrentHourPriceLevel`. The build reads a dozen settings
   * keys, and a Homey settings read can transiently throw; that is a no-op,
   * not an event: the last resolved level carries forward (`UNKNOWN` before
   * any), so a Flow condition or the status writer asking mid-transient gets
   * the last good answer rather than a rejection.
   */
  getCurrentHourPriceLevel(): PriceLevel {
    try {
      this.lastGoodHourPriceLevel = this.priceService.getCurrentHourPriceLevel();
    } catch (error) {
      moduleLogger.warn({ event: 'price_level_read_failed', err: normalizeError(error) });
    }
    return this.lastGoodHourPriceLevel;
  }

  /**
   * The levels the price changes to inside `window` — see
   * `PriceService.getPriceLevelChangesWithin`. Unlike the current level there
   * is no last good answer to carry forward: an older look-ahead describes a
   * window that has since moved. A failed build is `unavailable`, as is a
   * series with no price for the period in force.
   */
  getPriceLevelChangesWithin(window: PriceLevelLookahead): PriceLevelChangesRead {
    try {
      return this.priceService.getPriceLevelChangesWithin(window);
    } catch (error) {
      moduleLogger.warn({ event: 'price_level_lookahead_read_failed', err: normalizeError(error) });
      return { state: 'unavailable' };
    }
  }

  /**
   * The price series with its levels, for the price widget — see
   * `PriceService.getPriceTimeline`. A failed build is `unavailable`; the widget
   * polls, so the next read answers once the settings read recovers.
   */
  getPriceTimeline(): PriceTimelineRead {
    try {
      return this.priceService.getPriceTimeline();
    } catch (error) {
      moduleLogger.warn({ event: 'price_timeline_read_failed', err: normalizeError(error) });
      return { state: 'unavailable', reason: 'read_failed' };
    }
  }

  /** The band's lines over the known prices, for the settings UI; `unavailable` when the build fails. */
  readPriceLevelSummary(): PriceLevelSummaryRead {
    try {
      return this.priceService.getPriceLevelSummary();
    } catch (error) {
      moduleLogger.warn({ event: 'price_level_summary_read_failed', err: normalizeError(error) });
      return { state: 'unavailable' };
    }
  }

  private reportPriceFetchFailure(priceSource: 'spot' | 'grid_tariff', error: unknown): Error {
    const err = error instanceof Error ? error : new Error(String(error));
    this.deps.structuredLog.error({
      event: 'price_fetch_failed',
      priceSource,
      reasonCode: resolveErrorReasonCode(err),
      err,
    });
    return err;
  }
}

function resolveErrorReasonCode(error: Error): string {
  const anyError = error as { message?: unknown; code?: unknown };
  const code = typeof anyError.code === 'string' ? anyError.code.toUpperCase() : undefined;
  const msg = typeof anyError.message === 'string' ? anyError.message : '';
  const msgLower = msg.toLowerCase();

  if (code === 'ETIMEDOUT') {
    return 'request_timeout';
  }
  if (code === 'ECONNRESET') {
    return 'socket_hangup';
  }
  if (msgLower.includes('timeout')) {
    return 'request_timeout';
  }
  if (msgLower.includes('socket hang up')) {
    return 'socket_hangup';
  }
  if (msgLower.includes('cert') || msgLower.includes('ssl')) {
    return 'ssl_verification_failed';
  }
  return 'price_fetch_failed';
}
