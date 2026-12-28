import type { CapacityTariffCatalogueRead } from '../../packages/contracts/src/capacityTariff';
import { readSwedenTariffSetting, SWEDEN_TARIFF_NONE } from '../../packages/shared-domain/src/settings/swedenPrice';
import { isPriceSchemeSetting } from '../../packages/shared-domain/src/settings/priceScheme';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { TimerRegistry } from '../utils/timerRegistry';
import { getLogger } from '../logging/logger';
import { CAPACITY_TARIFF_CATALOGUE_CACHE, PRICE_SCHEME, SWEDEN_TARIFF } from '../utils/settingsKeys';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import { normalizeError } from '../utils/errorUtils';
import {
  isProjectedGridTariffCache, parseGridTariffCatalogue,
  gridTariffMarks, projectGridTariffCache, selectableGridTariffs,
  type GridTariffMarks, type GridTariffVersion,
} from './gridTariffCalendar';
import {
  fetchGridCompanyTariffs, parseGridTariffDirectory, GRID_TARIFF_DIRECTORY_URL,
  type GridCompany, type GridTariffDirectory, type GridTariffFetchJson,
} from './gridTariffDirectory';
import { delayUntilSuccessor, resolveSelectedTariff, type TariffSuccessor } from './gridTariffSuccession';
import { readEnergyRate, type GridTariffEnergyRate } from './gridTariffEnergyRates';
import { compareTextForDisplay } from '../../packages/shared-domain/src/textOrder';

const TIMER_KEY = 'peakHoursTariffRefresh';
const SELECTION_RETRY_KEY = 'gridTariffSelectionRetry';
const SETTINGS_RETRY_MS = 5_000;
const REFRESH_MS = 6 * 3_600_000;
const RETRY_MS = 15 * 60_000;
// The Homey app-API request must settle before its own transport timeout.
// Only the caller's wait expires; shared catalogue fetches continue.
const OPTIONS_READ_TIMEOUT_MS = 9_000;
const MAX_CACHED_COMPANIES = 2;
const logger = getLogger('tariff/sweden');

