import type {
  ActiveCapacityTariffSelection, CapacityTariffCatalogueRead, CapacityTariffStatus,
} from '../../packages/contracts/src/capacityTariff';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { SettingsUiHubMarketRead } from '../../packages/contracts/src/settingsUi/webApp';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { TimerRegistry } from '../utils/timerRegistry';
import { getLogger } from '../logging/logger';
import { CAPACITY_TARIFF_CATALOGUE_CACHE } from '../utils/settingsKeys';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import { normalizeError } from '../utils/errorUtils';
import {
  PeakHoursTariffSchedule, isProjectedPeakHoursTariffCache, parsePeakHoursTariffCatalogue,
  peakHoursTariffCatalogueMark, projectPeakHoursTariffCache, selectablePeakHoursTariffNames,
  type PeakHoursTariffVersion,
} from './peakHoursTariffCalendar';
import {
  parsePeakHoursDirectory, PEAK_HOURS_DIRECTORY_URL,
  type PeakHoursCompany, type PeakHoursDirectory, type PeakHoursFetchJson,
} from './peakHoursTariffDirectory';

const TIMER_KEY = 'peakHoursTariffRefresh';
const REFRESH_MS = 6 * 3_600_000;
const RETRY_MS = 15 * 60_000;
// The Homey app-API request must settle before its own transport timeout.
// Only the caller's wait expires; shared catalogue fetches continue.
const OPTIONS_READ_TIMEOUT_MS = 9_000;
const MAX_CACHED_COMPANIES = 2;
const logger = getLogger('power/peak-hours-tariff');

type Selection = ActiveCapacityTariffSelection;
type Market = 'unknown' | 'sweden' | 'other';
type Directory = PeakHoursDirectory;
type CompanyCalendar = {
  kind: 'catalogue';
  companyOrgNo: string;
  versions: PeakHoursTariffVersion[];
  mark: string;
  catalogue: unknown;
  fetchedAtMs?: number;
};
type CompanyRead = CompanyCalendar & { catalogueUrl: string; fetchedAtMs: number };
type RemovedCompany = {
  kind: 'directory_removed';
  companyOrgNo: string;
  versions: [];
  mark: 'directory_removed';
};
type SelectedCalendar = CompanyCalendar | RemovedCompany;
type SelectedCache = { identity: string; value: SelectedCalendar; restoredFromSettings?: true };
type TariffChange = 'market' | 'calendar';

export type PeakHoursTariffPorts = {
  readHubMarket: () => Promise<SettingsUiHubMarketRead>;
  fetchJson: PeakHoursFetchJson;
};

const identityOf = (selection: Selection | undefined): string | undefined => selection
  ? JSON.stringify([selection.companyOrgNo, selection.tariffName]) : undefined;

const unavailable = (reason: 'market' | 'directory' | 'company'): CapacityTariffCatalogueRead => (
  { kind: 'unavailable', reason }
);

function parseCompanyCalendar(
  raw: unknown, companyOrgNo: string, source: 'fetch' | 'restore',
): CompanyCalendar {
  const versions = parsePeakHoursTariffCatalogue(raw, companyOrgNo, source);
  return {
    kind: 'catalogue', companyOrgNo, versions,
    mark: peakHoursTariffCatalogueMark(versions),
    catalogue: projectPeakHoursTariffCache(raw, companyOrgNo),
  };
}

function calendarForSelection(calendar: SelectedCalendar, selection: Selection): SelectedCalendar {
  if (calendar.kind === 'directory_removed') return calendar;
  const versions = calendar.versions.filter((version) => version.tariffName === selection.tariffName);
  return {
    ...calendar, versions, mark: peakHoursTariffCatalogueMark(versions),
    catalogue: projectPeakHoursTariffCache(calendar.catalogue, selection.companyOrgNo, selection.tariffName),
  };
}

function companyMatches(value: CompanyRead | undefined, company: PeakHoursCompany): value is CompanyRead {
  return value?.catalogueUrl === company.catalogueUrl;
}

function refreshDelay(fetchedAtMs: number | undefined, ttl = REFRESH_MS): number {
  if (fetchedAtMs === undefined) return 0;
  const age = Date.now() - fetchedAtMs;
  return age >= 0 ? Math.max(0, ttl - age) : 0;
}

function readFetchedAtMs(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= Date.now() ? raw : undefined;
}

function matchesIdentity(raw: unknown, selection: Selection): raw is Record<string, unknown> {
  return isUnknownRecord(raw) && raw.companyOrgNo === selection.companyOrgNo && raw.tariffName === selection.tariffName;
}

