import { inventoryRead } from '../helpers/inventoryRead';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import type { Mock } from 'vitest';
import { getTestExecutionFacts } from '../utils/planEngineStateFixture';
import type { ComposedPlanEngine } from '../../setup/appInit/composedPlanEngine';
import type { Actuator } from '../../lib/actuator/deviceActuator';
import { getDebugEmitter } from '../../lib/logging/logger';
import type { PvForecastController } from '../../setup/appInit/createPvForecastService';
import type { BackgroundCollectors } from '../../setup/appInit/startBackgroundCollectors';
import type { WeatherRuntime } from '../../lib/weather/weatherRuntime';
import { partialDouble } from '../helpers/partialDouble';
import type { PowerSampleReading } from '../../lib/power/trackerTypes';
import { ScheduleService } from '../../lib/schedules/scheduleService';
import type MyApp from '../../app.ts';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import {
  getLatestPlanSnapshotForTests,
  mockHomeyInstance,
  resetMockHomey,
  setMockDrivers,
  MockDevice,
  MockDriver,
} from '../mocks/homey';
import { sampleThrottle } from '../helpers/powerRebuildScheduler';
import { connectLiveFeed, emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import type { StateOfChargeObservedProbe } from '../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';

import { createApp, cleanupApps, getLatestTargetSnapshotForTests } from '../utils/appTestUtils';
import { deviceTransportDouble } from '../utils/deviceObservationMock';
import { captureLogger } from '../utils/loggerCapture';
import { transportSnapshotFixtures } from '../utils/deviceSnapshotFixture';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  DAILY_BUDGET_ENABLED,
  DAILY_BUDGET_KWH,
  DEBUG_LOGGING_TOPICS,
  DEVICE_CONTROL_PROFILES,
  DEVICE_LAST_CONTROLLED_MS,
  EV_BOOST_SETTINGS,
  FLOW_REPORTED_DEVICE_CAPABILITIES,
  MANAGED_DEVICES,
  NATIVE_EV_WIRING_DEVICES,
  OPERATING_MODE_SETTING,
  MAIN_HOME_ID,
} from '../../lib/utils/settingsKeys';
import { SHED_COOLDOWN_MS } from '../../lib/plan/planConstants';
import { MAX_DAILY_BUDGET_KWH, MIN_DAILY_BUDGET_KWH } from '../../lib/dailyBudget/dailyBudgetConstants';
import { getHourBucketKey } from '../../lib/utils/hourBuckets';
import { getPerfSnapshot } from '../../lib/utils/perfCounters';
import { STEPPED_LOAD_COMMAND_STALE_MS } from '../../lib/executor/steppedCommandState';
import { getCurrentContext, runWithContext } from '../../lib/logging/alsContext';
import { runStartupSettingsMigrations } from '../../setup/appLifecycleHelpers';
import {
  PELS_MEASURE_STEP_CAPABILITY_ID,
  PELS_TARGET_STEP_CAPABILITY_ID,
} from '../../packages/shared-domain/src/steppedLoadSyntheticCapabilities';
import { steerCapacityPace } from '../helpers/capacityPaceFixture';
import { ownWriteTransactionId, pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { setMockSteppedLoadFlow } from '../helpers/mockSteppedLoadFlow';
import type { DeviceTransportPort } from '../../lib/device/deviceTransport';

/** The transport reports a command no echo settled, so the post-actuation read arms. */
/** The reading behind the states these specs save; only the state matters to them. */
const trackedReading: PowerSampleReading = {
  currentPowerW: 1000, generationSegments: [], managedDraw: { totalW: 0, loadKey: 0 }, timeZone: 'Europe/Oslo',
};

const awaitReadAfterCommand = (app: MyApp): void => {
  vi.spyOn(app.snapshotHelpers['refreshScheduler'] as unknown as { getTransport: () => DeviceTransportPort },
    'getTransport').mockReturnValue(partialDouble<DeviceTransportPort>({ hasCommandAwaitingRead: () => true }));
};

const flushPromises = () => new Promise<void>((resolve) => {
  if (typeof setImmediate === 'function') {
    setImmediate(() => resolve());
    return;
  }
  setTimeout(() => resolve(), 0);
});
const REALTIME_DEVICE_RECONCILE_SETTLE_WAIT_MS = 350;

const waitFor = async (predicate: () => boolean, timeoutMs = 1000) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await flushPromises();
  }
};

const waitForSnapshot = async (timeoutMs = 1000) => {
  await waitFor(() => getLatestTargetSnapshotForTests().length > 0, timeoutMs);
};

const createDeferred = () => {
  let resolve!: () => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const buildSteppedLoadProfiles = (deviceId: string) => ({
  [deviceId]: {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'low', planningPowerW: 1250 },
      { id: 'max', planningPowerW: 3000 },
    ],
  },
});

const getPlanDeviceState = (plan: { devices?: unknown } | null | undefined, deviceId: string): string | undefined => {
  if (!plan || !Array.isArray(plan.devices)) return undefined;
  for (const device of plan.devices) {
    if (device?.id === deviceId) return device.plannedState;
  }
  return undefined;
};

/**
 * The rebuild throttle's first reading always rebuilds (`initial`). Sends one at
 * `powerW` through the pipeline, so a spec's later readings are judged against a
 * rebuild that actually ran, then clears the spy for what the spec asserts.
 */
const rebuildAtFirstReading = async (
  app: MyApp,
  rebuildSpy: { mock: { calls: unknown[][] }; mockClear: () => void },
  powerW: number,
): Promise<void> => {
  await app['powerSamplePipeline']['runPowerSample']({ generationSegments: [], currentPowerW: powerW, nowMs: Date.now(), revision: 0 });
  expect(rebuildSpy.mock.calls.map((call) => call[0])).toContain('initial');
  rebuildSpy.mockClear();
};

const initApp = async (app: MyApp) => {
  app['updateDebugLoggingEnabled']();
  const wiring = app['serviceWiring'];
  app['openUserdata']();
  void wiring.initPriceCoordinator();
  runStartupSettingsMigrations(app.homey);
  app['loadCapacitySettings']();
  wiring.initDailyBudgetService();
  app['hydratePowerTracker']();
  // The removed settings-reload hook used to refresh the daily budget's
  // snapshot here; keep that side effect for the specs that read it.
  app.dailyBudgetService.updateState({ refreshObservedStats: false });
  app.priceCoordinator.loadPriceOptimizationSettings();
  await wiring.initDeviceManager();
  wiring.initHomeMembership();
  wiring.initBatteryControl();
  wiring.initCapacityGuard();
  wiring.initPlanRuntime();
  wiring.subscribePlanObservedState();
  wiring.initSettingsHandler();
  app['registerFlowCards']();
  await app.refreshTargetDevicesSnapshot();
  await app.planService.rebuildPlanFromCache('unknown');
  const initialized = app;
  initialized['lastNotifiedOperatingMode'] = initialized['homeModeCatalog'].getSnapshot().operatingMode;
};

const clearRecentLocalCapabilityWrites = (app: MyApp) => {
  const deviceManager = app.deviceManager as unknown as {
    recentLocalCapabilityWrites?: Map<string, unknown>;
    pendingBinarySettleWindows?: Map<string, { timer?: ReturnType<typeof setTimeout> }>;
  } | undefined;
  deviceManager?.recentLocalCapabilityWrites?.clear();
  for (const pending of deviceManager?.pendingBinarySettleWindows?.values() ?? []) {
    if (pending?.timer) clearTimeout(pending.timer);
  }
  deviceManager?.pendingBinarySettleWindows?.clear();
};

