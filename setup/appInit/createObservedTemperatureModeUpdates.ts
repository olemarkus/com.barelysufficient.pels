import type { AppContext } from '../../lib/app/appContext';
import { ObservedTemperatureModeUpdates } from '../../lib/home/observedTemperatureModeUpdates';
import { resolveHomeIdForModeCatalogSeed, type ResolveOperatingModeForDevice } from '../../lib/home/homeModeDeviceRead';
import type { HomeRuntimeRegistry } from '../homeRuntime/homeRuntimeRegistry';
import { bindTemporaryTemperatureRead } from './temperatureSetpointsSeam';
import type { AppServiceWiringDeps } from '../appServiceWiring';
import type { MainHomeScope } from '../homeRuntime/homeScope';
import { bindTaskTemperatureAuthorization } from './modePreparationRuntime';
export { bindCurrentPreparedModeTargets } from './modePreparationRuntime';

export function createObservedTemperatureModeUpdates(
  ctx: AppContext,
  resolveOperatingModeForDevice: ResolveOperatingModeForDevice,
  getAreaCatalogs: () => ReturnType<HomeRuntimeRegistry['getLiveBundles']>,
  isDeviceLimited: (deviceId: string) => boolean,
  readTaskTemperatureC: (deviceId: string) => number | null,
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
    bindTemporaryTemperatureRead(ctx.homey.settings, () => ctx.getNow()),
    readTaskTemperatureC,
    (deviceId) => resolveHomeIdForModeCatalogSeed(ctx.homeMembership, deviceId),
  );
}

export function bindMainObservedTemperatureModeUpdates(
  deps: AppServiceWiringDeps,
  scope: MainHomeScope,
  isDeviceLimited: (deviceId: string) => boolean,
): ObservedTemperatureModeUpdates {
  const { ctx, handles } = deps;
  const readFixedStartTargetC = (deviceId: string): number | null => (
    handles.userGoals?.readPreparationGoals()?.readFixedStartTargets(ctx.getNow().getTime())
      .get(deviceId)?.targetC ?? null
  );
  return createObservedTemperatureModeUpdates(
    deps.ctx, deps.homeModeCatalog.resolveOperatingModeForDevice,
    () => deps.handles.homeRuntimeRegistry?.getLiveBundles() ?? [],
    isDeviceLimited, bindTaskTemperatureAuthorization(
      ctx, scope.readTaskTemperatureC, readFixedStartTargetC,
    ),
  );
}
