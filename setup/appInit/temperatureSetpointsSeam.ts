import {
  createModeDemandRead, createTemperatureSetpointResolver, resolveGoalSetpointC, type TemperatureIntentReads,
} from '../../lib/thermostat/temperatureSetpoints';
import { readActiveTemperatureOverride } from '../../lib/overrides/deviceOverrides';
import type { PrepareTemperatureSetpoints } from '../../packages/planner-types/src/temperaturePlanningCycle';
import type { AppContext } from '../../lib/app/appContext';
import type { SettingsPort } from '../../lib/ports/homeyRuntime';
import type { HomeScope } from '../homeRuntime/homeScope';

/**
 * Bind `lib/thermostat`'s setpoint resolver to one home's reads, for that home's
 * plan builder. Construction only: each read is the home's own member, passed
 * through unchanged, and no value is looked at here.
 *
 * The temperature-override read is bound here too, for the resolver, the write
 * fence and the smart-task lanes, so its owner is named in this one file. The
 * goal setpoint the Smart task controller records for its claim passes through
 * here for the same reason.
 *
 * A file of its own for one reason: the setup-boundary check budgets how many
 * domain peers each wiring file names, and `createPlanEngine.ts` is at its
 * budget. Naming `lib/thermostat` here keeps that file's count where it was.
 */
/** The setpoint the thermostat owner writes for a goal's temperature, for the Smart task's claim. */
export { resolveGoalSetpointC };
/** Whether a Smart task asks for more than the active mode, for every evaluation lane. */
export { createModeDemandRead };

/** A device's temperature override while it is in force, read through the key's owner. */
export const bindTemporaryTemperatureRead = (
  settings: SettingsPort,
  getNow: () => Date,
) => (deviceId: string): number | null => (
  readActiveTemperatureOverride(settings, deviceId, getNow().getTime())?.targetC ?? null
);

export const bindTemperatureSetpoints = (
  scope: HomeScope,
  ctx: AppContext,
  getPreparedModeTargets: TemperatureIntentReads['getPreparedModeTargets'],
  reportActivePreparation?: TemperatureIntentReads['reportActivePreparation'],
): PrepareTemperatureSetpoints => (
  createTemperatureSetpointResolver({
    modes: scope.modes,
    getPriceOptimizationEnabled: scope.getPriceOptimizationEnabled,
    getPriceOptimizationSettings: scope.getPriceOptimizationSettings,
    getCurrentHourPriceLevel: scope.getCurrentHourPriceLevel,
    getThermalDirection: (deviceId) => ctx.observer.getThermalDirection(deviceId),
    getShedBehavior: (deviceId) => ctx.getShedBehavior(deviceId),
    getTemporaryTemperatureC: bindTemporaryTemperatureRead(ctx.homey.settings, () => ctx.getNow()),
    beginManualTemperaturePlan: (mode) => (
      ctx.observedTemperatureModeUpdates.beginManualTemperaturePlan(scope.homeId, mode)
    ),
    getPreparedModeTargets,
    reportActivePreparation,
  })
);
