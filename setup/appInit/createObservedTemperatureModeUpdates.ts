import type { AppContext } from '../../lib/app/appContext';
import { ObservedTemperatureModeUpdates } from '../../lib/home/observedTemperatureModeUpdates';
import type { ResolveOperatingModeForDevice } from '../../lib/home/homeModeDeviceRead';
import type { HomeRuntimeRegistry } from '../homeRuntime/homeRuntimeRegistry';
import { bindSmartTaskInProgressRead } from './smartTaskHomeScope';
import { resolveHomeIdForModeCatalogSeed } from '../homeRuntime/homeOperatingMode';
import { bindTemporaryTemperatureRead } from './temperatureSetpointsSeam';

export function createObservedTemperatureModeUpdates(
  ctx: AppContext,
  resolveOperatingModeForDevice: ResolveOperatingModeForDevice,
  getAreaCatalogs: () => ReturnType<HomeRuntimeRegistry['getLiveBundles']>,
  isDeviceLimited: (deviceId: string) => boolean,
  readPreparedTemperatureC: (deviceId: string) => number | null,
): ObservedTemperatureModeUpdates {
  return new ObservedTemperatureModeUpdates(
    ctx.homey.settings,
    resolveOperatingModeForDevice,
    ctx.resolveManagedState.bind(ctx),
    ctx.loadCapacitySettings.bind(ctx),
    getAreaCatalogs,
    (deviceId, value) => ctx.deviceManager!.resolveTemperatureTarget(deviceId, value),
    isDeviceLimited,
    (deviceId) => ctx.getShedLimitTemperaturesC(deviceId),
    bindTemporaryTemperatureRead(ctx),
    readPreparedTemperatureC,
    bindSmartTaskInProgressRead(ctx),
    (deviceId) => resolveHomeIdForModeCatalogSeed(ctx, deviceId),
  );
}
