import type { UserObjectiveSourceHost } from './runtimeUserObjectives';
import type { MainTaskEvaluationSource } from './taskEvaluationSource';
import type { InitializedAppContext } from '../../lib/app/appContext';
import { normalizeError } from '../../lib/utils/errorUtils';
import type { TimerRegistry } from '../../lib/utils/timerRegistry';
import type { BackgroundTasksController } from '../backgroundTasksController';
import type { AppRuntimeHandles } from '../appRuntimeHandles';
import { createDeferredObjectiveLifecycleEmitter } from './deferredObjectiveLifecycle';
import { startBackgroundCollectors } from './startBackgroundCollectors';
import { wireBudgetPrice } from './wireBudgetPrice';
import { wireContinuousBatteryPlan } from './wireContinuousBatteryPlan';
import type { AppPowerTracker } from '../appPowerTracker';
import { createTaskReservationSource } from './createTaskReservationSource';
import { createChargerTargetEvCharge } from './createChargerTargetEvCharge';
import { wireCurtailmentSurplus } from './wireCurtailmentSurplus';
import { SOLAR_FORECAST_DIAGNOSTICS_INTERVAL_MS } from '../../lib/diagnostics/solarForecastDiagnostics';
import { startSoleMeterAdoption } from '../soleMeterAdoption';
import { wireAppliancePrograms } from './wireAppliancePrograms';
export { startCapacityMarketDefault } from '../capacityMarketDefault';
export { startExportPriceMarketDefault } from '../exportPriceMarketDefault';
export { markSetupMessagePending } from '../../lib/diagnostics/setupMessagePrompt';

const NATIVE_WIRING_REQUERY_INTERVAL_MS = 30 * 60 * 1000;
// The price, solar and device timers also count from boot, in multiples of five
// minutes. Starting this one off that grid keeps the Flow read out of their burst.
// The hourly power history prune runs four minutes after it (`homeTrackerPersistence`).
const NATIVE_WIRING_REQUERY_OFFSET_MS = 3 * 60 * 1000;

/**
 * The background work that starts once ordered startup has finished. The
 * collectors it starts are handed to the app's runtime handles, which stop
 * them at uninit.
 */
