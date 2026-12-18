// Runtime read site for the `pv_forecast_source` setting: which PV-generation
// forecast feeds planning — Homey Energy's own solar forecast, the learned
// Open-Meteo model, or automatic preference between them.
//
// Read ONCE and HELD. This key is configuration: it changes when the owner
// picks a different forecast, perhaps twice a year, and that change already has
// its own event — the `[PV_FORECAST_SOURCE]` settings handler
// (`lib/utils/settingsHandlers.ts`), which re-resolves the held value. The
// forecast reader runs once per forecast hour inside `wireBudgetPrice`, so a
// live read would ask the SDK 24 times per day-ahead build for a value that has
// not changed since boot.
//
// The holder is `HomeySolarForecastController` (`lib/solar`), which already
// remembers and already owns this concept; `setup/` constructs and connects and
// does not remember (`setup/AGENTS.md` § "No state").
//
// One read decides: the SDK answers `get()` from the settings it loaded before
// `onInit`, so a written key does not read back empty
// (`notes/persisted-settings-state.md`, addendum 2026-09-01). A never-written
// key and a junk value both resolve to `'auto'` under the shared
// recognise-or-default policy.

import { normalizePvForecastSourceSetting } from '../packages/shared-domain/src/settings/pvForecastSource';
import { PV_FORECAST_SOURCE } from '../lib/utils/settingsKeys';
import type { PvForecastSourceSetting } from '../lib/solar/pvForecastSource';

type SettingsReader = { get: (key: string) => unknown };

/**
 * Resolve the persisted source. A thrown read resolves like absence: this
 * adapter owns the SDK's failure modes, so no caller downstream ever sees a
 * settings exception (root AGENTS.md). Called at startup and again from the
 * settings-change handler — never on the hot path.
 */
export function resolvePvForecastSourceSetting(
  settings: SettingsReader,
): PvForecastSourceSetting {
  try {
    return normalizePvForecastSourceSetting(settings.get(PV_FORECAST_SOURCE));
  } catch {
    return 'auto';
  }
}
