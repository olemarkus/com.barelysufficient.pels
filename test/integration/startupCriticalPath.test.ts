import { runStartupStep, startAppServices } from '../../setup/appLifecycleHelpers';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import { createPlanRebuildOutcome } from '../../lib/plan/planRebuildMetrics';
import type { Logger } from '../../lib/logging/logger';
import { requireInitializedAppContext, type AppContext } from '../../lib/app/appContext';
import { getHomeModeCatalogForTest, createInitializedAppContextMock } from '../helpers/appContextTestHelpers';
import { testLogger } from '../utils/testLogger';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
};

const createDeferred = <T>(): Deferred<T> => {
  let resolveRef: (value: T | PromiseLike<T>) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolveRef = resolve;
  });
  return {
    promise,
    resolve: resolveRef,
  };
};

const flushMicrotasks = async (iterations = 8): Promise<void> => {
  for (let index = 0; index < iterations; index += 1) {
    await Promise.resolve();
  }
};

const buildContext = () => {
  const startupLogger = { error: vi.fn() };
  const timers = new TimerRegistry();
  const ctx = createInitializedAppContextMock({
    timers,
    getStructuredLogger: (component: string): Logger =>
      component === 'startup' ? (startupLogger as unknown as Logger) : testLogger,
  });
  const hydratePowerTracker = vi.mocked(ctx.hydratePowerTracker);
  const loadPriceOptimizationSettings = vi.mocked(ctx.priceCoordinator!.loadPriceOptimizationSettings);
  const updateOverheadToken = vi.mocked(ctx.updateOverheadToken);
  const updateDailyBudgetState = vi.mocked(ctx.dailyBudgetService!.updateState);
  const refreshTargetDevicesSnapshot = vi.mocked(ctx.refreshTargetDevicesSnapshot);
  const registerFlowCards = vi.mocked(ctx.registerFlowCards);
  const startPeriodicSnapshotRefresh = vi.spyOn(ctx.snapshotHelpers, 'startPeriodicSnapshotRefresh')
    .mockImplementation(() => undefined);
  const startHomeyEnergy = vi.spyOn(ctx.homeyEnergyHelpers, 'start').mockImplementation(() => undefined);
  const refreshSpotPrices = vi.mocked(ctx.priceCoordinator!.refreshSpotPrices);
  const refreshGridTariffData = vi.mocked(ctx.priceCoordinator!.refreshGridTariffData);
  const tariff = { start: vi.fn<Parameters<typeof startAppServices>[1]['start']>() };
  const startPriceRefresh = vi.mocked(ctx.priceCoordinator!.startPriceRefresh);
  const rebuildPlanFromCache = vi.mocked(ctx.planService!.rebuildPlanFromCache);

  hydratePowerTracker.mockImplementation(() => undefined);
  loadPriceOptimizationSettings.mockImplementation(() => undefined);
  updateOverheadToken.mockImplementation(async () => undefined);
  updateDailyBudgetState.mockImplementation(() => undefined);
  refreshTargetDevicesSnapshot.mockImplementation(async () => undefined);
  registerFlowCards.mockImplementation(() => undefined);
  refreshSpotPrices.mockImplementation(async () => undefined);
  refreshGridTariffData.mockImplementation(async () => undefined);
  startPriceRefresh.mockImplementation(() => undefined);
  rebuildPlanFromCache.mockImplementation(async () => createPlanRebuildOutcome(false));
  getHomeModeCatalogForTest(ctx).setOperatingMode('Home');
  ctx.lastNotifiedOperatingMode = 'Away';

  return {
    startupLogger,
    hydratePowerTracker,
    loadPriceOptimizationSettings,
    updateOverheadToken,
    updateDailyBudgetState,
    refreshTargetDevicesSnapshot,
    rebuildPlanFromCache,
    registerFlowCards,
    startPeriodicSnapshotRefresh,
    startHomeyEnergy,
    refreshSpotPrices,
    refreshGridTariffData,
    startPriceRefresh,
    tariff,
    timers,
    ctx,
  };
};

