import type { AlertsTimelineEntry } from '../../packages/contracts/src/alertsTimeline';
import {
  ALERTS_MAX_ENTRIES, parseAlertsTimeline, retainAlerts,
} from '../../packages/shared-domain/src/alertsTimeline';
import { alertNamesHome } from '../home/homeRegistryStore';
import { runWithoutContext } from '../logging/alsContext';
import { getLogger } from '../logging/logger';
import type {
  DeferredObjectiveEndedBus,
  DeferredObjectiveEndedEvent,
} from '../objectives/deferredObjectives/endedEventBus';
import type { ControlContestListener, ControlContestUpdate } from '../ports/controlContest';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { CapacityShortfallAlert, CapacityShortfallAlertListener } from '../power/capacityShortfallAlertDispatch';
import type { MeterSilenceAnnouncement, MeterSilenceAnnouncementListener } from '../power/meterSilenceNotice';
import { normalizeError } from '../utils/errorUtils';
import { isAbsentSetting } from '../utils/settingsKeyList';
import { ALERTS_TIMELINE } from '../utils/settingsKeys';
import type { TimerRegistry } from '../utils/timerRegistry';

const logger = getLogger('alerts/timeline');

/**
 * Writes are at least this far apart: the first change after a quiet spell is
 * written at once, and a burst after it (a contest counting rounds on several
 * devices) rides one later write.
 */
export const ALERTS_TIMELINE_WRITE_SPACING_MS = 10_000;
const RETRY_MS = 30_000;
const TIMER_KEY = 'alertsTimelineWrite';

/**
 * The Alerts page's list: what PELS alerted the owner about in the last week,
 * newest first, across the whole home, kept in the `alerts_timeline` setting
 * (`notes/web-app.md` § "Alerts"). Each row is written by listening to a
 * decision another owner already makes once per incident, whether or not a
 * push went out:
 * - the immediate peak demand alert lane (`CapacityShortfallAlertListener`);
 * - the meter-silence notice's two announcements (`MeterSilenceAnnouncementListener`);
 * - the contest record starting or extending a contest (`ControlContestListener`),
 *   which updates that contest's row in place;
 * - a user smart task ending missed (`DeferredObjectiveEndedBus`).
 *
 * It stores facts, never sentences, and detects nothing itself. Every listener
 * returns at once and never throws: the write happens on a timer, merged with
 * what the setting holds. A setting that cannot be read is never replaced;
 * the rows wait in memory, no more of them than the list keeps, until it reads
 * again. No row is written with a time later than the write.
 */