export const startPostStartupBackgroundTasks = (
  ctx: InitializedAppContext & UserObjectiveSourceHost,
  taskEvaluationSource: MainTaskEvaluationSource,
  backgroundTasks: BackgroundTasksController,
  timers: TimerRegistry,
  handles: AppRuntimeHandles,
  subscribeDeviceSnapshotCommitted: (listener: () => void) => void,
  powerTracker: AppPowerTracker,
): void => {
  // Name the whole-home meter for an install that has none chosen, when Homey
  // Energy lists exactly one. Self-delaying, so it runs after the settings
  // handlers are wired and reacts like an owner's pick would.
  startSoleMeterAdoption(ctx.homey, timers, ctx.getTrackerStore(), () => ctx.mainTracker.getState().lastTimestamp);
  const collectors = startBackgroundCollectors(
    ctx,
    (collectorCtx) => backgroundTasks.startWeatherCollector(collectorCtx),
    (dateKey) => powerTracker.readDailyKwh(dateKey, ctx.getTimeZone()),
  );
  // eslint-disable-next-line functional/immutable-data, no-param-reassign -- the composition root's handles
  handles.backgroundCollectors = collectors;
  const captureSolarForecasts = (): void => { void collectors.solarForecastDiagnostics.captureEvening(); };
  timers.registerInterval(
    'solarForecastDiagnostics',
    setInterval(captureSolarForecasts, SOLAR_FORECAST_DIAGNOSTICS_INTERVAL_MS),
  );
  captureSolarForecasts();
  // A committed snapshot can make Homey's solar forecast applicable or
  // inapplicable. The controller owns the transition latch, so routine device
  // polls do not fetch forecasts; wiring only connects the snapshot fact.
  subscribeDeviceSnapshotCommitted(
    () => { void collectors.homeySolarForecast.refreshEligibility(); },
  );
  // The collector factory constructs one live selector for all forecast consumers.
  const { getSelectedPvForecast } = collectors;
  wireBudgetPrice(ctx, (ms) => getSelectedPvForecast().forecast([ms])[0]?.generationKwh);
  wireContinuousBatteryPlan(
    ctx,
    createTaskReservationSource(ctx, taskEvaluationSource),
    getSelectedPvForecast,
    taskEvaluationSource.getPrioritiesForDevices,
    taskEvaluationSource.deviceHourlyEnergy,
    createChargerTargetEvCharge(taskEvaluationSource),
  );
  // Provenance for the settings UI's Solar forecast section — read from the
  // live selector so the UI can never disagree with what planning consumes.
  // Both availability flags ask the producer whether it can answer for the
  // hours AHEAD, never whether it merely holds a model: a fit restored from
  // persistence with no forward irradiance forecasts nothing, and the section
  // would have claimed planning was using it.
  // eslint-disable-next-line functional/immutable-data, no-param-reassign
  ctx.getPvForecastSourceUiStatus = () => ({
    kind: 'selected',
    activeSource: getSelectedPvForecast().sourceId,
    homeyForecastAvailable: collectors.homeySolarForecast.source.hasUsefulForecast(Date.now()),
    learnedForecastAvailable: collectors.pvForecast.service.hasForwardForecast(Date.now()),
  });
  const recomputeCombinedPrices = (): void => {
    try {
      ctx.priceCoordinator.updateCombinedPrices();
    } catch (error) {
      ctx.getStructuredLogger('solar').warn({
        event: 'pv_forecast_price_recompute_failed',
        err: normalizeError(error),
      });
    }
  };
  collectors.pvForecast.setOnRefreshed(recomputeCombinedPrices);
  // Registered AFTER wireBudgetPrice for the same reason as the learned hook:
  // a completion must never trigger a combined-prices recompute before the
  // planning-price inputs exist. Fresh (or vanished) Homey points can change
  // the forecast the planning price reads, so the hook keeps the persisted
  // planning price current.
  collectors.homeySolarForecast.setOnRefreshed(recomputeCombinedPrices);
  const curtailment = wireCurtailmentSurplus(ctx, getSelectedPvForecast);
  // AppContext exposes these optional late-bound runtime seams by mutation.
  // eslint-disable-next-line functional/immutable-data, no-param-reassign
  ctx.recordCurtailmentSample = (netW, generationW, nowMs) => (
    curtailment.recordSample(netW, generationW, nowMs)
  );
  // eslint-disable-next-line functional/immutable-data, no-param-reassign
  ctx.getCurtailedSurplusKw = () => curtailment.getCurtailedSurplusKw(Date.now());
  // eslint-disable-next-line functional/immutable-data, no-param-reassign
  ctx.canContributeCurtailmentSurplus = () => curtailment.canContributeSurplus();
  backgroundTasks.startDeferredObjectiveLifecycleClock(
    createDeferredObjectiveLifecycleEmitter(
      ctx, taskEvaluationSource,
      (nowMs) => handles.userGoals?.tick(nowMs) ?? false,
    ),
  );
  // eslint-disable-next-line functional/immutable-data, no-param-reassign -- the composition root's handles
  handles.appliancePrograms = wireAppliancePrograms(ctx, timers);
  ctx.builtInControlFlowConflicts.runBackgroundScan('startup');
  // A device that loads after a scan gets its Flow decision from the Flows
  // that scan accepted; the owner decides whether anything changed.
  subscribeDeviceSnapshotCommitted(() => ctx.builtInControlFlowConflicts.recheckAfterDeviceListChange());
  const requery = (): void => ctx.builtInControlFlowConflicts.runBackgroundScan('scheduled');
  timers.registerTimeout('nativeWiringRequery', setTimeout(() => {
    timers.registerInterval('nativeWiringRequery', setInterval(requery, NATIVE_WIRING_REQUERY_INTERVAL_MS));
    requery();
  }, NATIVE_WIRING_REQUERY_INTERVAL_MS + NATIVE_WIRING_REQUERY_OFFSET_MS));
};