describe('MyApp initialization', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });

    resetMockHomey();
    mockHomeyInstance.settings.set('price_scheme', 'flow');
    vi.clearAllTimers();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('resolves native wiring: explicit user choice wins, else conflict-gated auto-decision', () => {
    const app = createApp();
    mockHomeyInstance.settings.set(NATIVE_EV_WIRING_DEVICES, { 'user-on': true, 'user-off': false });
    app.deviceControlSettings.reload();
    app['builtInControlFlowConflicts']['autoDecisions'] = { 'auto-on': true };

    const resolve = (id: string) => app['builtInControlFlowConflicts'].resolveNativeWiringEnabled(id);

    // Explicit user entries always win, even against an auto-decision.
    expect(resolve('user-on')).toBe(true);
    expect(resolve('user-off')).toBe(false);
    // Untouched device with an auto-enable decision → on.
    expect(resolve('auto-on')).toBe(true);
    // Untouched device with no decision → off (fail-closed default).
    expect(resolve('unknown-device')).toBe(false);
  });

  it('holds an explicit built-in control choice back while a Flow writes the same setting', () => {
    const app = createApp();
    mockHomeyInstance.settings.set(NATIVE_EV_WIRING_DEVICES, { easee: true });
    app.deviceControlSettings.reload();
    app['builtInControlFlowConflicts']['conflicts'].accept({
      easee: { conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'PELS BEV' },
    });

    const resolve = (id: string) => app['builtInControlFlowConflicts'].resolveNativeWiringEnabled(id);
    expect(resolve('easee')).toBe(false);

    // The choice is kept: built-in control resumes once the Flow is gone.
    app['builtInControlFlowConflicts']['conflicts'].accept({});
    expect(resolve('easee')).toBe(true);
  });

  it('initializes and creates device snapshot', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);

    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    const snapshot = getLatestTargetSnapshotForTests();
    expect(snapshot[0]).toMatchObject({
      name: 'Heater',
    });
  });

  it('imports the legacy power-calibration blob at boot and retires the key', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    const learned = { observedKw: 2.9, nameplateAtSampleKw: 3, samples: 50, sustainedSeconds: 900, lastSampleMs: 1 };
    mockHomeyInstance.settings.set('power_calibration', {
      version: 1,
      stepFloorApplied: true,
      devices: { 'dev-1': { steps: { max: learned }, lastTouchedMs: Date.now() } },
    });

    const app = createApp();
    await initApp(app);

    expect(app.getPowerCalibrationSnapshot().devices['dev-1'].steps.max).toEqual(learned);
    expect(mockHomeyInstance.settings.get('power_calibration')).toBeNull();
  });

  it('applies the observed-state projection before syncLivePlanState reads it', async () => {
    // Regression (stage 4b): listeners fire in registration order, and
    // syncLivePlanState reads the projection (via toPlanDevice's observed reads).
    // The projection-apply listener must run first so the live-plan pass triggered
    // by an event sees that event's freshly-merged observed value, not the prior one.
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    const freshMs = Date.parse('2026-03-21T12:00:00Z');
    let freshnessSeenBySync: number | undefined;
    vi.spyOn(app.planService, 'syncLivePlanState').mockImplementation(async () => {
      freshnessSeenBySync = app.observer.getObservedState('dev-1')?.lastFreshDataMs;
      return false;
    });

    app['observedStateEmitter'].emitObservedStateChanged({
      source: 'realtime_capability',
      deviceId: 'dev-1',
      observationSeq: 1_000_000,
      observedAtMs: freshMs,
      observed: { id: 'dev-1', name: 'Heater', targets: [], available: true, lastFreshDataMs: freshMs },
    });

    expect(freshnessSeenBySync).toBe(freshMs);
  });

  it('does not persist target snapshot when devices refresh', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const setSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    await app.refreshTargetDevicesSnapshot();

    const snapshotWrites = setSpy.mock.calls.filter(([key]) => key === 'target_devices_snapshot');
    expect(snapshotWrites).toHaveLength(0);
  });

  it('clears persisted flow-backed state when flow-backed cards are unavailable', () => {
    const originalGetActionCard = mockHomeyInstance.flow.getActionCard;
    const originalGetTriggerCard = mockHomeyInstance.flow.getTriggerCard;
    try {
      mockHomeyInstance.flow.getActionCard = ((cardId: string) => {
        if (cardId === 'report_flow_backed_device_onoff') {
          throw new Error('missing action card');
        }
        return originalGetActionCard(cardId);
      }) as typeof mockHomeyInstance.flow.getActionCard;
      mockHomeyInstance.flow.getTriggerCard = ((cardId: string) => {
        if (cardId === 'flow_backed_device_refresh_requested') {
          throw new Error('missing trigger card');
        }
        return originalGetTriggerCard(cardId);
      }) as typeof mockHomeyInstance.flow.getTriggerCard;
      mockHomeyInstance.settings.set(FLOW_REPORTED_DEVICE_CAPABILITIES, {
        'flow-device-1': {
          onoff: {
            value: true,
            reportedAt: 123,
            source: 'flow',
          },
        },
      });

      const app = createApp();
      app['flowBacked'].loadPersistedState();

      expect(app['flowReportedCapabilities']).toEqual({});
      expect(mockHomeyInstance.settings.get(FLOW_REPORTED_DEVICE_CAPABILITIES)).toEqual({});
      expect(app.flowBacked.getFlowReportedDeviceIds()).toEqual([]);
    } finally {
      mockHomeyInstance.flow.getActionCard = originalGetActionCard;
      mockHomeyInstance.flow.getTriggerCard = originalGetTriggerCard;
    }
  });

  it('keeps in-memory flow-reported capabilities when SDK returns an empty parse', () => {
    const existing = {
      'flow-device-1': {
        onoff: { value: true, reportedAt: 100, source: 'flow' as const },
      },
      'flow-device-2': {
        onoff: { value: false, reportedAt: 200, source: 'flow' as const },
      },
      'flow-device-3': {
        measure_battery: { value: 80, reportedAt: 300, source: 'flow' as const },
      },
    };

    const app = createApp();
    app['flowReportedCapabilities'] = { ...existing };

    // Persisted setting is missing / empty — simulates a transient SDK miss.
    mockHomeyInstance.settings.set(FLOW_REPORTED_DEVICE_CAPABILITIES, undefined);
    const setSpy = vi.spyOn(mockHomeyInstance.settings, 'set');

    app['flowBacked'].loadPersistedState();

    expect(app['flowReportedCapabilities']).toEqual(existing);
    // Must not persist anything — we don't know the state is really empty.
    const persistedWrites = setSpy.mock.calls.filter(([key]) => key === FLOW_REPORTED_DEVICE_CAPABILITIES);
    expect(persistedWrites).toHaveLength(0);
  });

  it('overwrites in-memory flow-reported capabilities when SDK returns a real parse', () => {
    const existing = {
      'flow-device-1': {
        onoff: { value: true, reportedAt: 100, source: 'flow' as const },
      },
      'flow-device-2': {
        onoff: { value: false, reportedAt: 200, source: 'flow' as const },
      },
      'flow-device-3': {
        measure_battery: { value: 80, reportedAt: 300, source: 'flow' as const },
      },
    };
    const incoming = {
      'flow-device-9': {
        onoff: { value: true, reportedAt: 999, source: 'flow' as const },
      },
    };

    const app = createApp();
    app['flowReportedCapabilities'] = { ...existing };

    mockHomeyInstance.settings.set(FLOW_REPORTED_DEVICE_CAPABILITIES, incoming);
    app['flowBacked'].loadPersistedState();

    expect(app['flowReportedCapabilities']).toEqual(incoming);
  });

  it('emits realtime UI invalidation when devices refresh', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'measure_power', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    await heater.setCapabilityValue('measure_power', 1500);
    await app.refreshTargetDevicesSnapshot();

    expect(mockHomeyInstance.api._realtimeEvents).toContainEqual(expect.objectContaining({
      event: 'devices_updated',
      data: null,
    }));
  });

  it('builds component child loggers without debugTopic bindings', () => {
    const app = createApp();
    const capture = captureLogger('info', []);

    app.getStructuredLogger('reconcile').info({ event: 'probe' });

    expect(capture.findEvent('probe')).toMatchObject({ component: 'reconcile' });
    expect(capture.findEvent('probe')).not.toHaveProperty('debugTopic');
    capture.restore();
  });

  // The emitter reads the process-wide topic set, so these drive the real seam
  // — the persisted setting through `updateDebugLoggingEnabled` — rather than
  // assigning the app's own field. That is the half `test/unit/debugEmitter`
  // cannot cover: that the settings path publishes the set at all.
  it('emits structured debug payloads only when the topic is enabled', () => {
    const capture = captureLogger('debug', []);
    try {
      const app = createApp();
      mockHomeyInstance.settings.set(DEBUG_LOGGING_TOPICS, ['diagnostics']);
      app.updateDebugLoggingEnabled();

      getDebugEmitter('reconcile', 'diagnostics')({
        event: 'device_update_processed',
        deviceId: 'dev-1',
      });

      expect(capture.findEvent('device_update_processed')).toMatchObject({
        component: 'reconcile',
        deviceId: 'dev-1',
        debugTopic: 'diagnostics',
      });
    } finally {
      capture.restore();
    }
  });

  it('suppresses structured debug payloads when the topic is disabled', () => {
    const capture = captureLogger('debug', []);
    try {
      const app = createApp();
      mockHomeyInstance.settings.set(DEBUG_LOGGING_TOPICS, ['plan']);
      app.updateDebugLoggingEnabled();

      getDebugEmitter('reconcile', 'diagnostics')({
        event: 'device_update_processed',
        deviceId: 'dev-1',
      });

      expect(capture.findEvent('device_update_processed')).toBeUndefined();
    } finally {
      capture.restore();
    }
  });

  it('keeps devices disabled by default when no settings exist', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);

    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    const snapshot = getLatestTargetSnapshotForTests();
    const entry = snapshot.find((device) => device.id === 'dev-1');

    expect(entry?.managed).toBe(false);
    expect(entry?.controllable).toBe(false);
  });

  it('adopts device profiles while capacity scalar recovery is pending', async () => {
    const heater = new MockDevice('dev-1', 'Water heater', ['onoff', 'measure_power']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    const app = createApp();
    await initApp(app);
    vi.spyOn(app.capacitySettingsStore, 'read').mockReturnValue({ state: 'unavailable' });

    const profiles = buildSteppedLoadProfiles('dev-1');
    mockHomeyInstance.settings.set(DEVICE_CONTROL_PROFILES, profiles);
    await waitFor(() => app.deviceControlSettings.getDeviceControlProfile('dev-1') !== undefined);

    expect(app.deviceControlSettings.getDeviceControlProfile('dev-1')).toEqual(profiles['dev-1']);
    expect(app.capacitySettings).toEqual({
      capacityEnabled: true, gridImportLimitKw: null, limitKw: 10, marginKw: 0.2, periodMinutes: 60,
    });
    expect(app.timers.has('capacitySettingsLoadRetry')).toBe(true);
  });

  it('emits stepped_feedback_reported event for the first reported step', async () => {
    const heater = new MockDevice('dev-1', 'Water heater', ['onoff', 'measure_power']);
    heater.setCapabilityValue('measure_power', 1000);
    heater.setCapabilityValue('onoff', true); // Stepped-load device under control is on → honest currentOn=true.
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(DEVICE_CONTROL_PROFILES, buildSteppedLoadProfiles('dev-1'));
    setMockSteppedLoadFlow('dev-1');

    const app = createApp();
    await initApp(app);
    await app.refreshFlowConflictsForUi();

    const capture = captureLogger();
    try {
      expect(app.deviceControlHelpers.reportSteppedLoadActualStep('dev-1', 'low')).toBe('changed');
      expect(capture.findEvent('stepped_feedback_reported')).toMatchObject({
        event: 'stepped_feedback_reported',
        deviceId: 'dev-1',
        deviceName: 'Water heater',
        measureCapabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
        reportedStepId: 'low',
      });
      expect(capture.findEvent('stepped_feedback_external_change')).toBeUndefined();
    } finally {
      capture.restore();
    }
  });

  it('emits stepped_feedback_confirmed event when reported step matches pending desired step', async () => {
    const heater = new MockDevice('dev-1', 'Water heater', ['onoff', 'measure_power']);
    heater.setCapabilityValue('measure_power', 1000);
    heater.setCapabilityValue('onoff', true); // Stepped-load device under control is on → honest currentOn=true.
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(DEVICE_CONTROL_PROFILES, buildSteppedLoadProfiles('dev-1'));
    setMockSteppedLoadFlow('dev-1');

    const app = createApp();
    await initApp(app);
    await app.refreshFlowConflictsForUi();

    const capture = captureLogger();
    try {
      app.deviceControlHelpers.markSteppedLoadDesiredStepIssued({
        deviceId: 'dev-1',
        desiredStepId: 'low',
        previousStepId: 'max',
      });

      expect(app.deviceControlHelpers.reportSteppedLoadActualStep('dev-1', 'low')).toBe('changed');
      expect(capture.findEvent('stepped_feedback_confirmed')).toMatchObject({
        event: 'stepped_feedback_confirmed',
        deviceId: 'dev-1',
        deviceName: 'Water heater',
        measureCapabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
        targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
        reportedStepId: 'low',
        desiredStepId: 'low',
        pending: true,
      });
    } finally {
      capture.restore();
    }
  });

  it('emits stepped_feedback_confirmed with stale=true for delayed feedback matching desired step', async () => {
    const heater = new MockDevice('dev-1', 'Water heater', ['onoff', 'measure_power']);
    heater.setCapabilityValue('measure_power', 1000);
    heater.setCapabilityValue('onoff', true); // Stepped-load device under control is on → honest currentOn=true.
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(DEVICE_CONTROL_PROFILES, buildSteppedLoadProfiles('dev-1'));
    setMockSteppedLoadFlow('dev-1');

    const app = createApp();
    await initApp(app);
    await app.refreshFlowConflictsForUi();

    const capture = captureLogger();
    try {
      // Issued longer ago than the confirmation window, so the executor's prune
      // retires it as stale before the device's delayed answer arrives.
      app.deviceControlHelpers.markSteppedLoadDesiredStepIssued({
        deviceId: 'dev-1',
        desiredStepId: 'max',
        previousStepId: 'low',
        issuedAtMs: Date.now() - STEPPED_LOAD_COMMAND_STALE_MS - 1,
      });
      expect(app.steppedCommandStore.pruneStale()).toBe(true);
      expect(app.steppedCommandStore.getDesired('dev-1')).toMatchObject({ status: 'stale' });
      // The prior report is the observer's to record — it builds the capability
      // and source itself, so the test states only what the device said and when.
      app.steppedReportedStore.record({
        deviceId: 'dev-1',
        stepId: 'low',
        reportedAtMs: Date.now() - 1000,
      });

      expect(app.deviceControlHelpers.reportSteppedLoadActualStep('dev-1', 'max')).toBe('changed');
      expect(capture.findEvent('stepped_feedback_confirmed')).toMatchObject({
        event: 'stepped_feedback_confirmed',
        deviceId: 'dev-1',
        measureCapabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
        targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
        reportedStepId: 'max',
        desiredStepId: 'max',
        stale: true,
      });
      expect(capture.findEvent('stepped_feedback_external_change')).toBeUndefined();
    } finally {
      capture.restore();
    }
  });

  it('hands the executor every step command that drew no report in a row, until the device reports it', async () => {
    const heater = new MockDevice('dev-1', 'Water heater', ['onoff', 'measure_power']);
    heater.setCapabilityValue('measure_power', 1000);
    heater.setCapabilityValue('onoff', true);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    mockHomeyInstance.settings.set(DEVICE_CONTROL_PROFILES, buildSteppedLoadProfiles('dev-1'));
    setMockSteppedLoadFlow('dev-1');

    const app = createApp();
    await initApp(app);
    await app.refreshFlowConflictsForUi();

    // The Flow that should report the level back never does: each command for
    // `max` expires unanswered, and the next one carries the count on.
    for (const ageMs of [3 * STEPPED_LOAD_COMMAND_STALE_MS, STEPPED_LOAD_COMMAND_STALE_MS + 1]) {
      app.deviceControlHelpers.markSteppedLoadDesiredStepIssued({
        deviceId: 'dev-1', desiredStepId: 'max', previousStepId: 'low', issuedAtMs: Date.now() - ageMs,
      });
      app.steppedCommandStore.pruneStale();
    }
    expect(app.deviceControlHelpers.getSteppedLoadCommandSession('dev-1').unansweredStepCommands)
      .toEqual({ kind: 'unanswered', stepId: 'max', count: 2 });

    app.deviceControlHelpers.reportSteppedLoadActualStep('dev-1', 'max');
    expect(app.deviceControlHelpers.getSteppedLoadCommandSession('dev-1').unansweredStepCommands)
      .toEqual({ kind: 'none' });
  });

  it('counts no step command the Flow answers with another level', async () => {
    const heater = new MockDevice('dev-1', 'Water heater', ['onoff', 'measure_power']);
    heater.setCapabilityValue('measure_power', 1000);
    heater.setCapabilityValue('onoff', true);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    mockHomeyInstance.settings.set(DEVICE_CONTROL_PROFILES, buildSteppedLoadProfiles('dev-1'));
    setMockSteppedLoadFlow('dev-1');

    const app = createApp();
    await initApp(app);
    await app.refreshFlowConflictsForUi();

    // Asked for `max`, the device clamps at `low`, and the report-back Flow
    // says so. The command still expires, but the Flow answered it.
    const issueMax = (ageMs: number) => app.deviceControlHelpers.markSteppedLoadDesiredStepIssued({
      deviceId: 'dev-1', desiredStepId: 'max', previousStepId: 'low', issuedAtMs: Date.now() - ageMs,
    });
    issueMax(3 * STEPPED_LOAD_COMMAND_STALE_MS);
    expect(app.deviceControlHelpers.reportSteppedLoadActualStep('dev-1', 'low')).toBe('changed');
    app.steppedCommandStore.pruneStale();
    // The reissue changes nothing at the device, so a Flow that reports
    // changes says nothing more. That is no unanswered command either.
    issueMax(STEPPED_LOAD_COMMAND_STALE_MS + 1);
    app.steppedCommandStore.pruneStale();

    expect(app.steppedCommandStore.getDesired('dev-1')).toMatchObject({ stepId: 'max', status: 'stale' });
    expect(app.deviceControlHelpers.getSteppedLoadCommandSession('dev-1').unansweredStepCommands)
      .toEqual({ kind: 'none' });
  });

  it('emits stepped_feedback_external_change when reported step changes outside PELS', async () => {
    const heater = new MockDevice('dev-1', 'Water heater', ['onoff', 'measure_power']);
    heater.setCapabilityValue('measure_power', 1000);
    heater.setCapabilityValue('onoff', true); // Stepped-load device under control is on → honest currentOn=true.
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(DEVICE_CONTROL_PROFILES, buildSteppedLoadProfiles('dev-1'));
    setMockSteppedLoadFlow('dev-1');

    const app = createApp();
    await initApp(app);
    await app.refreshFlowConflictsForUi();

    expect(app.deviceControlHelpers.reportSteppedLoadActualStep('dev-1', 'low')).toBe('changed');

    const capture = captureLogger();
    try {
      expect(app.deviceControlHelpers.reportSteppedLoadActualStep('dev-1', 'max')).toBe('changed');
      expect(capture.findEvent('stepped_feedback_external_change')).toMatchObject({
        event: 'stepped_feedback_external_change',
        deviceId: 'dev-1',
        deviceName: 'Water heater',
        measureCapabilityId: PELS_MEASURE_STEP_CAPABILITY_ID,
        targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
        previousStepId: 'low',
        newStepId: 'max',
      });
    } finally {
      capture.restore();
    }
  });

  it('set_capacity_mode flow card changes mode and persists to settings', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    // Get the registered listener for set_capacity_mode
    const setModeListener = mockHomeyInstance.flow._actionCardListeners['set_capacity_mode'];
    expect(setModeListener).toBeDefined();

    // Call the flow card with a new mode
    const result = await setModeListener({ mode: 'Away' });
    expect(result).toBe(true);

    // Verify mode was persisted to settings
    expect(mockHomeyInstance.settings.get(OPERATING_MODE_SETTING)).toBe('Away');

    // Verify internal state was updated
    expect(app.homeModeCatalog.getSnapshot().operatingMode).toBe('Away');
  });

  it('set_capacity_mode flow card throws if mode is empty', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    const setModeListener = mockHomeyInstance.flow._actionCardListeners['set_capacity_mode'];

    await expect(setModeListener({ mode: '' })).rejects.toThrow('Mode must be provided');
    await expect(setModeListener({ mode: '   ' })).rejects.toThrow('Mode must be provided');
  });

  it('set_capacity_limit flow card writes the capacity limit setting', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    const setLimitListener = mockHomeyInstance.flow._actionCardListeners['set_capacity_limit'];
    expect(setLimitListener).toBeDefined();

    const result = await setLimitListener({ limit_kw: 5 });
    expect(result).toBe(true);
    // The settings write is the whole action now: the capacity scalars have one
    // owner, and the change listener reloads them. That listener runs on the
    // settings handler's queue, behind any boot-time writes still draining, so
    // wait for the reload rather than assume it already ran.
    expect(mockHomeyInstance.settings.get('capacity_limit_kw')).toBe(5);
    await waitFor(() => app.capacitySettings.limitKw === 5);
    expect(app.capacitySettings.limitKw).toBe(5);
  });

  it('set_daily_budget_kwh flow card updates daily budget settings', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    const setBudgetListener = mockHomeyInstance.flow._actionCardListeners['set_daily_budget_kwh'];
    expect(setBudgetListener).toBeDefined();

    const result = await setBudgetListener({ budget_kwh: 40 });
    expect(result).toBe(true);
    expect(mockHomeyInstance.settings.get(DAILY_BUDGET_KWH)).toBe(40);
    expect(mockHomeyInstance.settings.get(DAILY_BUDGET_ENABLED)).toBe(true);
    expect(app.dailyBudgetService.getSnapshot()).not.toBeNull();
  });

  it('set_daily_budget_kwh flow card disables daily budget when set to 0', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(DAILY_BUDGET_KWH, 40);
    mockHomeyInstance.settings.set(DAILY_BUDGET_ENABLED, true);

    const app = createApp();
    await initApp(app);

    const setBudgetListener = mockHomeyInstance.flow._actionCardListeners['set_daily_budget_kwh'];
    const result = await setBudgetListener({ budget_kwh: 0 });
    expect(result).toBe(true);
    expect(mockHomeyInstance.settings.get(DAILY_BUDGET_KWH)).toBe(0);
    expect(mockHomeyInstance.settings.get(DAILY_BUDGET_ENABLED)).toBe(false);
  });

  it('set_daily_budget_kwh flow card skips rebuild when unchanged', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(DAILY_BUDGET_KWH, 40);
    mockHomeyInstance.settings.set(DAILY_BUDGET_ENABLED, true);

    const app = createApp();
    await initApp(app);

    const rebuildSpy = vi.spyOn(app.planService, 'rebuildPlanFromCache');
    const setBudgetListener = mockHomeyInstance.flow._actionCardListeners['set_daily_budget_kwh'];
    const result = await setBudgetListener({ budget_kwh: 40 });
    expect(result).toBe(true);
    expect(rebuildSpy).not.toHaveBeenCalled();
    rebuildSpy.mockRestore();
  });

  it('set_daily_budget_kwh flow card leaves reconciliation to the settings pipeline', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    const loadSettingsSpy = vi.spyOn(app.dailyBudgetService, 'loadSettings');
    const updateStateSpy = vi.spyOn(app.dailyBudgetService, 'updateState');
    const rebuildSpy = vi.spyOn(app.planService, 'rebuildPlanFromCache');
    loadSettingsSpy.mockClear();
    updateStateSpy.mockClear();
    rebuildSpy.mockClear();

    const setBudgetListener = mockHomeyInstance.flow._actionCardListeners['set_daily_budget_kwh'];
    const result = await setBudgetListener({ budget_kwh: 45 });

    expect(result).toBe(true);
    expect(loadSettingsSpy).not.toHaveBeenCalled();
    expect(updateStateSpy).not.toHaveBeenCalled();
    expect(rebuildSpy).not.toHaveBeenCalled();

    await app.onUninit?.();
    loadSettingsSpy.mockRestore();
    updateStateSpy.mockRestore();
    rebuildSpy.mockRestore();
  });

  it('set_daily_budget_kwh flow card rejects invalid values', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    const setBudgetListener = mockHomeyInstance.flow._actionCardListeners['set_daily_budget_kwh'];
    await expect(setBudgetListener({ budget_kwh: -1 })).rejects.toThrow('Daily budget must be non-negative (kWh).');
    await expect(setBudgetListener({ budget_kwh: 1 }))
      .rejects.toThrow(`Daily budget must be 0 (to disable) or between ${MIN_DAILY_BUDGET_KWH} and ${MAX_DAILY_BUDGET_KWH} kWh.`);
    await expect(setBudgetListener({ budget_kwh: MAX_DAILY_BUDGET_KWH + 1 }))
      .rejects.toThrow(`Daily budget must be 0 (to disable) or between ${MIN_DAILY_BUDGET_KWH} and ${MAX_DAILY_BUDGET_KWH} kWh.`);
  });

  it('report_power_usage admits signed watts and rejects a non-number or an implausible reading', async () => {
    // Grid export is a NEGATIVE whole-home reading. Rejecting it fenced every
    // exporting home out of the flow power source: an ordinary signed HAN meter
    // could not report at all while exporting, so PELS received no sample and
    // went stale. The Homey Energy source has always passed signed values
    // through (`extractLiveMeterPowerWatts`); this card is the only place that
    // ever disagreed.
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    mockHomeyInstance.settings.set('power_source', 'flow');

    const app = createApp();
    await initApp(app);

    const recordSpy = vi.spyOn(app as unknown as {
      recordPowerSample: (powerW: number, nowMs?: number) => Promise<void>;
    }, 'recordPowerSample');

    const reportPower = mockHomeyInstance.flow._actionCardListeners['report_power_usage'];
    await expect(reportPower({ power: -2500 })).resolves.toBe(true);
    expect(recordSpy).toHaveBeenCalledWith(-2500, expect.any(Number));

    await expect(reportPower({ power: 0 })).resolves.toBe(true);
    await expect(reportPower({ power: 3000 })).resolves.toBe(true);

    // Absence is the only remaining rejection — `readFlowNumberArg` already
    // guarantees finite-or-null, so NaN/Infinity arrive as null.
    await expect(reportPower({})).rejects.toThrow('Power must be a number (W).');
    await expect(reportPower({ power: 'not-a-number' })).rejects.toThrow('Power must be a number (W).');

    // A meter or scaling fault past the plausible bound never reaches the
    // tracker, in either direction; the bound itself is still a reading.
    recordSpy.mockClear();
    await expect(reportPower({ power: 250_001 })).rejects.toThrow('Power must be within ±250000 W.');
    await expect(reportPower({ power: -250_001 })).rejects.toThrow('Power must be within ±250000 W.');
    expect(recordSpy).not.toHaveBeenCalled();
    await expect(reportPower({ power: 250_000 })).resolves.toBe(true);

    recordSpy.mockRestore();
  });

  it('report_power_usage succeeds but ignores the sample until Flow card is the power source', async () => {
    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    const app = createApp();
    await initApp(app);
    const recordSpy = vi.spyOn(app as unknown as {
      recordPowerSample: (powerW: number, nowMs?: number) => Promise<void>;
    }, 'recordPowerSample');
    const reportPower = mockHomeyInstance.flow._actionCardListeners.report_power_usage;

    await expect(reportPower({ power: 4321 })).resolves.toBe(true);
    expect(recordSpy).not.toHaveBeenCalled();

    mockHomeyInstance.settings.set('power_source', 'flow');
    await expect(reportPower({ power: 4321 })).resolves.toBe(true);
    expect(recordSpy).toHaveBeenCalledOnce();
    expect(recordSpy).toHaveBeenCalledWith(4321, expect.any(Number));
  });

  it('stops command authority before awaiting scheduled actions and keeps receipts open until drained', async () => {
    const app = createApp();
    await app.onInit();
    const db = app.getUserdataDatabase();
    const drain = createDeferred();
    const stop = ScheduleService.prototype.stop;
    vi.spyOn(ScheduleService.prototype, 'stop').mockImplementationOnce(async function (this: ScheduleService) {
      await stop.call(this);
      await drain.promise;
    });

    const closing = app.onUninit();
    try {
      expect(app['shutdown'].isStopped()).toBe(true);
      expect(db.prepare('SELECT 1 AS ready').get()).toMatchObject({ ready: 1 });
    } finally {
      drain.resolve();
      await closing;
    }
    expect(() => db.prepare('SELECT 1')).toThrow();
  });

  it('clears a queued power rebuild and resolves its pending promise on uninit', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.setSystemTime(new Date('2024-01-01T00:00:00.000Z'));

    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    // Two tight readings, then 2 s: whether the first ran at once or queued, the
    // last rebuild dispatched just now. A third reading that has moved therefore
    // queues behind the 2 s min interval — the rebuild this case cancels.
    const warmUp = [
      sampleThrottle(app.planRebuildThrottle, { currentPowerW: 9300, powerLimitKw: 9 }),
      sampleThrottle(app.planRebuildThrottle, { currentPowerW: 9500, powerLimitKw: 9 }),
    ];
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all(warmUp);
    const pending = sampleThrottle(app.planRebuildThrottle, { currentPowerW: 9700, powerLimitKw: 9 });

    expect(app.timers.has('planRebuild')).toBe(true);

    await app.onUninit();

    await expect(pending).resolves.toBe('app_uninit');
    expect(app.timers.has('planRebuild')).toBe(false);
  });

  it('enable_device_capacity_control flow card enables capacity control', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    const enableListener = mockHomeyInstance.flow._actionCardListeners['enable_device_capacity_control'];
    expect(enableListener).toBeDefined();

    const result = await enableListener({ device: 'dev-1' });
    expect(result).toBe(true);
    expect(mockHomeyInstance.settings.get('controllable_devices')).toEqual({ 'dev-1': true });
    expect(mockHomeyInstance.settings.getKeys()).not.toContain('managed_devices');
  });

  it('disable_device_capacity_control flow card disables capacity control', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });

    const app = createApp();
    await initApp(app);

    const disableListener = mockHomeyInstance.flow._actionCardListeners['disable_device_capacity_control'];
    expect(disableListener).toBeDefined();

    const result = await disableListener({ device: { id: 'dev-1', name: 'Heater' } });
    expect(result).toBe(true);
    expect(mockHomeyInstance.settings.get('controllable_devices')).toEqual({ 'dev-1': false });
  });

  it('set_capacity_limit flow card rejects invalid values', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    const setLimitListener = mockHomeyInstance.flow._actionCardListeners['set_capacity_limit'];
    await expect(setLimitListener({ limit_kw: -1 })).rejects.toThrow('Limit must be a positive number (kW).');
    await expect(setLimitListener({ limit_kw: 0 })).rejects.toThrow('Limit must be a positive number (kW).');
    await expect(setLimitListener({ limit_kw: NaN })).rejects.toThrow('Limit must be a positive number (kW).');
  });

  it('set_capacity_limit updates plan headroom immediately after a change', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff', 'measure_power']);
    await heater.setCapabilityValue('measure_power', 2000);
    await heater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0.2);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, true);
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });

    const app = createApp();
    await initApp(app);

    const now = Date.now();
    const hourStart = new Date(now);
    hourStart.setMinutes(0, 0, 0);
    const bucketKey = hourStart.toISOString();
    app.powerTracker = {
      buckets: {
        [bucketKey]: 1.3,
      },
      lastTimestamp: now,
      lastPowerW: 2000,
    };

    void app['powerSamplePipeline'].recordPowerSample(2000, now);
    await waitFor(() => {
      const planSnapshot = getLatestPlanSnapshotForTests();
      return Boolean(planSnapshot?.devices?.length);
    });
    let plan = getLatestPlanSnapshotForTests();
    let devPlanState = getPlanDeviceState(plan, 'dev-1');
    expect(devPlanState).toBe('keep');

    const setLimitListener = mockHomeyInstance.flow._actionCardListeners['set_capacity_limit'];
    void setLimitListener({ limit_kw: 1.5 });
    await waitFor(() => (
      getPlanDeviceState(getLatestPlanSnapshotForTests(), 'dev-1') === 'shed'
    ));

    plan = getLatestPlanSnapshotForTests();
    devPlanState = getPlanDeviceState(plan, 'dev-1');
    expect(devPlanState).toBe('shed');

    app.planEngine.state.restoreBackoff.lastInstabilityMs = null;
    if (app.capacityGuard) {
      app.planEngine.state.sheddingActive = false;
    }

    // The restore estimate is 2 kW plus its admission buffer, and the heater
    // still draws 2 kW (dry run). Admission also reads the hour's energy pace,
    // (limit - margin - 1.3 kWh used) / hours left, which is tightest at the top
    // of the hour: 8 kW leaves 6.5 kW of pace even with a full hour to go, so the
    // restore is admitted whatever minute the test runs at (5 kW failed before
    // roughly ten past).
    void setLimitListener({ limit_kw: 8 });
    await waitFor(() => (
      getPlanDeviceState(getLatestPlanSnapshotForTests(), 'dev-1') === 'keep'
    ));

    plan = getLatestPlanSnapshotForTests();
    devPlanState = getPlanDeviceState(plan, 'dev-1');
    expect(devPlanState).toBe('keep');
  });

  it('emits power_updated when power samples arrive', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();
    mockHomeyInstance.api.clearRealtimeEvents();

    const now = new Date('2026-03-03T10:20:00.000Z').getTime();
    await app['powerSamplePipeline'].recordPowerSample(2000, now);

    const powerEvents = mockHomeyInstance.api._realtimeEvents.filter((event) => event.event === 'power_updated');
    expect(powerEvents).toHaveLength(1);
    expect(powerEvents[0].data).toMatchObject({
      // The slim push: the readings stamp plus the classified status — no
      // tracker (the WebView preserves its cached one).
      readings: { state: 'received', lastPowerUpdateMs: now },
      status: expect.objectContaining({
        state: 'live',
        status: expect.objectContaining({
          lastPowerUpdate: now,
        }),
      }),
    });
    expect(powerEvents[0].data).not.toHaveProperty('tracker');
  });

  it('taps the co-sampled generation + SIGNED net power into the PV forecast recorder', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    const recordSample = vi.fn();
    app['runtime'].backgroundCollectors = partialDouble<BackgroundCollectors>({
      pvForecast: partialDouble<PvForecastController>({ recordSample }),
      weather: partialDouble<WeatherRuntime>({ getCurrentOutdoorTemperatureC: () => undefined, dispose: () => {} }),
    });

    const now = new Date('2026-03-03T11:20:00.000Z').getTime();
    // Net is negative while exporting — it must reach the recorder unfloored,
    // before the capacity path runs.
    await app['powerSamplePipeline'].recordPowerSample(-1200, now, { generationW: 900 });
    expect(recordSample).toHaveBeenCalledWith(900, now, -1200);
  });

  it('does not schedule convergence rebuilds for passive recent restore history alone', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0.5);

    vi.useFakeTimers({ toFake: ['performance'] });
    const app = createApp();
    await initApp(app);
    const rebuildSpy = vi.spyOn(app.planService, 'rebuildPlanFromCache');
    await rebuildAtFirstReading(app, rebuildSpy, 5000);

    const nowMs = Date.now();
    getTestExecutionFacts(app.planEngine.state).actuation.lastRestoreMs = nowMs - 1_000;
    getTestExecutionFacts(app.planEngine.state).actuation.lastDeviceRestoreMs = { 'dev-1': nowMs - 1_000 };

    await app['powerSamplePipeline']['runPowerSample']({ generationSegments: [], currentPowerW: 5300, nowMs: nowMs + 1, revision: 0 });

    expect(rebuildSpy).not.toHaveBeenCalled();
    rebuildSpy.mockRestore();
  });

  it('still schedules convergence rebuilds for active overshoot', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff', 'measure_power']);
    await heater.setCapabilityValue('onoff', true);
    heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0.5);
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });

    // Overshoot convergence bypasses the anti-storm guards only while the plan
    // still has something to act on: the heater is on, drawing, and managed
    // with capacity control.
    const app = createApp();
    await initApp(app);
    await app.planService.rebuildPlanFromCache('unknown');

    const rebuildSpy = vi.spyOn(app.planService, 'rebuildPlanFromCache');
    await rebuildAtFirstReading(app, rebuildSpy, 5000);
    // Past the 2 s min interval, so a convergence rebuild runs at once.
    vi.advanceTimersByTime(2000);

    const nowMs = Date.now();
    app.planEngine.state.overshoot.enter(nowMs);

    await app['powerSamplePipeline']['runPowerSample']({ generationSegments: [], currentPowerW: 5300, nowMs: nowMs + 1, revision: 0 });

    expect(rebuildSpy).toHaveBeenCalledWith('power_sample_convergence');
    rebuildSpy.mockRestore();
  });

  // Regression: the 2026-07-06 cpuwarn crash. A persistent overshoot that shedding
  // could not fix (nothing actionable left in the plan) kept convergence true and
  // rebuilt ~1.6s of plan on every jittering power sample until Homey's CPU
  // watchdog killed the app. An unactionable plan must fall back to the throttled
  // max-interval cadence even while the overshoot incident is open.
  it('does not schedule convergence rebuilds for an overshoot the plan cannot act on', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0.5);

    vi.useFakeTimers({ toFake: ['performance'] });
    const app = createApp();
    await initApp(app);
    const rebuildSpy = vi.spyOn(app.planService, 'rebuildPlanFromCache');
    await rebuildAtFirstReading(app, rebuildSpy, 5000);

    const nowMs = Date.now();
    app.planEngine.state.overshoot.enter(nowMs);

    // ≥100 W jitter per sample — meaningful deltas that used to force a rebuild each time.
    await app['powerSamplePipeline']['runPowerSample']({ generationSegments: [], currentPowerW: 5300, nowMs: nowMs + 1, revision: 0 });
    await app['powerSamplePipeline']['runPowerSample']({ generationSegments: [], currentPowerW: 5150, nowMs: nowMs + 2, revision: 0 });

    expect(rebuildSpy).not.toHaveBeenCalled();
    rebuildSpy.mockRestore();
  });

  it('only clears startup stabilization when a power sample advances the tracked timestamp', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp({ preserveStartupRestoreStabilization: true });
    await initApp(app);
    await waitForSnapshot();

    const clearSpy = vi.spyOn(app.planEngine, 'clearStartupRestoreStabilization');
    const baseTs = new Date('2026-03-03T10:20:00.000Z').getTime();

    app.powerTracker.lastTimestamp = baseTs;
    await app['powerSamplePipeline'].recordPowerSample(2000, baseTs);
    expect(clearSpy).not.toHaveBeenCalled();

    await app['powerSamplePipeline'].recordPowerSample(2100, baseTs + 1000);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(clearSpy).toHaveBeenCalledWith(baseTs + 1000);
  });

  it('imports the legacy last-controlled key and hydrates it before the startup-gated plan rebuild', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    heater.setActualCapabilityValue('onoff', false, {
      emitCapabilityEvent: false,
      emitDeviceUpdate: false,
    });
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const controlledAt = new Date('2026-03-03T10:10:00.000Z').getTime();
    mockHomeyInstance.settings.set(DEVICE_LAST_CONTROLLED_MS, { 'dev-1': controlledAt });

    const app = createApp({ preserveStartupRestoreStabilization: true });
    await initApp(app);
    await waitForSnapshot();

    expect(getTestExecutionFacts(app.planEngine.state).actuation.lastDeviceControlledMs).toEqual({ 'dev-1': controlledAt });
  });

  it('coalesces multiple power sample triggers into a single rerun', async () => {
    const app = createApp();
    const passes = [createDeferred(), createDeferred()];
    const calls: Array<{ currentPowerW: number; nowMs: number }> = [];
    const beforePerf = getPerfSnapshot();
    const runSpy = vi.spyOn(app['powerSamplePipeline'] as unknown as { runPowerSample: (...args: unknown[]) => Promise<void> }, 'runPowerSample').mockImplementation(async (...args: unknown[]) => {
      const [request] = args as [{ currentPowerW: number; nowMs: number }];
      calls.push({ currentPowerW: request.currentPowerW, nowMs: request.nowMs });
      const pass = passes[calls.length - 1];
      if (!pass) throw new Error(`Unexpected power sample pass ${calls.length}`);
      await pass.promise;
    });

    try {
      const first = app['powerSamplePipeline'].recordPowerSample(1000, 1);
      await flushPromises();
      expect(app['powerSamplePipeline'].getStableSampleRevision())
        .toEqual({ state: 'pending' });
      const second = app['powerSamplePipeline'].recordPowerSample(2000, 2);
      const third = app['powerSamplePipeline'].recordPowerSample(3000, 3);

      await flushPromises();
      expect(app['powerSamplePipeline'].getStableSampleRevision())
        .toEqual({ state: 'pending' });
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([{ currentPowerW: 1000, nowMs: 1 }]);

      passes[0].resolve();
      await flushPromises();

      expect(runSpy).toHaveBeenCalledTimes(2);
      expect(calls[1]).toEqual({ currentPowerW: 3000, nowMs: 3 });
      expect(app['powerSamplePipeline'].getStableSampleRevision())
        .toEqual({ state: 'pending' });

      passes[1].resolve();
      await Promise.all([first, second, third]);
      expect(app['powerSamplePipeline'].getStableSampleRevision())
        .toEqual({ state: 'stable', revision: 3 });

      const afterPerf = getPerfSnapshot();
      expect(runSpy).toHaveBeenCalledTimes(2);
      expect((afterPerf.counts.power_sample_requested_total || 0) - (beforePerf.counts.power_sample_requested_total || 0)).toBe(3);
      expect((afterPerf.counts.power_sample_rerun_requested_total || 0) - (beforePerf.counts.power_sample_rerun_requested_total || 0)).toBe(1);
      expect((afterPerf.counts.power_sample_rerun_coalesced_total || 0) - (beforePerf.counts.power_sample_rerun_coalesced_total || 0)).toBe(1);
      expect((afterPerf.counts.power_sample_rerun_executed_total || 0) - (beforePerf.counts.power_sample_rerun_executed_total || 0)).toBe(1);
    } finally {
      runSpy.mockRestore();
    }
  });

  it('never runs power samples in parallel while reruns are pending', async () => {
    const app = createApp();
    const passes = [createDeferred(), createDeferred(), createDeferred()];
    let active = 0;
    let maxActive = 0;
    let runIndex = 0;
    const runSpy = vi.spyOn(app['powerSamplePipeline'] as unknown as { runPowerSample: (...args: unknown[]) => Promise<void> }, 'runPowerSample').mockImplementation(async () => {
      const pass = passes[runIndex];
      runIndex += 1;
      if (!pass) throw new Error(`Unexpected power sample pass ${runIndex}`);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await pass.promise;
      active -= 1;
    });

    try {
      const first = app['powerSamplePipeline'].recordPowerSample(1000, 1);
      await flushPromises();
      const second = app['powerSamplePipeline'].recordPowerSample(2000, 2);
      const third = app['powerSamplePipeline'].recordPowerSample(3000, 3);

      await flushPromises();
      passes[0].resolve();
      await flushPromises();

      const fourth = app['powerSamplePipeline'].recordPowerSample(4000, 4);
      const fifth = app['powerSamplePipeline'].recordPowerSample(5000, 5);
      await flushPromises();

      passes[1].resolve();
      await flushPromises();
      passes[2].resolve();
      await Promise.all([first, second, third, fourth, fifth]);

      expect(runSpy).toHaveBeenCalledTimes(3);
      expect(maxActive).toBe(1);
    } finally {
      runSpy.mockRestore();
    }
  });

  it('uses the latest request state for a coalesced rerun', async () => {
    const app = createApp();
    const passes = [createDeferred(), createDeferred()];
    const calls: Array<{ currentPowerW: number; nowMs: number }> = [];
    const runSpy = vi.spyOn(app['powerSamplePipeline'] as unknown as { runPowerSample: (...args: unknown[]) => Promise<void> }, 'runPowerSample').mockImplementation(async (...args: unknown[]) => {
      const [request] = args as [{ currentPowerW: number; nowMs: number }];
      calls.push({ currentPowerW: request.currentPowerW, nowMs: request.nowMs });
      const pass = passes[calls.length - 1];
      if (!pass) throw new Error(`Unexpected power sample pass ${calls.length}`);
      await pass.promise;
    });

    try {
      const first = app['powerSamplePipeline'].recordPowerSample(1200, 10);
      await flushPromises();
      const second = app['powerSamplePipeline'].recordPowerSample(2200, 20);
      const third = app['powerSamplePipeline'].recordPowerSample(3200, 30);

      passes[0].resolve();
      await flushPromises();
      expect(calls).toEqual([
        { currentPowerW: 1200, nowMs: 10 },
        { currentPowerW: 3200, nowMs: 30 },
      ]);

      passes[1].resolve();
      await Promise.all([first, second, third]);
    } finally {
      runSpy.mockRestore();
    }
  });

  it('keeps normal single-sample behavior unchanged when no rerun is needed', async () => {
    const app = createApp();
    const beforePerf = getPerfSnapshot();
    const runSpy = vi.spyOn(app['powerSamplePipeline'] as unknown as { runPowerSample: (...args: unknown[]) => Promise<void> }, 'runPowerSample').mockResolvedValue(undefined);

    try {
      await app['powerSamplePipeline'].recordPowerSample(1500, 50);

      const afterPerf = getPerfSnapshot();
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(runSpy).toHaveBeenCalledWith(expect.objectContaining({ currentPowerW: 1500, nowMs: 50 }));
      expect((afterPerf.counts.power_sample_requested_total || 0) - (beforePerf.counts.power_sample_requested_total || 0)).toBe(1);
      expect((afterPerf.counts.power_sample_rerun_requested_total || 0) - (beforePerf.counts.power_sample_rerun_requested_total || 0)).toBe(0);
      expect((afterPerf.counts.power_sample_rerun_coalesced_total || 0) - (beforePerf.counts.power_sample_rerun_coalesced_total || 0)).toBe(0);
      expect((afterPerf.counts.power_sample_rerun_executed_total || 0) - (beforePerf.counts.power_sample_rerun_executed_total || 0)).toBe(0);
    } finally {
      runSpy.mockRestore();
    }
  });

  it('starts a fresh power sample loop when a new request lands right after the previous loop completes', async () => {
    const app = createApp();
    const calls: Array<{ currentPowerW: number; nowMs: number }> = [];
    let trailingRequest: Promise<unknown> | undefined;
    const scheduleTrailingRequest = () => {
      void Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => {
          trailingRequest = app['powerSamplePipeline'].recordPowerSample(2400, 24);
        });
    };
    const runSpy = vi.spyOn(app['powerSamplePipeline'] as unknown as { runPowerSample: (...args: unknown[]) => Promise<void> }, 'runPowerSample').mockImplementation(async (...args: unknown[]) => {
      const [request] = args as [{ currentPowerW: number; nowMs: number }];
      calls.push({ currentPowerW: request.currentPowerW, nowMs: request.nowMs });
      if (calls.length === 1) {
        scheduleTrailingRequest();
      }
    });

    try {
      await app['powerSamplePipeline'].recordPowerSample(1400, 14);
      await waitFor(() => trailingRequest !== undefined);
      await trailingRequest;

      expect(runSpy).toHaveBeenCalledTimes(2);
      expect(calls).toEqual([
        { currentPowerW: 1400, nowMs: 14 },
        { currentPowerW: 2400, nowMs: 24 },
      ]);
    } finally {
      runSpy.mockRestore();
    }
  });

  it('records an external target drift as observed state without asking for a re-plan', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('measure_power', 1000);
    await heater.setCapabilityValue('measure_temperature', 21);
    await heater.setCapabilityValue('target_temperature', 20);
    await heater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 20 } });
    mockHomeyInstance.settings.set('operating_mode', 'Home');

    connectLiveFeed();
    const app = createApp();
    await initApp(app);
    clearRecentLocalCapabilityWrites(app);
    const rebuildSpy = vi.spyOn(app.planService, 'rebuildPlanFromCache');

    const lastUpdated = new Date().toISOString();
    emitDeviceUpdate({ ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1',
      name: 'Heater',
      class: 'heater',
      capabilities: ['target_temperature', 'measure_temperature', 'measure_power', 'onoff'],
      capabilitiesObj: {
        target_temperature: { id: 'target_temperature', value: 18, units: '°C', lastUpdated },
        measure_temperature: { id: 'measure_temperature', value: 21, units: '°C', lastUpdated },
        measure_power: { id: 'measure_power', value: 0, lastUpdated },
        onoff: { id: 'onoff', value: true, lastUpdated },
      },
    });

    // The setpoint moved outside PELS. The observation lands in observed state
    // and stops there. It used to request a re-assert of the committed plan —
    // the lane that breached the hard cap in production (inc_26449fb9) by
    // re-applying a decision made before the observation — and then, for a
    // while, a re-plan, which still decided a capacity question from a
    // whole-home reading taken before the device moved. The reading that sees
    // it is what re-plans.
    await waitFor(() => app.latestTargetSnapshot
      .find((device) => device.id === 'dev-1')
      ?.targets?.some((t) => t.id === 'target_temperature' && t.value === 18) === true);
    await new Promise((resolve) => setTimeout(resolve, REALTIME_DEVICE_RECONCILE_SETTLE_WAIT_MS));

    expect(rebuildSpy).not.toHaveBeenCalled();
  });

  it('requests no plan rebuild when native EV state of charge changes, even with EV boost configured', async () => {
    mockHomeyInstance.settings.set(EV_BOOST_SETTINGS, {
      'ev-1': { enabled: true, boostBelowPercent: 40 },
    });
    mockHomeyInstance.settings.set('managed_devices', { 'ev-1': true });
    const charger = new MockDevice(
      'ev-1',
      'Garage Charger',
      ['measure_battery', 'measure_power', 'evcharger_charging', 'evcharger_charging_state'],
      'evcharger',
    );
    await charger.setCapabilityValue('measure_battery', 42);
    await charger.setCapabilityValue('measure_power', 0);
    await charger.setCapabilityValue('evcharger_charging', true);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    setMockDrivers({ ev: new MockDriver('ev', [charger]) });

    connectLiveFeed();
    const app = createApp();
    await initApp(app);
    expect(app.deviceManager.getSnapshotByDeviceId('ev-1')?.stateOfCharge)
      .toMatchObject({ report: { percent: 42 } });
    const requestSpy = vi.spyOn(app['planRebuildScheduler'], 'request');

    const lastUpdated = new Date().toISOString();
    emitDeviceUpdate({ ...HOMEY_DEVICE_FIELDS,
      id: 'ev-1',
      name: 'Garage Charger',
      class: 'evcharger',
      capabilities: ['measure_battery', 'measure_power', 'evcharger_charging', 'evcharger_charging_state'],
      capabilitiesObj: {
        measure_battery: { id: 'measure_battery', value: 35, lastUpdated },
        measure_power: { id: 'measure_power', value: 0, lastUpdated },
        evcharger_charging: { id: 'evcharger_charging', value: true, lastUpdated },
        evcharger_charging_state: { id: 'evcharger_charging_state', value: 'plugged_in_charging', lastUpdated },
      },
    });

    // An SoC reading is a device observation, and a device observation is not a
    // capacity trigger — this one used to request a `realtime_ev_soc` rebuild.
    // The boost decision it feeds is made from the next whole-home reading
    // instead, at most one poll interval later.
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('writes nothing on an external target drift, and still sheds on the next power sample', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('measure_temperature', 21);
    await heater.setCapabilityValue('measure_power', 360);
    await heater.setCapabilityValue('target_temperature', 23);
    await heater.setCapabilityValue('onoff', true);
    heater.configureCapabilityBehavior('target_temperature', {
      onApiWrite: {
        accept: true,
        updateActual: true,
        updateApi: true,
        emitCapabilityEvent: true,
        emitDeviceUpdate: false,
      },
    });
    heater.configureCapabilityBehavior('onoff', {
      onApiWrite: {
        accept: true,
        updateActual: true,
        updateApi: true,
        emitCapabilityEvent: true,
        emitDeviceUpdate: false,
      },
    });

    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Away');
    mockHomeyInstance.settings.set('mode_device_targets', { Away: { 'dev-1': 23 } });
    mockHomeyInstance.settings.set('overshoot_behaviors', { 'dev-1': { action: 'turn_off' } });

    connectLiveFeed();
    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    const setCapabilitySpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const logSpy = vi.spyOn(app, 'log');

    let fightBackTimer: ReturnType<typeof setTimeout> | null = null;
    const writeCapability = heater.setCapabilityValue.bind(heater);
    const onoffFlow = vi.spyOn(heater, 'setCapabilityValue').mockImplementation(async (capabilityId, value) => {
      await writeCapability(capabilityId, value);
      if (capabilityId !== 'onoff' || value !== false) return;
      // Async fight-back: device resists being turned off, but the response
      // arrives after the DeviceTransport's setCapability returns so the
      // device.update realtime event can overwrite the local snapshot.
      fightBackTimer = setTimeout(() => {
        heater.setActualCapabilityValue('onoff', true, {
          updateActual: true,
          updateApi: true,
          emitCapabilityEvent: true,
          emitDeviceUpdate: true,
        });
        fightBackTimer = null;
      }, 10);
    });

    try {
      // The setpoint moves outside PELS. Nothing is written back: the
      // observation triggers no rebuild, and there is no lane that re-asserts
      // the committed plan. This used to need a suppressed circuit breaker to
      // reach the same assertion.
      heater.setActualCapabilityValue('target_temperature', 25, {
        updateActual: true,
        updateApi: true,
        emitCapabilityEvent: true,
        emitDeviceUpdate: false,
      });
      await new Promise((resolve) => setTimeout(resolve, REALTIME_DEVICE_RECONCILE_SETTLE_WAIT_MS));
      // The drift reached PELS: without this, "nothing written back" would also
      // hold for a frame that went nowhere.
      expect(app.latestTargetSnapshot.find((device: { id: string }) => device.id === 'dev-1')).toMatchObject({
        targets: [expect.objectContaining({ id: 'target_temperature', value: 25 })],
      });

      const targetWritesBeforeShedding = setCapabilitySpy.mock.calls.filter(([path, body]) => (
        path === 'manager/devices/device/dev-1/capability/target_temperature'
        && (body as { value?: unknown } | undefined)?.value === 23
      )).length;
      expect(targetWritesBeforeShedding).toBe(0);

      steerCapacityPace(app, 0.1);

      await app['powerSamplePipeline'].recordPowerSample(1000);
      await waitFor(() => setCapabilitySpy.mock.calls.filter(([path, body]) => (
        path === 'manager/devices/device/dev-1/capability/onoff'
        && (body as { value?: unknown } | undefined)?.value === false
      )).length >= 1, 5000);

      const targetWritesAfterShedding = setCapabilitySpy.mock.calls.filter(([path, body]) => (
        path === 'manager/devices/device/dev-1/capability/target_temperature'
        && (body as { value?: unknown } | undefined)?.value === 23
      )).length;
      expect(targetWritesAfterShedding).toBe(targetWritesBeforeShedding);
      expect(app.planService.getLatestPlanSnapshot()?.devices[0]).toMatchObject({
        id: 'dev-1',
        plannedState: 'shed',
        plannedTarget: 23,
      });
    } finally {
      setCapabilitySpy.mockRestore();
      logSpy.mockRestore();
      if (fightBackTimer) clearTimeout(fightBackTimer);
      onoffFlow.mockRestore();
    }
  });

  it('leaves the rebuild suppressions alone for a temperature-only realtime device update', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('measure_temperature', 21);
    await heater.setCapabilityValue('target_temperature', 20);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });

    connectLiveFeed();
    const app = createApp();
    await initApp(app);
    const observation = vi.spyOn(app.planRebuildThrottle, 'onObservation');

    const lastUpdated = new Date().toISOString();
    emitDeviceUpdate({ ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1',
      name: 'Heater',
      class: 'heater',
      capabilities: ['target_temperature', 'measure_temperature', 'measure_power', 'onoff'],
      capabilitiesObj: {
        target_temperature: { id: 'target_temperature', value: 20, units: '°C', lastUpdated },
        measure_temperature: { id: 'measure_temperature', value: 23, units: '°C', lastUpdated },
        measure_power: { id: 'measure_power', value: 1000, lastUpdated },
        onoff: { id: 'onoff', value: true, lastUpdated },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, REALTIME_DEVICE_RECONCILE_SETTLE_WAIT_MS));

    // `measure_temperature` is not a control capability, so the producer reports
    // `observedControlStateChanged: false` and the observation reaches neither the
    // external-off hold nor the suppression latches — whatever backoff the
    // throttle holds stands. That filter is the producer's job, and it is what
    // keeps a chatty sensor from un-suppressing a rebuild every few seconds.
    expect(observation).not.toHaveBeenCalled();
    expect(app.latestTargetSnapshot.find((device: { id: string }) => device.id === 'dev-1')).toMatchObject({
      temperature: {
        currentTemperature: 23,
        target: { id: 'target_temperature', value: 20 },
      },
      binaryControl: { on: true },
    });
  });

  it('emits power_updated when the power tracker is replaced for the settings UI reset flow', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();
    mockHomeyInstance.api.clearRealtimeEvents();

    const now = new Date('2026-03-03T10:20:00.000Z').getTime();
    const nextState = {
      lastPowerW: 0,
      lastTimestamp: now,
      buckets: { [getHourBucketKey(now)]: 0 },
    };
    app.replacePowerTrackerForUi(nextState);

    const powerEvents = mockHomeyInstance.api._realtimeEvents.filter((event) => event.event === 'power_updated');
    expect(powerEvents).toHaveLength(1);
    expect(powerEvents[0].data).toMatchObject({
      // The slim push: the readings stamp plus the classified status — no
      // tracker (the WebView preserves its cached one).
      readings: { state: 'received', lastPowerUpdateMs: now },
      status: expect.objectContaining({
        state: 'live',
        status: expect.objectContaining({
          lastPowerUpdate: now,
        }),
      }),
    });
    expect(powerEvents[0].data).not.toHaveProperty('tracker');
    expect(app.getTrackerStore().load('main')).toMatchObject(nextState);
  });

  it('classifies a power_updated push from a latch-less tracker as not measured, never last run\'s blob', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();
    // The state the classifier exists to close: a status stands in the
    // registry while nothing this run vouches for it any more.
    app.planStatuses.publish(MAIN_HOME_ID, { lastPowerUpdate: 1, powerFreshnessState: 'fresh' } as never);
    mockHomeyInstance.api.clearRealtimeEvents();

    // A tracker replacement with no measurement latch (import/backfill of
    // history only). The push must not resurrect the stored blob as live.
    app.replacePowerTrackerForUi({
      buckets: { [getHourBucketKey(Date.now())]: 0 },
    });

    const powerEvents = mockHomeyInstance.api._realtimeEvents.filter((event) => event.event === 'power_updated');
    expect(powerEvents).toHaveLength(1);
    expect(powerEvents[0].data).toMatchObject({
      status: { state: 'unavailable', reason: 'no_measurement' },
    });
    // A latch-less tracker has no stamp, so the push carries no readings fact
    // (the WebView keeps its last-known one) and no tracker.
    expect(powerEvents[0].data).not.toHaveProperty('readings');
    expect(powerEvents[0].data).not.toHaveProperty('tracker');
    // The published status is preserved — the push changed only the claim.
    expect(app.planStatuses.read(MAIN_HOME_ID))
      .toEqual({ state: 'resolved', status: { lastPowerUpdate: 1, powerFreshnessState: 'fresh' } });
  });

  it('coalesces same-hour power tracker settings persistence while a save is pending', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.setSystemTime(new Date('2026-03-03T10:05:00.000Z'));
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    const settingsSetSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const storeSaveSpy = vi.spyOn(app.getTrackerStore(), 'save');
    const beforeCounts = getPerfSnapshot().counts;
    const start = new Date('2026-03-03T10:05:00.000Z').getTime();
    app.powerTracker = { lastPowerW: 1000, lastTimestamp: start };
    settingsSetSpy.mockClear();
    storeSaveSpy.mockClear();

    app['savePowerTracker']({ lastPowerW: 1100, lastTimestamp: start + 1000 }, trackedReading);
    app['savePowerTracker']({ lastPowerW: 1200, lastTimestamp: start + 2000 }, trackedReading);
    app['savePowerTracker']({ lastPowerW: 1300, lastTimestamp: start + 3000 }, trackedReading);

    expect(storeSaveSpy).not.toHaveBeenCalled();
    expect(app.timers.has('powerTrackerSave')).toBe(true);

    await vi.advanceTimersByTimeAsync(60 * 1000);

    // One store write for three samples, and never a settings write.
    expect(storeSaveSpy).toHaveBeenCalledTimes(1);
    expect(storeSaveSpy.mock.calls[0]?.[1]).toMatchObject({ lastPowerW: 1300, lastTimestamp: start + 3000 });
    expect(settingsSetSpy.mock.calls.filter(([key]) => key === 'power_tracker_state')).toHaveLength(0);
    const afterCounts = getPerfSnapshot().counts;
    expect((afterCounts['power_tracker_store.scheduled_total'] || 0)
      - (beforeCounts['power_tracker_store.scheduled_total'] || 0)).toBe(1);
    expect((afterCounts['power_tracker_store.skipped_pending_total'] || 0)
      - (beforeCounts['power_tracker_store.skipped_pending_total'] || 0)).toBe(2);
    expect((afterCounts['power_tracker_store.save_reason.scheduled_total'] || 0)
      - (beforeCounts['power_tracker_store.save_reason.scheduled_total'] || 0)).toBe(1);
  });

  it('flushes pending power tracker persistence when samples cross a UTC hour boundary', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.setSystemTime(new Date('2026-03-03T10:59:58.000Z'));
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    const storeSaveSpy = vi.spyOn(app.getTrackerStore(), 'save');
    const beforeCounts = getPerfSnapshot().counts;
    const start = new Date('2026-03-03T10:59:58.000Z').getTime();
    app.powerTracker = { lastPowerW: 1000, lastTimestamp: start };
    storeSaveSpy.mockClear();

    app['savePowerTracker']({ lastPowerW: 1100, lastTimestamp: start + 1000 }, trackedReading);
    expect(app.timers.has('powerTrackerSave')).toBe(true);

    app['savePowerTracker']({ lastPowerW: 1200, lastTimestamp: start + 3000 }, trackedReading);

    expect(storeSaveSpy).toHaveBeenCalledTimes(1);
    expect(storeSaveSpy.mock.calls[0]?.[1]).toMatchObject({ lastPowerW: 1200, lastTimestamp: start + 3000 });
    expect(app.timers.has('powerTrackerSave')).toBe(false);
    const afterCounts = getPerfSnapshot().counts;
    expect((afterCounts['power_tracker_store.forced_hour_rollover_total'] || 0)
      - (beforeCounts['power_tracker_store.forced_hour_rollover_total'] || 0)).toBe(1);
    expect((afterCounts['power_tracker_store.save_reason.hour_rollover_total'] || 0)
      - (beforeCounts['power_tracker_store.save_reason.hour_rollover_total'] || 0)).toBe(1);
  });

  it('set_capacity_mode flow card handles autocomplete object format', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    const setModeListener = mockHomeyInstance.flow._actionCardListeners['set_capacity_mode'];

    // Autocomplete returns an object with id and name, not a plain string
    const result = await setModeListener({ mode: { id: 'Away', name: 'Away' } });
    expect(result).toBe(true);

    expect(mockHomeyInstance.settings.get(OPERATING_MODE_SETTING)).toBe('Away');
    expect(app.homeModeCatalog.getSnapshot().operatingMode).toBe('Away');
  });

  it('triggers operating_mode_changed when mode changes', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    const setModeListener = mockHomeyInstance.flow._actionCardListeners['set_capacity_mode'];
    void setModeListener({ mode: 'Away' });

    const triggers = mockHomeyInstance.flow._triggerCardTriggers['operating_mode_changed'] || [];
    expect(triggers.length).toBe(1);
    expect(triggers[0].state).toEqual({ mode: 'Away' });
  });

  it('operating_mode_changed trigger filters by selected mode', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);

    const triggerListener = mockHomeyInstance.flow._triggerCardRunListeners['operating_mode_changed'];
    expect(typeof triggerListener).toBe('function');

    await expect(triggerListener({ mode: 'Away' }, { mode: 'Away' })).resolves.toBe(true);
    await expect(triggerListener({ mode: { id: 'Away', name: 'Away' } }, { mode: 'Away' })).resolves.toBe(true);
    await expect(triggerListener({ mode: 'Home' }, { mode: 'Away' })).resolves.toBe(false);

    expect(app).toBeDefined();
  });

  it('set_capacity_mode applies device targets when not in dry run', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff', 'measure_power']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set up mode targets before init
    mockHomeyInstance.settings.set('mode_device_targets', { Away: { 'dev-1': 16 } });
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });

    const app = createApp();
    await initApp(app);

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const setModeListener = mockHomeyInstance.flow._actionCardListeners['set_capacity_mode'];
    await setModeListener({ mode: 'Away' });
    await waitFor(() => putSpy.mock.calls.length > 0);

    // Verify setCapabilityValue was called to apply the target
    expect(putSpy).toHaveBeenCalledWith(
      'manager/devices/device/dev-1/capability/target_temperature',
      pelsCapabilityWrite(16),
    );
  });

  it('does not apply device targets when operating_mode changes in dry run', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('mode_device_targets', { Away: { 'dev-1': 16 } });
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, true);

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    // Changing the operating_mode setting should not apply targets in dry run
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Away');
    await flushPromises();

    expect(putSpy).not.toHaveBeenCalled();
  });

  it('does not reapply mode target when device is already at target', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    await heater.setCapabilityValue('measure_temperature', 19);
    await heater.setCapabilityValue('target_temperature', 19);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 19 } });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    app.planService.rebuildPlanFromCache('unknown');
    await flushPromises();

    expect(putSpy).not.toHaveBeenCalled();
  });

  it('does not spam target writes when the device accepts the write but Homey snapshot data stays stale', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('measure_temperature', 21);
    await heater.setCapabilityValue('measure_power', 1200);
    await heater.setCapabilityValue('target_temperature', 18);
    await heater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    // Configure target_temperature to accept API writes but keep API-visible value stale
    heater.configureCapabilityBehavior('target_temperature', {
      onApiWrite: { accept: true, updateActual: true, updateApi: false },
    });
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    app.homey.settings.set('mode_device_targets', { Home: { 'dev-1': 20 } });
    app.homeModeCatalog.reload();

    const nowSpy = vi.spyOn(Date, 'now');
    try {
      const baseNow = new Date('2026-03-12T11:00:00.000Z').getTime();
      nowSpy.mockReturnValue(baseNow);

      await app.planService.rebuildPlanFromCache('unknown');
      expect(putSpy).toHaveBeenCalledTimes(1);
      expect(putSpy).toHaveBeenLastCalledWith(
        'manager/devices/device/dev-1/capability/target_temperature',
        pelsCapabilityWrite(20),
      );
      expect(heater.getActualCapabilityValue('target_temperature')).toBe(20);

      nowSpy.mockReturnValue(baseNow + 1_000);
      await app.refreshTargetDevicesSnapshot();
      await app.planService.rebuildPlanFromCache('unknown');

      // The write is no longer treated as confirmed just because the API call
      // completed. The plan should keep waiting for a real observation.
      expect(putSpy).toHaveBeenCalledTimes(1);
      expect(app.planService.getLatestPlanSnapshot()?.devices[0]).toMatchObject({
        id: 'dev-1',
        plannedTarget: 20,
        pendingTargetCommand: expect.objectContaining({
          desired: 20,
          status: 'waiting_confirmation',
        }),
      });
      // A stale snapshot refresh must not clear the pending target.
      nowSpy.mockReturnValue(baseNow + 1_000);
      await app.refreshTargetDevicesSnapshot();
      await app.planService.rebuildPlanFromCache('unknown');
      expect(putSpy).toHaveBeenCalledTimes(1);
      expect(app.planService.getLatestPlanSnapshot()?.devices[0]).toMatchObject({
        id: 'dev-1',
        pendingTargetCommand: expect.objectContaining({
          desired: 20,
          status: 'waiting_confirmation',
          lastObservedValue: 18,
        }),
      });

      // Simulate the API snapshot catching up to the actual value
      heater.syncActualToApi('target_temperature');
      nowSpy.mockReturnValue(baseNow + 2_000);
      await app.refreshTargetDevicesSnapshot();
      await app.planService.rebuildPlanFromCache('unknown');

      expect(putSpy).toHaveBeenCalledTimes(1);
      expect(app.latestTargetSnapshot.find((device: { id: string }) => device.id === 'dev-1')).toMatchObject({
        targets: [expect.objectContaining({ id: 'target_temperature', value: 20 })],
      });
      expect(app.planService.getLatestPlanSnapshot()?.devices[0]).toMatchObject({
        id: 'dev-1',
        currentTarget: 20,
        plannedTarget: 20,
      });
      expect(app.planService.getLatestPlanSnapshot()?.devices[0].pendingTargetCommand).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('does not let stale snapshot refresh clear fresher realtime target drift', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('measure_temperature', 21);
    await heater.setCapabilityValue('measure_power', 360);
    await heater.setCapabilityValue('target_temperature', 23);
    await heater.setCapabilityValue('onoff', true);
    heater.configureCapabilityBehavior('target_temperature', {
      onApiWrite: {
        accept: true,
        updateActual: false,
        updateApi: true,
        emitCapabilityEvent: false,
        emitDeviceUpdate: false,
      },
    });

    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 23 } });

    connectLiveFeed();
    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    heater.setApiCapabilityValue('target_temperature', 26.5);
    emitDeviceUpdate(heater.toHomeyApiDevice());
    await waitFor(() => (
      app.latestTargetSnapshot.find((device: { id: string }) => device.id === 'dev-1')
        ?.targets?.[0]?.value === 26.5
    ));

    await app.refreshTargetDevicesSnapshot();

    expect(app.latestTargetSnapshot.find((device: { id: string }) => device.id === 'dev-1')).toMatchObject({
      targets: [expect.objectContaining({ id: 'target_temperature', value: 26.5 })],
    });
    expect(app.deviceManager.getDebugObservedSources('dev-1')?.snapshotRefresh).toEqual(expect.objectContaining({
      snapshot: expect.objectContaining({
        targets: [expect.objectContaining({ id: 'target_temperature', value: 26.5 })],
      }),
    }));
  });

  it('confirms a pending target command from the echo of its write', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('measure_temperature', 21);
    await heater.setCapabilityValue('measure_power', 360);
    await heater.setCapabilityValue('target_temperature', 20);
    await heater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    // The pending command below is PELS applying this mode target.
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 18 } });

    connectLiveFeed();
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    await initApp(app);
    await waitForSnapshot();
    // PELS applies the mode target at boot; its echo carries PELS's transaction id.
    const echoTransactionId = ownWriteTransactionId(putSpy as unknown as Mock, 'dev-1', 'target_temperature');

    const nowMs = new Date('2026-03-20T06:00:00.000Z').getTime();
    getTestExecutionFacts(app.planEngine.state).pendingTargetCommands['dev-1'] = {
      desired: 18,
      startedMs: nowMs - 5_000,
      lastAttemptMs: nowMs - 5_000,
      retryCount: 0,
      nextRetryAtMs: nowMs + 30_000,
      status: 'waiting_confirmation',
      lastObservedValue: 20,
      lastObservedSource: 'snapshot_refresh',
    };

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    try {
      await emitCapability('dev-1', 'target_temperature', 18, echoTransactionId);
      await waitFor(() => getTestExecutionFacts(app.planEngine.state).pendingTargetCommands['dev-1'] === undefined);
    } finally {
      nowSpy.mockRestore();
    }

    expect(app.latestTargetSnapshot.find((device: { id: string }) => device.id === 'dev-1')).toMatchObject({
      targets: [expect.objectContaining({ id: 'target_temperature', value: 18 })],
    });
  });

  it('polls device state when a target confirmation has been pending for more than one minute', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('measure_temperature', 21);
    await heater.setCapabilityValue('measure_power', 360);
    await heater.setCapabilityValue('target_temperature', 23);
    await heater.setCapabilityValue('onoff', true);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    // This describe fakes only the interval clocks, so the stuck-confirmation
    // poll fires when the spec advances them, while `Date.now()` stays real.
    const nowMs = Date.now();
    getTestExecutionFacts(app.planEngine.state).pendingTargetCommands['dev-1'] = {
      desired: 16,
      startedMs: nowMs - 60_000 - 1,
      lastAttemptMs: nowMs - 5_000,
      retryCount: 0,
      nextRetryAtMs: nowMs + 30_000,
      status: 'waiting_confirmation',
      lastObservedValue: 23,
      lastObservedSource: 'snapshot_refresh',
    };
    const refreshSpy = vi.spyOn(app.snapshotHelpers['refreshScheduler'], 'refresh').mockResolvedValue(undefined);
    app.snapshotHelpers.startPeriodicSnapshotRefresh();
    try {
      await vi.advanceTimersByTimeAsync(60_000 - 1);
      expect(refreshSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledWith({ targeted: true });
    } finally {
      app.snapshotHelpers.stop();
    }
  });

  it('does not reapply targets when set_capacity_mode is invoked with the current mode (not dry-run)', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    await heater.setCapabilityValue('target_temperature', 19);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 19 } });
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    // The device already sits on the mode's target. (A device that has drifted
    // off it is converged back by the executor whatever the trigger, so drift
    // cannot tell a forced re-apply from ordinary convergence.)
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const setModeListener = mockHomeyInstance.flow._actionCardListeners['set_capacity_mode'];
    await setModeListener({ mode: 'Home' });
    await flushPromises();
    vi.runOnlyPendingTimers();
    await flushPromises();

    expect(putSpy).not.toHaveBeenCalled();
  });

  it('handles mode rename without losing settings or leaving dangling entries', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff', 'measure_power']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 20 } });
    mockHomeyInstance.settings.set('capacity_priorities', { Home: { 'dev-1': 3 } });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    // Simulate UI rename operation (data moved to new key, old removed)
    const renamedTargets = { Cozy: { 'dev-1': 20 } };
    const renamedPriorities = { Cozy: { 'dev-1': 3 } };
    mockHomeyInstance.settings.set('mode_device_targets', renamedTargets);
    mockHomeyInstance.settings.set('capacity_priorities', renamedPriorities);
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Cozy');
    mockHomeyInstance.settings.set('mode_aliases', { home: 'Cozy' });
    await flushPromises();

    // Settings should only contain the renamed mode
    expect(mockHomeyInstance.settings.get('mode_device_targets')).toEqual(renamedTargets);
    expect(mockHomeyInstance.settings.get('capacity_priorities')).toEqual(renamedPriorities);
    expect(mockHomeyInstance.settings.get(OPERATING_MODE_SETTING)).toBe('Cozy');

    // Internal state should use the renamed mode and drop the old one
    expect(app.homeModeCatalog.getSnapshot().operatingMode).toBe('Cozy');
    expect(app.homeModeCatalog.getSnapshot().targets.Cozy['dev-1']).toBe(20);
    expect(app.homeModeCatalog.getSnapshot().targets.Home).toBeUndefined();
    expect(app.homeModeCatalog.getSnapshot().priorities.Home).toBeUndefined();

    const modes = Array.from(app.homeModeCatalog.getAllModes());
    expect(modes).toContain('Cozy');
    expect(modes).not.toContain('Home');

    // Flow condition should resolve using the renamed mode
    const isModeListener = mockHomeyInstance.flow._conditionCardListeners['is_capacity_mode'];
    await expect(isModeListener({ mode: 'Cozy' })).resolves.toBe(true);
    await expect(isModeListener({ mode: 'Home' })).resolves.toBe(true);

    // Targets should still apply for the renamed mode
    expect(await heater.getCapabilityValue('target_temperature')).toBe(20);
  });

  it('keeps existing flow arguments working after a rename via mode aliases', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 20 } });
    mockHomeyInstance.settings.set('capacity_priorities', { Home: { 'dev-1': 3 } });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    // Simulate renaming Home -> Cozy in settings (UI migration)
    mockHomeyInstance.settings.set('mode_device_targets', { Cozy: { 'dev-1': 20 } });
    mockHomeyInstance.settings.set('capacity_priorities', { Cozy: { 'dev-1': 3 } });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Cozy');
    mockHomeyInstance.settings.set('mode_aliases', { home: 'Cozy' });
    await flushPromises();

    // Flow card still holds the old name; alias should resolve it to the new one.
    const isModeListener = mockHomeyInstance.flow._conditionCardListeners['is_capacity_mode'];
    await expect(isModeListener({ mode: 'Home' })).resolves.toBe(true);

    // Keep lint happy about unused app
    expect(app).toBeDefined();
  });

  it('keeps flow arguments working when two modes swap names via aliases', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 20 }, Away: { 'dev-1': 18 } });
    mockHomeyInstance.settings.set('capacity_priorities', { Home: { 'dev-1': 3 }, Away: { 'dev-1': 2 } });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    // Simulate a swap: Home -> Work, Away -> Home (so "Work" takes the old Home data)
    mockHomeyInstance.settings.set('mode_device_targets', { Work: { 'dev-1': 20 }, Home: { 'dev-1': 18 } });
    mockHomeyInstance.settings.set('capacity_priorities', { Work: { 'dev-1': 3 }, Home: { 'dev-1': 2 } });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Work'); // active mode is the renamed former Home
    mockHomeyInstance.settings.set('mode_aliases', { home: 'Work', away: 'Home' });
    await flushPromises();

    expect(app.homeModeCatalog.getSnapshot().operatingMode).toBe('Work');

    const isModeListener = mockHomeyInstance.flow._conditionCardListeners['is_capacity_mode'];

    // Flows still referring to old names should resolve via aliases
    await expect(isModeListener({ mode: 'Away' })).resolves.toBe(false); // Away -> Home (inactive)
    await expect(isModeListener({ mode: 'Home' })).resolves.toBe(true); // Home -> Work (active)

    expect(app).toBeDefined();
  });

  it('does not restore shed devices immediately after recovering from a prolonged overshoot', async () => {
    // Regression: when overshoot lasted longer than SHED_COOLDOWN_MS, the
    // cooldown (computed from overshoot-detection time) had already expired
    // at recovery, so devices were restored immediately — causing another
    // overshoot within seconds.  The fix records lastRecoveryMs so the
    // cooldown window starts from the moment of recovery.
    // The phases span about two and a half minutes of one capacity hour; a wall
    // clock near the hour's end would carry them into the next hour. Wall time is
    // pinned mid-hour (and stubbed per phase below); the rebuild clock is faked
    // and moved with it.
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    vi.setSystemTime(new Date('2026-03-03T10:05:00.000Z'));
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff', 'measure_power']);
    await heater.setCapabilityValue('measure_power', 3000);
    await heater.setCapabilityValue('target_temperature', 23);
    await heater.setCapabilityValue('onoff', true);
    heater.configureCapabilityBehavior('onoff', {
      onApiWrite: {
        accept: true,
        updateActual: true,
        updateApi: true,
        emitCapabilityEvent: true,
        emitDeviceUpdate: false,
      },
    });

    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 5);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'dev-1': 23 } });
    mockHomeyInstance.settings.set('overshoot_behaviors', { 'dev-1': { action: 'turn_off' } });

    const app = createApp();
    await initApp(app);
    await waitForSnapshot();

    const nowSpy = vi.spyOn(Date, 'now');
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    try {
      const baseNow = Date.now();

      // --- Phase 1: trigger overshoot and shed the device ---
      nowSpy.mockReturnValue(baseNow);
      steerCapacityPace(app, 2);
      await app['powerSamplePipeline'].recordPowerSample(3000, baseNow);
      await waitFor(() => (
        getPlanDeviceState(getLatestPlanSnapshotForTests(), 'dev-1') === 'shed'
      ));
      expect(heater.getActualCapabilityValue('onoff')).toBe(false);

      // --- Phase 2: overshoot persists for longer than SHED_COOLDOWN_MS ---
      // (simulates the prolonged shedding observed in production logs)
      const afterLongOvershoot = baseNow + SHED_COOLDOWN_MS + 30_000;
      nowSpy.mockReturnValue(afterLongOvershoot);
      vi.advanceTimersByTime(afterLongOvershoot - baseNow);

      // --- Phase 3: power drops, system recovers ---
      steerCapacityPace(app, 5);
      await heater.setCapabilityValue('measure_power', 0);
      await app.refreshTargetDevicesSnapshot();
      await app['powerSamplePipeline'].recordPowerSample(500, afterLongOvershoot);
      await app.planService.rebuildPlanFromCache('unknown');

      // The device should still be planned as 'shed' because the recovery
      // cooldown (lastRecoveryMs) has just started.
      expect(
        getPlanDeviceState(getLatestPlanSnapshotForTests(), 'dev-1'),
      ).toBe('shed');

      // --- Phase 4: after cooldown expires, the device is restored ---
      const afterCooldown = afterLongOvershoot + SHED_COOLDOWN_MS + 1000;
      nowSpy.mockReturnValue(afterCooldown);
      vi.advanceTimersByTime(afterCooldown - afterLongOvershoot);
      await app['powerSamplePipeline'].recordPowerSample(500, afterCooldown);
      await waitFor(() => (
        getPlanDeviceState(getLatestPlanSnapshotForTests(), 'dev-1') !== 'shed'
      ), 3000);

      expect(
        getPlanDeviceState(getLatestPlanSnapshotForTests(), 'dev-1'),
      ).toBe('keep');
    } finally {
      nowSpy.mockRestore();
      putSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('computePhysicalPowerLimit', () => {
  beforeEach(() => {
    resetMockHomey();
    vi.clearAllTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
  });

  it('starts the drain from the house\'s draw when no build has recorded one yet', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set capacity limit to 5 kW with 0 margin -> sustainable rate = 5 kW
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 5);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);

    // Boot mid-hour, outside the end-of-hour drain, so the boot build records
    // no drain start for this hour whatever minute the real clock is at.
    const bootAt = new Date();
    bootAt.setMinutes(30, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(bootAt.getTime());
    const app = createApp();
    await initApp(app);

    // Inside the end-of-hour drain where burst would be high: 5 minutes left,
    // only 0.5 kWh used, remaining = 4.5 kWh, burstRate = 4.5 / (5/60) = 54 kW.

    // Mock Date.now to be at :55 (5 minutes left - within last 10 minutes)
    const now = new Date();
    now.setMinutes(55, 0, 0);
    const hourStart = new Date(now);
    hourStart.setMinutes(0, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    // Mock the power tracker to simulate some usage
    app.powerTracker = {
      buckets: { [hourStart.toISOString()]: 0.5 },
      lastPowerW: 8000,
    };

    const softLimit = app.computePhysicalPowerLimit();

    // No build has recorded this hour's drain start, so a read starts it from
    // the 8 kW the house draws now, as the next build will: the pace is held at
    // that draw, below the 54 kW burst, and falls from there to 5 kW at :00.
    expect(softLimit).toBeCloseTo(8, 6);

    vi.restoreAllMocks();
  });

  it('allows lower soft limit when budget is exhausted', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set capacity limit to 5 kW with 0 margin -> sustainable rate = 5 kW
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 5);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);

    const app = createApp();
    await initApp(app);

    // Mock the power tracker
    app.powerTracker = {
      buckets: {},
    };

    // Half the hour left: in its last 72 seconds even 0.1 kWh paces above 5 kW.
    const now = new Date();
    now.setMinutes(30, 0, 0);
    const nowMs = now.getTime();
    vi.spyOn(Date, 'now').mockReturnValue(nowMs);

    // Set the bucket to have 4.9 kWh used (almost exhausted budget)
    const bucketKey = getHourBucketKey(nowMs);
    (app.powerTracker.buckets ??= {})[bucketKey] = 4.9;

    const softLimit = app.computePhysicalPowerLimit();

    // With 5 kWh budget, 4.9 used, only 0.1 kWh remaining
    // The burst rate will be low (0.1 / remaining hours)
    // The cap (5 kW) doesn't apply because burst rate is already lower
    expect(softLimit).toBeLessThan(5);
    expect(softLimit).toBeGreaterThanOrEqual(0);
    vi.restoreAllMocks();
  });

  it('returns sustainable rate at start of hour with full budget', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set capacity limit to 5 kW with 0 margin -> sustainable rate = 5 kW
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 5);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);

    const app = createApp();
    await initApp(app);

    // Mock Date.now to be at :00 (start of hour)
    const now = new Date();
    now.setMinutes(0, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    // Mock the power tracker with empty bucket (start of hour)
    app.powerTracker = {
      buckets: {},
    };

    const softLimit = app.computePhysicalPowerLimit();

    // At start of hour with full budget:
    // burstRate = 5 kWh / 1 hour = 5 kW
    // sustainableRate = 5 kW
    // Not in last 10 minutes, so no cap - but burst = sustainable = 5 kW
    expect(softLimit).toBe(5);

    vi.restoreAllMocks();
  });

  it('allows burst rate above sustainable rate mid-hour when under budget', async () => {
    // Test: Halfway through the hour, if we've used less than expected,
    // the burst rate should be allowed to exceed sustainable rate.
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set capacity limit to 7 kW with 0.3 margin -> sustainable rate = 6.7 kW
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 7);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0.3);

    const app = createApp();
    await initApp(app);

    // Mock Date.now to be at :30 (halfway through the hour)
    const now = new Date();
    now.setMinutes(30, 0, 0);
    const hourStart = new Date(now);
    hourStart.setMinutes(0, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    // Mock the power tracker - only used 1.5 kWh (should have used ~3.35 kWh by now)
    app.powerTracker = {
      buckets: { [hourStart.toISOString()]: 1.5 },
    };

    const softLimit = app.computePhysicalPowerLimit();

    // With 6.7 kWh budget, 1.5 used, 5.2 remaining, 0.5 hours left:
    // burstRate = 5.2 / 0.5 = 10.4 kW
    // sustainableRate = 6.7 kW
    // Mid-hour should allow burst rate (10.4 kW), not cap to sustainable (6.7 kW)
    expect(softLimit).toBeGreaterThan(6.7);

    vi.restoreAllMocks();
  });

  it('lets the remaining budget bind below the drain at 8 minutes left', async () => {
    // Test: At :52 (8 minutes left) with the house above what the remaining
    // budget allows, the budget-driven burst rate governs inside the drain.
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set capacity limit to 7 kW with 0.3 margin -> sustainable rate = 6.7 kW
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 7);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0.3);

    // Boot mid-hour, outside the end-of-hour drain, so the boot build records
    // no drain start for this hour whatever minute the real clock is at.
    const bootAt = new Date();
    bootAt.setMinutes(30, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(bootAt.getTime());
    const app = createApp();
    await initApp(app);

    // Mock Date.now to be at :52 (8 minutes left)
    const now = new Date();
    now.setMinutes(52, 0, 0);
    const hourStart = new Date(now);
    hourStart.setMinutes(0, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    // Mock the power tracker - only used 3 kWh (under budget)
    app.powerTracker = {
      buckets: { [hourStart.toISOString()]: 3 },
      lastPowerW: 30000,
    };

    const softLimit = app.computePhysicalPowerLimit();

    // With 6.7 kWh budget, 3 used, 3.7 remaining, and 8 minutes left:
    // burstRate = 3.7 / (8/60) = 27.75 kW, below the 30 kW drain start, so
    // burst governs. (The legacy hard cliff would have clamped this to 6.7 kW.)
    expect(softLimit).toBeCloseTo(27.75, 2);
    expect(softLimit).toBeGreaterThan(6.7);

    vi.restoreAllMocks();
  });

  it('holds the next hour\'s target at :59 when the house draws less than it', async () => {
    // Test: At :59 (1 minute left), a house below the sustainable rate keeps a flat drain at that rate
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Set capacity limit to 7 kW with 0.3 margin -> sustainable rate = 6.7 kW
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 7);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0.3);

    // Boot mid-hour, outside the end-of-hour drain, so the boot build records
    // no drain start for this hour whatever minute the real clock is at.
    const bootAt = new Date();
    bootAt.setMinutes(30, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(bootAt.getTime());
    const app = createApp();
    await initApp(app);

    // Mock Date.now to be at :59 (1 minute left)
    const now = new Date();
    now.setMinutes(59, 0, 0);
    const hourStart = new Date(now);
    hourStart.setMinutes(0, 0, 0);
    vi.spyOn(Date, 'now').mockReturnValue(now.getTime());

    // Mock the power tracker - only used 2 kWh (lots of remaining budget)
    app.powerTracker = {
      buckets: { [hourStart.toISOString()]: 2 },
      lastPowerW: 4000,
    };

    const softLimit = app.computePhysicalPowerLimit();

    // With 6.7 kWh budget, 2 used, 4.7 remaining, and 1 minute left, burst is
    // 282 kW, but the house draws 4 kW: the drain holds the 6.7 kW sustainable
    // rate so the next hour starts at its target.
    expect(softLimit).toBeCloseTo(6.7, 6);

    vi.restoreAllMocks();
  });

  it('publishes a status even with no devices so stale data banner shows', async () => {
    // No devices configured
    setMockDrivers({});

    const app = createApp();
    await initApp(app);

    // A status is published even with no devices — into the registry, never a settings key.
    const read = app.planStatuses.read(MAIN_HOME_ID);
    expect(read.state).toBe('resolved');
    // The stamp is the seeded sample's — a status exists only behind the
    // measurement gate, so it always carries a real timestamp.
    const status = read.state === 'resolved' ? read.status : null;
    expect(typeof status?.lastPowerUpdate).toBe('number');
    expect(Number.isFinite(status?.lastPowerUpdate)).toBe(true);
    expect(mockHomeyInstance.settings.getKeys()).not.toContain('pels_status');
  });

  it('builds device plan in dry-run mode without actuating', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff', 'measure_power']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('target_temperature', 20);
    await heater.setCapabilityValue('measure_power', 1000);

    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    // Enable dry-run mode
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, true);
    // Set up priorities so the device is in the plan
    mockHomeyInstance.settings.set('capacity_priorities', { Home: { 'dev-1': 1 } });
    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });

    const app = createApp();
    await initApp(app);

    // Plan should be built
    const plan = getLatestPlanSnapshotForTests();
    expect(plan).toBeDefined();
    expect(plan.devices).toBeDefined();
    expect(plan.devices.length).toBeGreaterThan(0);

    // A status is published for the main home
    const read = app.planStatuses.read(MAIN_HOME_ID);
    expect(read.state).toBe('resolved');
    expect(read.state === 'resolved' ? read.status : null).toHaveProperty('headroomKw');
  });

  it('backfills managed devices from price optimization settings on first run', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('price_optimization_settings', {
      'dev-1': { enabled: true, cheapDelta: 5, expensiveDelta: -5 },
    });

    const app = createApp();
    await initApp(app);

    expect(mockHomeyInstance.settings.get('managed_devices')).toEqual({ 'dev-1': true });
    expect(mockHomeyInstance.settings.getKeys()).not.toContain('controllable_devices');
  });

  it('backfills capacity control when managed is true and no settings exist', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff', 'measure_power']);
    await heater.setCapabilityValue('onoff', true);
    heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });

    const app = createApp();
    await initApp(app);

    expect(mockHomeyInstance.settings.get('managed_devices')).toEqual({ 'dev-1': true });
    expect(mockHomeyInstance.settings.get('controllable_devices')).toEqual({ 'dev-1': true });
  });

  it('does not enable capacity control when price optimization is enabled', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'dev-1': { enabled: true, cheapDelta: 5, expensiveDelta: -5 },
    });

    const app = createApp();
    await initApp(app);

    expect(mockHomeyInstance.settings.get('managed_devices')).toEqual({ 'dev-1': true });
    expect(mockHomeyInstance.settings.getKeys()).not.toContain('controllable_devices');
  });

  it('does not override explicit unmanaged devices during migration', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('managed_devices', { 'dev-1': false });
    mockHomeyInstance.settings.set('price_optimization_settings', {
      'dev-1': { enabled: true, cheapDelta: 5, expensiveDelta: -5 },
    });

    const app = createApp();
    await initApp(app);

    expect(mockHomeyInstance.settings.get('managed_devices')).toEqual({ 'dev-1': false });
    expect(mockHomeyInstance.settings.getKeys()).not.toContain('controllable_devices');
  });

  it('migration is idempotent - running twice produces same result', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('price_optimization_settings', {
      'dev-1': { enabled: true, cheapDelta: 5, expensiveDelta: -5 },
    });

    const app = createApp();
    await initApp(app);

    const managedAfterFirst = mockHomeyInstance.settings.get('managed_devices');
    const controllableAfterFirst = mockHomeyInstance.settings.get('controllable_devices');

    await cleanupApps();

    const app2 = createApp();
    await initApp(app2);

    const managedAfterSecond = mockHomeyInstance.settings.get('managed_devices');
    const controllableAfterSecond = mockHomeyInstance.settings.get('controllable_devices');

    expect(managedAfterSecond).toEqual(managedAfterFirst);
    expect(controllableAfterSecond).toEqual(controllableAfterFirst);
  });

  it('backfills managed devices from capacity control settings', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff', 'measure_power']);
    await heater.setCapabilityValue('onoff', true);
    heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({
      driverA: new MockDriver('driverA', [heater]),
    });

    mockHomeyInstance.settings.set('controllable_devices', { 'dev-1': true });

    const app = createApp();
    await initApp(app);

    expect(mockHomeyInstance.settings.get('managed_devices')).toEqual({ 'dev-1': true });
    expect(mockHomeyInstance.settings.get('controllable_devices')).toEqual({ 'dev-1': true });
  });
});