/** Main's discovered directory, admitted company calendars, and one selected
 * policy. Only the selected identity is restored/persisted across restarts. */
export class PeakHoursTariffOwner {
  private market: Market = 'unknown';
  private marketRead?: Promise<Market>;
  private directory?: { value: Directory; fetchedAtMs: number };
  private directoryRead?: Promise<Directory | undefined>;
  private readonly companies = new Map<string, CompanyRead>();
  private readonly companyReads = new Map<string, Promise<CompanyRead | undefined>>();
  private selection?: Selection;
  private selectionIdentity?: string;
  private selectedCache?: SelectedCache;
  private persistedMark?: string;
  private persistedFetchedAtMs?: number;
  private cacheCleared = false;
  private restored = false;
  private restoreAttempted = false;
  private generation = 0;
  private timers?: TimerRegistry;
  private onChanged?: (change: TariffChange) => void;
  private readScalars?: () => CapacityScalarSettings;
  private scheduleCache?: { key: string; schedule: PeakHoursTariffSchedule };
  private statusCache?: {
    schedule: PeakHoursTariffSchedule; hour: number; listed: boolean | null; status: CapacityTariffStatus;
  };

  constructor(private readonly settings: SettingsPort, private readonly ports: PeakHoursTariffPorts) {}

  /** An unknown market carries the saved selection; a confirmed other market
   * returns ordinary control until a Swedish market read says otherwise. */
  appliesToMarket(): boolean { return this.market !== 'other'; }

  updateSelection(selection: Selection | undefined): void {
    const identity = identityOf(selection);
    this.selection = selection;
    if (identity === this.selectionIdentity) return;
    this.selectionIdentity = identity;
    this.generation += 1;
    this.timers?.clear(TIMER_KEY);
    this.selectedCache = undefined;
    this.persistedMark = undefined;
    this.persistedFetchedAtMs = undefined;
    this.cacheCleared = false;
    this.restored = false;
    this.restoreAttempted = false;
    this.scheduleCache = undefined;
    if (!selection || identity === undefined) {
      this.trimCompanies();
      return;
    }
    this.restore();
    const known = this.companies.get(selection.companyOrgNo);
    if (known) this.selectedCache = { identity, value: calendarForSelection(known, selection) };
    this.trimCompanies();
    this.scheduleRefresh(0);
  }

  /** Called only for an accepted none setting, never a fallback scalar block. */
  clearSelection(): void {
    this.updateSelection(undefined);
    if (this.cacheCleared) return;
    // Mark before unsetting so synchronous settings events cannot re-enter.
    this.cacheCleared = true;
    try {
      const keys = readSettingsKeyList(this.settings);
      if (keys.status === 'unavailable') throw new Error('Tariff cache key list unavailable');
      if (keys.keys.includes(CAPACITY_TARIFF_CATALOGUE_CACHE)) this.settings.unset(CAPACITY_TARIFF_CATALOGUE_CACHE);
    } catch (error) {
      this.cacheCleared = false;
      logger.warn({ event: 'peak_hours_tariff_cache_clear_failed', err: normalizeError(error) });
    }
  }

  start(
    timers: TimerRegistry, readScalars: () => CapacityScalarSettings, onChanged: (change: TariffChange) => void,
  ): void {
    this.timers = timers;
    this.readScalars = readScalars;
    this.onChanged = onChanged;
    if (!this.selection) this.updateSelection(readScalars().capacityTariff);
    else this.scheduleRefresh(0);
  }

  stop(): void {
    this.generation += 1;
    this.timers?.clear(TIMER_KEY);
    this.timers = undefined;
    this.readScalars = undefined;
    this.onChanged = undefined;
  }

  private async refreshMarket(): Promise<Market> {
    if (this.marketRead) return this.marketRead;
    const read = this.readMarket();
    this.marketRead = read;
    try { return await read; }
    finally { if (this.marketRead === read) this.marketRead = undefined; }
  }

  private async readMarket(): Promise<Market> {
    let read: SettingsUiHubMarketRead;
    try { read = await this.ports.readHubMarket(); }
    catch { return this.market; }
    if (read.state !== 'resolved') return this.market;
    const before = this.appliesToMarket();
    this.market = read.country === 'SE' ? 'sweden' : 'other';
    if (this.selection && before !== this.appliesToMarket()) this.onChanged?.('market');
    return this.market;
  }

  private async readDirectory(): Promise<Directory | undefined> {
    if (this.directory && this.directoryFresh()) return this.directory.value;
    if (this.directoryRead) return this.directoryRead;
    const read = this.fetchDirectory();
    this.directoryRead = read;
    try { return await read; }
    finally { if (this.directoryRead === read) this.directoryRead = undefined; }
  }

