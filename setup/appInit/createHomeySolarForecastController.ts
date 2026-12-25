// Wiring for Homey Energy's solar production forecast (firmware 13.4.0+):
// binds the controller's outward seams — the classifying fetch adapter, the
// clock, the Homey timezone, the persisted source setting, solar-device
// eligibility, and the learned lane's arm signal — and starts it.
//
// The controller itself lives in `lib/solar/homeySolarForecastController.ts`
// because it remembers (probe latches, last outcome); setup constructs and
// connects, and does not (`setup/AGENTS.md` § "No state").

import {
  HomeySolarForecastController,
} from '../../lib/solar/homeySolarForecastController';
import { resolvePvForecastSourceSetting } from '../pvForecastSourceSetting';
import { fetchSolarForecastDay } from '../homeyEnergySolarForecastAdapter';
import { getLogger } from '../../lib/logging/logger';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';

/**
 * Construct AND start the Homey solar-forecast controller. Pure data — it
 * never touches shed/capacity decisions.
 */
export function createHomeySolarForecastController(
  getTimeZone: () => string,
  settings: SettingsPort,
  hasSolarProductionCandidate: () => boolean,
  isLearnedActive: () => boolean,
): HomeySolarForecastController {
  const controller = new HomeySolarForecastController(
    fetchSolarForecastDay,
    getTimeZone,
    () => Date.now(),
    () => resolvePvForecastSourceSetting(settings),
    hasSolarProductionCandidate,
    isLearnedActive,
    getLogger('solar'),
  );
  controller.start();
  return controller;
}