describe('periodic snapshot refresh scheduling', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });

    resetMockHomey();
    mockHomeyInstance.settings.set('price_scheme', 'flow');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('logs periodic status at minute :25 and :55', async () => {
    vi.setSystemTime(new Date('2026-03-21T10:00:00Z'));

    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });

    const app = createApp();
    await initApp(app);
    const logSpy = vi.spyOn(app as unknown as Record<'logPeriodicStatus', () => void>, 'logPeriodicStatus').mockImplementation(() => {});

    app.snapshotHelpers.startPeriodicSnapshotRefresh();

    // Advance to :25 — should fire
    await vi.advanceTimersByTimeAsync(25 * 60 * 1000);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith({ includeDeviceHealth: true });

    // Advance to :55 — should fire again
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(logSpy).toHaveBeenCalledTimes(2);
  });

  it('logs periodic status without fetching — the device poll is the only fetcher', async () => {
    // The :25/:55 timer used to fetch every device and then report device health
    // only if that fetch had succeeded. It no longer fetches at all: the 5-minute
    // device poll owns that, so the committed snapshot this reports on is never
    // more than one poll old.
    const app = createApp();
    vi.spyOn(app, 'getNow').mockReturnValue(new Date('2026-03-21T10:00:00Z'));

    const scheduler = app.snapshotHelpers['refreshScheduler'];
    const refreshSpy = vi.spyOn(scheduler, 'refresh').mockResolvedValue(undefined);
    const logSpy = vi.spyOn(app as unknown as Record<'logPeriodicStatus', () => void>, 'logPeriodicStatus').mockImplementation(() => {});
    const rescheduleSpy = vi.spyOn(scheduler, 'schedulePeriodicStatusLog');

    app.snapshotHelpers.startPeriodicSnapshotRefresh();
    refreshSpy.mockClear();

    await vi.advanceTimersByTimeAsync(25 * 60 * 1000);

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith({ includeDeviceHealth: true });
    // Armed once at start, re-armed once after firing. There is nothing to
    // await now, so both happen synchronously.
    expect(rescheduleSpy).toHaveBeenCalledTimes(2);
    // Exactly the five 5-minute polls that fell inside those 25 minutes — the
    // status timer contributed no fetch of its own.
    expect(refreshSpy).toHaveBeenCalledTimes(5);
  });

  it('does not fire at other minutes', async () => {
    vi.setSystemTime(new Date('2026-03-21T10:00:00Z'));

    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });

    const app = createApp();
    await initApp(app);
    const logSpy = vi.spyOn(app as unknown as Record<'logPeriodicStatus', () => void>, 'logPeriodicStatus').mockImplementation(() => {});

    app.snapshotHelpers.startPeriodicSnapshotRefresh();

    // Advance 10 minutes — no scheduled status log
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('polls devices on a fixed cadence, not because an observation aged out', async () => {
    // Regression for the removal of timeout-based device staleness. The poll
    // used to be gated on a 40-minute per-device "stale observation" window, so
    // the app polled only when some device happened to have been quiet a while
    // — and in production that meant re-polling the whole managed set every
    // minute while logging a `stale_device_observation_refresh` line per device
    // per window, for a fetch that recovered a device once in 18 days (a
    // snapshot fetch returns the same per-capability `lastUpdated` Homey already
    // served). The poll is now unconditional: a home whose devices have all just
    // reported polls exactly as often as one whose devices have gone quiet.
    const pollCountFor = async (lastDataAt: string): Promise<number> => {
      // Homey dates each value when the device reports it.
      vi.setSystemTime(new Date(lastDataAt));
      const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
      await heater.setCapabilityValue('onoff', true);
      await heater.setCapabilityValue('measure_power', 1000);
      setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
      mockHomeyInstance.settings.set('managed_devices', { 'dev-1': true });

      vi.setSystemTime(new Date('2026-03-21T10:00:00Z'));
      const app = createApp();
      await initApp(app);
      expect(app.deviceManager.getSnapshot().find((device) => device.id === 'dev-1')?.lastFreshDataMs)
        .toBe(new Date(lastDataAt).getTime());

      const refreshSpy = vi.spyOn(app.snapshotHelpers['refreshScheduler'], 'refresh').mockResolvedValue(undefined);
      app.snapshotHelpers.startPeriodicSnapshotRefresh();
      // 25 minutes: five 5-minute polls, ending exactly on the :25 status log
      // (which no longer fetches, so it contributes nothing here).
      await vi.advanceTimersByTimeAsync(25 * 60 * 1000);
      return refreshSpy.mock.calls.length;
    };

    // Reported one minute ago vs. reported 50 minutes ago — past the retired
    // 40-minute window, which used to be the difference between polling and not.
    const justReported = await pollCountFor('2026-03-21T09:59:00Z');
    const longSilent = await pollCountFor('2026-03-21T09:10:00Z');

    expect(justReported).toBe(5);
    expect(longSilent).toBe(justReported);
  });

  it('does not reschedule the device poll after stop during an in-flight poll', async () => {
    const app = createApp();
    vi.spyOn(app, 'getNow').mockReturnValue(new Date('2026-03-21T10:00:00Z'));
    vi.spyOn(app as unknown as Record<'logPeriodicStatus', () => void>, 'logPeriodicStatus').mockImplementation(() => {});

    let resolveRefresh: (() => void) | undefined;
    const refreshSpy = vi.spyOn(app.snapshotHelpers['refreshScheduler'], 'refresh').mockImplementation(() => (
      new Promise<void>((resolve) => { resolveRefresh = resolve; })
    ));

    app.snapshotHelpers.startPeriodicSnapshotRefresh();

    vi.advanceTimersByTime(5 * 60 * 1000);
    await Promise.resolve();
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Stop mid-poll, then let the in-flight poll resolve: its `finally` must not
    // arm the next one.
    app.snapshotHelpers.stop();
    resolveRefresh?.();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it('wraps to next hour when past :55', async () => {
    vi.setSystemTime(new Date('2026-03-21T10:56:00Z'));

    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });

    const app = createApp();
    await initApp(app);
    const logSpy = vi.spyOn(app as unknown as Record<'logPeriodicStatus', () => void>, 'logPeriodicStatus').mockImplementation(() => {});

    app.snapshotHelpers.startPeriodicSnapshotRefresh();

    // Should not fire during remaining 4 minutes of the hour
    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    expect(logSpy).not.toHaveBeenCalled();

    // Advance to next hour :25 (29 minutes from :56)
    await vi.advanceTimersByTimeAsync(25 * 60 * 1000);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it('skips implicit Homey Energy sample recording when refresh opts out', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });

    mockHomeyInstance.settings.set('power_source', 'homey_energy');

    const app = createApp();
    await initApp(app);
    const recordSpy = vi.spyOn(app['powerSamplePipeline'], 'recordPowerSample').mockResolvedValue({ state: 'admitted', revision: 1 });

    await app.refreshTargetDevicesSnapshot({ recordHomeyEnergySample: false });

    expect(recordSpy).not.toHaveBeenCalled();
  });

  it('records implicit Homey Energy sample during refresh by default', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });

    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');

    const app = createApp();
    await initApp(app);
    const recordSpy = vi.spyOn(app['powerSamplePipeline'], 'recordPowerSample')
      .mockResolvedValue({ state: 'admitted', revision: 1 });
    const refreshSpy = vi.spyOn(app.deviceManager, 'refreshSnapshot')
      .mockResolvedValue({
        meterPowerW: { 'meter-main': 2600 },
        generationW: 900,
      });

    try {
      await app.refreshTargetDevicesSnapshot();
    } finally {
      refreshSpy.mockRestore();
    }

    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(recordSpy).toHaveBeenCalledWith(2600, undefined, {
      powerW: 2600,
      generationW: 900,
      meterDeviceId: 'meter-main',
    });
  });

  it('does not arm multiple concurrent post-actuation refresh timers', async () => {
    const capture = captureLogger();
    try {
      const app = createApp();
      awaitReadAfterCommand(app);
      const refreshSpy = vi.spyOn(app.snapshotHelpers['refreshScheduler'], 'refresh').mockResolvedValue(undefined);

      app.snapshotHelpers.schedulePostActuationRefresh();
      expect(app.snapshotHelpers.hasPendingPostActuationRefresh()).toBe(true);
      app.snapshotHelpers.schedulePostActuationRefresh();

      // Still exactly one armed: the second call took the skip branch below rather
      // than re-arming, which is what `post_actuation_refresh_skipped` proves.
      expect(app.snapshotHelpers.hasPendingPostActuationRefresh()).toBe(true);
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(capture.findEvent('post_actuation_refresh_skipped')).toMatchObject({ reason: 'already_scheduled' });
    } finally {
      capture.restore();
    }
  });

  it('clears post-actuation timer state on stop so it can be armed again', () => {
    const app = createApp();
    awaitReadAfterCommand(app);

    app.snapshotHelpers.schedulePostActuationRefresh();
    expect(app.snapshotHelpers.hasPendingPostActuationRefresh()).toBe(true);

    app.snapshotHelpers.stop();
    expect(app.snapshotHelpers.hasPendingPostActuationRefresh()).toBe(false);

    app.snapshotHelpers.schedulePostActuationRefresh();
    expect(app.snapshotHelpers.hasPendingPostActuationRefresh()).toBe(true);
  });

  it('runs post-actuation refresh without recording a Homey Energy sample', async () => {
    const app = createApp();
    awaitReadAfterCommand(app);
    const refreshSpy = vi.spyOn(app.snapshotHelpers['refreshScheduler'], 'refresh').mockResolvedValue(undefined);

    app.snapshotHelpers.schedulePostActuationRefresh();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(refreshSpy).toHaveBeenCalledWith({ targeted: true, recordHomeyEnergySample: false, writtenDevicesOnly: true });
  });

  it('skips the post-actuation read when every write was settled by its echo', async () => {
    const capture = captureLogger();
    try {
      const app = createApp();
      vi.spyOn(app.snapshotHelpers['refreshScheduler'] as unknown as { getTransport: () => DeviceTransportPort },
        'getTransport').mockReturnValue(partialDouble<DeviceTransportPort>({ hasCommandAwaitingRead: () => false }));
      const refreshSpy = vi.spyOn(app.snapshotHelpers['refreshScheduler'], 'refresh').mockResolvedValue(undefined);

      app.snapshotHelpers.schedulePostActuationRefresh();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(app.snapshotHelpers.hasPendingPostActuationRefresh()).toBe(false);
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(capture.findEvent('post_actuation_refresh_skipped')).toMatchObject({ reason: 'settled_by_echo' });
    } finally {
      capture.restore();
    }
  });

  it('detaches the global post-actuation refresh from the scheduling home context', async () => {
    // The root logger mixes the async context into every line, so each event
    // carries the context it was emitted in.
    const capture = captureLogger();
    try {
      const app = createApp();
      awaitReadAfterCommand(app);
      const refreshContexts: Array<Record<string, unknown>> = [];
      const refreshSpy = vi.spyOn(app.snapshotHelpers['refreshScheduler'], 'refresh')
        .mockImplementation(async () => { refreshContexts.push(getCurrentContext()); });

      runWithContext({ homeId: 'h_area', rebuildId: 'rb_test' }, () => {
        app.snapshotHelpers.schedulePostActuationRefresh();
      });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(capture.findEvent('post_actuation_refresh_scheduled'))
        .toMatchObject({ homeId: 'h_area', rebuildId: 'rb_test' });
      const running = capture.findEvent('post_actuation_refresh_running');
      expect(running).toBeDefined();
      expect(running?.homeId).toBeUndefined();
      expect(running?.rebuildId).toBeUndefined();
      expect(refreshContexts).toEqual([{}]);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    } finally {
      capture.restore();
    }
  });

  it('clears stale Homey Energy interval state when polling is disabled', () => {
    const app = createApp();

    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    app.homeyEnergyHelpers.start();
    expect(app.homeyEnergyHelpers['pollInterval']).toBeDefined();

    mockHomeyInstance.settings.set('power_source', 'flow');
    app.homeyEnergyHelpers.start();

    expect(app.homeyEnergyHelpers['pollInterval']).toBeUndefined();
  });

  const flowInventory = (devices: readonly HomeyDeviceLike[]) => ({ readDeviceInventory: inventoryRead(devices) });

  it('reuses a short-lived cache for flow-backed device autocomplete', async () => {
    const app = createApp();
    const transport = flowInventory([
      { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Heater' },
      { ...HOMEY_DEVICE_FIELDS, id: 'dev-2', name: 'Garage Charger' },
    ]);
    const readDeviceInventory = vi.spyOn(transport, 'readDeviceInventory');
    app.deviceManager = partialDouble<MyApp['deviceManager']>(transport);

    const first = await app.flowBacked.getHomeyDevicesForFlow();
    const second = await app.flowBacked.getHomeyDevicesForFlow();

    expect(first).toEqual(second);
    expect(first[0]).toEqual({ id: 'dev-1', name: 'Heater', zone: 'Unknown', capabilities: [], deviceClassKey: null });
    expect(readDeviceInventory).toHaveBeenCalledTimes(1);
  });

  it('keeps snapshot refresh trigger fanout best-effort when one flow-backed trigger fails', async () => {
    const app = createApp();
    const capture = captureLogger('info', []);
    app['flowReportedCapabilities'] = {
      'dev-1': {
        onoff: { value: true, reportedAt: Date.parse('2026-03-20T09:00:00Z'), source: 'flow' },
      },
      'dev-2': {
        onoff: { value: false, reportedAt: Date.parse('2026-03-20T09:00:00Z'), source: 'flow' },
      },
    };
    app.deviceManager = deviceTransportDouble({
      getSnapshot: vi.fn().mockReturnValue([]),
      ...flowInventory([
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-1', name: 'Relay 1', class: 'socket', capabilities: [] },
        { ...HOMEY_DEVICE_FIELDS, id: 'dev-2', name: 'Relay 2', class: 'socket', capabilities: [] },
      ]),
    });
    const originalGetTriggerCard = mockHomeyInstance.flow.getTriggerCard;
    vi.spyOn(mockHomeyInstance.flow, 'getTriggerCard').mockImplementation((cardId) => ({
      ...originalGetTriggerCard(cardId),
      trigger: (_tokens?: object, state?: object) => (
        (state as { deviceId?: string } | undefined)?.deviceId === 'dev-1'
          ? Promise.reject(new Error('boom'))
          : Promise.resolve(true)
      ),
      registerRunListener: vi.fn(),
      registerArgumentAutocompleteListener: vi.fn(),
    }));

    await expect(app.flowBacked.emitFlowBackedRefreshRequests(['dev-1', 'dev-2'])).resolves.toBeUndefined();

    expect(capture.events).toContainEqual(expect.objectContaining({
      level: 40,
      event: 'flow_backed_refresh_request_failed',
      deviceId: 'dev-1',
      err: expect.objectContaining({ message: 'boom' }),
    }));
    expect(capture.events).toContainEqual(expect.objectContaining({
      level: 30,
      event: 'flow_backed_refresh_requested',
      deviceId: 'dev-1',
      deviceName: 'Relay 1',
    }));
    expect(capture.events).toContainEqual(expect.objectContaining({
      level: 30,
      event: 'flow_backed_refresh_requested',
      deviceId: 'dev-2',
      deviceName: 'Relay 2',
    }));
    capture.restore();
  });

  it('does not emit flow-backed refresh requests for unmanaged Zaptec native-wiring candidates', async () => {
    const app = createApp();
    mockHomeyInstance.settings.set(MANAGED_DEVICES, {});
    app.deviceControlSettings.reload();
    app['flowReportedCapabilities'] = {
      'zaptec-1': {
        evcharger_charging: { value: true, reportedAt: Date.parse('2026-03-20T09:00:00Z'), source: 'flow' },
        'alarm_generic.car_connected': {
          value: true,
          reportedAt: Date.parse('2026-03-20T09:00:00Z'),
          source: 'flow',
        },
        pels_evcharger_resumable: {
          value: true,
          reportedAt: Date.parse('2026-03-20T09:00:00Z'),
          source: 'flow',
        },
      },
    };
    app.deviceManager = deviceTransportDouble({
      getSnapshot: vi.fn().mockReturnValue([
        {
          id: 'zaptec-1',
          expectedPowerKw: 1,
          name: 'Zaptec Go',
          deviceClass: 'evcharger',
          deviceType: 'onoff',
          targets: [],
          controlAdapter: {
            kind: 'capability_adapter',
            activationRequired: false,
            activationEnabled: true,
          },
          managed: false,
          binaryControl: { on: false },
          powerCapable: true,
          available: true,
        },
      ]),
      ...flowInventory([
        { ...HOMEY_DEVICE_FIELDS,
          id: 'zaptec-1',
          name: 'Zaptec Go',
          class: 'evcharger',
          driverId: 'homey:app:com.zaptec:go',
          ownerUri: 'homey:app:com.zaptec',
          capabilities: [
            'measure_power',
            'charging_button',
            'charge_mode',
            'alarm_generic.car_connected',
          ],
        },
      ]),
    });
    const trigger = vi.fn().mockResolvedValue(true);
    const originalGetTriggerCard = mockHomeyInstance.flow.getTriggerCard;
    vi.spyOn(mockHomeyInstance.flow, 'getTriggerCard').mockImplementation((cardId) => ({
      ...originalGetTriggerCard(cardId),
      trigger,
      registerRunListener: vi.fn(),
      registerArgumentAutocompleteListener: vi.fn(),
    }));

    await expect(app.flowBacked.emitFlowBackedRefreshRequests(['zaptec-1'])).resolves.toBeUndefined();

    expect(trigger).not.toHaveBeenCalled();
  });

  it('does not emit flow-backed refresh requests when Zaptec already has native evcharger support', async () => {
    const app = createApp();
    mockHomeyInstance.settings.set(MANAGED_DEVICES, {
      'zaptec-native-1': true,
    });
    app.deviceControlSettings.reload();
    app['flowReportedCapabilities'] = {
      'zaptec-native-1': {
        evcharger_charging: { value: false, reportedAt: Date.parse('2026-03-20T09:00:00Z'), source: 'flow' },
        'alarm_generic.car_connected': {
          value: false,
          reportedAt: Date.parse('2026-03-20T09:00:00Z'),
          source: 'flow',
        },
        pels_evcharger_resumable: {
          value: true,
          reportedAt: Date.parse('2026-03-20T09:00:00Z'),
          source: 'flow',
        },
      },
    };
    app.deviceManager = deviceTransportDouble({
      getSnapshot: vi.fn().mockReturnValue([
        {
          id: 'zaptec-native-1',
          expectedPowerKw: 1,
          name: 'Zaptec Go',
          deviceClass: 'evcharger',
          deviceType: 'onoff',
          targets: [],
          binaryCapabilityId: 'evcharger_charging',
          controlAdapter: {
            kind: 'capability_adapter',
            activationRequired: false,
            activationEnabled: false,
          },
          managed: true,
          binaryControl: { on: true },
          powerCapable: true,
          available: true,
        },
      ]),
      ...flowInventory([
        { ...HOMEY_DEVICE_FIELDS,
          id: 'zaptec-native-1',
          name: 'Zaptec Go',
          class: 'evcharger',
          driverId: 'homey:app:com.zaptec:go',
          ownerUri: 'homey:app:com.zaptec',
          capabilities: [
            'measure_power',
            'charging_button',
            'charge_mode',
            'alarm_generic.car_connected',
            'evcharger_charging',
            'evcharger_charging_state',
          ],
        },
      ]),
    });
    const trigger = vi.fn().mockResolvedValue(true);
    const originalGetTriggerCard = mockHomeyInstance.flow.getTriggerCard;
    vi.spyOn(mockHomeyInstance.flow, 'getTriggerCard').mockImplementation((cardId) => ({
      ...originalGetTriggerCard(cardId),
      trigger,
      registerRunListener: vi.fn(),
      registerArgumentAutocompleteListener: vi.fn(),
    }));

    await expect(app.flowBacked.emitFlowBackedRefreshRequests(['zaptec-native-1'])).resolves.toBeUndefined();

    expect(trigger).not.toHaveBeenCalled();
  });

  it('does not emit flow-backed refresh requests when Zaptec shim wiring is active', async () => {
    const app = createApp();
    mockHomeyInstance.settings.set(MANAGED_DEVICES, {
      'zaptec-active-1': true,
    });
    app.deviceControlSettings.reload();
    app['flowReportedCapabilities'] = {
      'zaptec-active-1': {
        evcharger_charging: { value: false, reportedAt: Date.parse('2026-03-20T09:00:00Z'), source: 'flow' },
        'alarm_generic.car_connected': {
          value: false,
          reportedAt: Date.parse('2026-03-20T09:00:00Z'),
          source: 'flow',
        },
        pels_evcharger_resumable: {
          value: true,
          reportedAt: Date.parse('2026-03-20T09:00:00Z'),
          source: 'flow',
        },
      },
    };
    app.deviceManager = deviceTransportDouble({
      getSnapshot: vi.fn().mockReturnValue([
        {
          id: 'zaptec-active-1',
          expectedPowerKw: 1,
          name: 'Zaptec Go',
          deviceClass: 'evcharger',
          deviceType: 'onoff',
          targets: [],
          binaryCapabilityId: 'evcharger_charging',
          controlAdapter: {
            kind: 'capability_adapter',
            activationRequired: false,
            activationEnabled: true,
          },
          managed: true,
          binaryControl: { on: false },
          powerCapable: true,
          available: true,
        },
      ]),
      ...flowInventory([
        { ...HOMEY_DEVICE_FIELDS,
          id: 'zaptec-active-1',
          name: 'Zaptec Go',
          class: 'evcharger',
          driverId: 'homey:app:com.zaptec:go',
          ownerUri: 'homey:app:com.zaptec',
          capabilities: [
            'measure_power',
            'charging_button',
            'charge_mode',
            'alarm_generic.car_connected',
          ],
        },
      ]),
    });
    const trigger = vi.fn().mockResolvedValue(true);
    const originalGetTriggerCard = mockHomeyInstance.flow.getTriggerCard;
    vi.spyOn(mockHomeyInstance.flow, 'getTriggerCard').mockImplementation((cardId) => ({
      ...originalGetTriggerCard(cardId),
      trigger,
      registerRunListener: vi.fn(),
      registerArgumentAutocompleteListener: vi.fn(),
    }));

    await expect(app.flowBacked.emitFlowBackedRefreshRequests(['zaptec-active-1'])).resolves.toBeUndefined();

    expect(trigger).not.toHaveBeenCalled();
  });

  it('does not rewrite stored flow-backed capability state when the reported value is unchanged', async () => {
    const app = createApp();
    const settingsSetSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const reportedAt = Date.parse('2026-03-20T09:00:00Z');
    app['flowReportedCapabilities'] = {
      'dev-1': {
        onoff: { value: true, reportedAt, source: 'flow' },
      },
    };

    const result = app.flowBacked.reportFlowBackedCapability('dev-1', 'onoff', true, reportedAt);

    expect(result).toEqual({
      kind: 'noop',
      valueChanged: false,
      freshnessAdvanced: false,
    });
    expect(settingsSetSpy).not.toHaveBeenCalled();
    expect(app['flowReportedCapabilities']).toEqual({
      'dev-1': {
        onoff: { value: true, reportedAt, source: 'flow' },
      },
    });
  });

  it('projects a changed flow-backed control state through transport', async () => {
    const app = createApp();
    const reprojectFlowReport = vi.fn();
    app.deviceManager = deviceTransportDouble({ getSnapshot: () => [], reprojectFlowReport });
    const reportedAt = Date.parse('2026-03-20T09:05:00Z');
    app['flowReportedCapabilities'] = {};

    const result = app.flowBacked.reportFlowBackedCapability('dev-1', 'onoff', true, reportedAt);

    expect(result).toEqual({
      kind: 'state_changed',
      valueChanged: true,
      freshnessAdvanced: true,
    });
    expect(reprojectFlowReport).toHaveBeenCalledWith('dev-1', 'onoff', { value: true, source: 'flow', reportedAt });
  });

  it('projects a changed flow-backed EV state of charge through transport', async () => {
    const app = createApp();
    const reprojectFlowReport = vi.fn();
    app.deviceManager = deviceTransportDouble({ getSnapshot: () => [], reprojectFlowReport });
    const reportedAt = Date.parse('2026-03-20T09:05:00Z');
    app['flowReportedCapabilities'] = {
      'ev-1': {
        measure_battery: { value: 62, reportedAt: Date.parse('2026-03-20T09:00:00Z'), source: 'flow' },
      },
    };

    const result = app.flowBacked.reportFlowBackedCapability('ev-1', 'measure_battery', 63, reportedAt);

    expect(result).toEqual({
      kind: 'state_changed',
      valueChanged: true,
      freshnessAdvanced: true,
    });
    expect(reprojectFlowReport).toHaveBeenCalledWith('ev-1', 'measure_battery', { value: 63, source: 'flow', reportedAt });
  });

  it('stores EV state of charge under the charger id', async () => {
    const app = createApp();
    const reportedAt = Date.parse('2026-03-20T09:05:00Z');
    app['flowReportedCapabilities'] = {};

    app.flowBacked.reportFlowBackedCapability('ev-1', 'measure_battery', 62.04, reportedAt);

    expect(app['flowReportedCapabilities']).toEqual({
      'ev-1': {
        measure_battery: { value: 62.04, reportedAt, source: 'flow' },
      },
    });
  });

  it('persists same-value flow-backed EV state of charge freshness advances', async () => {
    const app = createApp();
    const settingsSetSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const initialReportedAt = Date.parse('2026-03-20T09:00:00Z');
    const nextReportedAt = Date.parse('2026-03-20T09:05:00Z');
    app['flowReportedCapabilities'] = {
      'ev-1': {
        measure_battery: { value: 62, reportedAt: initialReportedAt, source: 'flow' },
      },
    };

    const result = app.flowBacked.reportFlowBackedCapability('ev-1', 'measure_battery', 62, nextReportedAt);

    expect(result).toEqual({
      kind: 'freshness_only',
      valueChanged: false,
      freshnessAdvanced: true,
    });
    expect(settingsSetSpy).toHaveBeenCalledWith(
      'flow_reported_device_capabilities',
      {
        'ev-1': {
          measure_battery: { value: 62, reportedAt: nextReportedAt, source: 'flow' },
        },
      },
    );
  });

  it('makes a same-value EV state of charge report the snapshot\'s known level again', async () => {
    const app = createApp();
    const previousReportedAt = Date.now() - 60 * 60 * 1000;
    const nextReportedAt = Date.now();
    const snapshot: (TransportDeviceSnapshot & StateOfChargeObservedProbe)[] = transportSnapshotFixtures([{
      available: true,
      id: 'ev-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Garage Charger',
      deviceClass: 'evcharger',
      flowBacked: true,
      flowBackedCapabilityIds: ['measure_battery'],
      targets: [],
      stateOfCharge: stateOfChargeFixture({ percent: 32, observedAtMs: previousReportedAt, unavailable: 'not_reported' }),
    }]);
    app.deviceManager = deviceTransportDouble({
      getSnapshot: () => snapshot,
    });
    app['flowReportedCapabilities'] = {
      'ev-1': {
        measure_battery: { value: 32, reportedAt: previousReportedAt, source: 'flow' },
      },
    };

    const result = app.flowBacked.reportFlowBackedCapability('ev-1', 'measure_battery', 32, nextReportedAt);

    expect(result).toEqual({
      kind: 'freshness_only',
      valueChanged: false,
      freshnessAdvanced: true,
    });
    expect(snapshot[0].stateOfCharge).toEqual(expect.objectContaining({
      report: { percent: 32, observedAtMs: nextReportedAt },
      level: { kind: 'known', percent: 32, observedAtMs: nextReportedAt, carId: null },
    }));
  });

  it('leaves native snapshot state of charge alone on a same-value report it does not back', async () => {
    const app = createApp();
    const previousReportedAt = Date.now() - 60 * 60 * 1000;
    const nextReportedAt = Date.now();
    const snapshot: (TransportDeviceSnapshot & StateOfChargeObservedProbe)[] = transportSnapshotFixtures([{
      available: true,
      id: 'ev-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Garage Charger',
      deviceClass: 'evcharger',
      flowBacked: true,
      flowBackedCapabilityIds: ['evcharger_charging'],
      targets: [],
      stateOfCharge: stateOfChargeFixture({ percent: 32, observedAtMs: previousReportedAt, unavailable: 'not_reported' }),
    }]);
    app.deviceManager = deviceTransportDouble({
      getSnapshot: () => snapshot,
    });
    app['flowReportedCapabilities'] = {
      'ev-1': {
        measure_battery: { value: 32, reportedAt: previousReportedAt, source: 'flow' },
      },
    };

    const result = app.flowBacked.reportFlowBackedCapability('ev-1', 'measure_battery', 32, nextReportedAt);

    expect(result).toEqual({
      kind: 'freshness_only',
      valueChanged: false,
      freshnessAdvanced: true,
    });
    expect(snapshot[0].stateOfCharge).toEqual(expect.objectContaining({
      report: { percent: 32, observedAtMs: previousReportedAt },
      // The reading predates the session anchor, so it belongs to no session
      // running now — not "there is no car".
      level: { kind: 'unavailable', reasonCode: 'not_reported' },
    }));
  });

  it('advances runtime freshness for same-value flow-backed reports without rewriting settings', async () => {
    const app = createApp();
    const settingsSetSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const initialReportedAt = Date.parse('2026-03-20T09:00:00Z');
    const nextReportedAt = Date.parse('2026-03-20T09:05:00Z');
    const snapshot: TransportDeviceSnapshot[] = transportSnapshotFixtures([{ available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
      id: 'dev-1',
      name: 'Relay',
      flowBacked: true,
      flowBackedCapabilityIds: ['onoff'],
      targets: [],
      lastFreshDataMs: initialReportedAt,
      lastUpdated: initialReportedAt,
    }]);
    app.deviceManager = deviceTransportDouble({
      getSnapshot: () => snapshot,
    });
    app['flowReportedCapabilities'] = {
      'dev-1': {
        onoff: { value: true, reportedAt: initialReportedAt, source: 'flow' },
      },
    };

    const result = app.flowBacked.reportFlowBackedCapability('dev-1', 'onoff', true, nextReportedAt);

    expect(result).toEqual({
      kind: 'freshness_only',
      valueChanged: false,
      freshnessAdvanced: true,
    });
    expect(settingsSetSpy).not.toHaveBeenCalled();
    expect(app['flowReportedCapabilities']).toEqual({
      'dev-1': {
        onoff: { value: true, reportedAt: nextReportedAt, source: 'flow' },
      },
    });
    expect(snapshot[0]).toEqual(expect.objectContaining({
      lastFreshDataMs: nextReportedAt,
      lastUpdated: nextReportedAt,
    }));
  });

  it('pushes same-value flow-backed freshness advances into the observer projection', async () => {
    // Regression: a steady (no value change) flow-backed report advances the
    // snapshot's lastFreshDataMs in place. It must also dispatch an observed-state
    // delta, or the projection would keep serving the prior observed value until
    // the next value change / full refresh.
    const app = createApp();
    const initialReportedAt = Date.parse('2026-03-20T09:00:00Z');
    const nextReportedAt = Date.parse('2026-03-20T09:05:00Z');
    const snapshot: TransportDeviceSnapshot[] = transportSnapshotFixtures([{ available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
      id: 'dev-1',
      name: 'Relay',
      flowBacked: true,
      flowBackedCapabilityIds: ['onoff'],
      targets: [],
      lastFreshDataMs: initialReportedAt,
      lastUpdated: initialReportedAt,
    }]);
    const dispatchObservedStateForDevice = vi.fn();
    app.deviceManager = deviceTransportDouble({
      getSnapshot: () => snapshot,
      dispatchObservedStateForDevice,
    });
    app['flowReportedCapabilities'] = {
      'dev-1': {
        onoff: { value: true, reportedAt: initialReportedAt, source: 'flow' },
      },
    };

    app.flowBacked.reportFlowBackedCapability('dev-1', 'onoff', true, nextReportedAt);

    expect(dispatchObservedStateForDevice).toHaveBeenCalledWith('dev-1', 'onoff');
  });

  it('dispatches an already-fresh EV SoC heartbeat', async () => {
    // This used to assert the opposite — that the EV-SoC freshness branch must NOT
    // dispatch — on the grounds that doing so would re-advertise measure_battery.
    // The dispatch does not do that: the observed-state subscribers are the projection
    // and `planObservedStateSubscription`, and no listener there requests a rebuild
    // (an observation never rebuilds the plan).
    //
    // Not dispatching, meanwhile, became a defect at stage 6 of the snapshot
    // decomposition: the plan input reads `stateOfCharge` off the observer's record
    // now, and this branch re-resolves `level`, so a heartbeat that gives a charger a
    // level it did not have would never reach `toPlanDevice` — leaving the objectives
    // layer reporting `objective_progress_stale` for a charger the transport knew
    // about.
    const app = createApp();
    const initialReportedAt = Date.now();
    const nextReportedAt = initialReportedAt + 60_000;
    const snapshot: (TransportDeviceSnapshot & StateOfChargeObservedProbe)[] = transportSnapshotFixtures([{
      available: true,
      id: 'ev-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Garage Charger',
      deviceClass: 'evcharger',
      flowBacked: true,
      flowBackedCapabilityIds: ['measure_battery'],
      targets: [],
      stateOfCharge: stateOfChargeFixture({ percent: 80, observedAtMs: initialReportedAt }),
    }]);
    const dispatchObservedStateForDevice = vi.fn();
    app.deviceManager = deviceTransportDouble({
      getSnapshot: () => snapshot,
      dispatchObservedStateForDevice,
    });
    app['flowReportedCapabilities'] = {
      'ev-1': {
        measure_battery: { value: 80, reportedAt: initialReportedAt, source: 'flow' },
      },
    };
    app.flowBacked.reportFlowBackedCapability('ev-1', 'measure_battery', 80, nextReportedAt);

    expect(dispatchObservedStateForDevice).toHaveBeenCalledWith('ev-1', 'measure_battery');
  });

  it('treats resumable-only flow heartbeats as freshness updates', async () => {
    const app = createApp();
    const settingsSetSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const initialReportedAt = Date.parse('2026-03-20T09:00:00Z');
    const nextReportedAt = Date.parse('2026-03-20T09:05:00Z');
    const snapshot: TransportDeviceSnapshot[] = transportSnapshotFixtures([{
      available: true,
      id: 'ev-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Garage Charger',
      deviceClass: 'evcharger',
      flowBacked: true,
      flowBackedCapabilityIds: ['evcharger_charging', 'alarm_generic.car_connected'],
      targets: [],
      lastFreshDataMs: initialReportedAt,
      lastUpdated: initialReportedAt,
    }]);
    app.deviceManager = deviceTransportDouble({
      getSnapshot: () => snapshot,
    });
    app['flowReportedCapabilities'] = {
      'ev-1': {
        pels_evcharger_resumable: { value: true, reportedAt: initialReportedAt, source: 'flow' },
      },
    };

    const result = app.flowBacked.reportFlowBackedCapability(
      'ev-1', 'pels_evcharger_resumable', true, nextReportedAt,
    );

    expect(result).toEqual({
      kind: 'freshness_only',
      valueChanged: false,
      freshnessAdvanced: true,
    });
    expect(settingsSetSpy).not.toHaveBeenCalled();
    expect(app['flowReportedCapabilities']).toEqual({
      'ev-1': {
        pels_evcharger_resumable: { value: true, reportedAt: nextReportedAt, source: 'flow' },
      },
    });
    expect(snapshot[0]).toEqual(expect.objectContaining({
      lastFreshDataMs: nextReportedAt,
      lastUpdated: nextReportedAt,
    }));
  });

  it('clears registered timers and flushes pending power tracker persistence on uninit', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });

    const app = createApp();
    await initApp(app);

    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    const settingsSet = vi.spyOn(mockHomeyInstance.settings, 'set');
    const disposeReachabilitySpy = vi.spyOn(
      app['serviceWiring']['mainHomeScope'],
      'disposeBinaryCommandReachability',
    );

    app['powerTrackerHelpers'].startPowerTrackerPruning();
    app.snapshotHelpers.startPeriodicSnapshotRefresh();
    app.snapshotHelpers.schedulePostActuationRefresh();
    app.homeyEnergyHelpers.start();
    const storeSaveSpy = vi.spyOn(app.getTrackerStore(), 'save');
    app['savePowerTracker']({ lastTimestamp: Date.now() }, trackedReading);

    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await app.onUninit?.();

    // The pending debounced tracker persist is flushed into the store, never settings.
    expect(storeSaveSpy).toHaveBeenCalled();
    expect(settingsSet.mock.calls.some(([key]) => key === 'power_tracker_state')).toBe(false);
    expect(disposeReachabilitySpy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the final Main actuator fenced after membership teardown', async () => {
    const heater = new MockDevice('dev-1', 'Heater', ['target_temperature', 'onoff']);
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', 1000);
    setMockDrivers({ driverA: new MockDriver('driverA', [heater]) });
    const app = createApp();
    await initApp(app);
    const setCapability = vi.spyOn(app.deviceManager, 'setCapability');
    // Capture the exact actuator a recovery reconcile already in flight would
    // resume through after runUninit has detached membership.
    const actuator = ((app.planEngine as ComposedPlanEngine)['executor'] as unknown as { deps: { actuator: Actuator } }).deps.actuator;

    await app.onUninit?.();
    const outcome = await actuator.apply({
      kind: 'binary',
      deviceId: 'dev-1',
      desired: false,
    });

    expect(outcome).toEqual({ requested: false, reason: 'command_unavailable' });
    expect(setCapability).not.toHaveBeenCalled();
  });

  it('keeps tracker and calibration pruning on separate startup and hourly ticks', async () => {
    vi.useFakeTimers();
    const app = createApp();
    // The initial timer also prunes the calibration store, which lives in the
    // userdata database the boot opens before it starts pruning.
    app['openUserdata']();
    const pruneSpy = vi.spyOn(app.mainTracker, 'prune').mockImplementation(() => {});
    const calibrationSpy = vi.spyOn(app.getPowerCalibrationStore(), 'prune').mockImplementation(() => {});

    try {
      app['powerTrackerHelpers'].startPowerTrackerPruning();

      const minute = 60 * 1000;
      await vi.advanceTimersByTimeAsync(3 * minute - 1);
      expect(pruneSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(pruneSpy).toHaveBeenCalledTimes(1);
      expect(calibrationSpy).not.toHaveBeenCalled();
      expect(app.timers.has('trackerPruneInitial')).toBe(false);

      await vi.advanceTimersByTimeAsync(minute);
      expect(calibrationSpy).toHaveBeenCalledTimes(1);
      expect(app.timers.has('powerCalibrationPruneInitial')).toBe(false);

      await vi.advanceTimersByTimeAsync(59 * minute);
      expect(pruneSpy).toHaveBeenCalledTimes(2);
      expect(calibrationSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(minute);
      expect(calibrationSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
