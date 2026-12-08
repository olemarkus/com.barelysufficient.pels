import type { HeatingShadowState } from './heatingShadowTypes';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import {
  isHeatingShadowState, isHeatingShadowInterval, isHeatingShadowReading,
  isHeatingShadowWindow, isHeatingShadowOutdoorPoint,
} from './heatingShadowState';

const HEADER_KEY = 'header';
const rowKey = (...parts: (string | number)[]): string => (
  parts.map((part) => encodeURIComponent(String(part))).join('/')
);

/** Persist immutable observations separately; each checkpoint changes only small open-window rows. */
export function heatingShadowRows(state: HeatingShadowState): Map<string, unknown> {
  const header: HeatingShadowState = { ...state, days: state.days.map((day) => ({ ...day, outdoor: [],
    devices: Object.fromEntries(Object.entries(day.devices).map(([id, device]) => {
      const { window: _window, ...closed } = device;
      return [id, { ...closed, intervals: [], changes: [] }];
    })),
  })) };
  const rows = new Map<string, unknown>([[HEADER_KEY, { layoutVersion: 1, header }]]);
  for (const day of state.days) {
    const outdoorPrefix = rowKey(day.dateKey, 'outdoor');
    for (const point of day.outdoor) {
      rows.set(`${outdoorPrefix}/${encodeURIComponent(String(point.atMs))}`, point);
    }
    for (const [id, device] of Object.entries(day.devices)) {
      const prefix = rowKey(day.dateKey, 'device', id);
      for (const interval of device.intervals) {
        rows.set(`${prefix}/interval/${encodeURIComponent(String(interval.startMs))}`, interval);
      }
      for (const change of device.changes) {
        rows.set(`${prefix}/change/${encodeURIComponent(String(change.atMs))}`, change);
      }
      if (device.window) rows.set(`${prefix}/window`, device.window);
    }
  }
  return rows;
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
  const canonical = heatingShadowRows(restored);
  if (rows.size !== canonical.size) return undefined;
  for (const key of rows.keys()) {
    if (!canonical.has(key)) return undefined;
  }
  return restored;
}
