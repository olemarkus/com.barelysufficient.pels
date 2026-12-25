// Wiring for the learned PV-generation forecast: binds the Homey-shaped seams —
// the userdata store and the hub's coordinates — to the controller that owns the behaviour
// (`lib/solar/pvForecastController.ts`), then starts it.
//
// The controller used to live here, holding its timers, its dormancy latch and
// its boot-trust state machine in the wiring layer. Those are runtime state, so
// they moved to the domain that owns the concept; what stays is construction
// (`setup/AGENTS.md` § "No state").

import {
  PvForecastController,
  PV_FORECAST_USER_AGENT,
} from '../../lib/solar/pvForecastController';
import { createPvForecastStateStore } from '../../lib/solar/pvForecastStateStore';
import { readHubCoordinates } from '../homeyLocationAdapter';
import { getLogger } from '../../lib/logging/logger';
import type { UserdataDatabase } from '../../lib/store/userdataDatabase';

export { PvForecastController, type PvForecastLogger } from '../../lib/solar/pvForecastController';

/**
 * Construct AND start the PV-forecast controller on the userdata database: it records
 * gross generation fed from the power pipeline plus Open-Meteo irradiance, learns
 * the device gain, and forecasts forward solar output. Pure data — it never touches
 * shed/capacity decisions; no-op until positive generation is seen.
 */
export function createPvForecastController(database: UserdataDatabase): PvForecastController {
  const controller = new PvForecastController({
    store: createPvForecastStateStore(database),
    userAgent: PV_FORECAST_USER_AGENT,
    getNowMs: () => Date.now(),
    readCoordinates: readHubCoordinates,
    logger: getLogger('solar'),
  });
  controller.start();
  return controller;
}
