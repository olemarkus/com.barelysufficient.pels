import type { HeatingShadowDay, HeatingShadowDeviceDay, HeatingShadowState } from './heatingShadowTypes';
import { sameJson, type JsonRowAccess } from '../store/jsonRowTable';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import {
  isHeatingShadowState, isHeatingShadowInterval, isHeatingShadowReading,
  isHeatingShadowWindow, isHeatingShadowOutdoorPoint,
} from './heatingShadowState';

const HEADER_KEY = 'header';
const rowKey = (...parts: (string | number)[]): string => (
  parts.map((part) => encodeURIComponent(String(part))).join('/')
);

type RowWriter = Pick<JsonRowAccess<unknown>, 'upsert' | 'remove'>;

function headerRow(state: HeatingShadowState) {
  const header: HeatingShadowState = { ...state, days: state.days.map((day) => ({ ...day, outdoor: [],
    devices: Object.fromEntries(Object.entries(day.devices).map(([id, device]) => {
      const { window: _window, ...closed } = device;
      return [id, { ...closed, intervals: [], changes: [] }];
    })),
  })) };
  return { layoutVersion: 1, header };
}

/** Both histories are chronological. Only materialize a key when its row needs a write. */
function writeSeries<T>(
  rows: RowWriter, prefix: string, before: readonly T[] = [], after: readonly T[] = [], timestamp: (point: T) => number,
): void {
  if (before === after) return;
  const key = (time: number) => `${prefix}/${encodeURIComponent(String(time))}`;
  let previous = 0;
  let lastTime = -Infinity;
  for (const point of after) {
    const time = timestamp(point);
    if (time <= lastTime) throw new Error('Heating observations must have strictly increasing timestamps');
    lastTime = time;
    while (previous < before.length && timestamp(before[previous]!) < time) {
      rows.remove(key(timestamp(before[previous]!)));
      previous += 1;
    }
    const old = before[previous];
    if (old && timestamp(old) === time) {
      previous += 1;
      if (sameJson(old, point)) continue;
    }
    rows.upsert(key(time), point);
  }
  for (; previous < before.length; previous += 1) rows.remove(key(timestamp(before[previous]!)));
}

function writeDevice(
  rows: RowWriter, prefix: string, before?: HeatingShadowDeviceDay, after?: HeatingShadowDeviceDay,
): void {
  if (before === after) return;
  writeSeries(rows, `${prefix}/interval`, before?.intervals, after?.intervals, (row) => row.startMs);
  writeSeries(rows, `${prefix}/change`, before?.changes, after?.changes, (row) => row.atMs);
  if (sameJson(before?.window, after?.window)) return;
  if (after?.window) rows.upsert(`${prefix}/window`, after.window);
  else rows.remove(`${prefix}/window`);
}

function writeDay(rows: RowWriter, date: string, before?: HeatingShadowDay, after?: HeatingShadowDay): void {
  if (before === after) return;
  writeSeries(rows, rowKey(date, 'outdoor'), before?.outdoor, after?.outdoor, (row) => row.atMs);
  const previous = new Map(Object.entries(before?.devices ?? {}));
  for (const [id, device] of Object.entries(after?.devices ?? {})) {
    writeDevice(rows, rowKey(date, 'device', id), previous.get(id), device);
    previous.delete(id);
  }
  for (const [id, device] of previous) writeDevice(rows, rowKey(date, 'device', id), device);
}

/** The collector replaces changed arrays and points. Its last checkpoint is the diff base. */
export function writeHeatingShadowChanges(
  rows: RowWriter, before: HeatingShadowState | null, after: HeatingShadowState,
): void {
  if (before === after) return;
  const header = headerRow(after);
  if (!before || !sameJson(headerRow(before), header)) rows.upsert(HEADER_KEY, header);
  const previous = new Map(before?.days.map((day) => [day.dateKey, day]));
  for (const day of after.days) {
    writeDay(rows, day.dateKey, previous.get(day.dateKey), day);
    previous.delete(day.dateKey);
  }
  for (const [date, day] of previous) writeDay(rows, date, day);
}

/** Group the persisted points once rather than scanning the table for each device. */
function rowsByPrefix(rows: ReadonlyMap<string, unknown>): Map<string, unknown[]> {
  const groups = new Map<string, unknown[]>();
  rows.forEach((value, key) => {
    const separator = key.lastIndexOf('/');
    if (separator < 0) return;
    const prefix = key.slice(0, separator + 1);
    const group = groups.get(prefix);
    // eslint-disable-next-line functional/immutable-data -- This accumulator is private to the restore.
    if (group) group.push(value);
    else groups.set(prefix, [value]);
  });
  return groups;
}

function pointRows<T>(
  groups: ReadonlyMap<string, unknown[]>, prefix: string, accepts: (value: unknown) => value is T,
  order: (a: T, b: T) => number,
): T[] | undefined {
  const values = groups.get(prefix) ?? [];
  // eslint-disable-next-line functional/immutable-data -- The validated header uses each local group once.
  return values.every(accepts) ? values.sort(order) : undefined;
}

/**
 * Reconstruct at the persisted boundary: the state the rows hold, or
 * `undefined` when they do not make one in the canonical layout.
 */
export function restoreHeatingShadowRows(rows: ReadonlyMap<string, unknown>): HeatingShadowState | undefined {
  const root = rows.get(HEADER_KEY);
  if (!isUnknownRecord(root) || root.layoutVersion !== 1 || !isHeatingShadowState(root.header)) return undefined;
  const groups = rowsByPrefix(rows);
  const restored = { ...root.header, days: root.header.days.map((day) => ({ ...day,
    outdoor: pointRows(groups, rowKey(day.dateKey, 'outdoor') + '/', isHeatingShadowOutdoorPoint,
      (a, b) => a.atMs - b.atMs),
    devices: Object.fromEntries(Object.entries(day.devices).map(([id, device]) => {
      const window = rows.get(rowKey(day.dateKey, 'device', id, 'window'));
      return [id, { ...device,
        intervals: pointRows(groups, rowKey(day.dateKey, 'device', id, 'interval') + '/', isHeatingShadowInterval,
          (a, b) => a.startMs - b.startMs),
        changes: pointRows(groups, rowKey(day.dateKey, 'device', id, 'change') + '/', isHeatingShadowReading,
          (a, b) => a.atMs - b.atMs),
        ...(window === undefined ? {} : { window: isHeatingShadowWindow(window) ? window : null }),
      }];
    })),
  })) };
  if (!isHeatingShadowState(restored)) return undefined;
  let matched = 0;
  writeHeatingShadowChanges({
    upsert: (key) => { if (rows.has(key)) matched += 1; },
    remove: () => {},
  }, null, restored);
  return matched === rows.size ? restored : undefined;
}
