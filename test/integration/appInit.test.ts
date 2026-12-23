import { partialDouble } from '../helpers/partialDouble';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { controlContestsForTest } from '../helpers/controlContests';
import { withTaskDiagnosticFixture } from '../helpers/taskDiagnosticFixture';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import { inertPlanHistoryDeps, createInertEnergyDelivery } from '../helpers/deferredObjectiveWiringFixtures';
const {
  capturedPlanExecutorDeps,
  capturedEmitterDeps,
} = vi.hoisted(() => ({
  capturedPlanExecutorDeps: { current: null as null | Record<string, unknown> },
  capturedEmitterDeps: { current: null as null | Record<string, unknown> },
}));

vi.mock('../../lib/plan/planBuilder', () => ({
  PlanBuilder: class MockPlanBuilder {},
}));

vi.mock('../../lib/executor/planExecutor', () => ({
  PlanExecutor: class MockPlanExecutor {
    constructor(deps: Record<string, unknown>) {
      capturedPlanExecutorDeps.current = deps;
    }

    getLifecycleFallbackPort(): Record<string, never> { return {}; }
  },
}));

// The clock-driven smart-task lifecycle emitter now owns the disable +
// observe/watermark closures (moved out of createPlanEngine). Capture its deps
// the same way so the wiring tests below exercise them.
vi.mock('../../lib/objectives/deferredObjectives/lifecycleEmitter', () => ({
  DeferredObjectiveLifecycleEmitter: class MockEmitter {
    deps: Record<string, unknown>;

    constructor(deps: Record<string, unknown>) {
      this.deps = deps;
      capturedEmitterDeps.current = deps;
    }

    tick(): void {}
  },
}));

import {
  createDeferredObjectiveLifecycleEmitter,
  createDeferredObjectivePlanHistoryRecorder,
  createPlanEngineComposition,
  createPlanService,
} from '../../setup/appInit';
import { DeferredObjectivePlanHistoryRecorder, normalizeDeferredObjectivePlanHistory } from '../../lib/objectives/deferredObjectives';
import { createPlanHistoryStore } from '../../lib/objectives/deferredObjectives/planHistoryStore';
import { WATERMARK_IDLE_REFRESH_MS } from '../../lib/objectives/deferredObjectives/planHistoryObservation';
import { createPlanHistoryWatermarkStore } from '../../lib/objectives/deferredObjectives/planHistoryWatermarkStore';
import { readDeferredObjectiveRoster } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK } from '../../lib/utils/settingsKeys';
import type { AppContext } from '../../lib/app/appContext';
import type { Actuator } from '../../lib/actuator/deviceActuator';
import {
  buildMainHomeScopeForTest,
  buildTaskEvaluationSourceForTest,
  createAppContextMock,
} from '../helpers/appContextTestHelpers';
import { transportSnapshotFixtures } from '../utils/deviceSnapshotFixture';
import type { DeferredObjectivePlanHistoryEntry } from '../../packages/contracts/src/deferredObjectivePlanHistory';