  private async fetchDirectory(): Promise<Directory | undefined> {
    try {
      const value = parsePeakHoursDirectory(await this.ports.fetchJson(PEAK_HOURS_DIRECTORY_URL));
      this.directory = { value, fetchedAtMs: Date.now() };
      return value;
    } catch (error) {
      logger.warn({ event: 'peak_hours_directory_read_failed', err: normalizeError(error) });
      return this.directory?.value;
    }
  }

  private async readCompany(company: PeakHoursCompany): Promise<CompanyRead | undefined> {
    const prior = this.companies.get(company.companyOrgNo);
    if (companyMatches(prior, company) && refreshDelay(prior.fetchedAtMs) > 0) return prior;
    const key = JSON.stringify([company.companyOrgNo, company.catalogueUrl]);
    const held = this.companyReads.get(key);
    if (held) return held;
    const read = this.fetchCompany(company);
    this.companyReads.set(key, read);
    try { return await read; }
    finally { this.companyReads.delete(key); }
  }

  private async fetchCompany(company: PeakHoursCompany): Promise<CompanyRead | undefined> {
    try {
      const raw = await this.ports.fetchJson(company.catalogueUrl);
      const calendar = parseCompanyCalendar(raw, company.companyOrgNo, 'fetch');
      const value: CompanyRead = { ...calendar, catalogueUrl: company.catalogueUrl, fetchedAtMs: Date.now() };
      this.cacheCompany(value);
      return value;
    } catch (error) {
      logger.warn({
        event: 'peak_hours_company_read_failed', companyOrgNo: company.companyOrgNo, err: normalizeError(error),
      });
      const prior = this.companies.get(company.companyOrgNo);
      return companyMatches(prior, company) ? prior : undefined;
    }
  }

  private cacheCompany(value: CompanyRead): void {
    this.companies.delete(value.companyOrgNo);
    this.companies.set(value.companyOrgNo, value);
    this.trimCompanies();
  }

  private trimCompanies(): void {
    const selectedCompany = this.selection?.companyOrgNo;
    const maximum = selectedCompany && this.companies.has(selectedCompany) ? MAX_CACHED_COMPANIES : 1;
    for (const id of this.companies.keys()) {
      if (this.companies.size <= maximum) return;
      if (id !== selectedCompany) this.companies.delete(id);
    }
  }

  private directoryRefreshDelay(): number {
    if (!this.directory) return 0;
    const selectedMissing = this.selection && !this.directory.value.companies.has(this.selection.companyOrgNo);
    return refreshDelay(this.directory.fetchedAtMs, selectedMissing ? RETRY_MS : REFRESH_MS);
  }

  private directoryFresh(): boolean { return this.directoryRefreshDelay() > 0; }