describe('startup critical path perf guardrails', () => {
  it('connects tariff refresh before price refresh and recombines both consumers on changes', async () => {
    const { ctx, startPriceRefresh, tariff } = buildContext();
    const startTariff = tariff.start;
    await startAppServices(ctx, tariff);
    expect(startTariff).toHaveBeenCalledTimes(1);
    expect(startTariff.mock.invocationCallOrder[0]).toBeLessThan(startPriceRefresh.mock.invocationCallOrder[0]);
    const [, changed] = startTariff.mock.calls[0];
    vi.mocked(ctx.loadCapacitySettings).mockClear();
    vi.mocked(ctx.priceCoordinator.updateCombinedPrices).mockClear();
    vi.mocked(ctx.dailyBudgetService.updateState).mockClear();
    changed({ power: true, energy: true });
    expect(ctx.loadCapacitySettings).toHaveBeenCalledTimes(1);
    expect(ctx.priceCoordinator.updateCombinedPrices).toHaveBeenCalledTimes(1);
    expect(ctx.dailyBudgetService.updateState).toHaveBeenCalledTimes(1);
  });

  it('runs baseline startup hooks', async () => {
    const params = buildContext();
    await startAppServices(params.ctx, params.tariff);
    await flushMicrotasks();

    expect(params.hydratePowerTracker).toHaveBeenCalledTimes(1);
    expect(params.hydratePowerTracker).toHaveBeenCalledWith();
    expect(params.loadPriceOptimizationSettings).toHaveBeenCalledTimes(1);
    expect(params.updateOverheadToken).toHaveBeenCalledTimes(1);
    expect(params.updateDailyBudgetState).toHaveBeenCalledTimes(1);
    expect(params.registerFlowCards).toHaveBeenCalledTimes(1);
    expect(params.startPeriodicSnapshotRefresh).toHaveBeenCalledTimes(1);
    expect(params.startHomeyEnergy).toHaveBeenCalledTimes(1);
    expect(params.startPriceRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not block startup completion on initial snapshot and plan rebuild', async () => {
    const params = buildContext();
    const refreshSnapshotGate = createDeferred<void>();
    const rebuildPlanGate = createDeferred<void>();

    params.refreshTargetDevicesSnapshot.mockImplementation(() => refreshSnapshotGate.promise);
    params.rebuildPlanFromCache.mockImplementation(async () => {
      await rebuildPlanGate.promise;
      return createPlanRebuildOutcome(false);
    });

    const startupPromise = startAppServices(params.ctx, params.tariff);
    let settled = false;
    startupPromise.then(() => {
      settled = true;
    });

    try {
      await flushMicrotasks();
      expect(params.registerFlowCards).toHaveBeenCalledTimes(1);
      expect(params.startPeriodicSnapshotRefresh).toHaveBeenCalledTimes(1);
      expect(params.startPriceRefresh).toHaveBeenCalledTimes(1);
      expect(settled).toBe(true);
    } finally {
      refreshSnapshotGate.resolve(undefined);
      rebuildPlanGate.resolve(undefined);
      await startupPromise;
      expect(params.rebuildPlanFromCache).toHaveBeenCalledTimes(1);
    }
  });

  it('defers snapshot and plan bootstrap when delay is configured', async () => {
    vi.useFakeTimers();
    const params = buildContext();
    const callOrder: string[] = [];

    params.refreshTargetDevicesSnapshot.mockImplementation(async () => {
      callOrder.push('refresh');
    });
    params.rebuildPlanFromCache.mockImplementation(async () => {
      callOrder.push('rebuild');
      return createPlanRebuildOutcome(false);
    });

    try {
      params.ctx.startupBootstrap = { snapshotPlanBootstrapDelayMs: 100 };
      await startAppServices(params.ctx, params.tariff);
      await flushMicrotasks();
      expect(callOrder).toEqual([]);
      expect(params.updateDailyBudgetState).not.toHaveBeenCalled();

      vi.advanceTimersByTime(99);
      await flushMicrotasks();
      expect(callOrder).toEqual([]);
      expect(params.updateDailyBudgetState).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(params.updateDailyBudgetState).toHaveBeenCalledTimes(1);
      expect(params.refreshTargetDevicesSnapshot).toHaveBeenCalledWith({ fast: true, recordHomeyEnergySample: false });
      expect(callOrder).toEqual(['refresh', 'rebuild']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('registers delayed startup timers so uninit can cancel them and clears them after firing', async () => {
    vi.useFakeTimers();
    const params = buildContext();

    try {
      params.ctx.startupBootstrap = {
        snapshotPlanBootstrapDelayMs: 100,
        overheadTokenDelayMs: 200,
      };

      await startAppServices(params.ctx, params.tariff);

      expect(params.timers.has('startupSnapshotAndPlanBootstrap')).toBe(true);
      expect(params.timers.has('startupUpdateOverheadToken')).toBe(true);

      vi.advanceTimersByTime(100);
      await flushMicrotasks();

      expect(params.timers.has('startupSnapshotAndPlanBootstrap')).toBe(false);
      expect(params.timers.has('startupUpdateOverheadToken')).toBe(true);

      params.timers.clearAll();
      vi.advanceTimersByTime(100);
      await flushMicrotasks();

      expect(params.updateOverheadToken).not.toHaveBeenCalled();
      expect(params.timers.has('startupUpdateOverheadToken')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('schedules overhead token update only once without delay', async () => {
    const params = buildContext();
    await startAppServices(params.ctx, params.tariff);
    await flushMicrotasks();
    expect(params.updateOverheadToken).toHaveBeenCalledTimes(1);
  });

  it('captures synchronous throws from background tasks', async () => {
    const params = buildContext();
    const error = new Error('sync boom');
    params.updateOverheadToken.mockImplementation(() => {
      throw error;
    });

    await expect(startAppServices(params.ctx, params.tariff)).resolves.toBeUndefined();
    await flushMicrotasks();

    expect(params.startupLogger.error).toHaveBeenCalledWith(expect.objectContaining({
      event: 'startup_background_task_failed',
      taskLabel: 'startup_update_overhead_token',
      err: error,
    }));
  });

  it.each([
    ['dailyBudgetService', 'DailyBudgetService'],
    ['deviceDiagnosticsService', 'DeviceDiagnosticsService'],
    ['priceCoordinator', 'PriceCoordinator'],
    ['deviceManager', 'DeviceTransport'],
    ['planEngine', 'PlanEngine'],
    ['planService', 'PlanService'],
    ['snapshotWarmupGate', 'SnapshotWarmupGate'],
  ] as const)('refuses the live phase without %s', (serviceKey, serviceName) => {
    const ctx: AppContext = buildContext().ctx;
    Reflect.deleteProperty(ctx, serviceKey);

    expect(() => requireInitializedAppContext(ctx)).toThrow(`${serviceName} must be initialized`);
  });

  it('invokes startup-step failure hooks before rethrowing', async () => {
    const error = new Error('startup boom');
    const onError = vi.fn();

    await expect(runStartupStep('initPriceCoordinator', () => {
      throw error;
    }, onError)).rejects.toBe(error);

    expect(onError).toHaveBeenCalledWith('initPriceCoordinator', error);
  });

  it('normalizes non-Error startup-step failures before logging and rethrowing', async () => {
    const onError = vi.fn();

    const rejection = runStartupStep('initPriceCoordinator', () => {
      throw 'startup boom';
    }, onError).catch((error: unknown) => error);

    const error = await rejection;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('startup boom');
    expect(onError).toHaveBeenCalledWith('initPriceCoordinator', error);
  });

  it('does not block startup completion on long-running price pipeline bootstrap', async () => {
    const params = buildContext();
    const refreshSpotGate = createDeferred<void>();
    const refreshTariffGate = createDeferred<void>();

    params.refreshSpotPrices.mockImplementation(() => refreshSpotGate.promise);
    params.refreshGridTariffData.mockImplementation(() => refreshTariffGate.promise);

    const startupPromise = startAppServices(params.ctx, params.tariff);
    let settled = false;
    startupPromise.then(() => {
      settled = true;
    });

    try {
      await flushMicrotasks();
      expect(params.registerFlowCards).toHaveBeenCalledTimes(1);
      expect(params.startPeriodicSnapshotRefresh).toHaveBeenCalledTimes(1);
      expect(params.startPriceRefresh).toHaveBeenCalledTimes(1);
      expect(settled).toBe(true);
    } finally {
      refreshSpotGate.resolve(undefined);
      refreshTariffGate.resolve(undefined);
      await startupPromise;
    }
  });
});
