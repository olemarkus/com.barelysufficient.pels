import { createRuntimeTrace } from '../utils/runtimeTrace';

// These routes can read the complete device or Flow inventory or project the device list.
const TRACED_ROUTES: ReadonlySet<string> = new Set([
  'homey_devices',
  'homey_energy_meters',
  'ui_bootstrap',
  'ui_devices',
  'ui_refresh_devices',
  'ui_refresh_flow_conflicts',
]);
const MAX_RECENT_SPANS = 8;
const trace = createRuntimeTrace(MAX_RECENT_SPANS);

export function startSettingsApiSpan(route: string): (() => void) | undefined {
  return TRACED_ROUTES.has(route) ? trace.startRuntimeSpan(`settings_api:${route}`) : undefined;
}

export function readSettingsApiSpans(nowMs: number) {
  const active = trace.listRuntimeSpans(4, nowMs);
  const recent = trace.listRecentRuntimeSpans(MAX_RECENT_SPANS, 30_000, nowMs);
  return active.length || recent.length ? { active, recent } : undefined;
}
