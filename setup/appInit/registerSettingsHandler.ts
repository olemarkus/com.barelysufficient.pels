import { DailyBudgetSettingsReactions } from '../../lib/dailyBudget/dailyBudgetSettingsReactions';
import { DeviceOverridePlanInputs } from '../../lib/overrides/deviceOverrides';
import { attachDevicePowerHistory } from './attachDevicePowerHistory';
import type { AppContext } from '../../lib/app/appContext';
import { createSettingsHandler } from '../../lib/utils/settingsHandlers';
import { attachSettingsHandler } from '../../lib/utils/settingsHandlerListeners';
import type { HomeRuntimeRegistry } from '../homeRuntime/homeRuntimeRegistry';
import {
  requireBatteryControl,
  requireDailyBudgetService,
  requireExternalOffHold,
  requirePlanService,
  requirePriceCoordinator,
} from './contextGuards';
import { buildHomeRuntimeSettingsHooks } from './wireHomeRuntimeRegistry';
import { startSoleMeterAdoption } from '../soleMeterAdoption';

/**
 * Listen for settings writes and dispatch them to their handlers. Home-runtime
 * hooks are lazy over `getHomeRuntimeRegistry`: the registry is built after this
 * step, and until then a suffixed write is dropped here and absorbed by the
 * registry's boot-time reconcile. Returns the listener teardown.
 */
// eslint-disable-next-line max-params -- Direct wiring hooks, not an argument bag.
export function registerSettingsHandler(
  ctx: AppContext,
  getHomeOperatingMode: () => string,
  persistFilledModeTargets: () => void,
  getHomeRuntimeRegistry: () => HomeRuntimeRegistry | undefined,
  requestMainAuthorityRecovery: (timing?: 'scheduled' | 'immediate') => void,
  observeOwnershipConfigurationChanged: () => void,
  onPvForecastSourceObserved: () => void,
  syncGridTariffSelection: () => void,
  onApplianceSettingsObserved: () => void,
): (() => void) {
  const planService = requirePlanService(ctx);
  const dailyBudgetService = requireDailyBudgetService(ctx);
  const batteryControl = requireBatteryControl(ctx);
  const externalOffHold = requireExternalOffHold(ctx);
  const homeRuntimeHooks = buildHomeRuntimeSettingsHooks(getHomeRuntimeRegistry);
  const settingsHandler = createSettingsHandler({
    homey: ctx.homey,
    ...homeRuntimeHooks,
    onHomeRuntimePowerSourceObserved: () => {
      // The tracker owns retry when this immediate safety write fails.
      ctx.mainTracker.resetFreshness();
      homeRuntimeHooks.onHomeRuntimePowerSourceObserved();
    },
    onTemperatureControlPolicyObserved: () => ctx.deviceControlSettings.reloadTemperatureControlPolicy(),
    onHomeyEnergyMeterObserved: () => {
      // Reset before the old poll is invalidated; either way no old sample can
      // be joined to the new meter, and a failed safety write retries in-place.
      ctx.mainTracker.resetFreshness();
      ctx.homeyEnergyHelpers.invalidate();
      startSoleMeterAdoption(
        ctx.homey, ctx.timers, ctx.getTrackerStore(), () => ctx.mainTracker.getState().lastTimestamp,
      );
    },
    onPvForecastSourceObserved,
    onApplianceSettingsObserved,
    onMainMeterSelectionObserved: () => requestMainAuthorityRecovery(),
    onHomeOwnershipConfigurationObserved: observeOwnershipConfigurationChanged,
    // Lazy read on purpose: the membership service is assigned by a separate
    // wiring step, and the handler must tolerate a context without it.
    recomputeHomeMembership: () => {
      ctx.homeMembership?.recompute();
      // Apply the current generation after the serialized semantic recompute.
      requestMainAuthorityRecovery('immediate');
    },
    loadCapacitySettings: ctx.loadCapacitySettings,
    persistFilledModeTargets,
    syncGridTariffSelection: () => {
      syncGridTariffSelection();
      ctx.loadCapacitySettings();
    },
    noteCapacitySettingWritten: ctx.noteCapacitySettingWritten,
    recoverCapacitySettingsAfterSkippedWrite: ctx.recoverCapacitySettingsAfterSkippedWrite,
    deviceOverridePlanInputs: new DeviceOverridePlanInputs(ctx.homey.settings, () => ctx.getNow().getTime()),
    // The handlers name the settings SOURCE that moved; naming the trigger is
    // this seam's job, not theirs.
    rebuildPlanFromCache: async (settingsSource, scope) => {
      await planService.rebuildPlanFromCache(scope === 'price_only' ? 'price_settings' : 'settings', {
        detail: settingsSource,
      });
    },
    refreshTargetDevicesSnapshot: () => ctx.refreshTargetDevicesSnapshot(),
    getCapacitySettings: () => ctx.capacity.scalars(),
    dailyBudget: new DailyBudgetSettingsReactions(
      dailyBudgetService, (options) => ctx.updateDailyBudgetState(options), ctx.homey.settings,
      async (settingsSource) => { await planService.rebuildPlanFromCache('settings', { detail: settingsSource }); },
    ),
    priceService: requirePriceCoordinator(ctx),
    updateOverheadToken: ctx.updateOverheadToken,
    updateDebugLoggingEnabled: ctx.updateDebugLoggingEnabled,
    restartHomeyEnergyPoll: () => {
      ctx.homeyEnergyHelpers.restart();
      // The two are complementary: exactly one runs for any given source, so a
      // source change must re-evaluate both or the home ends up with neither.
      ctx.generationPollSource.restart();
    },
    reloadWeatherAdvisor: () => ctx.reloadWeatherCollector(),
    releaseDeOptedExternalOffHolds: () => { externalOffHold.releaseDeOptedHolds(); },
    reloadExpectedPowerOverrides: () => ctx.flowBacked.reloadExpectedPowerOverrides(),
    applyBatteryControlSettings: () => batteryControl.applyControlSettings(),
  });
  const detachSettings = attachSettingsHandler(
    ctx.homey.settings,
    settingsHandler,
    (key) => ctx.observedTemperatureModeUpdates.consumeSettingChange(key),
    () => ctx.notifyOperatingModeChanged(getHomeOperatingMode()),
  );
  const detachPowerHistory = attachDevicePowerHistory(
    ctx.homey.settings, ctx.flowBacked,
    () => ctx.refreshTargetDevicesSnapshot({ fast: true, emitFlowBackedRefresh: false }),
  );
  return () => {
    detachPowerHistory();
    detachSettings();
  };
}
