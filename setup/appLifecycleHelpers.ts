import { incPerfCounters } from '../lib/utils/perfCounters';
import { startRuntimeSpan } from '../lib/utils/runtimeTrace';
import { startStartupHeapStep } from '../lib/diagnostics/startupHeapSteps';
import { normalizeError } from '../lib/utils/errorUtils';
import {
  type AppContext,
  requireInitializedAppContext,
} from '../lib/app/appContext';
import type { GridTariffOwner } from '../lib/tariff/gridTariffOwner';
import { retireLegacyPlanStatusKeys } from '../lib/plan/planStatusRegistry';
import { unsetRetiredSettingsKeys } from '../lib/store/retiredSettingsKeys';
import { migrateManagedDevices } from './appManagedDeviceMigration';
import { runBootMigrations } from './appBootMigrations';

import type { AppRuntimeHandles } from './appRuntimeHandles';
import { bindRuntimeUserObjectives } from './appInit/runtimeUserObjectives';

/** The boot's settings migrations, in order, before any step reads the keys they move. */
export function runStartupSettingsMigrations(homey: AppContext['homey']): void {
  migrateManagedDevices({ homey });
  runBootMigrations({ homey });
  // Nothing to import: a status is a fact of the run that publishes it.
  retireLegacyPlanStatusKeys(homey.settings);
  unsetRetiredSettingsKeys(homey.settings);
}

export function migrateStartupSettingsAndBindGoals(ctx: AppContext, handles: AppRuntimeHandles): void {
  runStartupSettingsMigrations(ctx.homey);
  handles.userObjectives = bindRuntimeUserObjectives(ctx, ctx.getUserdataDatabase());
}

/** Shutdown flush for the daily-budget state blob; never throws into `onUninit`. */
export function flushDailyBudgetStateOnUninit(ctx: AppContext): void {
  try {
    ctx.dailyBudgetService?.persistState('runtime', Date.now());
  } catch (error) {
    ctx.getStructuredLogger('daily_budget').error({
      event: 'daily_budget_state_shutdown_flush_failed',
      err: normalizeError(error),
    });
  }
}

const runBackgroundTask = (
  label: string,
  work: () => void | Promise<void>,
  logError?: (label: string, error: Error) => void,
): void => {
  const stopSpan = startRuntimeSpan(label);
  void Promise.resolve()
    .then(work)
    .catch((error) => {
      if (typeof logError === 'function') {
        logError(label, normalizeError(error));
      }
    })
    .finally(() => {
      stopSpan();
    });
};

const scheduleBackgroundTask = (
  label: string,
  work: () => void | Promise<void>,
  logError?: (label: string, error: Error) => void,
  options?: {
    delayMs?: number;
    timerName?: string;
    ctx?: Pick<AppContext, 'timers'>;
  },
): void => {
  const { delayMs = 0, timerName = label, ctx } = options ?? {};
  if (delayMs <= 0) {
    runBackgroundTask(label, work, logError);
    return;
  }
  const timeout = setTimeout(() => {
    ctx?.timers.clear(timerName);
    runBackgroundTask(label, work, logError);
  }, delayMs);
  ctx?.timers.registerTimeout(timerName, timeout);
  (timeout as { unref?: () => void }).unref?.();
};

const runStep = async (
  label: string,
  work: () => void | Promise<void>,
): Promise<void> => {
  const stopSpan = startRuntimeSpan(`startup_service(${label})`);
  const stopHeapStep = startStartupHeapStep(label);
  try {
    await work();
  } finally {
    stopHeapStep();
    stopSpan();
  }
};

export const runStartupStep = async <T>(
  label: string,
  work: () => T | Promise<T>,
  onError?: (label: string, error: Error) => void,
): Promise<T> => {
  const stopSpan = startRuntimeSpan(`startup_step(${label})`);
  const stopHeapStep = startStartupHeapStep(label);
  try {
    return await work();
  } catch (error) {
    const normalizedError = normalizeError(error);
    if (typeof onError === 'function') {
      onError(label, normalizedError);
    }
    throw normalizedError;
  } finally {
    stopHeapStep();
    stopSpan();
  }
};

