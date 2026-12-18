/**
 * The daily diagnostics report the owner turned on (Settings → Advanced).
 *
 * Checked every hour ({@link DAILY_REPORT_CHECK_INTERVAL_MS}), first a while after
 * start ({@link DAILY_REPORT_FIRST_CHECK_DELAY_MS}) so a report never captures a
 * half-started app. When the switch is on and the next attempt is due, PELS
 * sends a report about the whole app since the last one (`SupportReportService
 * .sendDaily`): every 43 hours ({@link DAILY_REPORT_QUIET_INTERVAL_MS}),
 * covering two days. A home with a home battery, and any home for its first
 * reports after an app update, reports every 19 hours
 * ({@link DAILY_REPORT_INTERVAL_MS}), covering a day. Neither interval divides
 * a day, so the time of day moves around the clock. When the next attempt is
 * due, and what the last report was, live in the userdata database, so a
 * restart or an update neither sends twice nor skips one.
 *
 * A report that went out, or whose delivery is uncertain, waits the full
 * interval: sending again soon could deliver it twice. One that could not go
 * out tries again in a few hours. An install that cannot send at all (anything
 * but an App Store install) waits the full interval too, so it never checks
 * more than about daily.
 */
import type { SupportReportResponse } from '../../packages/contracts/src/supportReport';
import { readDailyDiagnosticsReportEnabled } from '../../packages/shared-domain/src/settings/dailyDiagnosticsReport';
import { getLogger } from '../logging/logger';
import type { HomeBatteryDevicesRead } from '../ports/homeBatteryDevices';
import type { SettingsPort } from '../ports/homeyRuntime';
import type { UserdataDatabase } from '../store/userdataDatabase';
import { DAILY_DIAGNOSTICS_REPORT } from '../utils/settingsKeys';
import type { DailyReportWindow } from './supportReportService';

const HOUR_MS = 60 * 60 * 1000;
export const DAILY_REPORT_CHECK_INTERVAL_MS = HOUR_MS;
export const DAILY_REPORT_FIRST_CHECK_DELAY_MS = 15 * 60 * 1000;
/**
 * 19 hours, less half the hourly check: a report sent on one check is due
 * again on the check 19 hours later, never one either side of it. 19 shares no
 * factor with 24, so each report goes out 5 hours earlier in the day than the
 * one before, and 24 of them cover every hour of the day: a home is seen at
 * night, at the morning and evening peaks, and in between, not always at the
 * hour it happened to start.
 */
export const DAILY_REPORT_INTERVAL_MS = 18.5 * HOUR_MS;
/** 43 hours, less half the hourly check; 43 hours is 19 hours later in the day, so it rotates the same way. */
export const DAILY_REPORT_QUIET_INTERVAL_MS = 42.5 * HOUR_MS;
/** Reports at a new app version that are each followed by the 19-hour interval. */
export const DAILY_REPORT_CLOSE_REPORTS_AFTER_UPDATE = 2;
export const DAILY_REPORT_RETRY_MS = 3 * HOUR_MS;
/** A report this long after the last one covers two days instead of one. */
const ONE_DAY_WINDOW_MS = 24 * HOUR_MS;
/**
 * The furthest ahead a due time is ever written: two days cover the longer
 * interval and the 23.5 hours earlier versions wrote, so an update right after
 * a report never mistakes that report's due time for one written while the
 * clock ran ahead, and sends again at once.
 */
const DAILY_REPORT_MAX_AHEAD_MS = 48 * HOUR_MS;
const logger = getLogger('diagnostics/daily-report');

/** Whether the owner turned the daily report on; read live, so a change applies at the next read. */
export const isDailyReportOn = (settings: Pick<SettingsPort, 'get'>): boolean => (
  readDailyDiagnosticsReportEnabled(settings.get(DAILY_DIAGNOSTICS_REPORT))
);

/** The last report that went out, or whose delivery is uncertain. */
export type DailyReportSent = {
  atMs: number;
  appVersion: string;
  /** Reports sent at `appVersion`, this one included. */
  reportsAtVersion: number;
};

/** What the schedule reads about the running app. */
export type DailyReportApp = {
  appVersion: string;
  readHomeBatteryDevices(): HomeBatteryDevicesRead;
};

