import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDailyReportStateStore, DAILY_REPORT_CHECK_INTERVAL_MS, DAILY_REPORT_INTERVAL_MS,
  DAILY_REPORT_QUIET_INTERVAL_MS, DAILY_REPORT_RETRY_MS, DailyReportSchedule,
} from '../../lib/diagnostics/dailyReportSchedule';
import type { DailyReportWindow } from '../../lib/diagnostics/supportReportService';
import type { PreparedSupportReport, SupportReportResponse } from '../../packages/contracts/src/supportReport';
import type { HomeBatteryDevicesRead } from '../../lib/ports/homeBatteryDevices';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import { IN_MEMORY_DATABASE, openUserdataDatabase, type UserdataDatabase } from '../../lib/store/userdataDatabase';
import { partialDouble } from '../helpers/partialDouble';

const HOUR_MS = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 25, 3, 0);
const NO_BATTERY: HomeBatteryDevicesRead = { status: 'resolved', deviceIds: new Set() };
const sent = (state: 'sent' | 'failed' | 'unknown'): SupportReportResponse => ({
  ok: true,
  report: partialDouble<PreparedSupportReport>({
    submission: state === 'sent' ? { state, reference: 'ref' } : { state },
  }),
});

describe('the daily diagnostics report the owner turned on', () => {
  const databases: UserdataDatabase[] = [];
  afterEach(() => { for (const db of databases.splice(0)) db.close(); });
  const setup = (enabled: unknown, responses: SupportReportResponse[]) => {
    const db = openUserdataDatabase(IN_MEMORY_DATABASE);
    databases.push(db);
    const values = new Map<string, unknown>([['daily_diagnostics_report', enabled]]);
    const settings: SettingsPort = {
      get: (key) => values.get(key), set: (key, value) => { values.set(key, value); },
      unset: (key) => { values.delete(key); }, getKeys: () => [...values.keys()],
    };
    const sendDaily = vi.fn(async (_window: DailyReportWindow, _stillWanted: () => boolean) => (
      responses.shift() ?? sent('sent')));
    const state = createDailyReportStateStore(db);
    const app: { appVersion: string; batteries: HomeBatteryDevicesRead } = { appVersion: '3.58.0', batteries: NO_BATTERY };
    const schedule = () => new DailyReportSchedule(settings, state, { sendDaily }, {
      appVersion: app.appVersion, readHomeBatteryDevices: () => app.batteries,
    });
    /** Hourly checks from `fromMs` until `count` reports went out; their times. */
    const sendTimes = async (fromMs: number, count: number): Promise<number[]> => {
      const times: number[] = [];
      for (let at = fromMs; times.length < count; at += DAILY_REPORT_CHECK_INTERVAL_MS) {
        const before = sendDaily.mock.calls.length;
        await schedule().check(at);
        if (sendDaily.mock.calls.length > before) times.push(at);
      }
      return times;
    };
    return { values, sendDaily, schedule, state, app, sendTimes };
  };
  const gapsInHours = (times: number[]): number[] => times.slice(1).map((at, index) => (at - times[index]!) / HOUR_MS);

  it('sends nothing until the owner turns it on', async () => {
    const { sendDaily, schedule, values } = setup(undefined, []);
    await schedule().check(NOW);
    values.set('daily_diagnostics_report', 'yes');
    await schedule().check(NOW);
    expect(sendDaily).not.toHaveBeenCalled();
  });

  it('sends a new version\'s first reports 19 hours apart, then every 43 hours covering two days', async () => {
    const { sendDaily, sendTimes } = setup(true, []);
    const times = await sendTimes(NOW, 5);
    expect(gapsInHours(times)).toEqual([19, 19, 43, 43]);
    expect(sendDaily.mock.calls.map(([window]) => window)).toEqual(['day', 'day', 'day', 'two_days', 'two_days']);
  });

  it('sends every 43 hours on the hourly checks, so the reports cover every hour of the day', async () => {
    const { sendTimes } = setup(true, []);
    const times = (await sendTimes(NOW + 17 * 60 * 1000, 27)).slice(3);
    expect(new Set(gapsInHours(times))).toEqual(new Set([43]));
    expect(new Set(times.map((at) => new Date(at).getUTCHours())).size).toBe(24);
  });

  it('keeps a home with a home battery, or one whose batteries are not read yet, on 19 hours', async () => {
    const battery = setup(true, []);
    battery.app.batteries = { status: 'resolved', deviceIds: new Set(['battery']) };
    expect(gapsInHours(await battery.sendTimes(NOW, 6))).toEqual([19, 19, 19, 19, 19]);
    expect(new Set(battery.sendDaily.mock.calls.map(([window]) => window))).toEqual(new Set(['day']));
    const unread = setup(true, []);
    unread.app.batteries = { status: 'unavailable' };
    expect(gapsInHours(await unread.sendTimes(NOW, 4))).toEqual([19, 19, 19]);
  });

  it('sees an update within 19 hours of the last report, and keeps the next reports 19 hours apart', async () => {
    const { app, sendTimes, state } = setup(true, []);
    const before = await sendTimes(NOW, 4);
    expect(state.readNextAttemptAtMs()).toBe(before.at(-1)! + DAILY_REPORT_QUIET_INTERVAL_MS);
    app.appVersion = '3.59.0';
    const after = await sendTimes(before.at(-1)! + HOUR_MS, 4);
    expect(gapsInHours([before.at(-1)!, ...after])).toEqual([19, 19, 19, 43]);
  });

  it('tries again in a few hours when a report could not go out, but never resends an uncertain one', async () => {
    const failed = setup(true, [sent('failed')]);
    await failed.schedule().check(NOW);
    await failed.schedule().check(NOW + DAILY_REPORT_RETRY_MS);
    expect(failed.sendDaily).toHaveBeenCalledTimes(2);
    const uncertain = setup(true, [sent('unknown')]);
    await uncertain.schedule().check(NOW);
    await uncertain.schedule().check(NOW + DAILY_REPORT_RETRY_MS);
    expect(uncertain.sendDaily).toHaveBeenCalledTimes(1);
  });

  it('checks only daily on an install that cannot send at all', async () => {
    const { sendDaily, schedule } = setup(true, [{ ok: false, code: 'app_store_required' }]);
    await schedule().check(NOW);
    await schedule().check(NOW + DAILY_REPORT_RETRY_MS);
    expect(sendDaily).toHaveBeenCalledTimes(1);
  });

  it('never sends twice after a send that did not finish', async () => {
    const { sendDaily, schedule } = setup(true, []);
    sendDaily.mockImplementationOnce(async () => { throw new Error('the app stopped mid-send'); });
    await schedule().check(NOW);
    await schedule().check(NOW + DAILY_REPORT_RETRY_MS);
    expect(sendDaily).toHaveBeenCalledTimes(1);
  });

  it('never sends twice after the first send at a new version did not finish', async () => {
    const { app, sendDaily, schedule, sendTimes } = setup(true, []);
    const last = (await sendTimes(NOW, 4)).at(-1)!;
    app.appVersion = '3.59.0';
    sendDaily.mockImplementationOnce(async () => { throw new Error('the app stopped mid-send'); });
    await schedule().check(last + DAILY_REPORT_INTERVAL_MS);
    await schedule().check(last + DAILY_REPORT_INTERVAL_MS + HOUR_MS);
    expect(sendDaily).toHaveBeenCalledTimes(5);
  });

  it('sends nothing when it cannot record that a report is going out', async () => {
    const { sendDaily, state } = setup(true, []);
    const failing = { ...state, writeNextAttemptAtMs: () => { throw new Error('disk full'); } };
    const values = new Map<string, unknown>([['daily_diagnostics_report', true]]);
    const settings: SettingsPort = {
      get: (key) => values.get(key), set: vi.fn(), unset: vi.fn(), getKeys: () => [...values.keys()],
    };
    await new DailyReportSchedule(settings, failing, { sendDaily }, {
      appVersion: '3.58.0', readHomeBatteryDevices: () => NO_BATTERY,
    }).check(NOW);
    expect(sendDaily).not.toHaveBeenCalled();
  });

  it('does not wait for a due time written while the clock ran days ahead', async () => {
    const { sendDaily, schedule, state } = setup(true, []);
    state.writeNextAttemptAtMs(NOW + 49 * HOUR_MS);
    await schedule().check(NOW);
    expect(sendDaily).toHaveBeenCalledTimes(1);
    expect(state.readNextAttemptAtMs()).toBe(NOW + DAILY_REPORT_INTERVAL_MS);
  });

  it('waits for a due time an earlier version wrote, a day less half an hour ahead, or a quiet one', async () => {
    const { sendDaily, schedule, state } = setup(true, []);
    state.writeNextAttemptAtMs(NOW + 23.5 * HOUR_MS);
    await schedule().check(NOW);
    state.writeNextAttemptAtMs(NOW + DAILY_REPORT_QUIET_INTERVAL_MS);
    await schedule().check(NOW);
    expect(sendDaily).not.toHaveBeenCalled();
  });

  it('asks again whether the owner still wants it once the report is prepared', async () => {
    const { sendDaily, schedule, values } = setup(true, []);
    sendDaily.mockImplementationOnce(async (_window, stillWanted) => {
      values.set('daily_diagnostics_report', false);
      return stillWanted() ? sent('sent') : { ok: false, code: 'consent_required' };
    });
    await schedule().check(NOW);
    expect(sendDaily).toHaveBeenCalledTimes(1);
  });
});
