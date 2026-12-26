/**
 * A stepped-load water heater that the plan keeps on at step 'low' must get a
 * binary `onoff=true` write, not only its native `max_power_*` step write.
 * Otherwise it sits at its step with the switch off and draws nothing.
 *
 * The case that matters is a device whose `onoff` capability is advertised but
 * carries no value. The snapshot parser then reads it as off with no trusted
 * binary observation, and the restore must still drive the switch on.
 *
 * Real here: the snapshot parser (`parseDevice`), the native stepped-load
 * command adapter, and the executor from the execution plan to the binary and
 * step dispatch. The device manager is a stub over the parsed snapshot whose
 * `setCapability` records the writes.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NO_CHARGING_PHASE_OWNER } from '../../lib/ports/chargingPhases';
import { NO_INVERTER_EXECUTION } from '../../lib/ports/inverterControl';
import { buildExecutionPlan } from '../../lib/plan/planExecutionProjection';
import type { PlanExecutorDeps } from '../../lib/executor/planExecutor';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { createDeviceActuator } from '../../lib/actuator/deviceActuator';
import { NativeSteppedLoadCommandAdapters } from '../../lib/device/managerNativeSteppedCommand';
import { parseDevice, isDevicePowerCapable } from '../../lib/device/transport/managerParseDevice';
import type { DeviceTransportParseDeps } from '../../lib/device/transport/managerParseTypes';
import { DeviceMeasuredPowerResolver } from '../../lib/device/measuredPowerResolver';
import { CONNECTED_200_STEPPED_LOAD_PROFILE } from '../../lib/device/nativeSteppedLoadWiring';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import type { DevicePlan } from '../../lib/plan/planTypes';
import { withBinaryDiscriminant } from '../../lib/plan/planTypes';
import type { SteppedLoadProfile, TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import type { CapabilityValue, HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import { createPlanEngineState, createTestPlanExecutor } from '../utils/planEngineStateFixture';
import { fixtureDeviceReason } from '../utils/deviceReasonTestUtils';
import { withGetSnapshotByDeviceId } from '../utils/deviceObservationMock';
import { buildPlanMeta, steppedPlanDevice, withDeviceConfiguration } from '../utils/planTestUtils';
import { noStorageTransport } from '../helpers/storageTransportStub';
import { testParseSources } from '../helpers/deviceTransportHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';

const KEEP_REASON = fixtureDeviceReason('keep')!;
const DEVICE_ID = 'hoiax-1';
const START_ISO = '2026-06-03T12:00:00.000Z';
const START_MS = Date.parse(START_ISO);

const createLogger = (): Logger => ({
  log: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  structuredLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}) as unknown as Logger;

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

type HoiaxReading = {
  // `absent`: `onoff` is advertised but has no value, so the parser reads the
  // switch as off with no trusted binary observation. `trusted-off`: a reported
  // `onoff=false`.
  onoff: 'absent' | 'trusted-off';
  // The native `max_power_2000` value: 'low_power' reads as step 'low',
  // 'high_power' as step 'max' (CONNECTED_200: off/low/medium/max).
  nativeStepValue: 'low_power' | 'high_power';
  reportedAtIso: string;
};

const buildHoiaxDevice = ({ onoff, nativeStepValue, reportedAtIso }: HoiaxReading): HomeyDeviceLike => {
  const capabilitiesObj: Record<string, CapabilityValue<unknown> | undefined> = {
    measure_power: { value: 0, lastUpdated: reportedAtIso },
    target_temperature: { value: 65, setable: true, lastUpdated: reportedAtIso },
    measure_temperature: { value: 60, lastUpdated: reportedAtIso },
    max_power_2000: { value: nativeStepValue, setable: true, lastUpdated: reportedAtIso },
    ...(onoff === 'trusted-off' ? { onoff: { value: false, setable: true, lastUpdated: reportedAtIso } } : {}),
  };
  return { ...HOMEY_DEVICE_FIELDS,
    id: DEVICE_ID,
    name: 'Connected 300',
    class: 'heater',
    driverId: 'homey:app:no.hoiax:connected200',
    ownerUri: 'homey:app:no.hoiax',
    capabilities: ['measure_power', 'target_temperature', 'measure_temperature', 'onoff', 'max_power_2000'],
    capabilitiesObj,
    available: true,
    ready: true,
  };
};

const parseHoiaxSnapshot = (reading: HoiaxReading, logger: Logger): TransportDeviceSnapshot => {
  const parsed = parseDevice(
    buildHoiaxDevice(reading),
    Date.parse(reading.reportedAtIso) + 1_000,
    {},
    undefined,
    buildParseDeps(logger),
    'runtime',
  );
  if (!parsed) throw new Error('parseDevice returned null for the water heater');
  return parsed;
};

// `getSnapshot` reads a mutable holder so a re-parse between cycles is what
// both `getSnapshot` and `getSnapshotByDeviceId` return.
const buildExecutor = (initialSnapshot: TargetDeviceSnapshot, device: HomeyDeviceLike) => {
  const snapshotHolder: { current: TargetDeviceSnapshot } = { current: initialSnapshot };
  const desiredSteppedTrigger = { trigger: vi.fn().mockResolvedValue(true) };
  const state = createPlanEngineState();
  const nativeSteppedAdapters = new NativeSteppedLoadCommandAdapters();
  const deviceManager = withGetSnapshotByDeviceId({
    getSnapshot: vi.fn(() => [snapshotHolder.current]),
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
      void Promise.resolve(desiredSteppedTrigger.trigger({
        step_id: params.desiredStepId,
        planning_power_w: params.planningPowerW,
        planning_current_a: params.planningCurrentA,
        previous_step_id: params.previousStepId ?? '',
      }, { deviceId: params.deviceId }));
      return { requested: true, acknowledged: true, transport: 'flow' } as const;
    }),
  });
  nativeSteppedAdapters.observe(DEVICE_ID, device);

  const deps: PlanExecutorDeps = {
    chargingPhaseOwner: NO_CHARGING_PHASE_OWNER,
    getHomeDisplayName: () => 'Main home',
    homeId: 'main',
    persistLastControlledMs: vi.fn(),
    getDeviceConfiguration: (id) => {
      const snapshot = deviceManager.getSnapshotByDeviceId(id);
      return snapshot ? withDeviceConfiguration(snapshot) : undefined;
    },
    getDeviceConfigurations: () => deviceManager.getSnapshot().map(withDeviceConfiguration),
    getObservationRevision: () => 0,
    getObservedState: (id) => deviceManager.getSnapshotByDeviceId(id),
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
  return { executor: createTestPlanExecutor(deps, state), deviceManager, snapshotHolder };
};

// The plan keeps the heater on at step 'low'. It mirrors the parsed snapshot:
// the switch reads off, and the selected step is the one the planner observed.
const buildRestoreToLowPlan = (selectedStepId: 'max' | 'low'): DevicePlan => ({
  meta: buildPlanMeta({ totalKw: 0, softLimitKw: 5, headroomKw: 5 }),
  devices: [
    withBinaryDiscriminant({
      ...steppedPlanDevice({
        id: DEVICE_ID,
        name: 'Connected 300',
        currentState: 'off',
        plannedState: 'keep',
        controllable: true,
        steppedLoadProfile: CONNECTED_200_STEPPED_LOAD_PROFILE,
        currentOn: false,
        selectedStepId,
        desiredStepId: 'low',
        reason: KEEP_REASON,
      }),
      binaryControl: { on: false },
    }),
  ],
  chargingPhaseDecisions: [],
  inverterDecisions: [],
  storageReleases: [],
});

let logCapture: LoggerCapture;
beforeEach(() => { logCapture = captureLogger(); });
afterEach(() => {
  logCapture.restore();
  vi.useRealTimers();
});

describe('stepped-load restore drives the switch on', () => {
  it('writes onoff=true for a heater at its low step whose onoff has no value', async () => {
    const reading: HoiaxReading = { onoff: 'absent', nativeStepValue: 'low_power', reportedAtIso: START_ISO };
    const snapshot = parseHoiaxSnapshot(reading, createLogger());

    expect(snapshot.binaryControl?.on).toBe(false);
    expect(snapshot.binaryControlObservation).toBeUndefined();
    expect(snapshot.controlModel).toBe('stepped_load');
    expect(snapshot.binaryCapabilityId).toBe('onoff');
    expect(snapshot.reportedStepId).toBe('low');
    expect(snapshot.flowBacked).toBeUndefined();
    expect(snapshot.steppedLoadProfile?.steps.map((step) => step.id))
      .toEqual(['off', 'low', 'medium', 'max']);

    const { executor, deviceManager } = buildExecutor(snapshot, buildHoiaxDevice(reading));
    await executor.applyPlanActions(buildExecutionPlan(buildRestoreToLowPlan('low')));

    expect(deviceManager.setCapability).toHaveBeenCalledWith(DEVICE_ID, 'onoff', true);
  });

  it('writes onoff=true for a heater at its low step that reports onoff=false', async () => {
    const reading: HoiaxReading = { onoff: 'trusted-off', nativeStepValue: 'low_power', reportedAtIso: START_ISO };
    const snapshot = parseHoiaxSnapshot(reading, createLogger());

    expect(snapshot.binaryControl?.on).toBe(false);
    expect(snapshot.binaryControlObservation).toEqual(expect.objectContaining({
      valid: true,
      capabilityId: 'onoff',
      observedValue: false,
    }));
    expect(snapshot.controlModel).toBe('stepped_load');
    expect(snapshot.canSetControl).toBe(true);
    expect(snapshot.reportedStepId).toBe('low');

    const { executor, deviceManager } = buildExecutor(snapshot, buildHoiaxDevice(reading));
    await executor.applyPlanActions(buildExecutionPlan(buildRestoreToLowPlan('low')));

    expect(deviceManager.setCapability).toHaveBeenCalledWith(DEVICE_ID, 'onoff', true);
  });

  it('steps a heater down from max and turns it on across cycles while its onoff has no value', async () => {
    const logger = createLogger();
    vi.useFakeTimers();
    vi.setSystemTime(START_MS);

    // Cycle 1: the heater reports step 'max' and the plan wants 'low'.
    const cycle1: HoiaxReading = { onoff: 'absent', nativeStepValue: 'high_power', reportedAtIso: START_ISO };
    const cycle1Snapshot = parseHoiaxSnapshot(cycle1, logger);
    expect(cycle1Snapshot.binaryControl?.on).toBe(false);
    expect(cycle1Snapshot.binaryControlObservation).toBeUndefined();
    expect(cycle1Snapshot.reportedStepId).toBe('max');

    const { executor, deviceManager, snapshotHolder } = buildExecutor(cycle1Snapshot, buildHoiaxDevice(cycle1));
    await executor.applyPlanActions(buildExecutionPlan(buildRestoreToLowPlan('max')));
    const cycle1Calls = [...deviceManager.setCapability.mock.calls];

    // Cycles 2 and 3, five minutes apart: the step has reached 'low', and onoff
    // still has no value because the heater never turned on.
    for (const cycle of [1, 2]) {
      const nowMs = START_MS + cycle * 5 * 60 * 1000;
      vi.setSystemTime(nowMs);
      const snapshot = parseHoiaxSnapshot(
        { onoff: 'absent', nativeStepValue: 'low_power', reportedAtIso: new Date(nowMs).toISOString() },
        logger,
      );
      expect(snapshot.binaryControlObservation).toBeUndefined();
      expect(snapshot.reportedStepId).toBe('low');
      snapshotHolder.current = snapshot;
      await executor.applyPlanActions(buildExecutionPlan(buildRestoreToLowPlan('low')));
    }

    // The first cycle writes the native step.
    expect(cycle1Calls.some(([deviceId, capabilityId]) => (
      deviceId === DEVICE_ID && capabilityId === 'max_power_2000'
    ))).toBe(true);
    expect(deviceManager.setCapability).toHaveBeenCalledWith(DEVICE_ID, 'onoff', true);
  });
});