export type DailyReportStateStore = {
  /** When the next report is due; absent before the first attempt. */
  readNextAttemptAtMs(): number | undefined;
  writeNextAttemptAtMs(atMs: number): void;
  /** Absent before the first report this version of the schedule recorded. */
  readLastSent(): DailyReportSent | undefined;
  /** `undefined` forgets it, for a report that did not go out after all. */
  writeLastSent(sent: DailyReportSent | undefined): void;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS daily_report_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_attempt_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS daily_report_sent (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  at_ms INTEGER NOT NULL,
  app_version TEXT NOT NULL,
  reports_at_version INTEGER NOT NULL
);
`;

export const createDailyReportStateStore = (db: UserdataDatabase): DailyReportStateStore => {
  db.exec(SCHEMA);
  const read = db.prepare('SELECT next_attempt_at_ms FROM daily_report_state WHERE id = 1');
  const write = db.prepare('INSERT INTO daily_report_state (id, next_attempt_at_ms) VALUES (1, ?) '
    + 'ON CONFLICT (id) DO UPDATE SET next_attempt_at_ms = excluded.next_attempt_at_ms');
  const readSent = db.prepare('SELECT at_ms, app_version, reports_at_version FROM daily_report_sent WHERE id = 1');
  const writeSent = db.prepare('INSERT INTO daily_report_sent (id, at_ms, app_version, reports_at_version) '
    + 'VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET at_ms = excluded.at_ms, '
    + 'app_version = excluded.app_version, reports_at_version = excluded.reports_at_version');
  const forgetSent = db.prepare('DELETE FROM daily_report_sent WHERE id = 1');
  return {
    readNextAttemptAtMs: () => {
      const value = read.get()?.next_attempt_at_ms;
      return typeof value === 'number' ? value : undefined;
    },
    writeNextAttemptAtMs: (atMs) => { write.run(atMs); },
    readLastSent: () => {
      const row = readSent.get();
      return typeof row?.at_ms === 'number' && typeof row.app_version === 'string'
        && typeof row.reports_at_version === 'number'
        ? { atMs: row.at_ms, appVersion: row.app_version, reportsAtVersion: row.reports_at_version }
        : undefined;
    },
    writeLastSent: (sent) => {
      if (sent) writeSent.run(sent.atMs, sent.appVersion, sent.reportsAtVersion);
      else forgetSent.run();
    },
  };
};

/** Why a report is followed by the 19-hour interval, or `quiet` when it waits 43 hours. */
type DailyReportCadence = 'home_battery' | 'after_update' | 'quiet';

/** Whether this outcome went out, or may have; and how long after it the next attempt waits. */
const resolveOutcome = (
  response: SupportReportResponse, intervalMs: number,
): { delayMs: number; outcome: string; sent: boolean } => {
  if (response.ok) {
    const { state } = response.report.submission;
    return state === 'failed'
      ? { delayMs: DAILY_REPORT_RETRY_MS, outcome: state, sent: false }
      : { delayMs: intervalMs, outcome: state, sent: true };
  }
  // `consent_required`: the owner turned the switch off while the report was prepared.
  const waitsTheInterval = response.code === 'app_store_required' || response.code === 'report_too_large'
    || response.code === 'consent_required';
  return { delayMs: waitsTheInterval ? intervalMs : DAILY_REPORT_RETRY_MS, outcome: response.code, sent: false };
};

export class DailyReportSchedule {
  private running = false;

  constructor(
    private readonly settings: SettingsPort,
    private readonly state: DailyReportStateStore,
    private readonly reports: {
      sendDaily(historyWindow: DailyReportWindow, stillWanted: () => boolean): Promise<SupportReportResponse>;
    },
    private readonly app: DailyReportApp,
  ) {}

  private isOn(): boolean {
    return isDailyReportOn(this.settings);
  }

  /**
   * Due at the written time; after an app update, no later than 19 hours after
   * the last report, so a new version is seen within a day. A due time more
   * than two days ahead was written while the clock ran ahead; waiting for it
   * could hold the report back for days.
   */
  private isDue(nowMs: number, lastSent: DailyReportSent | undefined): boolean {
    const nextAttemptAtMs = this.state.readNextAttemptAtMs();
    if (nextAttemptAtMs === undefined || nowMs >= nextAttemptAtMs
      || nextAttemptAtMs - nowMs > DAILY_REPORT_MAX_AHEAD_MS) return true;
    return lastSent !== undefined && lastSent.appVersion !== this.app.appVersion
      && nowMs >= lastSent.atMs + DAILY_REPORT_INTERVAL_MS;
  }

  /** Battery homes stay on the 19-hour interval, as does every home for its first reports at a new version. */
  private cadenceAfter(reportsAtVersion: number): DailyReportCadence {
    const batteries = this.app.readHomeBatteryDevices();
    // Unread batteries are not known to be absent.
    if (batteries.status === 'unavailable' || batteries.deviceIds.size > 0) return 'home_battery';
    return reportsAtVersion <= DAILY_REPORT_CLOSE_REPORTS_AFTER_UPDATE ? 'after_update' : 'quiet';
  }

  /**
   * Send the daily report when the owner turned it on and it is due. The next
   * due time, and the report as the last one sent, are written before sending,
   * as if the report goes out: a restart mid-send, or a write that fails
   * afterwards, must never send it again within the interval. A write that
   * fails before sending sends nothing. Never throws.
   */
  async check(nowMs: number): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (!this.isOn()) return;
      const lastSent = this.state.readLastSent();
      if (!this.isDue(nowMs, lastSent)) return;
      const { appVersion } = this.app;
      const reportsAtVersion = (lastSent?.appVersion === appVersion ? lastSent.reportsAtVersion : 0) + 1;
      const cadence = this.cadenceAfter(reportsAtVersion);
      const intervalMs = cadence === 'quiet' ? DAILY_REPORT_QUIET_INTERVAL_MS : DAILY_REPORT_INTERVAL_MS;
      const historyWindow: DailyReportWindow = lastSent !== undefined && nowMs - lastSent.atMs > ONE_DAY_WINDOW_MS
        ? 'two_days' : 'day';
      this.state.writeNextAttemptAtMs(nowMs + intervalMs);
      this.state.writeLastSent({ atMs: nowMs, appVersion, reportsAtVersion });
      const response = await this.reports.sendDaily(historyWindow, () => this.isOn());
      const { delayMs, outcome, sent } = resolveOutcome(response, intervalMs);
      if (delayMs !== intervalMs) this.state.writeNextAttemptAtMs(nowMs + delayMs);
      if (!sent) this.state.writeLastSent(lastSent);
      logger.info({
        event: 'daily_report_attempted', outcome, historyWindow, cadence, nextAttemptAtMs: nowMs + delayMs,
      });
    } catch (error) {
      logger.warn({
        event: 'daily_report_check_failed', reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.running = false;
    }
  }
}
