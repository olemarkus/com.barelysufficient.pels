import type { AppContext } from '../../lib/app/appContext';
import { ObservedTemperatureModeUpdates } from '../../lib/home/observedTemperatureModeUpdates';
import type { ResolveOperatingModeForDevice } from '../../lib/home/homeModeDeviceRead';
import type { HomeRuntimeRegistry } from '../homeRuntime/homeRuntimeRegistry';
import { resolveHomeIdForModeCatalogSeed } from '../homeRuntime/homeOperatingMode';
import { bindTemporaryTemperatureRead } from './temperatureSetpointsSeam';
import type { AppServiceWiringDeps } from '../appServiceWiring';
import type { MainHomeScope } from '../homeRuntime/homeScope';
import { bindPreparedTemperatureAuthorization } from './modePreparationRuntime';
export { bindCurrentPreparedModeTargets, bindPreparationObjectiveWrites } from './modePreparationRuntime';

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
    (deviceId) => resolveHomeIdForModeCatalogSeed(ctx, deviceId),
  );
}

export function bindMainObservedTemperatureModeUpdates(
  deps: AppServiceWiringDeps,
  scope: MainHomeScope,
  isDeviceLimited: (deviceId: string) => boolean,
): ObservedTemperatureModeUpdates {
  const { ctx, handles } = deps;
  const readPreparedTemperatureC: AppServiceWiringDeps['readPreparedTemperatureC'] = (deviceId) => {
    if (handles.userObjectives?.kind === 'legacy') return deps.readPreparedTemperatureC(deviceId);
    return handles.modePreparationGoals?.readFixedStartTargets(ctx.getNow().getTime()).get(deviceId)?.targetC ?? null;
  };
  return createObservedTemperatureModeUpdates(
    deps.ctx, deps.resolveOperatingModeForDevice, () => deps.handles.homeRuntimeRegistry?.getLiveBundles() ?? [],
    isDeviceLimited, bindPreparedTemperatureAuthorization(
      ctx, scope.readPreparedTemperatureC, readPreparedTemperatureC,
    ),
  );
}
