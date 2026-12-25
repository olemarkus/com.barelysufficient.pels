import { NO_CHARGING_PHASE_OWNER } from '../../lib/ports/chargingPhases';
import { buildExecutionPlan } from '../../lib/plan/planExecutionProjection';
import { createTestPlanExecutor } from '../utils/planEngineStateFixture';
import { NO_INVERTER_EXECUTION } from '../../lib/ports/inverterControl';
import { withDeviceConfiguration } from '../utils/planTestUtils';
/**
 * SDK-boundary e2e: drives the REAL PELS executor pipeline (PlanExecutor →
 * executable-plan projection → steppedLoadExecutor → binary-control dispatch)
 * and the REAL device-snapshot parser (`parseDevice`). The ONLY mock is the
 * Homey SDK device boundary: the mock `deviceManager` whose `getSnapshot`
 * returns the snapshot produced by the real `parseDevice` from a mock Homey
 * device, whose `setCapability` is a spy, and whose `requestSteppedLoadStep`
 * delegates to the real `NativeSteppedLoadCommandAdapters.setStep`.
 *
 * Guards against the prod bug fixed in 04e668ea: a Høiax stepped-load water
 * heater that a deferred objective wants restored to step 'low' got its
 * `max_power_*` step written but NEVER received the binary `onoff -> true`
 * command, so it stayed at 0 kW. The correct behaviour (asserted here, and
 * restored by the fix) is that a binary `onoff=true` write reaches the SDK
 * boundary.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { PlanExecutorDeps } from '../../lib/executor/planExecutor';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { createDeviceActuator } from '../../lib/actuator/deviceActuator';
import { NativeSteppedLoadCommandAdapters } from '../../lib/device/managerNativeSteppedCommand';
import {
  parseDevice,
  isDevicePowerCapable,
} from '../../lib/device/transport/managerParseDevice';
import type { DeviceTransportParseDeps } from '../../lib/device/transport/managerParseTypes';
import { DeviceMeasuredPowerResolver } from '../../lib/device/measuredPowerResolver';
import { CONNECTED_200_STEPPED_LOAD_PROFILE } from '../../lib/device/nativeSteppedLoadWiring';
import { fixtureDeviceReason } from '../utils/deviceReasonTestUtils';
import { withGetSnapshotByDeviceId } from '../utils/deviceObservationMock';
import type { DevicePlan } from '../../lib/plan/planTypes';
import {
  withBinaryDiscriminant,
  withTemperatureDiscriminant,
  withSteppedDiscriminant,
} from '../../lib/plan/planTypes';
import type { SteppedLoadProfile, TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import type { CapabilityValue, HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { fixtureControlPosture, buildPlanMeta, withFixtureResidualKw } from '../utils/planTestUtils';
import { noStorageTransport } from '../helpers/storageTransportStub';
import { testParseSources } from '../helpers/deviceTransportHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';

const KEEP_REASON = fixtureDeviceReason('keep')!;
const DEVICE_ID = 'hoiax-1';
const FRESH_ISO = '2026-06-03T12:00:00.000Z';

const createLogger = (): Logger => ({
  log: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  structuredLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}) as unknown as Logger;

// ── REAL parseDevice deps (only the Homey device is a mock) ──────────────────
const buildParseDeps = (logger: Logger): DeviceTransportParseDeps => ({
  logger,
  ...testParseSources({
    nativeWiring: { resolveNativeWiringEnabled: () => true },
  }),
  powerState: {
    expectedPowerKwOverrides: {},
    lastKnownPowerKw: {},
    lastEstimateDecisionLogByDevice: new Map(),
    lastPeakPowerLogByDevice: new Map(),
    peakReadings: new Map(),
    onLearnedPeakChanged: () => undefined,
  },
  measuredPowerResolver: new DeviceMeasuredPowerResolver(),
  getCapabilityObj: (device) => (device.capabilitiesObj ?? {}) as never,
  isPowerCapable: isDevicePowerCapable,
  // No restart in these specs: nothing was restored.
  getRestoredPowerReading: () => undefined,
});

// `absent`        → the onoff capability value is missing (a should-never-happen
//                   anomaly). The real parser honestly resolves `currentOn: false`
//                   with no trusted binary observation (the bug-reproducing device
//                   state, determined empirically — see the report). The defensive
//                   restore still has to drive onoff=true because there is no
//                   trusted binary observation.
// `trusted-off`   → a clean trusted-off observation (`currentOn: false` +
//                   valid binary observation); the bug does NOT reproduce.
type OnoffVariant =
  | { kind: 'absent' }
  | { kind: 'trusted-off' };

const buildHoiaxDevice = (onoff: OnoffVariant): HomeyDeviceLike => {
  const capabilitiesObj: Record<string, CapabilityValue<unknown> | undefined> = {
    measure_power: { value: 0, lastUpdated: FRESH_ISO },
    target_temperature: { value: 65, setable: true, lastUpdated: FRESH_ISO },
    measure_temperature: { value: 60, lastUpdated: FRESH_ISO },
    // CONNECTED_200 profile: off(0)/low(700)/medium(1300)/max(2000).
    // Reads 'low_power' → the device is observed already AT step 'low', so the
    // step is materialized and `stepNeedsAdjustment` is false. Only the binary
    // turn-on remains — isolating the binary write from pre-restore step
    // sequencing, so the skip we hit is the `currentOn !== false` early-return
    // in steppedLoadExecutor.applySteppedLoadRestore.
    max_power_2000: { value: 'low_power', setable: true, lastUpdated: FRESH_ISO },
  };
  if (onoff.kind === 'trusted-off') {
    capabilitiesObj.onoff = { value: false, setable: true, lastUpdated: FRESH_ISO };
  }
  // `absent`: capabilitiesObj.onoff is left unset (the capability is still
  // advertised in `capabilities`, so the control capability id is 'onoff').
  return { ...HOMEY_DEVICE_FIELDS,
    id: DEVICE_ID,
    name: 'Connected 300',
    // Høiax water heaters present to Homey as the supported `heater` class;
    // Høiax detection is by ownerUri/driverUri, not class (must not be evcharger).
    class: 'heater',
    driverId: 'homey:app:no.hoiax:connected200',
    ownerUri: 'homey:app:no.hoiax',
    // `onoff` is always advertised (control capability id resolves to 'onoff');
    // whether capabilitiesObj.onoff is populated is the variable under test.
    capabilities: ['measure_power', 'target_temperature', 'measure_temperature', 'onoff', 'max_power_2000'],
    capabilitiesObj,
    available: true,
    ready: true,
  };
};

const parseHoiaxSnapshot = (onoff: OnoffVariant, logger: Logger): TransportDeviceSnapshot => {
  const parsed = parseDevice(
    buildHoiaxDevice(onoff),
    Date.parse(FRESH_ISO) + 1_000,
    {},
    undefined,
    buildParseDeps(logger),
    'runtime',
  );
  if (!parsed) throw new Error('parseDevice returned null for the Høiax mock device');
  return parsed;
};

// ── The executor harness (mirrors test/integration/planExecutor.test.ts buildExecutor) ───
const buildExecutor = (snapshot: TargetDeviceSnapshot, device: HomeyDeviceLike) => {
  const triggerCards = {
    desired_stepped_load_changed: { trigger: vi.fn().mockResolvedValue(true) },
    flow_backed_device_turn_on_requested: { trigger: vi.fn().mockResolvedValue(true) },
    flow_backed_device_turn_off_requested: { trigger: vi.fn().mockResolvedValue(true) },
    flow_backed_device_start_charging_requested: { trigger: vi.fn().mockResolvedValue(true) },
    flow_backed_device_stop_charging_requested: { trigger: vi.fn().mockResolvedValue(true) },
  } as const;
  const state = createPlanEngineState();
  const nativeSteppedAdapters = new NativeSteppedLoadCommandAdapters();
  const deviceManager = withGetSnapshotByDeviceId({
    getSnapshot: vi.fn().mockReturnValue([snapshot]),
    setCapability: vi.fn().mockResolvedValue(undefined),
    requestSteppedLoadStep: vi.fn(async (params: {
      deviceId: string;
      profile: SteppedLoadProfile;
      desiredStepId: string;
      planningPowerW: number;
      planningCurrentA: number;
      previousStepId?: string;
    }) => {
      const nativeRequested = await nativeSteppedAdapters.setStep(
        params.deviceId,
        params.profile,
        params.desiredStepId,
        (capabilityId, value) => deviceManager.setCapability(params.deviceId, capabilityId, value),
      );
      if (nativeRequested) return { requested: true, acknowledged: true, transport: 'native_capability' } as const;
      const triggerPromise = triggerCards.desired_stepped_load_changed.trigger({
        step_id: params.desiredStepId,
        planning_power_w: params.planningPowerW,
        planning_current_a: params.planningCurrentA,
        previous_step_id: params.previousStepId ?? '',
      }, { deviceId: params.deviceId });
      void Promise.resolve(triggerPromise);
      return { requested: true, acknowledged: true, transport: 'flow' } as const;
    }),
  });

  // Register the native stepped-load command adapter on the mock deviceManager
  // (the executor delegates step writes to it via requestSteppedLoadStep).
  nativeSteppedAdapters.observe(DEVICE_ID, device);

  const deps: PlanExecutorDeps = {
    chargingPhaseOwner: NO_CHARGING_PHASE_OWNER,
    getHomeDisplayName: () => 'Main home',
    homeId: 'main',
    persistLastControlledMs: vi.fn(),
    getDeviceConfiguration: (id) => {
      const device = deviceManager.getSnapshotByDeviceId(id);
      return device ? withDeviceConfiguration(device) : undefined;
    },
    getDeviceConfigurations: () => deviceManager.getSnapshot().map(withDeviceConfiguration),
    getObservationRevision: () => 0,
    getObservedState: (id) => deviceManager.getSnapshotByDeviceId(id),
    // Route step writes through the actuator over the SAME device-manager stepped
    // method, preserving the SDK-boundary behavior this e2e asserts.
    actuator: createDeviceActuator({
requestCarWake: async () => false,
requestChargingPhaseControl: async () => false,
requestProductionControl: async () => { throw new Error('Unexpected inverter control'); },
requestTargetPowerControlClaim: async () => ({ kind: 'not_sent' as const }),
      canTurnOnDevice: () => true,
      resolveTemperatureTarget: (_deviceId, desired) => desired,
      requestBinaryControl: async (deviceId, desired) => {
        await deviceManager.setCapability(deviceId, 'onoff', desired);
        return undefined;
      },
      requestTemperatureTarget: async (_deviceId, desired) => desired,
      requestSteppedLoadStep: (params) => deviceManager.requestSteppedLoadStep(params),
      ...noStorageTransport,
    }),
    getPowerTracker: () => ({}),
    getCapacityPaceKw: () => 9.5,
    getShortfallThresholdKw: () => 0,
    getCapacityDryRun: () => false,
    modes: { getOperatingMode: () => 'Home' },
    steppedCommandStore: { recordNativeStepRejection: vi.fn(), retainNativeStepRejections: vi.fn() },
    retireStepDown: vi.fn(),
    markSteppedLoadDesiredStepIssued: vi.fn(),
    trackFlowStepAttempt: vi.fn(),
    syncLivePlanStateAfterTargetActuation: vi.fn(),
    getSteppedLoadCommandSession: () => ({
      hasPriorStepCommand: false,
      unansweredStepCommands: { kind: 'none' as const },
    }),
    pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
    storageLane: { kind: 'none' },
    inverterLane: NO_INVERTER_EXECUTION,
  };
  return {
    executor: createTestPlanExecutor(deps, state),
    deviceManager,
    desiredSteppedTrigger: triggerCards.desired_stepped_load_changed,
  };
};

// A deferred objective wants this kept-on device restored to step 'low' from
// off. Plain DevicePlan — the real executable projection derives the intent.
const buildRestoreToLowPlan = (): DevicePlan => ({
  meta: buildPlanMeta({ totalKw: 0, softLimitKw: 5, headroomKw: 5}),
  devices: [withSteppedDiscriminant(withTemperatureDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({ expectedPowerKw: 1, expectedPowerSource: 'default',
    recordRestoreOnTargetApply: false,
    priceTargetShift: { kind: 'none' },
    binaryCommandPending: false,
    currentDrawKw: 0,
    id: DEVICE_ID,
    name: 'Connected 300',
    commandableNow: true,
    boostSupported: false,
    boostRequested: false,
    hasStandingDemand: true,
    surplusTracking: false,
    confirmedNotDrawing: false,
    deviceType: 'onoff' as const,
    isEvCharger: false,
    isBatteryOrSolar: false,
    storageHold: { kind: 'none' as const },
    // Mirrors the honestly-parsed snapshot for the missing-onoff anomaly:
    // currentOn:false with no trusted binary observation.
    binaryControl: { on: false },
    currentOn: false,
    currentState: 'off',
    plannedState: 'keep' as const,
    boostActive: false,
    control: fixtureControlPosture({ controllable: true }),
    available: true,
    steppedLoadProfile: CONNECTED_200_STEPPED_LOAD_PROFILE,
    binaryCapabilityId: 'onoff' as const,
    // The device is already calibrated at step 'low'; the deferred objective
    // wants it kept on at low. The only outstanding action is the binary
    // turn-on (the device was turned off externally / is physically off).
    selectedStepId: 'low',
    desiredStepId: 'low',
    reason: KEEP_REASON,
  })))) as DevicePlan['devices'][number]],
  chargingPhaseDecisions: [],
  inverterDecisions: [],
  storageReleases: [],
});

let logCapture: LoggerCapture;
beforeEach(() => { logCapture = captureLogger(); });
afterEach(() => { logCapture.restore(); });

describe('stepped-load restore binary onoff at the SDK boundary', () => {
  it('emits a binary onoff=true write when restoring a Høiax stepped load to low (bug repro)', async () => {
    const logger = createLogger();
    // The `onoff` capability value is ABSENT (a should-never-happen anomaly), so
    // the real snapshot parser honestly resolves `currentOn: false` with NO
    // trusted binary observation. The device is already calibrated at step 'low'.
    const device = buildHoiaxDevice({ kind: 'absent' });
    const snapshot = parseHoiaxSnapshot({ kind: 'absent' }, logger);

    // Pin the real parsed snapshot fields that drive the bug.
    expect(snapshot.binaryControl?.on).toBe(false);
    expect(snapshot.binaryControlObservation).toBeUndefined();
    expect(snapshot.controlModel).toBe('stepped_load');
    expect(snapshot.binaryCapabilityId).toBe('onoff');
    expect(snapshot.reportedStepId).toBe('low');
    expect(snapshot.flowBacked).toBeUndefined();
    expect(snapshot.steppedLoadProfile?.steps.map((step) => step.id))
      .toEqual(['off', 'low', 'medium', 'max']);

    const { executor, deviceManager } = buildExecutor(snapshot, device);
    await executor.applyPlanActions(buildExecutionPlan(buildRestoreToLowPlan()));

    // CORRECT behaviour (the deliverable assertion): the binary onoff=true write
    // must reach the SDK boundary so the device actually turns on. On the buggy
    // base it was ABSENT, so this assertion FAILED — that failure WAS the repro.
    // (This single cycle mirrors prod's cycle 1: a step-prep write to `low` plus
    // the binary deferred. Historically the parser's optimistic `currentOn:true`
    // wrongly kept the binary skipped on the materialized cycles that follow; the
    // executor now keys off the absent binary observation instead — see the
    // two-cycle prod-fidelity test for the full stuck sequence.)
    expect(deviceManager.setCapability).toHaveBeenCalledWith(DEVICE_ID, 'onoff', true);
  });

  it('CONTROL: emits a binary onoff=true write with a trusted-off observation', async () => {
    const logger = createLogger();
    // A clean trusted-off observation: `onoff: false` with a fresh timestamp.
    const device = buildHoiaxDevice({ kind: 'trusted-off' });
    const snapshot = parseHoiaxSnapshot({ kind: 'trusted-off' }, logger);

    // Pin the real parsed snapshot fields: the ONLY difference from the repro is
    // the trusted-off binary observation (currentOn:false + binary obs present).
    expect(snapshot.binaryControl?.on).toBe(false);
    expect(snapshot.binaryControlObservation).toEqual(expect.objectContaining({
      valid: true,
      capabilityId: 'onoff',
      observedValue: false,
    }));
    expect(snapshot.controlModel).toBe('stepped_load');
    expect(snapshot.binaryCapabilityId).toBe('onoff');
    expect(snapshot.canSetControl).toBe(true);
    expect(snapshot.reportedStepId).toBe('low');

    const { executor, deviceManager } = buildExecutor(snapshot, device);
    await executor.applyPlanActions(buildExecutionPlan(buildRestoreToLowPlan()));

    // With a trusted-off observation the bug does NOT reproduce: the binary
    // onoff=true write DOES reach the boundary on this same base commit. This
    // pins the trigger to the missing/unknown binary observation.
    expect(deviceManager.setCapability).toHaveBeenCalledWith(DEVICE_ID, 'onoff', true);
  });
});
