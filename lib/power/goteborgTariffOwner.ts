import type {
  CapacityTariffSelection, CapacityTariffStatus,
} from '../../packages/contracts/src/capacityTariff';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { TimerRegistry } from '../utils/timerRegistry';
import { getLogger } from '../logging/logger';
import { GOTEBORG_TARIFF_CATALOGUE_CACHE } from '../utils/settingsKeys';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import { normalizeError } from '../utils/errorUtils';
import {
  GoteborgTariffSchedule, goteborgTariffCatalogueMark, isProjectedGoteborgTariffCache,
  parseGoteborgTariffCatalogue, projectGoteborgTariffCache,
} from './goteborgTariffCalendar';

const URL = 'https://api.goteborgenergi.cloud/gridtariff/v0/tariffs/';
const TIMER_KEY = 'goteborgTariffRefresh';
const REFRESH_MS = 6 * 3_600_000;
const RETRY_MS = 15 * 60_000;

type Selection = Extract<CapacityTariffSelection, { kind: 'goteborg' }>;

const logger = getLogger('power/goteborg-tariff');

async function fetchCatalogue(): Promise<unknown> {
  const response = await fetch(URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Tariff catalogue returned HTTP ${response.status}`);
  return response.json();
}

/** Owns the validated provider calendar, including restore and bounded refresh. */
export class GoteborgTariffOwner {
  private versions: ReturnType<typeof parseGoteborgTariffCatalogue> = [];
  private catalogueMark = goteborgTariffCatalogueMark(this.versions);
  private persistedMark?: string;
  private restored = false;
  private restoreAttempted = false;
  private refreshGeneration = 0;
  private active = false;
  private timers?: TimerRegistry;
  private onChanged?: () => void;
  private readScalars?: () => CapacityScalarSettings;
  private scheduleCache?: { configuration: string; schedule: GoteborgTariffSchedule };
  private statusCache?: { schedule: GoteborgTariffSchedule; hour: number; status: CapacityTariffStatus };

  constructor(
    private readonly settings: SettingsPort,
    private readonly fetchRawCatalogue: () => Promise<unknown> = fetchCatalogue,
  ) {}

  private restore(): void {
    if (this.restored) return;
    this.restoreAttempted = true;
    try {
      const keys = readSettingsKeyList(this.settings);
      if (keys.status === 'unavailable') throw new Error('Tariff cache key list unavailable');
      if (keys.keys.includes(GOTEBORG_TARIFF_CATALOGUE_CACHE)) {
        const raw = this.settings.get(GOTEBORG_TARIFF_CATALOGUE_CACHE);
        this.versions = parseGoteborgTariffCatalogue(raw);
        this.catalogueMark = goteborgTariffCatalogueMark(this.versions);
        if (isProjectedGoteborgTariffCache(raw)) this.persistedMark = this.catalogueMark;
      }
      this.restored = true;
      this.scheduleCache = undefined;
    } catch (error) {
      // An unavailable or malformed read grants no extra capacity. A later read or refresh can restore it.
      logger.warn({ event: 'goteborg_tariff_restore_failed', err: normalizeError(error) });
    }
  }

  private selectedSchedule(selection: Selection, limitKw: number): GoteborgTariffSchedule {
    if (!this.restoreAttempted) this.restore();
    const configuration = JSON.stringify([selection, limitKw]);
    if (this.scheduleCache?.configuration === configuration) return this.scheduleCache.schedule;
    const schedule = new GoteborgTariffSchedule(this.versions, selection, limitKw);
    this.scheduleCache = { configuration, schedule };
    return schedule;
  }

  schedule(scalars: CapacityScalarSettings): GoteborgTariffSchedule | undefined {
    return scalars.capacityTariff ? this.selectedSchedule(scalars.capacityTariff, scalars.limitKw) : undefined;
  }

  status(scalars: CapacityScalarSettings, atMs: number): CapacityTariffStatus {
    const selection = scalars.capacityTariff;
    if (!selection) return { kind: 'none' };
    const schedule = this.selectedSchedule(selection, scalars.limitKw);
    // The provider's windows and validity periods are UTC-hour aligned. Polling
    // during the same hour cannot change either the next transition or the coverage.
    const hour = Math.floor(atMs / 3_600_000);
    if (this.statusCache?.schedule === schedule && this.statusCache.hour === hour) return this.statusCache.status;
    const status: CapacityTariffStatus = {
      kind: 'goteborg',
      selection,
      currentLimitKw: schedule.at(atMs),
      nextTransition: schedule.nextTransition(atMs),
      coverage: schedule.coverage(atMs),
    };
    this.statusCache = { schedule, hour, status };
    return status;
  }

  start(timers: TimerRegistry, readScalars: () => CapacityScalarSettings, onChanged: () => void): void {
    this.timers = timers;
    this.readScalars = readScalars;
    this.onChanged = onChanged;
    this.updateSelection(readScalars().capacityTariff !== undefined);
  }

  stop(): void {
    this.updateSelection(false);
    this.timers = undefined;
    this.onChanged = undefined;
    this.readScalars = undefined;
  }

  updateSelection(active: boolean): void {
    if (active === this.active || !this.timers) return;
    this.active = active;
    this.refreshGeneration += 1;
    this.timers.clear(TIMER_KEY);
    if (active) {
      if (!this.restoreAttempted) this.restore();
      this.scheduleRefresh(0);
    }
  }

  private scheduleRefresh(delayMs: number): void {
    const generation = this.refreshGeneration;
    const timer = setTimeout(() => {
      void this.refresh(generation);
    }, delayMs);
    timer.unref();
    this.timers?.registerTimeout(TIMER_KEY, timer);
  }

  private restoreBeforeRefresh(): void {
    const scalars = this.readScalars?.();
    if (!scalars) return;
    const before = this.schedule(scalars)?.fingerprint;
    this.restore();
    if (before !== this.schedule(scalars)?.fingerprint) this.onChanged?.();
  }

  private acceptCatalogue(raw: unknown, versions: ReturnType<typeof parseGoteborgTariffCatalogue>): boolean {
    const scalars = this.readScalars?.();
    if (!scalars) return false;
    const mark = goteborgTariffCatalogueMark(versions);
    const before = this.schedule(scalars)?.fingerprint;
    this.restored = true;
    if (mark !== this.catalogueMark) {
      this.versions = versions;
      this.catalogueMark = mark;
      this.scheduleCache = undefined;
    }
    const after = this.schedule(scalars)?.fingerprint;
    const persisted = this.persistCatalogue(raw, mark);
    if (before !== after) this.onChanged?.();
    return persisted;
  }

  private persistCatalogue(raw: unknown, mark: string): boolean {
    if (this.persistedMark === mark) return true;
    try {
      this.settings.set(GOTEBORG_TARIFF_CATALOGUE_CACHE, projectGoteborgTariffCache(raw));
      this.persistedMark = mark;
      return true;
    } catch (error) {
      logger.warn({ event: 'goteborg_tariff_persist_failed', err: normalizeError(error) });
      return false;
    }
  }

  private async refresh(generation: number): Promise<void> {
    if (generation !== this.refreshGeneration) return;
    let delay = REFRESH_MS;
    try {
      this.restoreBeforeRefresh();
      const raw = await this.fetchRawCatalogue();
      const versions = parseGoteborgTariffCatalogue(raw);
      if (generation !== this.refreshGeneration) return;
      if (!this.acceptCatalogue(raw, versions)) delay = RETRY_MS;
    } catch (error) {
      delay = RETRY_MS;
      logger.warn({ event: 'goteborg_tariff_refresh_failed', err: normalizeError(error) });
    } finally {
      if (generation === this.refreshGeneration) this.scheduleRefresh(delay);
    }
  }
}