export class AlertsTimeline implements
  CapacityShortfallAlertListener, MeterSilenceAnnouncementListener, ControlContestListener {
  /** What the setting holds, once read; `null` until a read succeeds. */
  private stored: AlertsTimelineEntry[] | null = null;

  /** Rows written or updated since the last successful write, by id. */
  private readonly unsaved = new Map<string, AlertsTimelineEntry>();

  private lastWriteAtMs = Number.NEGATIVE_INFINITY;

  /** Set while the setting cannot be read, so a spell of retries logs it once. */
  private readUnavailable = false;

  constructor(
    private readonly settings: SettingsPort,
    private readonly timers: TimerRegistry,
    private readonly nowMs: () => number = Date.now,
  ) {}

  /** Hears every smart task ending; a missed one gets a row. */
  followSmartTaskEndings(bus: Pick<DeferredObjectiveEndedBus, 'onEnded'>): void {
    bus.onEnded((event) => this.onSmartTaskEnded(event));
  }

  onShortfallAlert(alert: CapacityShortfallAlert): void {
    this.put('peak_demand_breach', () => ({
      id: `peak:${alert.homeId}:${alert.incidentId}`,
      kind: 'peak_demand_breach',
      atMs: this.nowMs(),
      homeId: alert.homeId,
      homeName: alert.home,
      namesHome: alertNamesHome(this.settings, alert.homeId),
    }));
  }

  onMeterSilenceAnnouncement(announcement: MeterSilenceAnnouncement): void {
    const { pass } = announcement;
    const silence = `${pass.cause}:${pass.silentSinceMs}:${pass.directive}`;
    this.put(announcement.state === 'stopped' ? 'readings_stopped' : 'readings_back', () => (
      announcement.state === 'stopped'
        ? {
          id: `readings-stopped:${silence}`,
          kind: 'readings_stopped',
          atMs: this.nowMs(),
          cause: pass.cause,
          directive: pass.directive,
          silentForMs: Math.max(0, Math.round(announcement.silentForMs)),
        }
        : {
          id: `readings-back:${silence}`, kind: 'readings_back', atMs: this.nowMs(), cause: pass.cause,
          directive: pass.directive,
        }
    ));
  }

  /** One row per contest (device, setting and start), carrying its latest round. */
  onContestUpdated(update: ControlContestUpdate): void {
    this.put('control_contest', () => ({
      id: `contest:${update.deviceId}:${update.setting}:${update.sinceMs}`,
      kind: 'control_contest',
      atMs: update.lastAtMs,
      deviceId: update.deviceId,
      deviceName: update.deviceName,
      setting: update.setting,
      sinceMs: update.sinceMs,
      count: update.count,
      commanded: update.commanded,
      observed: update.observed,
    }));
  }

  onSmartTaskEnded(event: DeferredObjectiveEndedEvent): void {
    if (event.outcome !== 'missed') return;
    this.put('smart_task_missed', () => ({
      id: `task-missed:${event.historyId}`,
      kind: 'smart_task_missed',
      atMs: event.endedAtMs,
      deviceId: event.deviceId,
      deviceName: event.deviceName,
      historyId: event.historyId,
    }));
  }

  /** Writes what is waiting now, without a retry: the app's shutdown. */
  flush(): void {
    this.timers.clear(TIMER_KEY);
    this.write();
  }

  private put(kind: AlertsTimelineEntry['kind'], build: () => AlertsTimelineEntry): void {
    try {
      const entry = build();
      const nowMs = this.nowMs();
      this.unsaved.set(entry.id, entry);
      // While the setting cannot be read, rows wait here: keep only what the
      // list would keep.
      if (this.unsaved.size > ALERTS_MAX_ENTRIES) {
        const kept = retainAlerts([...this.unsaved.values()], nowMs);
        this.unsaved.clear();
        for (const row of kept) this.unsaved.set(row.id, row);
      }
      // A wall clock set back after the last write must not hold the next one
      // back for longer than the spacing.
      this.schedule(Math.min(ALERTS_TIMELINE_WRITE_SPACING_MS,
        Math.max(0, this.lastWriteAtMs + ALERTS_TIMELINE_WRITE_SPACING_MS - nowMs)));
    } catch (error) {
      logger.error({ event: 'alerts_timeline_record_failed', kind, err: normalizeError(error) });
    }
  }

  private schedule(delayMs: number): void {
    if (this.timers.has(TIMER_KEY)) return;
    this.timers.registerTimeout(TIMER_KEY, runWithoutContext(() => setTimeout(() => {
      this.timers.clear(TIMER_KEY);
      if (!this.write()) this.schedule(RETRY_MS);
    }, delayMs)));
  }

  /** `false` when rows are still waiting: the setting could not be read or written. */
  private write(): boolean {
    if (this.unsaved.size === 0) return true;
    const stored = this.stored ?? this.readStored();
    if (stored === null) return false;
    const nowMs = this.nowMs();
    // No row is later than now: a time ahead of the clock (a device's, or one
    // stamped before the wall clock was set back) would otherwise stay on top.
    const rows = [...this.unsaved.values(), ...stored]
      .map((entry) => (entry.atMs > nowMs ? { ...entry, atMs: nowMs } : entry));
    const next = retainAlerts(rows, nowMs);
    try {
      this.settings.set(ALERTS_TIMELINE, next);
    } catch (error) {
      logger.error({ event: 'alerts_timeline_write_failed', pending: this.unsaved.size, err: normalizeError(error) });
      return false;
    }
    this.stored = next;
    this.unsaved.clear();
    this.lastWriteAtMs = nowMs;
    return true;
  }

  private readStored(): AlertsTimelineEntry[] | null {
    let raw: unknown;
    try {
      raw = this.settings.get(ALERTS_TIMELINE);
    } catch (error) {
      return this.readFailed(error);
    }
    if (raw === null || raw === undefined) {
      if (!isAbsentSetting(this.settings, ALERTS_TIMELINE, raw)) return this.readFailed();
      raw = [];
    }
    if (this.readUnavailable) {
      this.readUnavailable = false;
      logger.info({ event: 'alerts_timeline_read_recovered', pending: this.unsaved.size });
    }
    const parsed = parseAlertsTimeline(raw);
    // Not a list at all: nothing in it can be kept, and only this owner writes
    // the setting, so the next write starts it over.
    if (parsed === null) {
      logger.error({ event: 'alerts_timeline_replaced_unreadable' });
      return [];
    }
    if (parsed.dropped > 0) logger.warn({ event: 'alerts_timeline_entries_dropped', count: parsed.dropped });
    return parsed.entries;
  }

  /** Logged once per spell: the retries that follow find the same. */
  private readFailed(error?: unknown): null {
    if (!this.readUnavailable) {
      this.readUnavailable = true;
      logger.warn({
        event: 'alerts_timeline_read_unavailable', pending: this.unsaved.size,
        ...(error === undefined ? {} : { err: normalizeError(error) }),
      });
    }
    return null;
  }
}