describe('app init plan service wiring', () => {
  it('fails fast when device manager wiring is missing', () => {
    const ctx = createAppContextMock({
      deviceManager: undefined,
    });

    expect(() => createPlanEngineComposition(ctx, buildMainHomeScopeForTest(ctx, () => false), {
      getPreparedModeTargets: () => new Map(),
      getChargingPhasePauseTarget: () => undefined,
      capacityGuard: ctx.capacityGuard,
      isActuationFenced: () => false,
      storageLane: { kind: 'none' },
      controlContests: controlContestsForTest().contests,
    })).toThrow('DeviceTransport must be initialized before use.');
  });

  it('fences writes on this home\'s own fence, and on nothing else', async () => {
    const setCapability = vi.fn(async (..._args: unknown[]) => undefined);
    let fenced = false;
    const engineCtx = createAppContextMock({
      deviceManager: {
requestProductionControl: async () => { throw new Error('Unexpected inverter control'); },
        setCapability,
        readChargingPhaseDevices: () => [],
        readChargingPhaseEnvelopes: () => [],
        readChargingPhasePoint: () => { throw new Error('Unexpected phase observation'); },
        resetChargingPhaseEnvelope: () => {},
        requestChargingPhaseControl: async () => false,
        applyDeviceTargets: vi.fn(async () => undefined),
        requestBinaryControl: vi.fn(async () => undefined),
        requestTemperatureTarget: async (_deviceId: string, desired: number) => {
          await setCapability('heater-1', 'target_temperature', desired);
          return desired;
        },
        canTurnOnDevice: () => true,
        resolveTemperatureTarget: (_deviceId: string, desired: number) => desired,
        requestSteppedLoadStep: vi.fn(async () => ({ requested: false, reason: 'command_unavailable' })),
      } as unknown as AppContext['deviceManager'],
      // Membership says the device belongs to ANOTHER home. The actuator no
      // longer asks: which devices are this home's was settled when the plan
      // was built, and a device that moves home mid-apply reconciles on the
      // next cycle rather than having its write second-guessed here.
      homeMembership: {
        getHomeIdForDevice: () => 'h_a',
        getConfiguredMeterSources: () => ({ state: 'resolved' as const, deviceIds: new Set(['heater-1']) }),
      } as unknown as NonNullable<AppContext['homeMembership']>,
    });
    // A healthy default policy leaves this test focused on the actuation fence.
    vi.mocked(engineCtx.homey.settings.get).mockImplementation((key) => (
      key === 'temperature_control_modes' ? {} : null
    ));
    createPlanEngineComposition(engineCtx, buildMainHomeScopeForTest(engineCtx, () => false), {
      getPreparedModeTargets: () => new Map(),
      getChargingPhasePauseTarget: () => undefined,
      capacityGuard: engineCtx.capacityGuard,
      isActuationFenced: () => fenced,
      storageLane: { kind: 'none' },
      controlContests: controlContestsForTest().contests,
    });
    const actuator = (
      capturedPlanExecutorDeps.current as unknown as { actuator: Actuator }
    ).actuator;
    const command = {
      kind: 'target' as const,
      deviceId: 'heater-1',
      target: 'temperature' as const, purpose: 'plan' as const,
      value: 21,
    };

    await expect(actuator.apply(command)).resolves.toEqual({
      requested: true,
      kind: 'target',
      requestedTargetValue: 21,
    });

    // The one thing that still fences a write mid-apply: this home's own
    // posture (torn down, source epoch replaced, plan generation superseded).
    fenced = true;
    await expect(actuator.apply(command)).resolves.toEqual({ requested: false, reason: 'command_unavailable' });

    expect(setCapability).toHaveBeenCalledExactlyOnceWith(
      'heater-1',
      'target_temperature',
      21,
    );
  });

  it('projects transport binary bindings into semantic planner fields', () => {
    const planEngine = partialDouble<NonNullable<AppContext['planEngine']>>({
      getRelayShedNoAck: () => undefined,
    });
    const serviceCtx = createAppContextMock({
      planEngine,
      latestTargetSnapshot: transportSnapshotFixtures([
        {
          available: true,
          id: 'socket-1',
          measuredPowerKw: 0,
          expectedPowerKw: 1, expectedPowerSource: 'default',
          name: 'Socket',
          targets: [],
          capabilities: ['onoff'],
          binaryCapabilityId: 'onoff',
          binaryControl: { on: false },
        },
        {
          available: true,
          id: 'ev-1',
          measuredPowerKw: 0,
          expectedPowerKw: 1, expectedPowerSource: 'default',
          name: 'EV',
          deviceClass: 'evcharger',
          targets: [],
          capabilities: ['evcharger_charging', 'evcharger_charging_state'],
          binaryCapabilityId: 'evcharger_charging',
          binaryControl: { on: false },
        },
        { available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
          id: 'temp-1',
          measuredPowerKw: 0,
          name: 'Thermostat',
          targets: [],
          capabilities: ['measure_temperature', 'target_temperature'],
        },
      ]),
      resolveManagedState: () => true,
      isCapacityControlEnabled: () => true,
    });
    serviceCtx.deviceManager = {
      getAssociatedCar: () => undefined,
      isWaitingForCarAssociation: () => false,
      isCarNotTakingPower: () => false,
      evOfferResponse: { drawsBelowOffer: () => false, followsOffer: () => false },
      chargerHandoffs: { read: () => undefined },
      readChargerConnectedAtMs: () => undefined,
      readStateOfChargeSessionHigh: () => undefined,
      getTargetPowerControlClaim: () => undefined,
      isTargetPowerControlRefused: () => false,
      isLastResortAvailable: () => false,
      getSnapshot: () => serviceCtx.latestTargetSnapshot,
    } as unknown as AppContext['deviceManager'];
    const service = createPlanService(serviceCtx, buildMainHomeScopeForTest(serviceCtx, () => false), planEngine);

    const planDevices = (service as unknown as {
      deps: { getPlanDevices: () => Array<{ id: string; currentOn?: boolean; objectiveKind?: string }> };
    }).deps.getPlanDevices();

    expect(planDevices).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'socket-1', currentOn: false }),
      expect.objectContaining({ id: 'ev-1', currentOn: false, objectiveKind: 'ev_soc' }),
    ]));
    const tempDevice = planDevices.find((d) => d.id === 'temp-1');
    expect(tempDevice?.currentOn).toBeUndefined();
  });

  it('fails fast when plan service device manager wiring is missing', () => {
    const planEngine = partialDouble<NonNullable<AppContext['planEngine']>>({
      getRelayShedNoAck: () => undefined,
    });
    const ctx = createAppContextMock({
      planEngine,
      deviceManager: undefined,
    });

    expect(() => createPlanService(ctx, buildMainHomeScopeForTest(ctx, () => false), planEngine)).toThrow(
      'DeviceTransport must be initialized before use.',
    );
  });

  it('seeds the deferred-objective observation watermark on first install', () => {
    // First boot: settings.get returns undefined for everything. The recorder must seed the
    // watermark to "now" so a future restart can back-fill cleanly from this point forward.
    const ctx = createAppContextMock({ deferredObjectiveEnergyDelivery: createInertEnergyDelivery() });
    const setSpy = ctx.homey.settings.set as unknown as ReturnType<typeof vi.fn>;
    setSpy.mockClear();

    createDeferredObjectivePlanHistoryRecorder(ctx);

    const watermarkCalls = setSpy.mock.calls.filter(
      ([key]) => key === DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK,
    );
    expect(watermarkCalls).toHaveLength(1);
    expect(typeof watermarkCalls[0]![1]).toBe('number');
    expect(watermarkCalls[0]![1] as number).toBeGreaterThan(0);
  });

  it('loads the history from the store and persists a finalized run back to it', () => {
    const ctx = createAppContextMock({ deferredObjectiveEnergyDelivery: createInertEnergyDelivery() });
    const legacyEntry: DeferredObjectivePlanHistoryEntry = {
      id: 'stored-1',
      deviceId: 'dev',
      deviceName: 'Water Heater',
      objectiveKind: 'temperature',
      targetTemperatureC: 65,
      targetPercent: null,
      deadlineAtMs: 3_600_000,
      startedAtMs: 0,
      finalizedAtMs: 3_600_000,
      startProgressC: 50,
      startProgressPercent: null,
      finalProgressC: 65,
      finalProgressPercent: null,
      initialEnergyNeededKWh: 22.5,
      outcome: 'met',
      metAtMs: 3_599_999,
      usedDeadlineReserve: false,
      observedIntervals: [{ fromMs: 0, toMs: 3_600_000 }],
      discoveredFrom: 'observation',
      originalPlan: null,
      finalPlan: null,
    };
    createPlanHistoryStore(ctx.getUserdataDatabase()).write(normalizeDeferredObjectivePlanHistory({ version: 4, entries: [legacyEntry] }));

    const recorder = createDeferredObjectivePlanHistoryRecorder(ctx);
    expect(recorder.getHistorySnapshot().entries[0]).toMatchObject({ id: 'stored-1', targetValue: 65 });
    recorder.backfillFromConfig([{
      deviceId: 'dev',
      deadlineAtMs: 7_200_000,
      targetValue: 70,
    }], 3_600_000, 7_200_001);
    expect(recorder.flushIfDirty()).toBe(true);
    expect(createPlanHistoryStore(ctx.getUserdataDatabase()).read()?.entries.map((entry) => entry.id))
      .toEqual(['stored-1', expect.any(String)]);
    // Nothing goes to settings any more.
    const setSpy = ctx.homey.settings.set as unknown as ReturnType<typeof vi.fn>;
    expect(setSpy.mock.calls.some(([key]) => String(key).startsWith('deferred_objective_plan_history'))).toBe(false);
  });

  it('keeps persistence closed while the store cannot be read, and reopens on the next good read', () => {
    const ctx = createAppContextMock({ deferredObjectiveEnergyDelivery: createInertEnergyDelivery() });
    const database = ctx.getUserdataDatabase();
    const store = createPlanHistoryStore(database);
    store.write(normalizeDeferredObjectivePlanHistory({ version: 6, entries: [] }));
    // The recorder builds its own repository on the same database; its first
    // read fails at the database (I/O), every later one answers.
    let transactions = 0;
    const originalTransaction = database.transaction.bind(database);
    vi.spyOn(database, 'transaction').mockImplementation((work) => {
      transactions += 1;
      if (transactions === 1) throw new Error('disk busy');
      return originalTransaction(work);
    });
    const recorder = createDeferredObjectivePlanHistoryRecorder(ctx);
    expect(recorder.getHistorySnapshot()).toEqual({ version: 7, entries: [] });
    recorder.backfillFromConfig([{
      deviceId: 'dev',
      deadlineAtMs: 7_200_000,
      targetValue: 70,
    }], 3_600_000, 7_200_001);
    // The flush re-reads first; the store answers now, so the write lands.
    expect(recorder.flushIfDirty()).toBe(true);
    expect(store.read()?.entries).toHaveLength(1);
  });

  it('advances the watermark to now after a successful startup back-fill scan', () => {
    // Watermark exists but the scan window contains no enabled objectives — the watermark
    // should still advance so the next restart doesn't redundantly re-scan the same window.
    const ctx = createAppContextMock({ deferredObjectiveEnergyDelivery: createInertEnergyDelivery() });
    const getSpy = ctx.homey.settings.get as unknown as ReturnType<typeof vi.fn>;
    const setSpy = ctx.homey.settings.set as unknown as ReturnType<typeof vi.fn>;
    const oldWatermark = ctx.getNow().getTime() - 24 * 60 * 60 * 1000;
    getSpy.mockImplementation((key: string) => {
      if (key === DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK) return oldWatermark;
      return undefined;
    });
    // The store holds the watermark and no task.
    (ctx.homey.settings.getKeys as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
      DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK,
    ]);
    setSpy.mockClear();

    createDeferredObjectivePlanHistoryRecorder(ctx);

    const watermarkSets = setSpy.mock.calls.filter(
      ([key]) => key === DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK,
    );
    expect(watermarkSets).toHaveLength(1);
    expect((watermarkSets[0]![1] as number)).toBeGreaterThan(oldWatermark);
  });

  it('throttle-advances the deferred-objective watermark when observe ticks idle for 5+ minutes', () => {
    // Regression for Codex P2: without idle advancement, a long-running app with no
    // finalized deadlines keeps a stale watermark. Enabling a new objective + crash would
    // then back-fill that objective into pre-enable periods.
    const ctx = createAppContextMock({
      deviceManager: {} as AppContext['deviceManager'], deferredObjectiveEnergyDelivery: createInertEnergyDelivery(),
    });
    ctx.deferredObjectivePlanHistoryRecorder = createDeferredObjectivePlanHistoryRecorder(ctx);
    const setSpy = ctx.homey.settings.set as unknown as ReturnType<typeof vi.fn>;
    setSpy.mockClear();

    capturedEmitterDeps.current = null;
    createDeferredObjectiveLifecycleEmitter(ctx, buildTaskEvaluationSourceForTest(ctx));
    const observe = (capturedEmitterDeps.current as unknown as {
      observeDeferredObjectivePlanHistory: (
        diagnostics: readonly unknown[],
        nowMs: number,
        activePlans: ReturnType<typeof createEmptyActivePlans>,
        intervals: Parameters<DeferredObjectivePlanHistoryRecorder['observe']>[3],
      ) => void;
    }).observeDeferredObjectivePlanHistory;

    const baseMs = ctx.getNow().getTime();
    const countWatermarkWrites = () => setSpy.mock.calls.filter(
      ([key]) => key === DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK,
    ).length;

    observe([], baseMs, createEmptyActivePlans(), new Map());
    expect(countWatermarkWrites()).toBe(0);
    observe([], baseMs + WATERMARK_IDLE_REFRESH_MS, createEmptyActivePlans(), new Map());
    expect(countWatermarkWrites()).toBe(1);
    observe([], baseMs + WATERMARK_IDLE_REFRESH_MS + 60_000, createEmptyActivePlans(), new Map());
    expect(countWatermarkWrites()).toBe(1);
    observe([], baseMs + 2 * WATERMARK_IDLE_REFRESH_MS, createEmptyActivePlans(), new Map());
    expect(countWatermarkWrites()).toBe(2);
  });

  it('does not write the watermark on every tick while an open run accrues delivery', () => {
    // An open run's metered delivery accrues on every 30 s tick, so the recorder
    // is dirty every tick. Tying the watermark to each flush would put a
    // `settings.set` on the lifecycle clock for as long as any smart task runs.
    const ctx = createAppContextMock({ deviceManager: {} as AppContext['deviceManager'] });
    ctx.deferredObjectivePlanHistoryRecorder = new DeferredObjectivePlanHistoryRecorder({
      ...inertPlanHistoryDeps(),
      load: () => ({ snapshot: { version: 7, entries: [] }, persistenceSafe: true, meteredDeliveryStates: [] }),
      save: () => true,
      offlineRecovery: {
        watermarkStore: createPlanHistoryWatermarkStore(ctx.homey.settings, ctx.getStructuredLogger('deferred_objectives')),
        readFreshRoster: () => readDeferredObjectiveRoster(ctx.homey.settings),
        bootAtMs: ctx.getNow().getTime(),
      },
    });
    const setSpy = ctx.homey.settings.set as unknown as ReturnType<typeof vi.fn>;
    setSpy.mockClear();
    capturedEmitterDeps.current = null;
    ctx.deferredObjectiveEnergyDelivery = createInertEnergyDelivery();
    createDeferredObjectiveLifecycleEmitter(ctx, buildTaskEvaluationSourceForTest(ctx));
    const observe = (capturedEmitterDeps.current as unknown as {
      observeDeferredObjectivePlanHistory: (
        diagnostics: readonly DeferredObjectiveDiagnostic[],
        nowMs: number,
        activePlans: ReturnType<typeof createEmptyActivePlans>,
        intervals: Parameters<DeferredObjectivePlanHistoryRecorder['observe']>[3],
      ) => void;
    }).observeDeferredObjectivePlanHistory;
    const baseMs = ctx.getNow().getTime() + WATERMARK_IDLE_REFRESH_MS;
    const drawing: DeferredObjectiveDiagnostic = withTaskDiagnosticFixture({
      deviceId: 'dev',
      deviceName: 'd',
      objectiveId: 'dev:temperature',
      objectiveKind: 'temperature',
      progressDirection: 'increasing',
      enforcement: 'soft',
      trajectory: { kind: 'resolved', status: 'on_track' },
      reasonCode: 'planned_with_margin',
      deadlineAtMs: baseMs + 6 * 60 * 60 * 1000,
      deadlineLocalTime: '06:00',
      energyNeededKWh: 1,
      kWhPerUnitBanded: 1,
      currentValue: 50,
      targetValue: 65,
      reachableTargetValue: 65,
      kwhPerUnitLearnedMean: 1,
      rateConfidence: 'high',
      displayConfidence: 'high',
      kwhPerUnitSource: 'learned',
      evRateRung: null,
      kwhPerUnitAcceptedSamples: 50,
      kwhPerUnitLastAcceptedAtMs: 0,
      planningSpeedKw: 1,
      currentDrawKw: 2,
      horizonBucketCount: 6,
    });

    for (let tick = 0; tick < 6; tick += 1) observe([drawing], baseMs + tick * 30_000, createEmptyActivePlans(), new Map());

    const watermarkWrites = setSpy.mock.calls.filter(
      ([key]) => key === DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK,
    ).length;
    expect(watermarkWrites).toBe(1);
  });

  it('does not throttle-advance the watermark while the recorder is dirty from a failed save', () => {
    // If the save callback returned false, the recorder stays dirty. Advancing the watermark
    // would skip the window containing the entries the next restart needs to re-save.
    const ctx = createAppContextMock({ deviceManager: {} as AppContext['deviceManager'] });
    const setSpy = ctx.homey.settings.set as unknown as ReturnType<typeof vi.fn>;
    // Save callback that always reports failure — drives the recorder into permanent dirty.
    const recorder = new DeferredObjectivePlanHistoryRecorder({
      ...inertPlanHistoryDeps(),
      load: () => ({ snapshot: { version: 7, entries: [] }, persistenceSafe: true, meteredDeliveryStates: [] }),
      save: () => false,
      offlineRecovery: {
        watermarkStore: createPlanHistoryWatermarkStore(ctx.homey.settings, ctx.getStructuredLogger('deferred_objectives')),
        readFreshRoster: () => readDeferredObjectiveRoster(ctx.homey.settings),
        bootAtMs: ctx.getNow().getTime(),
      },
    });
    // Force a dirty record using a directly-pushed entry via observe.
    recorder.observe([withTaskDiagnosticFixture({
      deviceId: 'dev',
      deviceName: 'd',
      objectiveId: 'dev:temperature',
      objectiveKind: 'temperature',
      progressDirection: 'increasing',
      enforcement: 'soft',
      trajectory: { kind: 'resolved', status: 'on_track' },
      reasonCode: 'planned_with_margin',
      deadlineAtMs: 1_000,
      deadlineLocalTime: '06:00',
      energyNeededKWh: 1,
      kWhPerUnitBanded: 1,
      currentValue: 50,
      targetValue: 65,
      reachableTargetValue: 65,
      kwhPerUnitLearnedMean: 1,
      rateConfidence: 'high',
      displayConfidence: 'high',
      kwhPerUnitSource: 'learned',
      evRateRung: null,
      kwhPerUnitAcceptedSamples: 50,
      kwhPerUnitLastAcceptedAtMs: 0,
      planningSpeedKw: 1,
      currentDrawKw: null,
      horizonBucketCount: 6,
    })], 0, createEmptyActivePlans(), new Map());
    recorder.observe([], 1_000, createEmptyActivePlans(), new Map());
    expect(recorder.isDirty()).toBe(true);
    ctx.deferredObjectivePlanHistoryRecorder = recorder;
    setSpy.mockClear();

    capturedEmitterDeps.current = null;
    ctx.deferredObjectiveEnergyDelivery = createInertEnergyDelivery();
    createDeferredObjectiveLifecycleEmitter(ctx, buildTaskEvaluationSourceForTest(ctx));
    const observe = (capturedEmitterDeps.current as unknown as {
      observeDeferredObjectivePlanHistory: (
        diagnostics: readonly unknown[],
        nowMs: number,
        activePlans: ReturnType<typeof createEmptyActivePlans>,
        intervals: Parameters<DeferredObjectivePlanHistoryRecorder['observe']>[3],
      ) => void;
    }).observeDeferredObjectivePlanHistory;

    observe([], 1_000_000_000_000, createEmptyActivePlans(), new Map());
    observe([], 1_000_000_000_000 + 10 * 60_000, createEmptyActivePlans(), new Map());
    const watermarkWrites = setSpy.mock.calls.filter(
      ([key]) => key === DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK,
    ).length;
    expect(watermarkWrites).toBe(0);
  });

  it('does not advance the watermark when startup back-fill save fails', () => {
    // Existing watermark + enabled objective + the plan-history write fails.
    // The save callback returns false, flushIfDirty returns false, and runStartupBackfill
    // must leave the watermark in place so the next restart retries.
    const ctx = createAppContextMock({ deferredObjectiveEnergyDelivery: createInertEnergyDelivery() });
    const getSpy = ctx.homey.settings.get as unknown as ReturnType<typeof vi.fn>;
    const setSpy = ctx.homey.settings.set as unknown as ReturnType<typeof vi.fn>;
    const oldWatermark = ctx.getNow().getTime() - 48 * 60 * 60 * 1000;
    const passedDeadlineMs = ctx.getNow().getTime() - 24 * 60 * 60 * 1000;
    // Per-device-key storage: the enabled-but-elapsed objective lives under its
    // own `deferred_objective.<id>` key, discovered via getKeys()/get().
    getSpy.mockImplementation((key: string) => {
      if (key === DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK) return oldWatermark;
      if (key === 'deferred_objective.dev_a') {
        return {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 65,
          deadlineAtMs: passedDeadlineMs,
        };
      }
      return undefined;
    });
    (ctx.homey.settings.getKeys as unknown as ReturnType<typeof vi.fn>)
      .mockReturnValue(['deferred_objective.dev_a']);
    // The recorder's own store writes through the history upsert it prepares:
    // fail that statement as a full disk would.
    const database = ctx.getUserdataDatabase();
    const prepare = database.prepare.bind(database);
    vi.spyOn(database, 'prepare').mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (sql.startsWith('INSERT INTO deferred_objective_plan_history ')) {
        vi.spyOn(statement, 'run').mockImplementation(() => { throw new Error('disk full'); });
      }
      return statement;
    });

    createDeferredObjectivePlanHistoryRecorder(ctx);

    const watermarkSets = setSpy.mock.calls.filter(
      ([key]) => key === DEFERRED_OBJECTIVE_OBSERVATION_WATERMARK,
    );
    expect(watermarkSets).toHaveLength(0);
  });
});