export type GridTariffIdentity = { companyOrgNo: string; tariffName: string };
type Selection = GridTariffIdentity;
type Directory = GridTariffDirectory;
type CompanyCalendar = {
  kind: 'catalogue';
  companyOrgNo: string;
  versions: GridTariffVersion[];
  marks: GridTariffMarks;
  catalogue: unknown;
  fetchedAtMs?: number;
  successor?: TariffSuccessor;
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
export type GridTariffChange = { power?: true; energy?: true };
export type SelectedGridTariffRead =
  | { kind: 'not_selected' }
  | { kind: 'loading' | 'removed'; identity: GridTariffIdentity }
  | { kind: 'calendar'; identity: GridTariffIdentity; versions: readonly GridTariffVersion[]; marks: GridTariffMarks };

export type GridTariffEnergyRead =
  | { kind: 'unavailable'; reason: 'not_selected' }
  | { kind: 'unavailable'; reason: 'loading' | 'removed'; identity: string }
  | { kind: 'calendar'; identity: string; fingerprint: string;
      rateAt(startMs: number, endMs: number): GridTariffEnergyRate | undefined };

export type GridTariffPorts = { fetchJson: GridTariffFetchJson };

const identityOf = (selection: Selection): string => JSON.stringify([selection.companyOrgNo, selection.tariffName]);

const unavailable = (reason: 'market' | 'directory' | 'company'): CapacityTariffCatalogueRead => (
  { kind: 'unavailable', reason }
);

function parseCompanyCalendar(
  raw: unknown, companyOrgNo: string, source: 'fetch' | 'restore',
): CompanyCalendar {
  const versions = parseGridTariffCatalogue(raw, companyOrgNo, source);
  return {
    kind: 'catalogue', companyOrgNo, versions,
    marks: gridTariffMarks(versions),
    catalogue: projectGridTariffCache(raw, companyOrgNo),
  };
}

function calendarForSelection(calendar: SelectedCalendar, selection: Selection): SelectedCalendar {
  if (calendar.kind === 'directory_removed') return calendar;
  const { versions, publishedNames, successor } = resolveSelectedTariff(calendar.versions, selection.tariffName);
  return {
    ...calendar, versions, successor, marks: gridTariffMarks(versions),
    catalogue: projectGridTariffCache(calendar.catalogue, selection.companyOrgNo, publishedNames),
  };
}

const selectedMark = (calendar: SelectedCalendar): string => (
  calendar.kind === 'directory_removed' ? calendar.mark : JSON.stringify(calendar.marks)
);

function companyMatches(value: CompanyRead | undefined, company: GridCompany): value is CompanyRead {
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
export class GridTariffOwner {
  private directory?: { value: Directory; fetchedAtMs: number };
  private directoryRead?: Promise<Directory | undefined>;
  private readonly companies = new Map<string, CompanyRead>();
  private readonly companyReads = new Map<string, Promise<CompanyRead | undefined>>();
  private selectionReadAttempted = false;
  private selection?: Selection;
  private selectionIdentity?: string;
  private selectedCache?: SelectedCache;
  private persistedMark?: string;
  private persistedFetchedAtMs?: number;
  private restored = false;
  private restoreAttempted = false;
  private generation = 0;
  private timers?: TimerRegistry;
  private onChanged?: (change: GridTariffChange) => void;

  constructor(private readonly settings: SettingsPort, private readonly ports: GridTariffPorts) {}

  /** The saved tariff selects this catalogue, on a saved Swedish source or on
   * one never saved: only the Swedish source's form writes the tariff, and an
   * owner whose home already priced on that source has no source to save. Only
   * a saved switch to another source removes the tariff. Missing keys are real
   * absence; listed malformed reads retain the accepted choice. */
  syncSelection(): void {
    this.selectionReadAttempted = true;
    try {
      const keys = readSettingsKeyList(this.settings);
      if (keys.status !== 'resolved') {
        this.retrySelection();
        return;
      }
      const scheme = this.settings.get(PRICE_SCHEME);
      if (keys.keys.includes(PRICE_SCHEME) && !isPriceSchemeSetting(scheme)) {
        this.retrySelection();
        return;
      }
      if (keys.keys.includes(PRICE_SCHEME) && scheme !== 'sweden') {
        this.timers?.clear(SELECTION_RETRY_KEY);
        this.clearSelection(keys.keys);
        if (keys.keys.includes(SWEDEN_TARIFF)) this.settings.unset(SWEDEN_TARIFF);
        return;
      }
      const setting = readSwedenTariffSetting(keys.keys.includes(SWEDEN_TARIFF)
        ? this.settings.get(SWEDEN_TARIFF) : SWEDEN_TARIFF_NONE);
      if (setting.kind === 'malformed') {
        this.retrySelection();
        return;
      }
      this.timers?.clear(SELECTION_RETRY_KEY);
      const selected = setting.kind === 'selected' ? setting.selection : null;
      if (!selected?.tariffName) {
        this.clearSelection(keys.keys);
        return;
      }
      const identity = { companyOrgNo: selected.companyOrgNo, tariffName: selected.tariffName };
      this.updateSelection(identity);
    } catch (error) {
      logger.warn({ event: 'grid_tariff_selection_read_failed', err: normalizeError(error) });
      this.retrySelection();
    }
  }

  private syncAndNotifySelectionChange(): void {
    const before = this.selectionIdentity;
    this.syncSelection();
    if (before !== this.selectionIdentity) this.onChanged?.({ power: true, energy: true });
  }

  private retrySelection(): void {
    if (!this.timers) return;
    const timer = setTimeout(() => this.syncAndNotifySelectionChange(), SETTINGS_RETRY_MS);
    timer.unref();
    this.timers.registerTimeout(SELECTION_RETRY_KEY, timer);
  }

  private updateSelection(selection: Selection | undefined): void {
    const identity = selection && identityOf(selection);
    this.selection = selection;
    if (identity === this.selectionIdentity) return;
    this.selectionIdentity = identity;
    this.generation += 1;
    this.timers?.clear(TIMER_KEY);
    this.selectedCache = undefined;
    this.persistedMark = undefined;
    this.persistedFetchedAtMs = undefined;
    this.restored = false;
    this.restoreAttempted = false;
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
  private clearSelection(keys: readonly string[]): void {
    this.updateSelection(undefined);
    if (keys.includes(CAPACITY_TARIFF_CATALOGUE_CACHE)) this.settings.unset(CAPACITY_TARIFF_CATALOGUE_CACHE);
  }

  start(timers: TimerRegistry, onChanged: (change: GridTariffChange) => void): void {
    this.timers = timers;
    this.onChanged = onChanged;
    this.syncAndNotifySelectionChange();
    this.scheduleRefresh(0);
  }

  stop(): void {
    this.generation += 1;
    this.timers?.clear(TIMER_KEY);
    this.timers?.clear(SELECTION_RETRY_KEY);
    this.timers = undefined;
    this.onChanged = undefined;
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
      const value = parseGridTariffDirectory(await this.ports.fetchJson(GRID_TARIFF_DIRECTORY_URL));
      this.directory = { value, fetchedAtMs: Date.now() };
      return value;
    } catch (error) {
      logger.warn({ event: 'peak_hours_directory_read_failed', err: normalizeError(error) });
      return this.directory?.value;
    }
  }

  private async readCompany(company: GridCompany): Promise<CompanyRead | undefined> {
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

  private async fetchCompany(company: GridCompany): Promise<CompanyRead | undefined> {
    try {
      const raw = await fetchGridCompanyTariffs(company, this.ports.fetchJson);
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
    const directory = await this.readDirectory();
    if (!directory) return unavailable('directory');
    if (companyOrgNo) return this.readCompanyOptions(companyOrgNo, directory, generation);
    return {
      kind: 'directory', companies: [...directory.companies.values()].map(({ companyOrgNo: id, companyName }) => (
        { companyOrgNo: id, companyName }
      )).sort((a, b) => compareTextForDisplay(a.companyName, b.companyName)),
    };
  }

  private selectedCompanyReadIsCurrent(companyOrgNo: string, generation: number): boolean {
    return generation === this.generation && this.selection?.companyOrgNo === companyOrgNo
      && this.timers !== undefined;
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
    if (!calendar) return unavailable('company');
    if (this.selectedCompanyReadIsCurrent(companyOrgNo, generation)) this.acceptSelected(calendar);
    return {
      kind: 'company', companyOrgNo,
      tariffs: selectableGridTariffs(calendar.versions, Date.now()),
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
    const projected = isProjectedGridTariffCache(raw.catalogue);
    const fetchedAtMs = projected ? readFetchedAtMs(raw.fetchedAtMs) : undefined;
    const calendar = calendarForSelection(
      { ...parseCompanyCalendar(raw.catalogue, selection.companyOrgNo, 'restore'), fetchedAtMs }, selection,
    );
    this.selectedCache = { identity, value: calendar, restoredFromSettings: true };
    if (!Object.hasOwn(raw, 'clock') && projected) {
      this.persistedMark = selectedMark(calendar);
      this.persistedFetchedAtMs = fetchedAtMs;
    }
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

  readSelected(): SelectedGridTariffRead {
    if (!this.selectionReadAttempted) this.syncSelection();
    const identity = this.selection;
    if (!identity) return { kind: 'not_selected' };
    const calendar = this.calendarFor(identity);
    if (!calendar) return { kind: 'loading', identity };
    if (calendar.kind === 'directory_removed') return { kind: 'removed', identity };
    return { kind: 'calendar', identity, versions: calendar.versions, marks: calendar.marks };
  }

  readEnergyRates(): GridTariffEnergyRead {
    const read = this.readSelected();
    if (read.kind === 'not_selected') return { kind: 'unavailable', reason: 'not_selected' };
    const identity = identityOf(read.identity);
    if (read.kind !== 'calendar') return { kind: 'unavailable', reason: read.kind, identity };
    return {
      kind: 'calendar', identity, fingerprint: read.marks.energy,
      rateAt: (startMs, endMs) => readEnergyRate(read.versions, startMs, endMs),
    };
  }

  private persistSelected(calendar: SelectedCalendar, selection: Selection): boolean {
    const fetchedAtMs = calendar.kind === 'catalogue' ? calendar.fetchedAtMs : undefined;
    if (this.persistedMark === selectedMark(calendar) && this.persistedFetchedAtMs === fetchedAtMs) return true;
    try {
      this.settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, {
        companyOrgNo: selection.companyOrgNo, tariffName: selection.tariffName,
        ...(calendar.kind === 'directory_removed' ? { kind: 'directory_removed' }
          : { catalogue: calendar.catalogue, fetchedAtMs }),
      });
      this.persistedMark = selectedMark(calendar);
      this.persistedFetchedAtMs = fetchedAtMs;
      return true;
    } catch (error) {
      logger.warn({ event: 'peak_hours_tariff_persist_failed', err: normalizeError(error) });
      return false;
    }
  }

  private selectedMarks(): GridTariffMarks {
    const current = this.selectedCache?.value;
    if (current?.kind === 'catalogue') return current.marks;
    const state = current?.kind ?? 'loading';
    return { power: state, energy: state };
  }

  private notifyChanged(before: GridTariffMarks): void {
    const after = this.selectedMarks();
    const power = before.power !== after.power;
    const energy = before.energy !== after.energy;
    if (power || energy) this.onChanged?.({ ...(power ? { power: true } : {}), ...(energy ? { energy: true } : {}) });
  }

  private acceptSelected(calendar: SelectedCalendar): boolean {
    const selection = this.selection;
    const identity = this.selectionIdentity;
    if (!selection || !identity || calendar.companyOrgNo !== selection.companyOrgNo) return false;
    const before = this.selectedMarks();
    const selected = calendarForSelection(calendar, selection);
    this.selectedCache = { identity, value: selected };
    this.restored = true;
    const persisted = this.persistSelected(selected, selection);
    this.notifyChanged(before);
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

  /** Once the saved tariff has ended, save the one that replaced it: the choice
   * shown is then the tariff in force, and no longer depends on the company still
   * publishing the ended one. The cache goes first, so the move needs no network. */
  private followSuccessor(selection: Selection): boolean {
    const current = this.selectedCache?.value;
    if (current?.kind !== 'catalogue' || !current.successor || current.successor.fromMs > Date.now()) return false;
    // A choice the owner has just made, not yet read here, wins.
    if (!matchesIdentity(this.settings.get(SWEDEN_TARIFF), selection)) return false;
    const next = { companyOrgNo: selection.companyOrgNo, tariffName: current.successor.tariffName };
    const published = parseCompanyCalendar(current.catalogue, next.companyOrgNo, 'restore');
    if (!this.persistSelected(calendarForSelection({ ...published, fetchedAtMs: current.fetchedAtMs }, next), next)) {
      return false;
    }
    this.settings.set(SWEDEN_TARIFF, next);
    logger.info({ event: 'grid_tariff_successor_followed', from: selection, to: next });
    this.syncAndNotifySelectionChange();
    return true;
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
      const beforeRestore = this.selectedMarks();
      this.restore();
      this.notifyChanged(beforeRestore);
      if (this.followSuccessor(selection)) return;
      const refreshMs = await this.refreshSelected(selection, generation);
      const current = this.selectedCache?.value;
      delay = delayUntilSuccessor(current?.kind === 'catalogue' ? current.successor : undefined, refreshMs, RETRY_MS);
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
    if (!this.selectedCompanyReadIsCurrent(companyOrgNo, generation)) {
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
