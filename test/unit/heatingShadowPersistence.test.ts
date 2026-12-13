import { expect, it } from 'vitest';
import { restoreHeatingShadowRows, writeHeatingShadowChanges } from '../../lib/diagnostics/heatingShadowPersistence';
import type {
  HeatingShadowDay, HeatingShadowDeviceDay, HeatingShadowInterval, HeatingShadowReading, HeatingShadowState,
} from '../../lib/diagnostics/heatingShadowTypes';

function heatingShadowRows(snapshot: HeatingShadowState): Map<string, unknown> {
  const rows = new Map<string, unknown>();
  writeHeatingShadowChanges({ upsert: (key, value) => rows.set(key, value), remove: (key) => rows.delete(key) },
    null, snapshot);
  return rows;
}

const DAY = 86_400_000;
const WINDOW = 15 * 60_000;
const START = Date.UTC(2026, 10, 2);

const reading = (atMs: number): HeatingShadowReading => ({
  atMs, temperatureC: 20, powerKw: 0.5, targetC: 22, control: 'enabled',
});
const interval = (startMs: number): HeatingShadowInterval => ({
  startMs, endMs: startMs + WINDOW, startTemperatureC: 20, endTemperatureC: 20.5,
  meanTemperatureC: 20.25, inputKWh: 0.125, targetC: 22, flags: 0, observations: 4, maximumGapMs: 5 * 60_000,
});
const emptyDevice: HeatingShadowDeviceDay = {
  signal: { temperatureCapability: 'measure_temperature', temperatureRole: 'unclassified',
    targetCapability: 'target_temperature', electricalInput: 'held_reported_direct_power' },
  intervals: [], changes: [], omittedIntervals: 0, omittedChanges: 0, interruptions: 0, signalChanged: false,
};
const room = 'a/b c%';
const first = START + 0.5;
const next = START + DAY + 0.5;
const closed = { ...emptyDevice, intervals: [interval(first), interval(first + WINDOW)], changes: [reading(first)] };
const open = { ...emptyDevice, changes: [reading(next)],
  window: { start: reading(next), last: reading(next), inputKWh: 0, temperatureIntegralCHours: 0,
    flags: 0, observations: 1, maximumGapMs: 0 } };
const day = (dateKey: string, startMs: number, devices: HeatingShadowDay['devices']): HeatingShadowDay => ({
  dateKey, startMs, endMs: startMs + DAY, devices, eligibleDeviceIds: Object.keys(devices),
  eligibleIdsTruncated: false, outdoor: [], omittedOutdoorPoints: 0,
});

const outdoor = { atMs: first, state: 'available', temperatureC: 5 } as const;
const prior = { ...day('2026-11-02', START, { [room]: closed }), outdoor: [outdoor] };
const current = day('2026-11-03', START + DAY, { [room]: open, other: { ...emptyDevice, changes: [reading(next)] } });
const state: HeatingShadowState = { version: 1, timeZone: 'UTC', days: [prior, current] };

it('keeps the canonical keys, row references, header and round trip when checkpointing heating evidence', () => {
  const rows = heatingShadowRows(state);
  const expected = [
    [`2026-11-02/outdoor/${first}`, outdoor],
    [`2026-11-02/device/a%2Fb%20c%25/interval/${first}`, closed.intervals[0]],
    [`2026-11-02/device/a%2Fb%20c%25/interval/${first + WINDOW}`, closed.intervals[1]],
    [`2026-11-02/device/a%2Fb%20c%25/change/${first}`, closed.changes[0]],
    [`2026-11-03/device/a%2Fb%20c%25/change/${next}`, open.changes[0]],
    ['2026-11-03/device/a%2Fb%20c%25/window', open.window],
    [`2026-11-03/device/other/change/${next}`, current.devices.other!.changes[0]],
  ] as const;
  expect([...rows.keys()]).toEqual(['header', ...expected.map(([key]) => key)]);
  for (const [key, value] of expected) expect(rows.get(key)).toBe(value);
  expect(rows.get('header')).toEqual({
    layoutVersion: 1,
    header: { ...state, days: [
      { ...prior, outdoor: [], devices: { [room]: emptyDevice } },
      { ...current, devices: { [room]: emptyDevice, other: emptyDevice } },
    ] },
  });
  expect(restoreHeatingShadowRows(rows)).toEqual(state);
  expect(restoreHeatingShadowRows(new Map([...rows].reverse()))).toEqual(state);
});

