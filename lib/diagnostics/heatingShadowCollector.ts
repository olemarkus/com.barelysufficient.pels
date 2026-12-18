/**
 * Main's passive heating observations: recorded at each accepted Main meter
 * sample, checkpointed to their own store (`heatingShadowStore.ts`) once a
 * minute, and read by the daily report. No fitting, planning or control reads
 * them.
 *
 * Only the daily report carries them, so they are recorded only while the
 * owner has it on (`isDailyReportOn`, read at each sample). While it is off a
 * sample reads no device and writes nothing, and nothing is held in memory:
 * the first sample after it goes off drops what was not yet checkpointed, as
 * a stop does. Turning it on again starts like a restart.
 *
 * The stored observations are read before the first sample is recorded, so a
 * restart continues the stored chronology. A store that cannot be read then
 * is read again at each checkpoint while collection carries on in memory, and
 * nothing is written until it answers: the stored history is then merged under
 * what this run collected (`mergeHeatingShadowHistory`). Homey often stops the
 * app without `onUninit`, so a stop loses at most the minute since the last
 * checkpoint; nothing is flushed at shutdown.
 */
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { SupportReportSection } from '../../packages/contracts/src/supportReport';
import type { ThermalDirection } from '../../packages/contracts/src/types';
import { getLogger } from '../logging/logger';
import { normalizeError } from '../utils/errorUtils';
import { incPerfCounter } from '../utils/perfCounters';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { UserdataDatabase } from '../store/userdataDatabase';
import { isDailyReportOn } from './dailyReportSchedule';
import { recordHeatingShadow } from './heatingShadow';
import { observeHeatingShadowDevices } from './heatingShadowIngest';
import { mergeHeatingShadowHistory } from './heatingShadowMerge';
import { readHeatingShadowDaily } from './heatingShadowReport';
import { createDeferredHeatingShadowStore, type HeatingShadowStore } from './heatingShadowStore';
import type { HeatingShadowState } from './heatingShadowTypes';

const HEATING_SHADOW_CHECKPOINT_MS = 60_000;

const logger = getLogger('diagnostics/heating-shadow');

export class HeatingShadowCollector {
  private state: HeatingShadowState | undefined;
  /** Whether the stored observations were read; nothing is written before they are. */
  private hydrated = false;
  private checkpointAttemptAtMs = -Infinity;
  /** Repeated store failures are said once, until a read or write succeeds again. */
  private storeFailing = false;

  constructor(
    private readonly store: HeatingShadowStore,
    /** Where the daily report switch is read. */
    private readonly settings: Pick<SettingsPort, 'get'>,
    private readonly getThermalDirection: (deviceId: string) => ThermalDirection,
    private readonly getTimeZone: () => string,
    /** The held outdoor temperature; `undefined` when unavailable or stale. */
    private readonly getOutdoorTemperatureC: () => number | undefined,
  ) {}

  /**
   * One accepted Main meter sample; `readDevices` gives Main's devices joined
   * with their accepted observations as the sample pipeline resolves them, and
   * is called only while the daily report is on. Never throws: collection
   * cannot interrupt ingest.
   */
  record(readDevices: () => readonly DeviceSurfaces[], nowMs: number): void {
    if (!isDailyReportOn(this.settings)) {
      this.release();
      return;
    }
    // A clock set back is due at once, so it cannot hold checkpoints off until it catches up.
    const due = nowMs - this.checkpointAttemptAtMs >= HEATING_SHADOW_CHECKPOINT_MS
      || nowMs < this.checkpointAttemptAtMs;
    if (due) {
      this.checkpointAttemptAtMs = nowMs;
      if (!this.hydrated) this.tryStore('heating_shadow_read_failed', () => this.hydrate());
    }
    this.collect(readDevices, nowMs);
    const { state } = this;
    if (due && this.hydrated && state) this.tryStore('heating_shadow_persist_failed', () => this.store.save(state));
  }

  /**
   * The latest retained completed day as a report section; `undefined` when
   * none was observed. Throws while the stored observations cannot be read.
   */
  readDaily(capturedAtMs: number): SupportReportSection | undefined {
    if (!this.hydrated) this.hydrate();
    return this.state ? readHeatingShadowDaily(this.state, capturedAtMs, this.getTimeZone()) : undefined;
  }

  /** Holds nothing while the daily report is off; the next sample after it goes on reads the store again. */
  private release(): void {
    this.state = undefined;
    this.hydrated = false;
    this.checkpointAttemptAtMs = -Infinity;
  }

  private hydrate(): void {
    const stored = this.store.load();
    this.hydrated = true;
    if (stored === null) return;
    this.state = this.state === undefined ? stored : mergeHeatingShadowHistory(this.state, stored);
  }

  private collect(readDevices: () => readonly DeviceSurfaces[], nowMs: number): void {
    try {
      const observed = observeHeatingShadowDevices(readDevices(), nowMs, this.getThermalDirection);
      if (observed.length === 0 && this.state === undefined) return;
      this.state = recordHeatingShadow(this.state, observed, nowMs, this.getOutdoorTemperatureC(), this.getTimeZone());
    } catch {
      incPerfCounter('heating_shadow_collection_failed_total');
    }
  }

  private tryStore(event: string, work: () => void): void {
    try {
      work();
      this.storeFailing = false;
    } catch (error) {
      if (!this.storeFailing) logger.error({ event, err: normalizeError(error) });
      this.storeFailing = true;
    }
  }
}

/** Main's collector, on the userdata database once it is open; built before it opens. */
export const createMainHeatingShadowCollector = (
  getDatabase: () => UserdataDatabase,
  settings: Pick<SettingsPort, 'get'>,
  getThermalDirection: (deviceId: string) => ThermalDirection,
  getTimeZone: () => string,
  getOutdoorTemperatureC: () => number | undefined,
): HeatingShadowCollector => new HeatingShadowCollector(
  createDeferredHeatingShadowStore(getDatabase), settings, getThermalDirection, getTimeZone, getOutdoorTemperatureC,
);
