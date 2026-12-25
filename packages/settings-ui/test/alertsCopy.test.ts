import type { AlertsTimelineEntry } from '../../contracts/src/alertsTimeline.ts';
import { alertRowCopy, alertsHubLine, formatAlertTime } from '../src/ui/alertsCopy.ts';

// The Alerts page's words, from the facts a row stores. Every row reads in the
// past tense: it outlives what it records.

const OSLO = 'Europe/Oslo';
// 2026-12-24 18:42 in Oslo (UTC+1).
const CHRISTMAS_EVE = Date.UTC(2026, 11, 24, 17, 42);
const NEXT_DAY_NOON = Date.UTC(2026, 11, 25, 11, 0);

const base = { id: 'x', atMs: CHRISTMAS_EVE };

const contest = (setting: string, commanded: unknown, observed: unknown): AlertsTimelineEntry => ({
  ...base,
  kind: 'control_contest',
  deviceId: 'dev-1',
  deviceName: 'Bathroom floor',
  setting,
  sinceMs: CHRISTMAS_EVE - 600_000,
  count: 6,
  commanded,
  observed,
} as AlertsTimelineEntry);

describe('Alerts row wording', () => {
  it('words a peak demand alert, naming the home only where the Homey has meter areas', () => {
    const peak = (namesHome: boolean): AlertsTimelineEntry => ({
      ...base, kind: 'peak_demand_breach', homeId: 'garage', homeName: 'Garage', namesHome,
    });
    expect(alertRowCopy(peak(false))).toEqual({
      title: 'Manual action needed',
      body: 'Peak demand target breach imminent. PELS had no managed devices left to limit.',
      tone: 'warning',
    });
    expect(alertRowCopy(peak(true)).body)
      .toBe('Peak demand target breach imminent in Garage. PELS had no managed devices left to limit.');
  });

  it('words power readings stopping and coming back, by what PELS did', () => {
    const stopped = (cause: 'no_samples' | 'frozen_reading', directive: 'shed' | 'hold'): AlertsTimelineEntry => ({
      ...base, kind: 'readings_stopped', cause, directive, silentForMs: 10 * 60_000,
    });
    expect(alertRowCopy(stopped('no_samples', 'shed'))).toEqual({
      title: 'No new power readings',
      body: 'No new power reading for 10 min. PELS limited your managed devices.',
      tone: 'warning',
    });
    expect(alertRowCopy(stopped('frozen_reading', 'hold')).body).toBe(
      'Your power reading had not changed for 10 min while your devices\' readings did. No limit was on, so PELS '
      + 'left your managed devices as they were, apart from solar-surplus loads.',
    );
    const back = (directive: 'shed' | 'hold'): AlertsTimelineEntry => ({
      ...base, kind: 'readings_back', cause: 'no_samples', directive,
    });
    expect(alertRowCopy(back('shed'))).toEqual({
      title: 'Power readings back', body: 'PELS resumed your managed devices.', tone: 'positive',
    });
    expect(alertRowCopy(back('hold')).body).toBe('PELS went back to planning your managed devices as usual.');
  });

  it('words a conflicting control row per setting', () => {
    expect(alertRowCopy(contest('temperature', 22, 19))).toEqual({
      title: 'Bathroom floor doesn\'t keep PELS\'s changes',
      body: 'Reported another temperature 6 times after PELS set it to 22 °C.',
      tone: 'warning',
    });
    expect(alertRowCopy(contest('charging_current', 10, 16)).body)
      .toBe('Reported another charging current 6 times after PELS set it to 10 A.');
    expect(alertRowCopy(contest('on_off', false, true)).body).toBe('Turned on 6 times after PELS turned it off.');
    expect(alertRowCopy(contest('charging_phases', true, false)).body)
      .toBe('The charger reported another phase setting 6 times after PELS changed the charging phases.');
    expect(alertRowCopy(contest('level', 'low', 'high')).body)
      .toBe('Reported another level 6 times after PELS set its level.');
  });

  it('words a missed smart task', () => {
    expect(alertRowCopy({
      ...base, kind: 'smart_task_missed', deviceId: 'dev-2', deviceName: 'Water heater', historyId: 'h-1',
    })).toEqual({
      title: 'Smart task missed',
      body: 'Water heater did not reach its target by its ready-by time.',
      tone: 'warning',
    });
  });

  it('never words a row as still going on', () => {
    const rows: AlertsTimelineEntry[] = [
      { ...base, kind: 'peak_demand_breach', homeId: 'main', homeName: 'Main home', namesHome: false },
      { ...base, kind: 'readings_stopped', cause: 'no_samples', directive: 'shed', silentForMs: 600_000 },
      { ...base, kind: 'readings_stopped', cause: 'frozen_reading', directive: 'hold', silentForMs: 600_000 },
      { ...base, kind: 'readings_back', cause: 'no_samples', directive: 'hold' },
      contest('temperature', 22, 19),
      { ...base, kind: 'smart_task_missed', deviceId: 'd', deviceName: 'Water heater', historyId: 'h' },
    ];
    for (const row of rows) {
      expect(alertRowCopy(row).body).not.toMatch(/\b(is|are|has|have|limits|cannot|can't)\b/);
      expect(alertRowCopy(row).body).not.toContain('—');
    }
  });
});

describe('Alerts row time', () => {
  it('gives the clock time today and the day and time before, in the Homey time zone', () => {
    expect(formatAlertTime(CHRISTMAS_EVE, CHRISTMAS_EVE + 3_600_000, OSLO)).toBe('18:42');
    expect(formatAlertTime(CHRISTMAS_EVE, NEXT_DAY_NOON, OSLO)).toBe('24 Dec, 18:42');
    // 23:30 UTC on the 24th is already the 25th in Oslo.
    const lateUtc = Date.UTC(2026, 11, 24, 23, 30);
    expect(formatAlertTime(lateUtc, NEXT_DAY_NOON, OSLO)).toBe('00:30');
    expect(formatAlertTime(lateUtc, NEXT_DAY_NOON, 'UTC')).toBe('24 Dec, 23:30');
  });

  it('gives the hub row the latest alert, or the empty line', () => {
    expect(alertsHubLine(CHRISTMAS_EVE, NEXT_DAY_NOON, OSLO)).toBe('Latest alert 24 Dec, 18:42');
    expect(alertsHubLine(null, NEXT_DAY_NOON, OSLO)).toBe('No alerts in the last 7 days.');
  });
});