export async function startAppServices(
  ctx: AppContext, gridTariffOwner: Pick<GridTariffOwner, 'start'>,
): Promise<void> {
  requireInitializedAppContext(ctx);
  const appContext = ctx;
  const { dailyBudgetService, planService, priceCoordinator } = appContext;
  const {
    logStartupStepFailure: logError,
    snapshotPlanBootstrapDelayMs = 0,
    overheadTokenDelayMs = 0,
    runSnapshotPlanBootstrapInBackground = true,
    runPriceBootstrapInBackground = true,
  } = {
    logStartupStepFailure: (label: string, error: Error) => {
      ctx.getStructuredLogger('startup').error({
        event: 'startup_background_task_failed',
        reasonCode: 'startup_background_task_failed',
        taskLabel: label,
        err: normalizeError(error),
      });
    },
    ...appContext.startupBootstrap,
  };
  await runStep('hydratePowerTracker', async () => appContext.hydratePowerTracker());
  await runStep('loadPriceOptimizationSettings', async () => priceCoordinator.loadPriceOptimizationSettings());
  scheduleBackgroundTask(
    'startup_update_overhead_token',
    () => appContext.updateOverheadToken(),
    logError,
    { delayMs: overheadTokenDelayMs, timerName: 'startupUpdateOverheadToken', ctx: appContext },
  );
  appContext.registerFlowCards();
  appContext.registerWidgetSettings();
  appContext.snapshotHelpers.startPeriodicSnapshotRefresh();
  appContext.homeyEnergyHelpers.start();
  appContext.generationPollSource.start();
  gridTariffOwner.start(appContext.timers, (change) => {
    if (change.power) appContext.loadCapacitySettings();
    if (change.energy) priceCoordinator.updateCombinedPrices();
    dailyBudgetService.updateState({ forcePlanRebuild: true, persistReason: 'manual' });
  });
  priceCoordinator.startPriceRefresh();
  appContext.deviceManager.meterInventory.expectBootstrap();
  const bootstrapSnapshotAndPlan = async (): Promise<void> => {
    let snapshotRefreshSucceeded = false;
    try {
      // updateState is synchronous and reads capacity settings, power tracker,
      // and combined prices; wrap inside the try so a throw here still
      // releases the gate and lets startup continue past the 5s bound.
      dailyBudgetService.updateState({ refreshObservedStats: false });
      await appContext.refreshTargetDevicesSnapshot({ fast: true, recordHomeyEnergySample: false });
      snapshotRefreshSucceeded = true;
    } finally {
      appContext.deviceManager.meterInventory.finishBootstrap();
      // Release the warmup gate as soon as the snapshot attempt completes,
      // success or failure. Releasing on failure prevents startup from
      // hanging on the gate's bounded timeout when the snapshot fetch threw
      // synchronously — the next periodic refresh will retry. Per
      // `feedback_homey_sdk_unreliable` a failed snapshot does not touch
      // persisted state; we only unblock the planner so it can proceed
      // (with an empty snapshot, the next rebuild after a successful refresh
      // will produce a valid horizon plan).
      if (snapshotRefreshSucceeded) {
        appContext.snapshotWarmupGate.release('snapshot_ready');
      } else {
        appContext.snapshotWarmupGate.release('timeout');
      }
    }
    // The meter's queued rebuild already sees an on-time snapshot. If the
    // gate timed out first, rebuild against the now-populated inventory.
    // The synchronous test boot starts with the gate released as a timeout.
    if (appContext.snapshotWarmupGate.getReleaseReason() !== 'timeout') return;
    incPerfCounters([
      'plan_rebuild_requested_total',
      'plan_rebuild_requested.startup_total',
    ]);
    await planService.rebuildPlanFromCache('startup_snapshot_bootstrap');
  };
  const bootstrapPricePipeline = async (): Promise<void> => {
    await priceCoordinator.refreshSpotPrices();
    await priceCoordinator.refreshGridTariffData();
  };

  if (runSnapshotPlanBootstrapInBackground) {
    scheduleBackgroundTask(
      'startup_snapshot_and_plan_bootstrap',
      bootstrapSnapshotAndPlan,
      logError,
      {
        delayMs: snapshotPlanBootstrapDelayMs,
        timerName: 'startupSnapshotAndPlanBootstrap',
        ctx: appContext,
      },
    );
  } else {
    await runStep('startupSnapshotPlanBootstrap', bootstrapSnapshotAndPlan);
  }

  if (runPriceBootstrapInBackground) {
    runBackgroundTask('startup_price_bootstrap', bootstrapPricePipeline, logError);
    return;
  }

  await runStep('startupPriceBootstrap', bootstrapPricePipeline);
}
