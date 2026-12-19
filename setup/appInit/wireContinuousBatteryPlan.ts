import type { InitializedAppContext } from '../../lib/app/appContext';
import { MAIN_HOME_ID } from '../../packages/shared-domain/src/settings/settingsKeys';
import { ContinuousBatteryPlanService } from '../../lib/battery/continuousBatteryPlanService';
import {
  createContinuousBatteryPlanSource, type ContinuousBatteryHorizonSources,
} from '../../lib/battery/continuousBatteryHorizon';
import type { TaskReservationSource } from '../../lib/ports/taskReservations';
import { ManagedLoadForecaster } from '../../lib/loadForecast/managedLoadForecast';
import type { DeviceHourlyEnergySource } from '../../lib/ports/deviceHourlyEnergy';
import { SurplusOnlyLoadReader } from '../../lib/planInput/surplusOnlyLoads';
import type { EvChargeEnergySource } from '../../lib/ports/evChargeEnergy';
import { createPlanInputProjectionSource } from './planInputDeviceProjection';
import { requireBatteryControl, requireHomeMembership } from './contextGuards';
import { readPlanningCeilingSchedule } from './scheduledPowerLimits';

/** The selector is ready here; setup only connects the source and owner. */
export function wireContinuousBatteryPlan(
  ctx: InitializedAppContext,
  taskReservations: TaskReservationSource,
  getSolarForecast: ContinuousBatteryHorizonSources['getSolarForecast'],
  getPrioritiesForDevices: ContinuousBatteryHorizonSources['getPrioritiesForDevices'],
  deviceHourlyEnergy: DeviceHourlyEnergySource,
  evChargeEnergy: EvChargeEnergySource,
): void {
  requireHomeMembership(ctx);
  const source = createContinuousBatteryPlanSource({
    getNowMs: () => ctx.getNow().getTime(),
    priceOnly: {
      generation: () => {
        const mode = ctx.planService.getOperatingMode();
        return mode?.mode === 'price_only' ? mode.generation : null;
      },
      timeZone: () => ctx.getTimeZone(),
    },
    // Membership exists for the active lifetime; runUninit clears it before
    // retained settings readers are detached, when no devices is intentional.
    getDevices: () => ctx.homeMembership?.filterDevicesForHome(ctx.getDeviceSurfaces(), MAIN_HOME_ID) ?? [],
    getControl: () => requireBatteryControl(ctx),
    isBatteryPowerLimitEnabled: (deviceId) => ctx.deviceControlSettings.isBatteryPowerLimitEnabled(deviceId),
    getPrioritiesForDevices,
    getPriceTimeline: () => ctx.priceCoordinator.getPriceTimeline(),
    getPlanningCeiling: (nowMs) => readPlanningCeilingSchedule(ctx, nowMs),
    taskReservations,
    managedLoad: new ManagedLoadForecaster(deviceHourlyEnergy, taskReservations, new SurplusOnlyLoadReader(
      createPlanInputProjectionSource(ctx),
      () => ctx.priceOptimizationSettings,
      ctx.deviceControlHelpers,
    ), evChargeEnergy),
    solarScope: ctx.batterySolarScope,
    getSolarForecast,
    getBackgroundForecast: (hourStartMs) => ctx.forecastBatteryBackground(hourStartMs),
  });
  const owner = new ContinuousBatteryPlanService(ctx.homey.settings, source);
  // eslint-disable-next-line no-param-reassign, functional/immutable-data -- composition-root owner reads
  ctx.readContinuousBatteryPlan = (deviceId) => owner.read(deviceId);
  // eslint-disable-next-line no-param-reassign, functional/immutable-data -- composition-root owner reads
  ctx.hasEnabledContinuousBatteryPlan = () => owner.hasEnabledPlan();
}