  /** Discovery is deliberately lazy. Passive power/status reads never call this. */
  async readOptions(companyOrgNo?: string): Promise<CapacityTariffCatalogueRead> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<CapacityTariffCatalogueRead>((resolve) => {
      timer = setTimeout(() => resolve(unavailable(companyOrgNo ? 'company' : 'directory')), OPTIONS_READ_TIMEOUT_MS);
      timer.unref();
    });
    try {
      return await Promise.race([this.discoverOptions(companyOrgNo), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async discoverOptions(companyOrgNo?: string): Promise<CapacityTariffCatalogueRead> {
    const generation = this.generation;
    if (await this.refreshMarket() !== 'sweden') return unavailable('market');
    const directory = await this.readDirectory();
    if (this.market !== 'sweden') return unavailable('market');
    if (!directory) return unavailable('directory');
    if (companyOrgNo) return this.readCompanyOptions(companyOrgNo, directory, generation);
    return {
      kind: 'directory', companies: [...directory.companies.values()].map(({ companyOrgNo: id, companyName }) => (
        { companyOrgNo: id, companyName }
      )).sort((a, b) => a.companyName.localeCompare(b.companyName)),
    };
  }

  private selectedCompanyReadIsCurrent(companyOrgNo: string, generation: number): boolean {
    return generation === this.generation && this.selection?.companyOrgNo === companyOrgNo
      && this.timers !== undefined && this.market === 'sweden';
  }

  private async readCompanyOptions(
    companyOrgNo: string, directory: Directory, generation: number,
  ): Promise<CapacityTariffCatalogueRead> {
    const company = directory.companies.get(companyOrgNo);
    if (!company) {
      if (this.selectedCompanyReadIsCurrent(companyOrgNo, generation)
        && this.directoryConfirmsRemoval(directory, companyOrgNo)) {
        this.revokeSelected(companyOrgNo);
        this.scheduleRefresh(RETRY_MS);
      }
      return unavailable('company');
    }
    const calendar = await this.readCompany(company);
    if (this.market !== 'sweden') return unavailable('market');
    if (!calendar) return unavailable('company');
    if (this.selectedCompanyReadIsCurrent(companyOrgNo, generation)) this.acceptSelected(calendar);
    return {
      kind: 'company', companyOrgNo,
      tariffs: selectablePeakHoursTariffNames(calendar.versions, Date.now()).map((tariffName) => ({ tariffName })),
    };
  }

  private restore(): void {
    if (this.restored || !this.selection || !this.selectionIdentity) return;
    this.restoreAttempted = true;
    try {
      const keys = readSettingsKeyList(this.settings);
      if (keys.status === 'unavailable') throw new Error('Tariff cache key list unavailable');
      if (keys.keys.includes(CAPACITY_TARIFF_CATALOGUE_CACHE)) {
        this.restoreCache(this.selection, this.selectionIdentity);
      }
      this.restored = true;
    } catch (error) {
      logger.warn({ event: 'peak_hours_tariff_restore_failed', err: normalizeError(error) });
    }
  }

  private restoreCache(selection: Selection, identity: string): void {
    const raw = this.settings.get(CAPACITY_TARIFF_CATALOGUE_CACHE);
    if (!isUnknownRecord(raw)) throw new Error('Malformed selected tariff cache');
    if (!matchesIdentity(raw, selection)) return;
    if (raw.kind === 'directory_removed') {
      this.selectedCache = { identity, value: this.removedCompany(selection.companyOrgNo) };
      this.persistedMark = 'directory_removed';
      return;
    }
    const projected = isProjectedPeakHoursTariffCache(raw.catalogue);
    const fetchedAtMs = projected ? readFetchedAtMs(raw.fetchedAtMs) : undefined;
    const calendar = calendarForSelection(
      { ...parseCompanyCalendar(raw.catalogue, selection.companyOrgNo, 'restore'), fetchedAtMs }, selection,
    );
    this.selectedCache = { identity, value: calendar, restoredFromSettings: true };
    if (!Object.hasOwn(raw, 'clock') && projected) {
      this.persistedMark = calendar.mark;
      this.persistedFetchedAtMs = fetchedAtMs;
    }
    this.scheduleCache = undefined;
  }

  private calendarFor(selection: Selection): SelectedCalendar | undefined {
    const identity = identityOf(selection);
    if (identity === this.selectionIdentity) {
      if (!this.restoreAttempted) this.restore();
      const cache = this.selectedCache;
      return cache && cache.identity === identity ? cache.value : undefined;
    }
    return undefined;
  }

  schedule(scalars: CapacityScalarSettings): PeakHoursTariffSchedule | undefined {
    const selection = scalars.capacityTariff;
    if (!selection || !this.appliesToMarket()) return undefined;
    const calendar = this.calendarFor(selection);
    const key = JSON.stringify([selection, scalars.limitKw, calendar?.mark]);
    if (this.scheduleCache?.key === key) return this.scheduleCache.schedule;
    const schedule = new PeakHoursTariffSchedule(calendar?.versions ?? [], selection, scalars.limitKw);
    this.scheduleCache = { key, schedule };
    return schedule;
  }

  status(scalars: CapacityScalarSettings, atMs: number): CapacityTariffStatus {
    const selection = scalars.capacityTariff;
    const schedule = this.schedule(scalars);
    if (!selection || !schedule) return { kind: 'none' };
    const calendar = this.calendarFor(selection);
    const listed = calendar
      ? selectablePeakHoursTariffNames(calendar.versions, atMs).includes(selection.tariffName)
      : null;
    const hour = Math.floor(atMs / 3_600_000);
    const cached = this.statusCache;
    if (cached?.schedule === schedule && cached.hour === hour && cached.listed === listed) return cached.status;
    const status: CapacityTariffStatus = {
      kind: 'peakHours', selection,
      currentLimitKw: schedule.at(atMs), nextTransition: schedule.nextTransition(atMs),
      coverage: schedule.coverage(atMs),
      peakHoursDescription: schedule.peakHoursDescription(atMs), tariffNameListed: listed,
    };
    this.statusCache = { schedule, hour, listed, status };
    return status;
  }

  private persistSelected(calendar: SelectedCalendar, selection: Selection): boolean {
    const fetchedAtMs = calendar.kind === 'catalogue' ? calendar.fetchedAtMs : undefined;
    if (this.persistedMark === calendar.mark && this.persistedFetchedAtMs === fetchedAtMs) return true;
    try {
      this.settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, {
        companyOrgNo: selection.companyOrgNo, tariffName: selection.tariffName,
        ...(calendar.kind === 'directory_removed' ? { kind: 'directory_removed' }
          : { catalogue: calendar.catalogue, fetchedAtMs }),
      });
      this.persistedMark = calendar.mark;
      this.persistedFetchedAtMs = fetchedAtMs;
      return true;
    } catch (error) {
      logger.warn({ event: 'peak_hours_tariff_persist_failed', err: normalizeError(error) });
      return false;
    }
  }

  private selectedFingerprint(): string | undefined {
    const scalars = this.readScalars?.();
    return scalars ? this.schedule(scalars)?.fingerprint : undefined;
  }

  private acceptSelected(calendar: SelectedCalendar): boolean {
    const selection = this.selection;
    const identity = this.selectionIdentity;
    if (!selection || !identity || calendar.companyOrgNo !== selection.companyOrgNo) return false;
    const before = this.selectedFingerprint();
    const selected = calendarForSelection(calendar, selection);
    this.selectedCache = { identity, value: selected };
    this.restored = true;
    const persisted = this.persistSelected(selected, selection);
    if (before !== this.selectedFingerprint()) this.onChanged?.('calendar');
    return persisted;
  }

  private removedCompany(companyOrgNo: string): RemovedCompany {
    return { kind: 'directory_removed', companyOrgNo, versions: [], mark: 'directory_removed' };
  }

  private revokeSelected(companyOrgNo: string): void {
    // A successfully read directory removed the company. Unlike a failed read,
    // this revokes its future calendar and cannot leave it in the setup cache.
    this.companies.delete(companyOrgNo);
    this.acceptSelected(this.removedCompany(companyOrgNo));
  }

  private scheduleRefresh(delayMs: number): void {
    if (!this.timers || !this.selection) return;
    const generation = this.generation;
    const timer = setTimeout(() => { void this.refresh(generation); }, delayMs);
    timer.unref();
    this.timers.registerTimeout(TIMER_KEY, timer);
  }

  private async refresh(generation: number): Promise<void> {
    const selection = this.selection;
    if (generation !== this.generation || !selection) return;
    let delay = RETRY_MS;
    try {
      const beforeRestore = this.selectedFingerprint();
      this.restore();
      if (beforeRestore !== this.selectedFingerprint()) this.onChanged?.('calendar');
      delay = await this.refreshSelected(selection, generation);
    } catch (error) {
      logger.warn({ event: 'peak_hours_tariff_refresh_failed', err: normalizeError(error) });
    } finally {
      if (generation === this.generation) this.scheduleRefresh(delay);
    }
  }

  private restoredRefreshDelay(): number {
    // A selected projection can postpone boot refresh without pretending to
    // contain the full company's options for an interactive discovery read.
    const restored = this.selectedCache;
    return restored?.restoredFromSettings && restored.value.kind === 'catalogue'
      ? refreshDelay(restored.value.fetchedAtMs) : 0;
  }

  private directoryConfirmsRemoval(directory: Directory | undefined, companyOrgNo: string): boolean {
    // An ambiguous mapping or a failed directory read cannot revoke a usable
    // calendar. An existing removal marker may be retried if its write failed.
    return directory !== undefined && !directory.unavailableCompanyOrgNos.has(companyOrgNo)
      && (this.directoryFresh() || this.selectedCache?.value.kind === 'directory_removed');
  }

  private async refreshSelected(selection: Selection, generation: number): Promise<number> {
    const companyOrgNo = selection.companyOrgNo;
    if (await this.refreshMarket() !== 'sweden' || !this.selectedCompanyReadIsCurrent(companyOrgNo, generation)) {
      return RETRY_MS;
    }
    const bootDelay = this.restoredRefreshDelay();
    if (bootDelay > 0) return bootDelay;
    const directory = await this.readDirectory();
    if (!this.selectedCompanyReadIsCurrent(companyOrgNo, generation)) return RETRY_MS;
    const company = directory?.companies.get(companyOrgNo);
    if (!company) {
      if (this.directoryConfirmsRemoval(directory, companyOrgNo)) {
        this.revokeSelected(companyOrgNo);
      }
      return RETRY_MS;
    }
    const calendar = await this.readCompany(company);
    if (!calendar || !this.selectedCompanyReadIsCurrent(companyOrgNo, generation)) {
      return RETRY_MS;
    }
    const persisted = this.acceptSelected(calendar);
    const delay = Math.min(refreshDelay(calendar.fetchedAtMs), this.directoryRefreshDelay());
    return persisted && delay > 0 ? delay : RETRY_MS;
  }
}