it.each([
  ['outdoor suffix with an extra slash', `2026-11-02/outdoor/${first}/extra`, outdoor],
  ['malformed outdoor value under an extra slash', `2026-11-02/outdoor/${first}/extra`, null],
  ['interval suffix with an extra slash', `2026-11-02/device/a%2Fb%20c%25/interval/${first}/extra`, closed.intervals[0]],
  ['malformed interval value under an extra slash', `2026-11-02/device/a%2Fb%20c%25/interval/${first}/extra`, null],
  ['change suffix with an extra slash', `2026-11-02/device/a%2Fb%20c%25/change/${first}/extra`, closed.changes[0]],
  ['malformed change value under an extra slash', `2026-11-02/device/a%2Fb%20c%25/change/${first}/extra`, null],
  ['orphan device row', `2026-11-02/device/absent/interval/${first}`, closed.intervals[0]],
  ['invalid value in an expected group', `2026-11-02/outdoor/${first}`, null],
])('rejects %s', (_description, key, value) => {
  const rows = heatingShadowRows(state);
  rows.set(key, value);
  expect(restoreHeatingShadowRows(rows)).toBeUndefined();
});

it('rejects keys that do not match observation timestamps or canonical encoding', () => {
  const rows = heatingShadowRows(state);
  const mismatched = new Map(rows);
  mismatched.delete(`2026-11-02/outdoor/${first}`);
  mismatched.set(`2026-11-02/outdoor/${first + 1}`, outdoor);
  expect(restoreHeatingShadowRows(mismatched)).toBeUndefined();
  const lowercase = new Map([...rows].map(([key, value]) => [key.replace('a%2Fb', 'a%2fb'), value]));
  expect(restoreHeatingShadowRows(lowercase)).toBeUndefined();
});

it('diffs retained points by timestamp across trimming, replacement, insertion and expiry', () => {
  const rows = heatingShadowRows(state);
  const updated = {
    ...state,
    days: [{ ...prior, outdoor: [], devices: { [room]: {
      ...closed, intervals: [interval(first + WINDOW), interval(first + 2 * WINDOW)],
      changes: [{ ...reading(first), powerKw: 0.8 }, reading(first + WINDOW)],
    } } }],
  };
  const writes: string[] = [];
  writeHeatingShadowChanges({
    upsert: (key, value) => { writes.push(key); rows.set(key, value); },
    remove: (key) => rows.delete(key),
  }, state, updated);
  expect(writes).toEqual([
    'header',
    `2026-11-02/device/a%2Fb%20c%25/interval/${first + 2 * WINDOW}`,
    `2026-11-02/device/a%2Fb%20c%25/change/${first}`,
    `2026-11-02/device/a%2Fb%20c%25/change/${first + WINDOW}`,
  ]);
  expect(rows).toEqual(heatingShadowRows(updated));
  expect(restoreHeatingShadowRows(rows)).toEqual(updated);
});

it('rejects duplicate timestamps before they can overwrite a persisted observation', () => {
  expect(() => heatingShadowRows({ ...state, days: [{ ...prior, outdoor: [outdoor, outdoor] }] }))
    .toThrow('strictly increasing timestamps');
});

it('uses the interval start for canonical keys even with extra fields in stored JSON', () => {
  const rows = heatingShadowRows(state);
  const key = `2026-11-02/device/a%2Fb%20c%25/interval/${first + WINDOW}`;
  rows.set(key, { ...closed.intervals[1], atMs: first });
  expect(restoreHeatingShadowRows(rows)?.days[0]?.devices[room]?.intervals).toHaveLength(2);
});
