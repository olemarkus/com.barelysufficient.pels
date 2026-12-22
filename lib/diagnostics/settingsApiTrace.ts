import { listRecentRuntimeSpans, listRuntimeSpans, startRuntimeSpan } from '../utils/runtimeTrace';

// These routes can read the complete device or Flow inventory or project the device list.
const TRACED_ROUTES: ReadonlySet<string> = new Set([
  'homey_devices',
  'homey_energy_meters',
  'ui_bootstrap',
  'ui_devices',
  'ui_refresh_devices',
  'ui_refresh_flow_conflicts',
]);
const SPAN_PREFIX = 'settings_api:';
const isSettingsApiSpan = (name: string): boolean => name.startsWith(SPAN_PREFIX);

export function startSettingsApiSpan(route: string): (() => void) | undefined {
  return TRACED_ROUTES.has(route) ? startRuntimeSpan(SPAN_PREFIX + route) : undefined;
}

export function readSettingsApiSpans(nowMs: number) {
  const active = listRuntimeSpans(4, nowMs, isSettingsApiSpan);
  const recent = listRecentRuntimeSpans(8, 30_000, nowMs, isSettingsApiSpan);
  return active.length || recent.length ? { active, recent } : undefined;
}
