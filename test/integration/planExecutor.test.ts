import { syncPendingTargetCommands } from '../../lib/executor/pendingTargetObservation';
import { syncSteppedCommands } from '../../lib/executor/syncSteppedCommands';
import { steppedStoresForTest } from '../helpers/steppedStores';
import { getTestExecutionState } from '../utils/planEngineStateFixture';
import type { ExecutableSteppedLoadCommandSession } from '../../lib/executor/executablePlan';
import { buildExecutionPlan, buildPlannedBinaryCommand } from '../../lib/plan/planExecutionProjection';
import { createTestPlanExecutor, getTestControlContests } from '../utils/planEngineStateFixture';
import { NO_INVERTER_EXECUTION } from '../../lib/ports/inverterControl';
import { NO_CHARGING_PHASE_OWNER } from '../../lib/ports/chargingPhases';
import { onTestFinished } from 'vitest';
import { steppedPlanDevice } from '../utils/planTestUtils';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import type { DeviceDiagnosticsRecorder } from '../../lib/ports/deviceDiagnosticsRecorder';
import { partialDouble } from '../helpers/partialDouble';
import type Homey from 'homey';
import type { PlanExecutorDeps } from '../../lib/executor/planExecutor';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import type { DebugLoggingTopic } from '../../packages/shared-domain/src/utils/debugLogging';
import { TARGET_COMMAND_RETRY_DELAYS_MS } from '../../lib/executor/commandRetrySchedule';
import { seedSwapReservation } from '../utils/swapLedgerFixture';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import {
  createPendingBinaryCommandStore,
  syncPendingBinaryCommands,
} from '../../lib/observer/pendingBinaryCommands';
import { createDeviceActuator, type Actuator } from '../../lib/actuator/deviceActuator';
import { createTemperatureControlFencedActuator, makeFlowBackedBinaryTrigger } from '../../setup/appInit/buildDeviceActuator';
import { NativeSteppedLoadCommandAdapters } from '../../lib/device/managerNativeSteppedCommand';
import type { ActuatorTransport } from '../../lib/actuator/deviceCommand';
import { assertDeviceWriteCurrent } from '../../lib/utils/deviceWriteFence';
import { HomeyRequestTimeoutError } from '../../lib/utils/errorUtils';
import { HomeyHttpStatusError } from '../../lib/utils/homeyHttpStatusError';
import { getCurrentContext } from '../../lib/logging/alsContext';
import {
  PELS_TARGET_STEP_CAPABILITY_ID,
} from '../../packages/shared-domain/src/steppedLoadSyntheticCapabilities';
import type { SteppedLoadStepRequestResult } from '../../lib/ports/steppedLoadWrite';
import type {
  BinaryControlDiscriminantProbe,
  DevicePlan,
  DevicePlanDevice,
  ShedAction,
  SteppedDiscriminantProbe,
  TemperatureDiscriminantProbe,
} from '../../lib/plan/planTypes';
import {
  withBinaryDiscriminant,
  withSteppedDiscriminant,
  withTemperatureDiscriminant,
} from '../../lib/plan/planTypes';
import { resolvePlannedShedTargetKind } from '../../lib/plan/planActionMaterialization';
import type {
  EvObservedProbe,
  ReportedStepObservedProbe,
  SteppedLoadDecoration,
  SteppedLoadDescriptorProbe,
  SteppedLoadProfile,
  TargetDeviceSnapshot,
} from '../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import { fixtureDeviceReason } from '../utils/deviceReasonTestUtils';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { withGetSnapshotByDeviceId } from '../utils/deviceObservationMock';
import { withDeviceConfiguration } from '../utils/planTestUtils';
import {
  CapacityShortfallSideEffectGate,
  type ShortfallSideEffects,
} from '../../lib/power/capacityShortfallSideEffectGate';
import { TimerRegistry } from '../../lib/utils/timerRegistry';
import { normalizeTargetCapabilityValue } from '../../packages/shared-domain/src/targetCapabilities';
import { isSteppedLoadDevice as isSteppedLoadDeviceFixture } from '../../lib/plan/planSteppedLoad';
import {
  applyRestorePlanForSpec,
  buildPlanDevice,
  buildPlanMeta,
  fixtureControlPosture,
  fixtureResidualKw,
  resolveFixtureCurrentOn,
  withFixtureResidualKw,
  withMaterializedEvPlugState,
  withFixtureTargetCommand,
} from '../utils/planTestUtils';
import { transportSnapshotFixture } from '../utils/deviceSnapshotFixture';
import { buildMeasuredPower, buildPlanContextFixture } from '../utils/planContextPowerFixture';
import { testLogger } from '../utils/testLogger';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { noStorageTransport } from '../helpers/storageTransportStub';
import type { BatteryControlOwner } from '../../lib/ports/batteryControlOwner';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../../lib/ports/controlCommandConfirmation';

const KEEP_REASON = fixtureDeviceReason('keep')!;
const CAPACITY_REASON = fixtureDeviceReason('shed due to capacity')!;

// Trusted binary evidence for an onoff device: in production a genuinely-on (or
// genuinely-off) device reports a real boolean onoff value, which the snapshot
// parser turns into `binaryControlObservation`. Tests that model a device as
// actually on/off must carry it; a snapshot with `currentOn` but no observation
// represents an UNKNOWN binary state (the prod read-failure case).
const onoffObservation = (observedValue: boolean): TargetDeviceSnapshot['binaryControlObservation'] => ({
  valid: true,
  capabilityId: 'onoff',
  observedValue,
  observedCapabilityIds: ['onoff'],
  observedAtMs: 1_000,
  source: 'snapshot_refresh',
});

/**
 * Regroup a loose plan-device fixture literal (whose moved discriminant fields —
 * `currentTarget`/`plannedTarget`, `steppedLoadProfile`, `binaryControl` — sit as
 * plain optionals) onto the discriminated `DevicePlanDevice` shape. Mirrors the
 * producer's regrouping so inline `DevicePlan.devices` fixtures keep their
 * temperature/stepped/binary semantics without per-literal casts.
 */
const pd = (
  loose: Partial<DevicePlanDevice>
    & BinaryControlDiscriminantProbe
    & SteppedDiscriminantProbe
    & {
      deviceType?: 'temperature' | 'onoff';
      recordRestoreOnTargetApply?: boolean;
      currentTarget?: number;
      currentDrawKw?: number;
      currentTemperature?: number;
      plannedTarget?: number;
      evChargingState?: string;
      binaryCapabilityId?: string;
      // Fixture shorthands for the control posture, resolved by the shared
      // resolver exactly as the producer does.
      controllable?: boolean;
      managed?: boolean;
      commandAuthority?: boolean;
    },
): DevicePlanDevice => {
  const { recordRestoreOnTargetApply = false, ...semantic } = loose;
  const device = withTemperatureDiscriminant(
    // `withMaterializedEvPlugState` regroups the way the producer does: it strips the
    // raw `evChargingState` (which the producer drops in production) and
    // materializes `commandableNow` + the EV trio in its place. Without it these
    // fixtures kept a field production removes, which is exactly why the executor's
    // EV path looked covered while `hasStableBinaryReleaseActuation` was dead.
    withSteppedDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({
      ...withMaterializedEvPlugState(semantic),
      // Producer-resolved identity, REQUIRED on the plan device: a fixture that
      // says nothing is an ordinary on/off load.
      deviceType: loose.deviceType ?? 'onoff',
      isEvCharger: loose.isEvCharger ?? false,
      isBatteryOrSolar: loose.isBatteryOrSolar ?? false,
      control: fixtureControlPosture(loose),
      currentOn: resolveFixtureCurrentOn(loose),
      // Mirrors production's ONE stamp site (`finalizePlanDevices`): the plan's
      // shed END STATE, which is what the executor projection reads instead of
      // the shed policy. An explicit override still wins.
      plannedShedTargetKind: loose.plannedShedTargetKind
        ?? resolvePlannedShedTargetKind({
          plannedState: loose.plannedState ?? 'keep',
          shedAction: loose.shedAction,
          steppedLoadProfile: loose.steppedLoadProfile,
          plannedShedStepId: loose.plannedShedStepId,
        }),
    }))),
  ) as DevicePlanDevice;
  return withFixtureTargetCommand(device, recordRestoreOnTargetApply);
};

const buildPlan = (): DevicePlan => ({
  meta: buildPlanMeta({
    totalKw: 1,
    softLimitKw: 5,
    headroomKw: 4}),
  devices: [
    pd({ expectedPowerKw: 1, expectedPowerSource: 'default' as const, currentDrawKw: 0,
      recordRestoreOnTargetApply: false,
      priceTargetShift: { kind: 'none' as const },
      binaryCommandPending: false,
      id: 'dev-1',
      name: 'Heater',
      commandableNow: true,
      hasStandingDemand: true,
      surplusTracking: false,
      deviceType: 'temperature' as const,
      isEvCharger: false,
      isBatteryOrSolar: false,
      storageHold: { kind: 'none' as const },
      currentState: 'off' as const,
      plannedState: 'keep' as const,
      boostActive: false,
      currentTarget: 21,
      currentTemperature: 21,
      plannedTarget: 21,
      control: fixtureControlPosture({ controllable: true }),
      available: true,
      currentOn: false,
      reason: KEEP_REASON,
    }),
  ],
  chargingPhaseDecisions: [],
  inverterDecisions: [],
  storageReleases: [],
});

const buildTargetPlan = (currentTarget = 18, plannedTarget = 23): DevicePlan => ({
  meta: buildPlanMeta({
    totalKw: 1,
    softLimitKw: 5,
    headroomKw: 4}),
  devices: [
    pd({ expectedPowerKw: 1, expectedPowerSource: 'default' as const, currentDrawKw: 0,
      // What production's `finalizePlanDevices` stamps for this harness's flat
      // 16° floor: observed at the floor and the plan raises it.
      recordRestoreOnTargetApply: currentTarget === 16 && plannedTarget > currentTarget,
      priceTargetShift: { kind: 'none' as const },
      binaryCommandPending: false,
      id: 'dev-1',
      name: 'Heater',
      commandableNow: true,
      hasStandingDemand: true,
      surplusTracking: false,
      deviceType: 'temperature' as const,
      isEvCharger: false,
      isBatteryOrSolar: false,
      storageHold: { kind: 'none' as const },
      currentState: 'on' as const,
      plannedState: 'keep' as const,
      boostActive: false,
      currentTarget,
      currentTemperature: currentTarget,
      plannedTarget,
      control: fixtureControlPosture({ controllable: true }),
      available: true,
      currentOn: true,
      reason: KEEP_REASON,
    }),
  ],
  chargingPhaseDecisions: [],
  inverterDecisions: [],
  storageReleases: [],
});

const buildExecutor = (
  state = createPlanEngineState(),
  // Accept the loose snapshot literals call sites declare (where
  // `binaryCapabilityId` widens to `string` and richer fields like
  // `deviceClass`/`targets`/`flowBacked` may be present) and normalise to the
  // strict snapshot array the transport mock expects.
  snapshotInput: readonly (
    Partial<
      TransportDeviceSnapshot & EvObservedProbe
      & SteppedLoadDescriptorProbe & ReportedStepObservedProbe
    > & { id: string }
  )[] = [
    {
      id: 'dev-1',
      name: 'Heater',
      binaryCapabilityId: 'onoff',
      canSetControl: true,
      available: true,
      binaryControl: { on: false },
    },
  ],
  // The executor logs through a module-level pino logger, never an injected
  // one: assert on its output through `logCapture`.
  depsOverrides: Partial<PlanExecutorDeps> = {},
) => {
  const snapshot = snapshotInput as (TransportDeviceSnapshot & EvObservedProbe)[];
  const triggerCards = {
    desired_stepped_load_changed: { trigger: vi.fn().mockResolvedValue(true) },
    flow_backed_device_turn_on_requested: { trigger: vi.fn().mockResolvedValue(true) },
    flow_backed_device_turn_off_requested: { trigger: vi.fn().mockResolvedValue(true) },
    flow_backed_device_start_charging_requested: { trigger: vi.fn().mockResolvedValue(true) },
    flow_backed_device_stop_charging_requested: { trigger: vi.fn().mockResolvedValue(true) },
  } as const;
  const nativeSteppedAdapters = new NativeSteppedLoadCommandAdapters();
  const deviceManager = withGetSnapshotByDeviceId({
    getSnapshot: vi.fn().mockReturnValue(snapshot),
    setCapability: vi.fn().mockResolvedValue(undefined),
    requestSteppedLoadStep: vi.fn(async (params: {
      deviceId: string;
      profile: SteppedLoadProfile;
      desiredStepId: string;
      planningPowerW: number;
      planningCurrentA: number;
      previousStepId?: string;
    }): Promise<SteppedLoadStepRequestResult> => {
      const nativeRequested = await nativeSteppedAdapters.setStep(
        params.deviceId,
        params.profile,
        params.desiredStepId,
        (capabilityId, value) => deviceManager.setCapability(params.deviceId, capabilityId, value),
      );
      if (nativeRequested) return { requested: true, acknowledged: true as const, transport: 'native_capability' as const };
      const triggerPromise = triggerCards.desired_stepped_load_changed.trigger({
        step_id: params.desiredStepId,
        planning_power_w: params.planningPowerW,
        planning_current_a: params.planningCurrentA,
        previous_step_id: params.previousStepId ?? '',
      }, {
        deviceId: params.deviceId,
      });
      void Promise.resolve(triggerPromise);
      return { requested: true, acknowledged: true as const, transport: 'flow' as const };
    }),
  });
  const flowMock = {
    getTriggerCard: vi.fn((cardId: keyof typeof triggerCards) => triggerCards[cardId]),
  } as unknown as Homey.App['homey']['flow'];
  const settingsSet = vi.fn();
  const deps: PlanExecutorDeps & { homey: Homey.App['homey'] } = {
    chargingPhaseOwner: NO_CHARGING_PHASE_OWNER,
    getHomeDisplayName: () => 'Main home',
    homeId: 'main',
    // Forward the injected persist writer to the homey.settings.set spy under
    // a fixed key, so the persistence assertions observe each write.
    persistLastControlledMs: (lastControlledMs) => settingsSet(LAST_CONTROLLED_KEY, lastControlledMs),
    homey: {
      settings: { set: settingsSet },
      flow: flowMock,
    } as unknown as Homey.App['homey'],
    getDeviceConfiguration: (id) => {
      const device = deviceManager.getSnapshotByDeviceId(id);
      return device ? withDeviceConfiguration(device) : undefined;
    },
    getDeviceConfigurations: () => deviceManager.getSnapshot().map(withDeviceConfiguration),
    getObservationRevision: () => 0,
    getObservedState: (id) => deviceManager.getSnapshotByDeviceId(id),
    // Route writes through the actuator over the SAME device-manager methods + the
    // shared production flow-trigger factory, so routing matches production wiring.
    actuator: createDeviceActuator({
requestCarWake: async () => false,
requestChargingPhaseControl: async () => false,
requestProductionControl: async () => { throw new Error('Unexpected inverter control'); },
requestTargetPowerControlClaim: async () => ({ kind: 'not_sent' as const }),
      canTurnOnDevice: () => true,
      resolveTemperatureTarget: (deviceId, desired) => {
        const target = deviceManager.getSnapshotByDeviceId(deviceId)?.targets?.[0];
        if (!target) throw new Error('No temperature target binding');
        return normalizeTargetCapabilityValue({ target, value: desired });
      },
      requestBinaryControl: async (deviceId, desired) => {
        const live = deviceManager.getSnapshotByDeviceId(deviceId);
        const capabilityId = live?.binaryCapabilityId;
        if (!capabilityId) throw new Error('No binary control binding');
        if (live.flowBackedCapabilityIds?.includes(capabilityId)) {
          await makeFlowBackedBinaryTrigger(flowMock)(deviceId, capabilityId, desired);
          return;
        }
        await deviceManager.setCapability(deviceId, capabilityId, desired);
      },
      requestTemperatureTarget: async (deviceId, desired) => {
        const target = deviceManager.getSnapshotByDeviceId(deviceId)?.targets?.[0];
        if (!target) throw new Error('No temperature target binding');
        const requested = normalizeTargetCapabilityValue({ target, value: desired });
        await deviceManager.setCapability(deviceId, target.id, requested);
        return requested;
      },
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
    ...depsOverrides,
  };
  return {
    executor: createTestPlanExecutor(deps, state),
    deps,
    deviceManager,
    nativeSteppedAdapters,
    state,
    desiredSteppedTrigger: triggerCards.desired_stepped_load_changed,
    flowBackedTurnOnTrigger: triggerCards.flow_backed_device_turn_on_requested,
    flowBackedTurnOffTrigger: triggerCards.flow_backed_device_turn_off_requested,
    flowBackedStartChargingTrigger: triggerCards.flow_backed_device_start_charging_requested,
    flowBackedStopChargingTrigger: triggerCards.flow_backed_device_stop_charging_requested,
  };
};

/** The command owner has already issued this step; no unknown-step initialization is due. */
const issuedStepSession = (
  command: NonNullable<ExecutableSteppedLoadCommandSession['command']>,
): ExecutableSteppedLoadCommandSession => ({
  command,
  hasPriorStepCommand: true,
  unansweredStepCommands: { kind: 'none' },
});

let logCapture: LoggerCapture;
beforeEach(() => { logCapture = captureLogger(); });
afterEach(() => { logCapture.restore(); });


const LAST_CONTROLLED_KEY = 'last_controlled';
const SHORTFALL_RETRY_TIMER = 'shortfallSideEffectRetry';
let shortfallGateTimers = new TimerRegistry();

/** The gate as a home builds it, over a spec's own fence and side effects. */
const buildShortfallGate = (
  isTemporarilyFenced: () => boolean,
  sideEffects: ShortfallSideEffects,
): CapacityShortfallSideEffectGate => {
  shortfallGateTimers = new TimerRegistry();
  const timers = shortfallGateTimers;
  onTestFinished(() => timers.clearAll());
  return new CapacityShortfallSideEffectGate(
    timers, SHORTFALL_RETRY_TIMER, () => false, isTemporarilyFenced, () => false, () => sideEffects, () => {},
  );
};

describe('PlanExecutor shortfall side-effect retry', () => {
  it('holds a pre-existing deferred transition until a superseding sample settles', async () => {
    let authorityFenced = true;
    const applyShortfall = vi.fn().mockResolvedValue(undefined);
    const gate = buildShortfallGate(() => authorityFenced, {
      handleShortfall: applyShortfall,
      handleShortfallCleared: vi.fn().mockResolvedValue(undefined),
    });

    // The transition predates recovery, so it was initially deferred by
    // authority rather than by an active prepared sample fence.
    await gate.onShortfall(2);
    gate.holdDeferredUntilPreparedApply();
    authorityFenced = false;

    await expect(gate.flush()).resolves.toBe(false);
    expect(applyShortfall).not.toHaveBeenCalled();

    // A later sample becoming stable is not enough: its rebuild may have
    // failed before CapacityGuard adopted that measurement.
    await expect(gate.flush()).resolves.toBe(false);
    expect(applyShortfall).not.toHaveBeenCalled();

    await expect(gate.flushAfterPreparedApply()).resolves.toBe(true);
    expect(applyShortfall).toHaveBeenCalledExactlyOnceWith(2);
    // Each refused flush armed the bounded retry.
    expect(shortfallGateTimers.has(SHORTFALL_RETRY_TIMER)).toBe(true);
  });
});

describe('PlanExecutor EV discharge hold', () => {
  const activePlan = () => buildExecutionPlan({ ...buildPlan(), devices: [], activeEvTask: true });

  it('delivers an admitted EV task to the hold lane without awaiting cloud work', async () => {
    const hasWork = vi.fn((hold: boolean) => hold);
    const apply = vi.fn((_hold: boolean, _canHold: () => boolean) => new Promise<void>(() => {}));
    const { executor } = buildExecutor(undefined, [], { evDischargeHold: { hasWork, apply } });
    const plan = activePlan();

    expect(executor.hasExecutionWorkOutstanding(plan, 0)).toBe(true);
    const outcome = await Promise.race([
      executor.applyPlanActions(plan).then(() => 'applied'),
      new Promise<'pending'>((resolve) => { setTimeout(() => resolve('pending'), 0); }),
    ]);

    expect(outcome).toBe('applied');
    expect(apply).toHaveBeenCalledExactlyOnceWith(true, expect.any(Function));
    expect(apply.mock.calls[0]![1]()).toBe(true);
  });

  it('submits only release intent during capacity simulation even when an EV task is admitted', async () => {
    const hasWork = vi.fn((hold: boolean) => !hold);
    const apply = vi.fn<(hold: boolean, canHold: () => boolean) => void>();
    const { executor } = buildExecutor(undefined, [], {
      evDischargeHold: { hasWork, apply },
      getCapacityDryRun: () => true,
    });

    expect(executor.hasDischargeHoldReleaseWork()).toBe(true);
    expect(hasWork).toHaveBeenCalledExactlyOnceWith(false);

    await executor.applyPlanActions(activePlan());

    expect(apply).toHaveBeenCalledExactlyOnceWith(false, expect.any(Function));
    expect(apply.mock.calls[0]![1]()).toBe(false);
  });
});

describe('PlanExecutor temporary authority', () => {
  it.each([
    { independent: true, expiresWhileQueued: false, writes: [false] },
    { independent: true, expiresWhileQueued: true, writes: [false] },
    { independent: false, expiresWhileQueued: false, writes: [] },
    { independent: false, expiresWhileQueued: true, writes: [] },
  ])('preserves independent grid reductions after expiry ($independent, $expiresWhileQueued)', async ({
    independent, expiresWhileQueued, writes,
  }) => {
    const nowMs = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    onTestFinished(() => { clock.mockRestore(); });
    const endsAtMs = expiresWhileQueued ? nowMs + 1_000 : nowMs;
    const relayWrites: boolean[] = [];
    const actuator = partialDouble<Actuator>({
      apply: async (command) => {
        await Promise.resolve();
        clock.mockReturnValue(endsAtMs);
        assertDeviceWriteCurrent();
        if (command.kind !== 'binary') throw new Error('Expected a binary command');
        relayWrites.push(command.desired);
        return { requested: true, kind: 'binary', acknowledged: true };
      },
    });
    const { executor } = buildExecutor(undefined, [{
      id: 'dev-1', name: 'Relay', available: true, targets: [],
      binaryCapabilityId: 'onoff', binaryControl: { on: true }, binaryControlObservation: onoffObservation(true),
    }], { actuator });
    const plan = buildPlan();
    const relay = pd({
      id: 'dev-1', name: 'Relay', controllable: true, available: true, currentState: 'on',
      currentDrawKw: 1,
      binaryCapabilityId: 'onoff', binaryControl: { on: true }, plannedState: 'shed', shedAction: 'turn_off',
      reason: { code: PLAN_REASON_CODES.gridImport },
      ...(independent ? { independentCapacityReduction: true as const } : {}),
    });

    const execution = buildExecutionPlan({
      ...plan, devices: [relay], authorityValidUntilMs: endsAtMs,
    });
    expect(execution.devices[0].commands).toMatchObject({ binary: { desiredOn: false } });
    await executor.applyPlanActions(execution);

    expect(relayWrites).toEqual(writes);
  });

  it('skips an expired target while still handing back the battery', async () => {
    const releaseClaim = vi.fn(async () => 'released' as const);
    const { executor, deviceManager } = buildExecutor(undefined, [
      { id: 'dev-1', name: 'Heater', available: true, targets: [{ id: 'target_temperature', value: 18, unit: '°C' }] },
    ], {
      storageLane: { kind: 'battery_control', owner: partialDouble<BatteryControlOwner>({ releaseClaim }) },
    });
    const target = buildTargetPlan();
    await executor.applyPlanActions(buildExecutionPlan({
      ...target, authorityValidUntilMs: Date.now(),
      storageReleases: [{ deviceId: 'battery', reason: 'limit_off' }],
    }));
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(releaseClaim).toHaveBeenCalledExactlyOnceWith('battery', 'limit_off');
    await executor.applyPlanActions(buildExecutionPlan(target));
    expect(deviceManager.setCapability).toHaveBeenCalledExactlyOnceWith('dev-1', 'target_temperature', 23);
  });
  it('refuses a borrowed setpoint when the live capability would round it differently', async () => {
    const { executor, deviceManager } = buildExecutor(undefined, [
      { id: 'dev-1', name: 'Heater', available: true, targets: [{ id: 'target_temperature', value: 18, step: 1, unit: '°C' }] },
    ]);
    const plan = buildTargetPlan(18, 22.5);
    const heater = { ...plan.devices[0]!, temperatureGoalControl: 'borrowed' as const };
    await executor.applyPlanActions(buildExecutionPlan({
      ...plan, devices: [heater], authorityValidUntilMs: Date.now() + 1_000,
    }));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    await executor.applyPlanActions(buildExecutionPlan(plan));
    expect(deviceManager.setCapability).toHaveBeenCalledExactlyOnceWith('dev-1', 'target_temperature', 23);
  });

  it.each(['hold', 'expiry', 'current'] as const)('checks a queued thermal step with %s at the write', async (outcome) => {
    const referenceMs = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(referenceMs);
    onTestFinished(() => { clock.mockRestore(); });
    const endsAtMs = referenceMs + 1_000;
    const profile = { steps: [{ id: 'low', planningPowerW: 500 }, { id: 'high', planningPowerW: 2_000 }] };
    let held = false;
    const capabilityWrite = vi.fn();
    const requestSteppedLoadStep = vi.fn<ActuatorTransport['requestSteppedLoadStep']>(async () => {
      await Promise.resolve();
      if (outcome === 'hold') held = true;
      if (outcome === 'expiry') clock.mockReturnValue(endsAtMs);
      assertDeviceWriteCurrent();
      capabilityWrite();
      return { requested: true, acknowledged: true, transport: 'native_capability' };
    });
    const actuator = createTemperatureControlFencedActuator(
      createDeviceActuator(partialDouble<ActuatorTransport>({
        canTurnOnDevice: () => true, requestSteppedLoadStep, resolveTemperatureTarget: (_id, desired) => desired,
      })),
      () => false, () => held,
    );
    const observed = {
      id: 'dev-1', name: 'Heater', available: true, deviceType: 'temperature' as const,
      targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
      steppedLoadProfile: profile, reportedStepId: 'low',
    };
    const plan = buildTargetPlan(18, 18);
    const heater = pd({
      ...plan.devices[0], steppedLoadProfile: profile, selectedStepId: 'low', desiredStepId: 'high',
      maximumStepId: 'high', maximumStepPowerW: 2_000, temperatureGoalControl: 'borrowed',
    });
    const { executor } = buildExecutor(undefined, [observed], { actuator });
    await executor.applyPlanActions(buildExecutionPlan({ ...plan, devices: [heater], authorityValidUntilMs: endsAtMs }));

    expect(requestSteppedLoadStep).toHaveBeenCalledOnce();
    expect(capabilityWrite).toHaveBeenCalledTimes(outcome === 'current' ? 1 : 0);
  });

});

describe('PlanExecutor declined actuator requests', () => {
  it('does not record a fenced binary request as a write or leave pending state', async () => {
    const state = createPlanEngineState();
    const apply = vi.fn(async () => ({ requested: false as const, reason: 'command_unavailable' as const }));
    const actuator: Actuator = {
      apply,
      canTurnOnDevice: () => true,
      resolveTemperatureTarget: (_deviceId, desired) => desired,
    };
    const persistLastControlledMs = vi.fn();
    const { executor } = buildExecutor(state, [{
      id: 'dev-1',
      name: 'Heater',
      binaryCapabilityId: 'onoff',
      canSetControl: true,
      available: true,
      binaryControl: { on: true },
    }], {
      actuator,
      persistLastControlledMs,
    });

    const result = await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 6,
        softLimitKw: 5,
        headroomKw: -1}),
      devices: [pd({
        currentDrawKw: 1,
        id: 'dev-1',
        name: 'Heater',
        currentState: 'on' as const,
        plannedState: 'shed',
        boostActive: false,
        currentTarget: 21,
        currentTemperature: 21,
        plannedTarget: 21,
        controllable: true,
        binaryCapabilityId: 'onoff',
        reason: CAPACITY_REASON,
      })],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(apply).toHaveBeenCalledWith({
      kind: 'binary',
      deviceId: 'dev-1',
      desired: false,
    });
    expect(result).toEqual({
      deviceWriteCount: 0, commandRequestCount: 0, deviceApplyFailureCount: 0, pendingInverterReleaseCount: 0,
    });
    expect(state.pendingBinaryCommands['dev-1']).toBeUndefined();
    expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    expect(state.actuation.lastDeviceControlledMs['dev-1']).toBeUndefined();
    expect(state.restoreBackoff.lastInstabilityMs).toBeNull();
    expect(persistLastControlledMs).not.toHaveBeenCalled();
    expect(logCapture.findEvent('binary_command_succeeded')).toBeUndefined();
    expect(logCapture.findEvent('binary_command_applied')).toBeUndefined();
  });

  it('does not record a fenced target request as a write or pending retry', async () => {
    const state = createPlanEngineState();
    const apply = vi.fn(async () => ({ requested: false as const, reason: 'command_unavailable' as const }));
    const actuator: Actuator = {
      apply,
      canTurnOnDevice: () => true,
      resolveTemperatureTarget: (_deviceId, desired) => desired,
    };
    const persistLastControlledMs = vi.fn();
    const { executor } = buildExecutor(state, [{
      id: 'dev-1',
      expectedPowerKw: 1,
      name: 'Heater',
      binaryCapabilityId: 'onoff',
      canSetControl: true,
      available: true,
      binaryControl: { on: true },
      targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
    }], {
      actuator,
      persistLastControlledMs,
    });

    const result = await executor.applyPlanActions(buildExecutionPlan(buildTargetPlan()));

    expect(apply).toHaveBeenCalledWith({
      kind: 'target',
      deviceId: 'dev-1',
      target: 'temperature',
      purpose: 'plan',
      value: 23,
    });
    expect(result).toEqual({
      deviceWriteCount: 0, commandRequestCount: 0, deviceApplyFailureCount: 0, pendingInverterReleaseCount: 0,
    });
    expect(state.pendingTargetCommands['dev-1']).toBeUndefined();
    expect(state.actuation.lastDeviceRestoreMs['dev-1']).toBeUndefined();
    expect(state.actuation.lastDeviceControlledMs['dev-1']).toBeUndefined();
    expect(state.actuation.lastRestoreMs).toBeNull();
    expect(state.activationAttemptByDevice['dev-1']).toBeUndefined();
    expect(persistLastControlledMs).not.toHaveBeenCalled();
    expect(logCapture.findEvent('target_command_applied')).toBeUndefined();
  });
});

describe('PlanExecutor restore logging', () => {
  it('continues applying later devices when stepped-load projection fails for one device', async () => {
    const snapshot = [
      {
        id: 'bad-step',
        name: 'Bad stepped load',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
      {
        id: 'dev-1',
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await expect(executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 2,
        softLimitKw: 1,
        headroomKw: -1}),
      devices: [
        pd({
          id: 'bad-step',
          name: 'Bad stepped load',
          currentState: 'on' as const,
          plannedState: 'keep',
          boostActive: false,
          controllable: true,
          reason: KEEP_REASON,
          steppedLoadProfile: {} as never,
          // The malformed ladder is this test's SUBJECT: the executor must keep
          // going when stepped projection fails. The producer resolves the
          // residual before any ladder reaches a plan and can never be handed
          // this shape, so resolve it here for the same device WITHOUT the
          // broken profile.
          residualKw: fixtureResidualKw({ currentDrawKw: 0, expectedPowerKw: 1 }),
        }),
        pd({
          currentDrawKw: 1,
          id: 'dev-1',
          name: 'Heater',
          currentState: 'on' as const,
          plannedState: 'shed',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 21,
          controllable: true,
          binaryCapabilityId: 'onoff',
          reason: CAPACITY_REASON,
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }))).resolves.toEqual({
      deviceWriteCount: 1,
      commandRequestCount: 0,
      // The thrown projection counts as an apply failure — the silence
      // escalation reads this to keep its fail-closed pass owed.
      deviceApplyFailureCount: 1, pendingInverterReleaseCount: 0,
    });

    expect(logCapture.events).toContainEqual(expect.objectContaining({
      msg: 'Failed to apply action for Bad stepped load; continuing with remaining devices',
    }));
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
  });

  it.each([
    { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 30 },
    { code: PLAN_REASON_CODES.meterSettling, remainingSec: 30 },
  ] as const)('does not turn off binary devices during restore-admission hold reason $code', async (reason) => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [
        pd({
          id: 'dev-1',
          name: 'Heater',
          currentState: 'off' as const,
          plannedState: 'shed',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 21,
          controllable: true,
          reason,
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it('does not turn off a pending swap target that is already observed on', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [
        pd({
          id: 'dev-1',
          name: 'Heater',
          currentState: 'off' as const,
          plannedState: 'shed',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 21,
          controllable: true,
          reason: { code: PLAN_REASON_CODES.swapPending, targetName: null },
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it('does not lower a pending swap target temperature', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [
        pd({
          id: 'dev-1',
          name: 'Heater',
          currentState: 'on' as const,
          plannedState: 'shed',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 16,
          controllable: true,
          shedAction: 'set_temperature',
          reason: { code: PLAN_REASON_CODES.swapPending, targetName: null },
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it('does not restore a pending swap target even if it has keep intent', async () => {
    const { executor, deviceManager } = buildExecutor();

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [
        pd({
          id: 'dev-1',
          name: 'Heater',
          currentState: 'off' as const,
          plannedState: 'keep',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 21,
          controllable: true,
          reason: { code: PLAN_REASON_CODES.swapPending, targetName: null },
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it('does not emit EV restore evaluation logs for controlled EVs already observed on', async () => {
    const { executor, deviceManager } = buildExecutor(undefined, [{
      id: 'dev-1',
      name: 'EV Charger',
      deviceClass: 'evcharger',
      binaryCapabilityId: 'evcharger_charging',
      canSetControl: true,
      available: true,
      binaryControl: { on: true },
      evChargingState: 'plugged_in_charging',
    }]);

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [
        pd({
          id: 'dev-1',
          name: 'EV Charger',
          currentState: 'off' as const,
          plannedState: 'keep',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 21,
          controllable: true,
          reason: KEEP_REASON,
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'evcharger_charging', true);
    expect(logCapture.events.every((e) => typeof e.msg !== 'string' || !e.msg.includes('evaluating EV restore'))).toBe(true);
  });

  it('does not emit EV restore evaluation logs for uncontrolled EVs already observed on', async () => {
    const state = createPlanEngineState();
    state.actuation.lastDeviceShedMs['dev-1'] = Date.now() - 10_000;
    const { executor, deviceManager } = buildExecutor(state, [{
      id: 'dev-1',
      name: 'EV Charger',
      deviceClass: 'evcharger',
      binaryCapabilityId: 'evcharger_charging',
      canSetControl: true,
      available: true,
      binaryControl: { on: true },
      evChargingState: 'plugged_in_charging',
    }]);

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [
        pd({
          id: 'dev-1',
          name: 'EV Charger',
          currentState: 'off' as const,
          plannedState: 'keep',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 21,
          controllable: false,
          reason: KEEP_REASON,
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'evcharger_charging', true);
    expect(logCapture.events.every((e) => typeof e.msg !== 'string' || !e.msg.includes('evaluating EV restore'))).toBe(true);
  });

  it('does not actuate a binary restore while meter settling keeps an off device in keep state', async () => {
    const { executor, deviceManager } = buildExecutor();

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [
        pd({
          id: 'dev-1',
          name: 'Heater',
          currentState: 'off' as const,
          plannedState: 'keep',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 21,
          controllable: true,
          reason: fixtureDeviceReason('meter settling (30s remaining)'),
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('requests flow-backed on/off control through the Homey trigger instead of writing the device capability', async () => {
    const { executor, deviceManager, flowBackedTurnOffTrigger, state } = buildExecutor(
      createPlanEngineState(),
      [{
        id: 'dev-1',
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        flowBacked: true,
        flowBackedCapabilityIds: ['onoff'],
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      }],
    );

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 6,
        softLimitKw: 5,
        headroomKw: -1}),
      devices: [pd({
        currentDrawKw: 1,
        id: 'dev-1',
        name: 'Heater',
        currentState: 'on' as const,
        plannedState: 'shed',
        boostActive: false,
        currentTarget: 21,
        currentTemperature: 21,
        plannedTarget: 21,
        controllable: true,
        binaryCapabilityId: 'onoff',
        reason: CAPACITY_REASON,
      })],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(flowBackedTurnOffTrigger.trigger).toHaveBeenCalledWith(
      {},
      { deviceId: 'dev-1' },
    );
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', false);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'binary_command_succeeded',
      deviceId: 'dev-1',
      deviceName: 'Heater',
      controlAxis: 'binary',
      desired: false,
      logContext: 'capacity',
    }));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'binary_command_applied',
      deviceId: 'dev-1',
    }));
    expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    expect(state.pendingBinaryCommands['dev-1']).toMatchObject({
      desired: false,
    });
  });

  it('records a fast flow-backed restore confirmation exactly once', async () => {
    const state = createPlanEngineState();
    // PELS had switched the heater off; this resume undoes that shed.
    state.shedDecisions.standingShedIds = new Set(['dev-1']);
    seedSwapReservation(state, { targetId: 'dev-1', openedAtMs: Date.now() - 1_000 });
    const { executor, deviceManager, flowBackedTurnOnTrigger } = buildExecutor(
      state,
      [{
        id: 'dev-1',
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        flowBacked: true,
        flowBackedCapabilityIds: ['onoff'],
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      }],
    );

    flowBackedTurnOnTrigger.trigger.mockImplementation(async () => {
      const pending = state.pendingBinaryCommands['dev-1'];
      expect(pending).toMatchObject({ desired: true });
      syncPendingBinaryCommands(
        createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        [{
          id: 'dev-1',
          name: 'Heater',
          binaryCommandConfirmation: {
            state: 'observed',
            observedValue: true,
            observedAtMs: pending.startedMs + 1,
          },
        }],
        'device_update',
        (params) => executor.handleConfirmedBinaryCommand(params),
      );
    });

    await executor.applyPlanActions(buildExecutionPlan(buildPlan()));

    expect(flowBackedTurnOnTrigger.trigger).toHaveBeenCalledWith(
      {},
      { deviceId: 'dev-1' },
    );
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
    const acceptedPending = state.pendingBinaryCommands['dev-1'];
    syncPendingBinaryCommands(
      createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
      [{
        id: 'dev-1', name: 'Heater',
        binaryCommandConfirmation: {
          state: 'observed', observedValue: true, observedAtMs: acceptedPending.startedMs + 1,
        },
      }],
      'rebuild',
      (params) => executor.handleConfirmedBinaryCommand(params),
    );
    expect(state.pendingBinaryCommands['dev-1']).toBeUndefined();
    // The confirmed turn-on undoes the shed at once, not at the next build: an
    // owner who switches the heater off before then is not overruled later.
    expect(state.shedDecisions.standingShedIds.has('dev-1')).toBe(false);

    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'binary_command_applied',
      deviceId: 'dev-1',
      desired: true,
      reasonCode: 'activation',
    }));
    expect(state.actuation.lastDeviceRestoreMs['dev-1']).toEqual(expect.any(Number));
    expect(state.actuation.lastDeviceControlledMs['dev-1']).toEqual(expect.any(Number));
    expect(state.activationAttemptByDevice['dev-1']).toMatchObject({
      startedMs: expect.any(Number),
    });
    // The executor does NOT settle the reservation. It used to, via
    // `clearPendingSwapTarget` — which killed the reservation on a binary ON
    // confirmation and, because donors are a projection of the reservation,
    // released them before a stepped target reached its promised rung.
    // Settling is decided from observed state by `SwapLedger.reconcile`.
    expect(state.swapLedger.reservationFor('dev-1')).toBeDefined();
    expect(logCapture.events.filter((event) => (
      event.event === 'binary_command_applied' && event.deviceId === 'dev-1'
    ))).toHaveLength(1);
  });

  it('records flow-backed shed accounting only after observed confirmation', async () => {
    const state = createPlanEngineState();
    const { executor } = buildExecutor(
      state,
      [{
        id: 'dev-1',
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        flowBacked: true,
        flowBackedCapabilityIds: ['onoff'],
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      }],
    );

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 6,
        softLimitKw: 5,
        headroomKw: -1}),
      devices: [pd({
        currentDrawKw: 1,
        id: 'dev-1',
        name: 'Heater',
        currentState: 'on' as const,
        plannedState: 'shed',
        boostActive: false,
        currentTarget: 21,
        currentTemperature: 21,
        plannedTarget: 21,
        controllable: true,
        binaryCapabilityId: 'onoff',
        reason: CAPACITY_REASON,
      })],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    const pending = state.pendingBinaryCommands['dev-1'];
    expect(pending).toMatchObject({ desired: false });

    executor.handleConfirmedBinaryCommand({
      liveDevice: { id: 'dev-1', name: 'Heater', binaryCommandConfirmation: { state: 'unavailable' } },
      pending,
      source: 'device_update',
      confirmedAtMs: Date.now(),
    });

    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'binary_command_applied',
      deviceId: 'dev-1',
      desired: false,
      reasonCode: 'shedding',
    }));
    expect(state.actuation.lastDeviceShedMs['dev-1']).toEqual(expect.any(Number));
    expect(state.actuation.lastDeviceControlledMs['dev-1']).toEqual(expect.any(Number));
  });

  it('settles a same-value relay repeat without a second capacity cooldown or instability stamp', () => {
    const { executor, state } = buildExecutor(createPlanEngineState());
    executor.handleConfirmedBinaryCommand({
      liveDevice: { id: 'dev-1', name: 'Heater', binaryCommandConfirmation: { state: 'unavailable' } },
      pending: { desired: false, dispatchState: 'accepted', startedMs: 100, confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS, logContext: 'capacity', relayRepeat: true },
      source: 'device_update', confirmedAtMs: 150,
    });
    expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    expect(state.restoreBackoff.lastInstabilityMs).toBeNull();
  });

  // Every restore actuation stamps the 60-300 s restore cooldown and opens an
  // activation attempt. This used to be gated on `mode === 'plan'`, so a
  // reconcile-driven restore armed no cooldown at all and instead recorded an
  // activation SETBACK — half of how a re-assert could outrun the planner in
  // inc_26449fb9. There is one actuation path now, and it always stamps.
  it('starts a restore cycle whenever it turns a device back on', async () => {
    const state = createPlanEngineState();
    state.actuation.lastRestoreMs = Date.now() - 30_000;
    state.actuation.lastDeviceRestoreMs['dev-1'] = state.actuation.lastRestoreMs;
    const previousLastRestoreMs = state.actuation.lastRestoreMs;
    const previousDeviceRestoreMs = state.actuation.lastDeviceRestoreMs['dev-1'];
    const { executor, deviceManager, state: nextState } = buildExecutor(state);

    await executor.applyPlanActions(buildExecutionPlan(buildPlan()));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    const restorePending = nextState.pendingBinaryCommands['dev-1'];
    syncPendingBinaryCommands(
      createPendingBinaryCommandStore(nextState.pendingBinaryCommands, fixedConfirmationWindows),
      [{
        id: 'dev-1',
        name: 'Heater',
        binaryCommandConfirmation: {
          state: 'observed', observedValue: true, observedAtMs: restorePending.startedMs + 1,
        },
      }],
      'device_update',
      (params) => executor.handleConfirmedBinaryCommand(params),
    );
    expect(nextState.actuation.lastRestoreMs).toBeGreaterThan(previousLastRestoreMs);
    expect(nextState.actuation.lastDeviceRestoreMs['dev-1']).toBeGreaterThan(previousDeviceRestoreMs);
    expect(nextState.activationAttemptByDevice['dev-1']).toEqual(expect.objectContaining({
      startedMs: expect.any(Number),
    }));
  });

  it('closes a plan-mode shed attempt without bumping penalty and emits shed diagnostics', async () => {
    const state = createPlanEngineState();
    const now = Date.now();
    state.activationPenaltyByDevice['dev-1'] = { level: 2, lastSetbackMs: now - 60_000 };
    state.activationAttemptByDevice['dev-1'] = {
      startedMs: now - 5_000,
      cleanWholeHomeSampleSeen: false,
    };
    const deviceDiagnostics = {
      recordControlEvent: vi.fn(),
      recordActivationTransition: vi.fn(),
    };
    const { executor, deviceManager, state: nextState } = buildExecutor(state, [{
      id: 'dev-1',
      name: 'Heater',
      binaryCapabilityId: 'onoff',
      canSetControl: true,
      available: true,
      binaryControl: { on: true },
    }], {
      deviceDiagnostics: partialDouble<DeviceDiagnosticsRecorder>(deviceDiagnostics),
    });

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 6,
        softLimitKw: 5,
        headroomKw: -1}),
      devices: [pd({
        currentDrawKw: 1,
        id: 'dev-1',
        name: 'Heater',
        currentState: 'on' as const,
        plannedState: 'shed',
        boostActive: false,
        currentTarget: 21,
        currentTemperature: 21,
        plannedTarget: 21,
        controllable: true,
        binaryCapabilityId: 'onoff',
        reason: CAPACITY_REASON,
      })],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
    const shedPending = nextState.pendingBinaryCommands['dev-1'];
    syncPendingBinaryCommands(
      createPendingBinaryCommandStore(nextState.pendingBinaryCommands, fixedConfirmationWindows),
      [{
        id: 'dev-1',
        name: 'Heater',
        binaryCommandConfirmation: {
          state: 'observed', observedValue: false, observedAtMs: shedPending.startedMs + 1,
        },
      }],
      'device_update',
      (params) => executor.handleConfirmedBinaryCommand(params),
    );
    expect(nextState.activationAttemptByDevice['dev-1']).toBeUndefined();
    expect(nextState.activationPenaltyByDevice['dev-1']?.level).toBe(2);
    expect(deviceDiagnostics.recordControlEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'pels_shed',
      deviceId: 'dev-1',
      name: 'Heater',
    }));
    expect(deviceDiagnostics.recordActivationTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'attempt_closed_by_shed',
        deviceId: 'dev-1',
        penaltyLevel: 2,
      }),
      { name: 'Heater' },
    );
  });

  it('logs restore from shed temperature as explicit capacity work', async () => {
    const state = createPlanEngineState();
    const { executor, deviceManager } = buildExecutor(state, [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 16, unit: '°C' }],
      },
    ]);

    await executor.applyPlanActions(buildExecutionPlan(buildTargetPlan(16, 23)));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'target_temperature', 23);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'target_command_applied',
      deviceId: 'dev-1',
      deviceName: 'Heater',
      target: 'temperature',
      targetValue: 23,
      previousValue: 16,
      attemptType: 'send',
      reasonCode: 'restore_from_shed',
      operatingMode: 'Home',
    }));
  });
});

describe('executor command decisions reach the plan debug topic', () => {
  // These four events are the executor's answer to "why was this device not
  // commanded?", and for a long time production never carried one: they were
  // emitted through a pino module logger, whose `.debug` the `info` root
  // discards. The suite could not see that, because `captureLogger` raises the
  // ROOT to debug — so a module-logger emit shows up in a spec and nowhere else.
  //
  // Asserting the event is present therefore guards nothing. What pins the fix
  // is the topic being able to switch it OFF: only a `getDebugEmitter` emit is
  // gated that way. Under the old code these assertions fail, because a
  // module-logger line ignores the topic set entirely.
  let capture: LoggerCapture;
  afterEach(() => { capture?.restore(); });

  // Modelled on "backs off failed target writes": a rejected write marks the
  // device temporarily unavailable, so the SECOND pass skips with
  // `reasonCode: 'temporarily_unavailable'`.
  const skipEventWithTopics = async (topics: DebugLoggingTopic[]): Promise<Record<string, unknown> | undefined> => {
    capture = captureLogger('debug', topics);
    const { executor, deviceManager } = buildExecutor(createPlanEngineState(), [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
      },
    ]);
    deviceManager.setCapability.mockRejectedValue(new Error('Device offline'));
    const plan = buildTargetPlan();
    await executor.applyPlanActions(buildExecutionPlan(plan));
    await executor.applyPlanActions(buildExecutionPlan(plan));
    const event = capture.findEvent('target_command_skipped');
    capture.restore();
    return event;
  };

  it('emits target_command_skipped when the plan topic is on', async () => {
    expect(await skipEventWithTopics(['plan'])).toMatchObject({
      event: 'target_command_skipped',
      reasonCode: 'temporarily_unavailable',
      deviceId: 'dev-1',
      component: 'executor',
      debugTopic: 'plan',
    });
  });

  it('emits nothing when the plan topic is off, which the module logger could not honour', async () => {
    expect(await skipEventWithTopics([])).toBeUndefined();
  });

  it('emits nothing when a different topic is on', async () => {
    expect(await skipEventWithTopics(['devices'])).toBeUndefined();
  });
});

describe('PlanExecutor pending target commands', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-12T11:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([false, true])('requires setpoint evidence and suppresses Simulation events (%s)', async (simulation) => {
    const state = createPlanEngineState();
    const emitDeviceLimitEvent = vi.fn();
    let dryRun = false;
    const target = { id: 'target_temperature', value: 21, unit: '°C' };
    const { executor, deviceManager } = buildExecutor(state, [{
      id: 'dev-1', name: 'Heater', canSetControl: true, available: true,
      binaryCapabilityId: 'onoff', binaryControl: { on: true }, targets: [target],
    }], { emitDeviceLimitEvent, getCapacityDryRun: () => dryRun });
    const sync = () => syncPendingTargetCommands(
      getTestExecutionState(state), [{ id: 'dev-1', name: 'Heater', targets: [target] }], 'realtime_capability',
      vi.fn(), executor.recordDeviceLimitChange.bind(executor),
    );
    const plan = buildTargetPlan(21, 15);
    plan.devices = [pd({
      id: 'dev-1', name: 'Heater', controllable: true, available: true, deviceType: 'temperature',
      currentTarget: 21, plannedTarget: 15, currentTemperature: 20, currentState: 'on',
      plannedState: 'shed', shedAction: 'set_temperature', shedTemperature: 15,
      reason: { code: PLAN_REASON_CODES.dailyBudget },
    })];

    await executor.applyPlanActions(buildExecutionPlan(plan));
    expect(deviceManager.setCapability).toHaveBeenCalledExactlyOnceWith('dev-1', 'target_temperature', 15);
    sync();
    expect(emitDeviceLimitEvent).not.toHaveBeenCalled();

    dryRun = simulation;
    target.value = 15;
    sync();
    sync();
    if (simulation) {
      expect(emitDeviceLimitEvent).not.toHaveBeenCalled();
      return;
    }
    expect(emitDeviceLimitEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: 'dev-1', kind: 'limited', reason: 'daily_budget', action: 'temperature_setback',
    }));
  });

  it('reports a second confirmed setpoint limit after an external return to the planned temperature', async () => {
    const state = createPlanEngineState();
    const emitDeviceLimitEvent = vi.fn();
    const target = { id: 'target_temperature', value: 21, unit: '°C' };
    const { executor } = buildExecutor(state, [{
      id: 'dev-1', name: 'Heater', canSetControl: true, available: true,
      binaryCapabilityId: 'onoff', binaryControl: { on: true }, targets: [target],
    }], { emitDeviceLimitEvent });
    const shed = buildTargetPlan(21, 15);
    shed.devices = [pd({
      id: 'dev-1', name: 'Heater', controllable: true, available: true, deviceType: 'temperature',
      currentTarget: 21, plannedTarget: 15, currentTemperature: 20, currentState: 'on',
      plannedState: 'shed', shedAction: 'set_temperature', shedTemperature: 15, reason: CAPACITY_REASON,
    })];
    const confirmLimit = async () => {
      await executor.applyPlanActions(buildExecutionPlan(shed));
      target.value = 15;
      syncPendingTargetCommands(
        getTestExecutionState(state), [{ id: 'dev-1', name: 'Heater', targets: [target] }], 'realtime_capability',
        vi.fn(), executor.recordDeviceLimitChange.bind(executor),
      );
    };

    await confirmLimit();
    expect(emitDeviceLimitEvent).toHaveBeenCalledTimes(1);

    target.value = 18;
    executor.retainContestedCommands(buildExecutionPlan(buildTargetPlan(18, 21)), 0);
    await confirmLimit();
    expect(emitDeviceLimitEvent).toHaveBeenCalledTimes(1);

    target.value = 21;
    executor.retainContestedCommands(buildExecutionPlan(buildTargetPlan(21, 21)), 0);
    expect(emitDeviceLimitEvent).toHaveBeenCalledTimes(1);
    await confirmLimit();
    expect(emitDeviceLimitEvent.mock.calls.map(([event]) => event.kind)).toEqual(['limited', 'limited']);
  });

  it('does not restart the wait after limiting when it puts back a limit the thermostat reverted', async () => {
    // A thermostat that returns to its own setpoint seconds after every limit
    // write: each re-sent limit is a contest round, not a new limiting action,
    // so it must not hold every other limited device in the home again.
    const state = createPlanEngineState();
    const target = { id: 'target_temperature', value: 21, unit: '°C' };
    const { executor, deviceManager } = buildExecutor(state, [{
      id: 'dev-1', name: 'Heater', canSetControl: true, available: true,
      binaryCapabilityId: 'onoff', binaryControl: { on: true }, targets: [target],
    }]);
    const shed = buildTargetPlan(21, 15);
    shed.devices = [pd({
      id: 'dev-1', name: 'Heater', controllable: true, available: true, deviceType: 'temperature',
      currentTarget: 21, plannedTarget: 15, currentTemperature: 20, currentState: 'on',
      plannedState: 'shed', shedAction: 'set_temperature', shedTemperature: 15, reason: CAPACITY_REASON,
    })];
    const contests = getTestControlContests(state);
    const actuation = getTestExecutionState(state).actuation;

    await executor.applyPlanActions(buildExecutionPlan(shed));
    const limitedAtMs = actuation.lastDeviceShedMs['dev-1'];
    expect(limitedAtMs).toBe(Date.now());
    expect(state.restoreBackoff.lastInstabilityMs).toBe(limitedAtMs);

    for (let round = 0; round < 3; round += 1) {
      vi.advanceTimersByTime(5_000);
      target.value = 21;
      contests.controlReported({ deviceId: 'dev-1', setting: 'temperature', value: 21, reportedAtMs: Date.now() });
      vi.advanceTimersByTime(30 * 60_000);
      await executor.applyPlanActions(buildExecutionPlan(shed));
    }

    expect(deviceManager.setCapability.mock.calls.filter(([, , value]) => value === 15)).toHaveLength(4);
    expect(actuation.lastDeviceShedMs['dev-1']).toBe(limitedAtMs);
    expect(state.restoreBackoff.lastInstabilityMs).toBe(limitedAtMs);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'target_command_applied', deviceId: 'dev-1', reasonCode: 'shedding', reassertedLimit: true,
    }));
  });

  it('backs off a limit the thermostat takes and reverts within seconds, instead of re-sending it every rebuild', async () => {
    // The thermostat confirms each limit write, then returns to its own setpoint
    // seconds later. The unconfirmed-write ladder starts over on every
    // confirmation, so only the contest back-off keeps PELS from fighting it.
    const state = createPlanEngineState();
    const target = { id: 'target_temperature', value: 21, unit: '°C' };
    const { executor, deviceManager } = buildExecutor(state, [{
      id: 'dev-1', name: 'Heater', canSetControl: true, available: true,
      binaryCapabilityId: 'onoff', binaryControl: { on: true }, targets: [target],
    }]);
    const shed = buildTargetPlan(21, 15);
    shed.devices = [pd({
      id: 'dev-1', name: 'Heater', controllable: true, available: true, deviceType: 'temperature',
      currentTarget: 21, plannedTarget: 15, currentTemperature: 20, currentState: 'on',
      plannedState: 'shed', shedAction: 'set_temperature', shedTemperature: 15, reason: CAPACITY_REASON,
    })];
    // The thermostat takes each write at once, so PELS confirms it.
    deviceManager.setCapability.mockImplementation(async (_deviceId: string, capabilityId: string, value: unknown) => {
      if (capabilityId === 'target_temperature') target.value = value as number;
    });
    const contests = getTestControlContests(state);
    const limitWrites = () => deviceManager.setCapability.mock.calls.filter(([, , value]) => value === 15).length;
    let seenWrites = 0;

    // A rebuild every 30 s for half an hour.
    for (let tick = 0; tick < 60; tick += 1) {
      await executor.applyPlanActions(buildExecutionPlan(shed));
      if (limitWrites() > seenWrites) {
        seenWrites = limitWrites();
        vi.advanceTimersByTime(5_000);
        target.value = 21;
        contests.controlReported({ deviceId: 'dev-1', setting: 'temperature', value: 21, reportedAtMs: Date.now() });
        vi.advanceTimersByTime(25_000);
      } else {
        vi.advanceTimersByTime(30_000);
      }
    }

    // Sent at 0 s, then 30 s, 2, 5 and 15 minutes after each undo: five writes, not sixty.
    expect(limitWrites()).toBe(5);
  });

  it('lets a new comfort target through, then uses the existing backoff when it too is reverted', async () => {
    const state = createPlanEngineState();
    const target = { id: 'target_temperature', value: 18, unit: '°C' };
    const { executor, deviceManager } = buildExecutor(state, [{
      id: 'dev-1', name: 'Heater', canSetControl: true, available: true, targets: [target],
    }]);
    deviceManager.setCapability.mockImplementation(async (_deviceId: string, capabilityId: string, value: unknown) => {
      if (capabilityId === 'target_temperature') target.value = value as number;
    });
    const contests = getTestControlContests(state);
    const apply = async (desired: number) => {
      const plan = buildExecutionPlan(buildTargetPlan(target.value, desired));
      executor.retainContestedCommands(plan);
      await executor.applyPlanActions(plan);
    };
    const revert = () => {
      vi.advanceTimersByTime(1_000);
      target.value = 18;
      contests.controlReported({ deviceId: 'dev-1', setting: 'temperature', value: 18, reportedAtMs: Date.now() });
    };

    await apply(20);
    revert();
    vi.advanceTimersByTime(30_000);
    await apply(20);
    revert();
    await apply(21);
    revert();
    vi.advanceTimersByTime(30_000);
    await apply(21);
    expect(deviceManager.setCapability.mock.calls.map(([, , value]) => value)).toEqual([20, 20, 21]);

    vi.advanceTimersByTime(90_000);
    await apply(21);
    expect(deviceManager.setCapability.mock.calls.map(([, , value]) => value)).toEqual([20, 20, 21, 21]);
    expect(logCapture.findEvents('temperature_target_reasserted')).toMatchObject([
      { purpose: 'comfort', commanded: 20, observed: 18 },
      { purpose: 'comfort', commanded: 21, observed: 18 },
    ]);
  });

  it('backs off turning off a device that is switched back on within seconds', async () => {
    const state = createPlanEngineState();
    const binaryControl = { on: true };
    const { executor, deviceManager } = buildExecutor(state, [{
      id: 'dev-1', name: 'Heater', binaryCapabilityId: 'onoff', canSetControl: true, available: true, binaryControl,
    }]);
    deviceManager.setCapability.mockImplementation(async (_deviceId: string, capabilityId: string, value: unknown) => {
      if (capabilityId === 'onoff') binaryControl.on = value as boolean;
    });
    const plan = () => buildExecutionPlan({
      meta: buildPlanMeta({ totalKw: 6, softLimitKw: 5, headroomKw: -1 }),
      devices: [pd({
        currentDrawKw: 1, id: 'dev-1', name: 'Heater', binaryCapabilityId: 'onoff', binaryControl: { on: true },
        currentState: 'on' as const, plannedState: 'shed', controllable: true, shedAction: 'turn_off',
        plannedShedTargetKind: 'binary_off', reason: CAPACITY_REASON,
      })],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    });
    const contests = getTestControlContests(state);
    const offWrites = () => deviceManager.setCapability.mock.calls.filter(([, cap, value]) => (
      cap === 'onoff' && value === false
    )).length;
    let seenWrites = 0;

    for (let tick = 0; tick < 60; tick += 1) {
      await executor.applyPlanActions(plan());
      if (offWrites() > seenWrites) {
        seenWrites = offWrites();
        vi.advanceTimersByTime(5_000);
        binaryControl.on = true;
        contests.controlReported({ deviceId: 'dev-1', setting: 'on_off', value: true, reportedAtMs: Date.now() });
        vi.advanceTimersByTime(25_000);
      } else {
        vi.advanceTimersByTime(30_000);
      }
    }

    expect(offWrites()).toBe(5);
  });

  it('leaves the wait before turning a device on again to the planner', async () => {
    // A turn-on the device undoes waits on one back-off: the planner's failed-start
    // back-off (`binaryCommandReachability.ts`), which withholds the restore from
    // the plan. A plan that asks for the device on again is followed at once.
    const state = createPlanEngineState();
    const binaryControl = { on: false };
    const { executor, deviceManager } = buildExecutor(state, [{
      id: 'dev-1', name: 'Heater', binaryCapabilityId: 'onoff', canSetControl: true, available: true, binaryControl,
    }]);
    deviceManager.setCapability.mockImplementation(async (_deviceId: string, capabilityId: string, value: unknown) => {
      if (capabilityId === 'onoff') binaryControl.on = value as boolean;
    });
    const plan = () => buildExecutionPlan({
      meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4 }),
      devices: [pd({
        currentDrawKw: 0, id: 'dev-1', name: 'Heater', binaryCapabilityId: 'onoff', binaryControl: { on: false },
        currentState: 'off' as const, plannedState: 'keep', controllable: true, reason: KEEP_REASON,
      })],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    });
    const contests = getTestControlContests(state);
    const onWrites = () => deviceManager.setCapability.mock.calls.filter(([, cap, value]) => (
      cap === 'onoff' && value === true
    )).length;
    let seenWrites = 0;

    for (let tick = 0; tick < 10; tick += 1) {
      await executor.applyPlanActions(plan());
      if (onWrites() > seenWrites) {
        seenWrites = onWrites();
        vi.advanceTimersByTime(1_000);
        // The settle sweep, which this harness does not run, confirmed the start.
        delete state.pendingBinaryCommands['dev-1'];
        binaryControl.on = false;
        contests.controlReported({ deviceId: 'dev-1', setting: 'on_off', value: false, reportedAtMs: Date.now() });
      }
      vi.advanceTimersByTime(29_000);
    }

    expect(onWrites()).toBe(10);
    expect(logCapture.findEvents('contested_reassert_held')).toEqual([]);
  });

  it('does not resend the same target command until the retry deadline', async () => {
    const state = createPlanEngineState();
    const { executor, deviceManager, state: nextState } = buildExecutor(state, [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
      },
    ]);
    const plan = buildTargetPlan();

    await executor.applyPlanActions(buildExecutionPlan(plan));
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(deviceManager.setCapability).toHaveBeenCalledTimes(1);
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'target_temperature', 23);
    expect(nextState.pendingTargetCommands['dev-1']).toMatchObject({
      desired: 23,
      retryCount: 0,
    });
    vi.advanceTimersByTime(90_000 - 1);
    await executor.applyPlanActions(buildExecutionPlan(plan));
    expect(deviceManager.setCapability).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(deviceManager.setCapability).toHaveBeenCalledTimes(2);
    expect(nextState.pendingTargetCommands['dev-1']).toMatchObject({
      desired: 23,
      retryCount: 1,
    });
    expect(logCapture.events).toContainEqual(expect.objectContaining({ msg: 'Target mismatch still present for Heater; observed 18°C via unknown, retrying temperature to 23°C' }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'target_command_applied',
      deviceId: 'dev-1',
      target: 'temperature',
      targetValue: 23,
      previousValue: 18,
      attemptType: 'retry',
      reasonCode: 'retry_pending_confirmation',
      operatingMode: 'Home',
    }));
  });

  it('retries a setpoint on its ladder, and counts no contest without a report from the device', async () => {
    // A thermostat that never takes 23 °C reads 18 °C throughout. A round needs the
    // device to report another value after a send (`ControlContestRecord`); the
    // retries alone are none.
    const state = createPlanEngineState();
    const { executor, deviceManager } = buildExecutor(state, [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
      },
    ]);
    const plan = buildExecutionPlan(buildTargetPlan());
    const startMs = Date.now();
    while (Date.now() - startMs < 2 * 60 * 60_000) {
      await executor.applyPlanActions(plan);
      vi.advanceTimersByTime(60_000);
    }

    // 90 s, then 2, 5 and every 15 min.
    expect(deviceManager.setCapability.mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(getTestControlContests(state).contestedControl('dev-1', Date.now())).toBeUndefined();
    expect(logCapture.events.some((event) => event.event === 'device_control_contested')).toBe(false);
  });

  it('lets a contested command go once its device leaves the home\'s plan, and keeps another home\'s', () => {
    const state = createPlanEngineState();
    const { executor } = buildExecutor(state);
    const contests = getTestControlContests(state);
    // Three rounds each: this home's heater and a meter area's, whose commands
    // this home's plans never hold.
    const startMs = Date.now();
    const devices = [{ homeId: 'main', deviceId: 'dev-1' }, { homeId: 'area', deviceId: 'annex' }];
    const round = (atMs: number) => {
      for (const { homeId, deviceId } of devices) {
        contests.controlReported({ deviceId, setting: 'temperature', value: 22, reportedAtMs: atMs - 1 });
        contests.commandSent({ homeId, deviceId, deviceName: deviceId, setting: 'temperature', value: 5, atMs });
      }
    };
    for (let index = 0; index <= 3; index += 1) round(startMs + index * 600_000);

    // The owner stopped managing the heater: this home's next plan does not hold it.
    executor.retainContestedCommands(buildExecutionPlan({ ...buildTargetPlan(), devices: [] }));
    round(startMs + 4 * 600_000);

    expect(contests.contestedControl('dev-1', startMs + 4 * 600_000)).toBeUndefined();
    expect(contests.contestedControl('annex', startMs + 4 * 600_000)?.count).toBe(4);
  });

  it('backs off failed target writes and marks the device temporarily unavailable', async () => {
    const state = createPlanEngineState();
    const failure = new Error('Device offline');
    const { executor, deviceManager, state: nextState } = buildExecutor(state, [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
      },
    ]);
    deviceManager.setCapability.mockRejectedValue(failure);
    const plan = buildTargetPlan();

    await executor.applyPlanActions(buildExecutionPlan(plan));
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(deviceManager.setCapability).toHaveBeenCalledTimes(1);
    expect(nextState.pendingTargetCommands['dev-1']).toMatchObject({
      desired: 23,
      retryCount: 0,
      status: 'temporary_unavailable',
    });
    expect(logCapture.events).toContainEqual(expect.objectContaining({ msg: 'Failed to set temperature for Heater; treating device as temporarily unavailable for 30s before retry' }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({ msg: 'Failed to set temperature for Heater via DeviceTransport' }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({ msg: 'Capacity: skip temperature for Heater, device temporarily unavailable for 30s before retry (plan)' }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'target_command_failed',
      reasonCode: 'device_manager_write_failed',
      deviceId: 'dev-1',
      deviceName: 'Heater',
      target: 'temperature',
      desired: 23,
      skipContext: 'plan',
    }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'target_command_skipped',
      reasonCode: 'temporarily_unavailable',
      deviceId: 'dev-1',
      target: 'temperature',
      desired: 23,
      skipContext: 'plan',
    }));
  });

  it.each([
    {
      label: 'timeout',
      error: new HomeyRequestTimeoutError('PUT', '/target'),
      event: 'target_command_outcome_unknown',
      reasonCode: 'control_request_timed_out',
    },
    {
      label: 'HTTP rejection',
      error: new HomeyHttpStatusError(500, 'Rejected'),
      event: 'target_command_failed',
      reasonCode: 'control_request_rejected',
      statusCode: 500,
    },
  ])('distinguishes a target $label without changing retry suppression', async ({
    error, event, reasonCode, statusCode,
  }) => {
    const state = createPlanEngineState();
    const { executor, deviceManager, state: nextState } = buildExecutor(state, [{
      id: 'dev-1',
      name: 'Heater',
      expectedPowerKw: 1,
      binaryCapabilityId: 'onoff',
      canSetControl: true,
      available: true,
      binaryControl: { on: true },
      targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
    }]);
    let targetCommandId: unknown;
    deviceManager.setCapability.mockImplementation(async () => {
      targetCommandId = getCurrentContext().targetCommandId;
      throw error;
    });
    const plan = buildExecutionPlan(buildTargetPlan());

    await executor.applyPlanActions(plan);
    await executor.applyPlanActions(plan);

    expect(targetCommandId).toEqual(expect.any(String));
    expect(deviceManager.setCapability).toHaveBeenCalledTimes(1);
    expect(nextState.pendingTargetCommands['dev-1']).toMatchObject({ status: 'temporary_unavailable', retryCount: 0 });
    const outcome = logCapture.findEvent(event);
    expect(outcome).toMatchObject({ reasonCode, targetCommandId, desired: 23 });
    expect(outcome?.statusCode).toBe(statusCode);
    if (event === 'target_command_outcome_unknown') {
      expect(logCapture.findEvent('target_command_failed')).toBeUndefined();
    }
  });

  it('logs restore skips when the target snapshot is missing', async () => {
    const state = createPlanEngineState();
    state.actuation.lastDeviceShedMs['dev-1'] = Date.now() - 10_000;
    const { executor, deviceManager } = buildExecutor(state, []);

    await executor.applyPlanActions(buildExecutionPlan(buildPlan()));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'restore_command_skipped',
      reasonCode: 'missing_snapshot',
      deviceId: 'dev-1',
      deviceName: 'Heater',
      logContext: 'capacity',
    }));
  });

  it('issues the binary off the plan decided, not the configured shed temperature', async () => {
    // "Only PELS starts this device" sheds to OFF, never to the owner's
    // power-limiting floor, and the plan says so: `plannedShedTargetKind` is
    // `binary_off`. The apply path used to re-read `getShedBehavior` and hand the
    // device to the setpoint arm, which reported `handled` — so the binary write
    // never happened and a heat pump sat at its setback, still drawing, under a
    // switch promising PELS turns it off.
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        binaryControlObservation: onoffObservation(true),
        targets: [{ id: 'target_temperature', value: 22, unit: '°C' }],
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4 }),
      devices: [
        pd({
          currentDrawKw: 1,
          id: 'dev-1',
          name: 'Heater',
          deviceType: 'temperature',
          binaryCapabilityId: 'onoff',
          binaryControl: { on: true },
          currentState: 'on' as const,
          plannedState: 'shed',
          boostActive: false,
          currentTarget: 22,
          currentTemperature: 21,
          plannedTarget: 22,
          controllable: true,
          // What the start-policy hold materializes: the binary axis, not the floor.
          shedAction: 'turn_off',
          reason: { code: PLAN_REASON_CODES.awaitingPelsStart },
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'target_temperature', 16);
  });

  it('sheds a device the planner escalated to off seconds after its last shed write', async () => {
    // A stepped device stepped DOWN 2 s ago, which stamps the actuation-time shed
    // clock (`recordShedActuation`). The planner has since decided that rung is not
    // enough and wants the device off. Dropping that write because the clock is
    // young is the executor overriding a decision it was handed — and it does so at
    // the moment capacity pressure is highest.
    const state = createPlanEngineState();
    state.actuation.markShed('dev-1', Date.now() - 2000);
    const { executor, deviceManager } = buildExecutor(state, [
      {
        id: 'dev-1',
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ]);

    await expect(executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4 }),
      devices: [pd({
        currentDrawKw: 1,
        id: 'dev-1',
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        binaryControl: { on: true },
        currentState: 'on' as const,
        plannedState: 'shed',
        controllable: true,
        shedAction: 'turn_off',
        reason: CAPACITY_REASON,
      })],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }))).resolves.toEqual(expect.objectContaining({ deviceWriteCount: 1 }));
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
  });

  it('tags plan-driven target updates in the user-visible log', async () => {
    const state = createPlanEngineState();
    const { executor, deviceManager } = buildExecutor(state, [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
      },
    ]);

    await executor.applyPlanActions(buildExecutionPlan(buildTargetPlan()));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'target_temperature', 23);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'target_command_applied',
      deviceId: 'dev-1',
      target: 'temperature',
      targetValue: 23,
      previousValue: 18,
      attemptType: 'send',
      reasonCode: 'plan_update',
      operatingMode: 'Home',
    }));
  });

  it('normalizes target writes to the device target step before tracking pending retries', async () => {
    const state = createPlanEngineState();
    const { executor, deviceManager, state: nextState } = buildExecutor(state, [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Connected 300',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 40, unit: '°C', min: 35, max: 75, step: 5 }],
      },
    ]);

    await executor.applyPlanActions(buildExecutionPlan(buildTargetPlan(40, 46)));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'target_temperature', 45);
    expect(nextState.pendingTargetCommands['dev-1']).toMatchObject({
      desired: 45,
      retryCount: 0,
    });
    await executor.applyPlanActions(buildExecutionPlan(buildTargetPlan(40, 46)));
    expect(deviceManager.setCapability).toHaveBeenCalledTimes(1);
  });

  it('logs shed-temperature target updates as shedding work instead of overshoot', async () => {
    const state = createPlanEngineState();
    const emitDeviceLimitEvent = vi.fn();
    const { executor, deviceManager } = buildExecutor(state, [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 22, unit: '°C' }],
      },
    ], { emitDeviceLimitEvent });

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [
        pd({
          id: 'dev-1',
          name: 'Heater',
          deviceType: 'temperature',
          currentState: 'on' as const,
          plannedState: 'shed',
          boostActive: false,
          currentTarget: 22,
          currentTemperature: 22,
          plannedTarget: 15,
          controllable: true,
          shedAction: 'set_temperature',
          reason: { code: PLAN_REASON_CODES.dailyBudget },
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(emitDeviceLimitEvent).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'target_temperature', 15);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'target_command_applied',
      deviceId: 'dev-1',
      target: 'temperature',
      targetValue: 15,
      previousValue: 22,
      attemptType: 'send',
      reasonCode: 'shedding',
    }));
  });

  // Retry backoff is now respected unconditionally. `mode === 'reconcile'` used to
  // bypass it (a re-assert had no pending-command bookkeeping of its own), which is
  // half of how a re-assert could outrun the planner in inc_26449fb9. A pending
  // command still inside its backoff window must suppress the write.
  it('respects pending target retry backoff instead of writing again immediately', async () => {
    const state = createPlanEngineState();
    state.pendingTargetCommands['dev-1'] = {
      desired: 23,
      startedMs: Date.now() - 5_000,
      lastAttemptMs: Date.now() - 5_000,
      retryCount: 0,
      nextRetryAtMs: Date.now() + TARGET_COMMAND_RETRY_DELAYS_MS[0],
      status: 'waiting_confirmation',
      lastObservedValue: 18,
      lastObservedSource: 'rebuild',
      lastObservedAtMs: Date.now() - 5_000,
    };
    const { executor, deviceManager, state: nextState } = buildExecutor(state, [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 28, unit: '°C' }],
      },
    ]);

    await executor.applyPlanActions(buildExecutionPlan(buildTargetPlan(28, 23)));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    // The pending entry is left untouched — no attempt was made, so nothing to count.
    expect(nextState.pendingTargetCommands['dev-1']).toMatchObject({
      desired: 23,
      retryCount: 0,
    });
  });

  it('clears a pending target retry when the live snapshot is already confirmed after actuation', async () => {
    const state = createPlanEngineState();
    state.pendingTargetCommands['dev-1'] = {
      desired: 23,
      startedMs: Date.now() - 5_000,
      lastAttemptMs: Date.now() - 5_000,
      retryCount: 0,
      nextRetryAtMs: Date.now() + TARGET_COMMAND_RETRY_DELAYS_MS[0],
      status: 'waiting_confirmation',
      lastObservedValue: 25,
      lastObservedSource: 'realtime_capability',
      lastObservedAtMs: Date.now() - 5_000,
    };
    const snapshot = [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 25, unit: '°C' }],
      },
    ];
    const syncLivePlanStateAfterTargetActuation = vi.fn(() => {
      snapshot[0].targets[0].value = 23;
      return true;
    });
    const { executor, deviceManager, state: nextState } = buildExecutor(
      state,
      snapshot,
      { syncLivePlanStateAfterTargetActuation },
    );

    vi.advanceTimersByTime(TARGET_COMMAND_RETRY_DELAYS_MS[0] + 1);
    await executor.applyPlanActions(buildExecutionPlan(buildTargetPlan(25, 23)));

    expect(deviceManager.setCapability).toHaveBeenCalledTimes(1);
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'target_temperature', 23);
    expect(syncLivePlanStateAfterTargetActuation).toHaveBeenCalledWith('realtime_capability');
    expect(nextState.pendingTargetCommands['dev-1']).toBeUndefined();
    expect(logCapture.events.every((e) => typeof e.msg !== 'string' || !e.msg.includes('Target mismatch still present for Heater'))).toBe(true);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'target_command_applied',
      deviceId: 'dev-1',
      target: 'temperature',
      targetValue: 23,
      previousValue: 25,
      attemptType: 'retry',
      reasonCode: 'retry_pending_confirmation',
    }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({ msg: 'Capacity: confirmed temperature for Heater at 23°C immediately after actuation' }));
  });

  it('keeps retry observation metadata aligned with the live snapshot instead of a stale plan currentTarget', async () => {
    const state = createPlanEngineState();
    state.pendingTargetCommands['dev-1'] = {
      desired: 23,
      startedMs: Date.now() - 5_000,
      lastAttemptMs: Date.now() - 5_000,
      retryCount: 0,
      nextRetryAtMs: Date.now() + TARGET_COMMAND_RETRY_DELAYS_MS[0],
      status: 'waiting_confirmation',
      lastObservedValue: 27,
      lastObservedSource: 'realtime_capability',
      lastObservedAtMs: Date.now() - 5_000,
    };
    const { executor, state: nextState } = buildExecutor(state, [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 25, unit: '°C' }],
      },
    ]);

    vi.advanceTimersByTime(TARGET_COMMAND_RETRY_DELAYS_MS[0] + 1);
    await executor.applyPlanActions(buildExecutionPlan(buildTargetPlan(18, 23)));

    expect(nextState.pendingTargetCommands['dev-1']).toMatchObject({
      desired: 23,
      retryCount: 1,
      lastObservedValue: 25,
    });
  });
});

describe('PlanExecutor stepped loads', () => {
  it('queries live off state without touching command stores or issuing a write', () => {
    const device = steppedPlanDevice({ id: 'connected-300', currentState: 'on' as const, reportedStepId: 'low',
      selectedStepId: 'low', desiredStepId: 'low', plannedState: 'shed',
      plannedShedTargetKind: 'binary_off', shedAction: 'turn_off', reason: { code: 'deferred_objective_avoid' } });
    if (!isSteppedLoadDeviceFixture(device)) throw new Error('expected stepped fixture');
    const state = createPlanEngineState();
    const { executor, deviceManager } = buildExecutor(state, [{ id: device.id, name: device.name,
      available: true, binaryControl: { on: false }, binaryCapabilityId: 'onoff',
      steppedLoadProfile: device.steppedLoadProfile, reportedStepId: 'low', measuredPowerKw: 0 }]);
    const before = JSON.stringify(state);
    const plan: DevicePlan = { meta: buildPlanMeta({}), devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] };
    expect(executor.getDeviceExecutionStates(buildExecutionPlan(plan)).get(device.id)).toMatchObject({
      physicalState: 'off', observedStepId: 'low', desiredBinary: 'off', desiredStepId: null,
      binaryProgress: 'settled', stepProgress: 'undriven', currentDrawKw: 0 });
    expect(JSON.stringify(state)).toBe(before);
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(deviceManager.requestSteppedLoadStep).not.toHaveBeenCalled();
  });

  it('has no execution state for a device that left the managed set after the plan', () => {
    // Turning Managed by PELS off stops the observer reading the device, and the
    // next overview publication still carried it from the last plan: it read
    // unavailable, and its activity log ended on an `Unavailable` row.
    const device = steppedPlanDevice({ id: 'connected-300', currentState: 'on' as const, reportedStepId: 'low',
      selectedStepId: 'low', desiredStepId: 'low', plannedState: 'keep' });
    if (!isSteppedLoadDeviceFixture(device)) throw new Error('expected stepped fixture');
    // The runtime snapshot drops an unmanaged device, so it is no longer tracked.
    const { executor } = buildExecutor(createPlanEngineState(), []);
    const plan: DevicePlan = { meta: buildPlanMeta({}), devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] };
    expect(executor.getDeviceExecutionStates(buildExecutionPlan(plan)).has(device.id)).toBe(false);
  });

  it('leaves an expired pending binary command for the settle sweep when status is read', () => {
    // A settings-UI read asks what is in flight; expiring the command (and firing
    // its timeout lifecycle, which records a reachability failure) is the
    // sweep's decision.
    const device = steppedPlanDevice({ id: 'connected-300', currentState: 'off' as const, reportedStepId: 'low',
      selectedStepId: 'low', desiredStepId: 'low', plannedState: 'keep' });
    if (!isSteppedLoadDeviceFixture(device)) throw new Error('expected stepped fixture');
    const state = createPlanEngineState();
    const expired = { dispatchState: 'accepted' as const, desired: true, startedMs: Date.now() - 10 * 60 * 1000,
      confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS };
    state.pendingBinaryCommands[device.id] = expired;
    const { executor } = buildExecutor(state, [{ id: device.id, name: device.name,
      available: true, binaryControl: { on: false }, binaryCapabilityId: 'onoff',
      steppedLoadProfile: device.steppedLoadProfile, reportedStepId: 'low', measuredPowerKw: 0 }]);
    const plan: DevicePlan = { meta: buildPlanMeta({}), devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] };

    expect(executor.getDeviceExecutionStates(buildExecutionPlan(plan)).get(device.id)?.binaryProgress).not.toBe('pending');
    expect(state.pendingBinaryCommands[device.id]).toBe(expired);
  });

  const steppedProfile = {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'low', planningPowerW: 1250 },
      { id: 'max', planningPowerW: 3000 },
    ],
  };

  const steppedSnapshot = (
    overrides: Partial<
      TransportDeviceSnapshot & EvObservedProbe & SteppedLoadDecoration
      & SteppedLoadDescriptorProbe & ReportedStepObservedProbe
    > = {},
  ): (TransportDeviceSnapshot & EvObservedProbe)[] => [{
    id: 'dev-1',
    expectedPowerKw: 1,
    name: 'Tank',
    binaryCapabilityId: 'onoff',
    canSetControl: true,
    available: true,
    binaryControl: { on: true },
    targets: [],
    controlModel: 'stepped_load',
    steppedLoadProfile: steppedProfile,
    reportedStepId: 'low',
    ...overrides,
  } as TransportDeviceSnapshot & EvObservedProbe];

  const steppedPlan = (overrides: Record<string, unknown> = {}): DevicePlan => {
    const merged = {
      id: 'dev-1',
      name: 'Tank',
      deviceType: 'temperature' as const,
      isEvCharger: false,
      isBatteryOrSolar: false,
      storageHold: { kind: 'none' as const },
      plannedState: 'keep' as const,
      boostActive: false,
      currentTarget: 68,
      currentTemperature: 68,
      plannedTarget: 68,
      controllable: true,
      available: true,
      binaryCapabilityId: 'onoff' as const,
      reason: KEEP_REASON,
      commandableNow: true,
      boostSupported: false,
      boostRequested: false,
      hasStandingDemand: true,
      surplusTracking: false,
      confirmedNotDrawing: false,
      steppedLoadProfile: steppedProfile,
      reportedStepId: 'low',
      selectedStepId: 'low',
      desiredStepId: 'max',
      ...overrides,
    };
    return {
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [
        withFixtureTargetCommand(withTemperatureDiscriminant(withSteppedDiscriminant(withFixtureResidualKw({ expectedPowerKw: 1, expectedPowerSource: 'default' as const, currentDrawKw: 0,
          priceTargetShift: { kind: 'none' as const },
          binaryCommandPending: false,
          ...merged,
          control: fixtureControlPosture(merged),
          currentState: (merged as { currentState?: string }).currentState ?? 'on',
          currentOn: resolveFixtureCurrentOn(merged),
          // Mirrors production's ONE stamp site (`finalizePlanDevices`): the
          // plan's shed END STATE, which the executor projection reads instead
          // of the shed policy. This builder does not go through `pd()`.
          // `merged` spreads a `Record<string, unknown>` override bag, so its
          // declared property types are already widened — the double cast is the
          // same fixture-boundary move the other builders in this file make.
          plannedShedTargetKind: resolvePlannedShedTargetKind(
            merged as unknown as {
              plannedState: 'shed' | 'keep' | 'inactive';
              shedAction?: ShedAction;
              steppedLoadProfile?: SteppedLoadProfile;
              plannedShedStepId?: string;
            },
          ),
        }))) as DevicePlanDevice),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    };
  };

  it.each([false, true])('requires a reported step and suppresses Simulation events (%s)', async (simulation) => {
    const state = createPlanEngineState();
    const { store } = steppedStoresForTest();
    const emitDeviceLimitEvent = vi.fn();
    let dryRun = false;
    const { executor, desiredSteppedTrigger } = buildExecutor(state, steppedSnapshot({
      reportedStepId: 'max', binaryControlObservation: onoffObservation(true),
    }), {
      emitDeviceLimitEvent, getCapacityDryRun: () => dryRun,
      markSteppedLoadDesiredStepIssued: (command) => store.markDesiredStepIssued(command),
    });
    const plan = steppedPlan({
      currentState: 'on', plannedState: 'shed', selectedStepId: 'max', reportedStepId: 'max',
      desiredStepId: 'low', plannedShedStepId: 'low', shedAction: 'turn_off', reason: CAPACITY_REASON,
    });
    await executor.applyPlanActions(buildExecutionPlan(plan));
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledTimes(1);
    const issuedAtMs = store.getDesired('dev-1')?.lastIssuedAtMs;
    if (issuedAtMs === undefined) throw new Error('Expected a pending step command');
    const observe = (stepId: string, observedAtMs: number) => syncSteppedCommands({
      store, nowMs: issuedAtMs + 1,
      devices: [{
        id: 'dev-1', observedOn: true, lowestActiveStepId: 'low',
        steppedCommandAcknowledgement: { state: 'observed', acknowledgedStepId: 'low', observedAtMs },
        steppedCommandConfirmation: { state: 'observed', observedStepId: stepId, observedAtMs },
      }],
      onReportedStep: (deviceId, report) => executor.recordReportedStepLimit(store, deviceId, report),
    });

    observe('max', issuedAtMs + 1);
    observe('low', issuedAtMs - 1);
    expect(emitDeviceLimitEvent).not.toHaveBeenCalled();

    dryRun = simulation;
    observe('low', issuedAtMs + 1);
    observe('low', issuedAtMs + 1);
    if (simulation) {
      expect(emitDeviceLimitEvent).not.toHaveBeenCalled();
      return;
    }
    expect(emitDeviceLimitEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: 'dev-1', kind: 'limited', reason: 'capacity', action: 'lower_step',
    }));
  });

  it('reports a second confirmed step limit after an external return to the planned level', async () => {
    const { store } = steppedStoresForTest();
    const emitDeviceLimitEvent = vi.fn();
    const snapshotAtMax = steppedSnapshot({
      reportedStepId: 'max', binaryControlObservation: onoffObservation(true),
    });
    const { executor, deviceManager } = buildExecutor(createPlanEngineState(), snapshotAtMax, {
      emitDeviceLimitEvent,
      markSteppedLoadDesiredStepIssued: (command) => store.markDesiredStepIssued(command),
    });
    const shed = buildExecutionPlan(steppedPlan({
      currentState: 'on', plannedState: 'shed', selectedStepId: 'max', reportedStepId: 'max',
      desiredStepId: 'low', plannedShedStepId: 'low', shedAction: 'turn_off', reason: CAPACITY_REASON,
    }));
    const confirmLimit = async () => {
      await executor.applyPlanActions(shed);
      const issuedAtMs = store.getDesired('dev-1')?.lastIssuedAtMs;
      if (issuedAtMs === undefined) throw new Error('Expected a pending step command');
      deviceManager.getSnapshot.mockReturnValue(steppedSnapshot({
        reportedStepId: 'low', binaryControlObservation: onoffObservation(true),
      }));
      syncSteppedCommands({
        store, nowMs: issuedAtMs + 1,
        devices: [{
          id: 'dev-1', observedOn: true, lowestActiveStepId: 'low',
          steppedCommandAcknowledgement: { state: 'unavailable' },
          steppedCommandConfirmation: { state: 'observed', observedStepId: 'low', observedAtMs: issuedAtMs + 1 },
        }],
        onReportedStep: (deviceId, report) => executor.recordReportedStepLimit(store, deviceId, report),
      });
    };

    await confirmLimit();
    expect(emitDeviceLimitEvent).toHaveBeenCalledTimes(1);

    deviceManager.getSnapshot.mockReturnValue(snapshotAtMax);
    const keep = buildExecutionPlan(steppedPlan({
      currentState: 'on', selectedStepId: 'max', reportedStepId: 'max', desiredStepId: 'max',
    }));
    executor.retainContestedCommands(keep, 0);
    expect(emitDeviceLimitEvent).toHaveBeenCalledTimes(1);
    await confirmLimit();
    expect(emitDeviceLimitEvent.mock.calls.map(([event]) => event.kind)).toEqual(['limited', 'limited']);
  });

  it('issues independent sheds while another device write waits, isolates failures, and awaits every device', async () => {
    const binaryShed = (id: string) => pd({
      currentDrawKw: 1,
      id, name: id, controllable: true, available: true,
      binaryCapabilityId: 'onoff', binaryControl: { on: true },
      currentState: 'on', plannedState: 'shed', shedAction: 'turn_off', reason: CAPACITY_REASON,
    });
    const step = steppedPlan({
      id: 'step', currentState: 'on', plannedState: 'shed',
      selectedStepId: 'max', reportedStepId: 'max', desiredStepId: 'low',
      plannedShedStepId: 'low', shedAction: 'turn_off', reason: CAPACITY_REASON,
    }).devices[0]!;
    const temperature = pd({
      id: 'temperature', name: 'Temperature heater', controllable: true, available: true,
      deviceType: 'temperature', currentTarget: 21, plannedTarget: 5, currentTemperature: 20,
      currentState: 'on', plannedState: 'shed', shedAction: 'set_temperature', shedTemperature: 5,
      reason: CAPACITY_REASON,
    });
    const inverterApply = vi.fn(NO_INVERTER_EXECUTION.apply);
    const releaseBattery = vi.fn(async () => 'released' as const);
    const persistLastControlledMs = vi.fn();
    const { executor, deviceManager } = buildExecutor(undefined, [
      ...['slow', 'binary'].map((id) => ({
        id, name: id, binaryCapabilityId: 'onoff', binaryControl: { on: true },
        available: true, canSetControl: true,
      })),
      { id: 'temperature', name: 'Temperature heater', available: true,
        targets: [{ id: 'target_temperature', value: 21, unit: '°C' }] },
      ...steppedSnapshot({ id: 'step', reportedStepId: 'max' }),
    ], {
      inverterLane: { ...NO_INVERTER_EXECUTION, apply: inverterApply },
      storageLane: { kind: 'battery_control', owner: partialDouble<BatteryControlOwner>({ releaseClaim: releaseBattery }) },
      persistLastControlledMs,
    });
    let releaseSlowWrite!: () => void;
    const slowWrite = new Promise<void>((resolve) => { releaseSlowWrite = resolve; });
    deviceManager.setCapability.mockImplementation(async (deviceId: string) => {
      if (deviceId === 'slow') await slowWrite;
    });
    const plan = buildExecutionPlan({ ...steppedPlan(),
      devices: [binaryShed('slow'), binaryShed('binary'), temperature, step] });
    plan.storageReleases.push({ deviceId: 'battery', reason: 'limit_off' });
    plan.devices.splice(1, 0, {
      commands: { id: 'bad', name: 'Bad projection', commandAuthority: true,
        projection: 'failed', error: new Error('Projection failed') },
      stableOperations: [], nonCapacityHoldShed: false,
    });
    const applying = executor.applyPlanActions(plan);
    try {
      await vi.waitFor(() => {
        expect(deviceManager.setCapability).toHaveBeenCalledWith('binary', 'onoff', false);
        expect(deviceManager.setCapability).toHaveBeenCalledWith('temperature', 'target_temperature', 5);
        expect(deviceManager.requestSteppedLoadStep).toHaveBeenCalledWith(expect.objectContaining({
          deviceId: 'step', desiredStepId: 'low',
        }));
      });
      expect(logCapture.findEvent('executor_plan_error')).toMatchObject({
        msg: 'Failed to apply action for Bad projection; continuing with remaining devices',
      });
      expect(inverterApply).not.toHaveBeenCalled();
      expect(releaseBattery).not.toHaveBeenCalled();
      expect(persistLastControlledMs).not.toHaveBeenCalled();
    } finally {
      releaseSlowWrite();
      await applying;
    }
    await expect(applying).resolves.toEqual({
      deviceWriteCount: 3, commandRequestCount: 2, deviceApplyFailureCount: 1, pendingInverterReleaseCount: 0,
    });
    expect(releaseBattery).toHaveBeenCalledExactlyOnceWith('battery', 'limit_off');
    expect(inverterApply).toHaveBeenCalledOnce();
    expect(persistLastControlledMs).toHaveBeenCalledOnce();
  });

  it('initializes an unknown running stepped load at its lowest step before ramping higher', async () => {
    const { executor, deviceManager, desiredSteppedTrigger, state, deps } = buildExecutor(
      undefined,
      steppedSnapshot({
        reportedStepId: undefined,
        binaryControlObservation: onoffObservation(true),
      }),
    );

    await expect(executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      reportedStepId: undefined,
    })))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 1,
    }));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith({
      step_id: 'low',
      planning_power_w: 1250,
      planning_current_a: 0,
      previous_step_id: '',
    }, {
      deviceId: 'dev-1',
    });
    expect(deps.markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith({
      deviceId: 'dev-1',
      desiredStepId: 'low',
      confirmationPolicy: 'assume_applied',
      issuedAtMs: expect.any(Number),
    });
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      targetCapabilityId: PELS_TARGET_STEP_CAPABILITY_ID,
      desiredStepId: 'low',
      commandPurpose: 'step_initialization',
      plannedDesiredStepId: 'max',
    }));
    expect(state.actuation.lastRestoreMs).toBeNull();
  });

  it('does not initialize when a real level report arrives after planning', async () => {
    const { executor, desiredSteppedTrigger, deps } = buildExecutor(
      undefined,
      steppedSnapshot({
        reportedStepId: 'max',
        selectedStepId: 'max',
        binaryControlObservation: onoffObservation(true),
      }),
      {
        getSteppedLoadCommandSession: () => ({
          hasPriorStepCommand: false,
          reportedStepId: 'low',
          unansweredStepCommands: { kind: 'none' as const },
        }),
      },
    );

    await expect(executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      reportedStepId: undefined,
      selectedStepId: 'low',
      desiredStepId: 'max',
    })))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 0,
    }));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deps.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
  });

  it('uses an admitted flow level report that is not present in the raw transport snapshot', async () => {
    const { executor, desiredSteppedTrigger, deps } = buildExecutor(
      undefined,
      steppedSnapshot({
        reportedStepId: undefined,
        binaryControlObservation: onoffObservation(true),
      }),
      {
        getSteppedLoadCommandSession: () => ({
          hasPriorStepCommand: false,
          reportedStepId: 'max',
          unansweredStepCommands: { kind: 'none' as const },
        }),
      },
    );

    await expect(executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      reportedStepId: undefined,
      selectedStepId: 'low',
      desiredStepId: 'max',
    })))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 0,
    }));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deps.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
  });

  it('keeps initialization eligible when the transport rejects the low-step request', async () => {
    const { executor, deviceManager, deps } = buildExecutor(
      undefined,
      steppedSnapshot({
        reportedStepId: undefined,
        binaryControlObservation: onoffObservation(true),
      }),
    );
    deviceManager.requestSteppedLoadStep.mockResolvedValue({ requested: false, reason: 'command_unavailable' });

    const plan = steppedPlan({ reportedStepId: undefined });
    await expect(executor.applyPlanActions(buildExecutionPlan(plan))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 0,
    }));
    await expect(executor.applyPlanActions(buildExecutionPlan(plan))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 0,
    }));

    expect(deviceManager.requestSteppedLoadStep).toHaveBeenCalledTimes(2);
    expect(deviceManager.requestSteppedLoadStep).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ desiredStepId: 'low', previousStepId: undefined }),
    );
    expect(deviceManager.requestSteppedLoadStep).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ desiredStepId: 'low', previousStepId: undefined }),
    );
    expect(deps.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
  });

  it('ramps to the planned higher step after initialization without waiting for level feedback', async () => {
    const { executor, desiredSteppedTrigger, deps } = buildExecutor(
      undefined,
      steppedSnapshot({
        reportedStepId: undefined,
        binaryControlObservation: onoffObservation(true),
      }),
      {
        getSteppedLoadCommandSession: () => ({
          initializationAssumedStepId: 'low',
          hasPriorStepCommand: false,
          unansweredStepCommands: { kind: 'none' as const },
        }),
      },
    );

    await expect(executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      reportedStepId: undefined,
    })))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 1,
    }));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith({
      step_id: 'max',
      planning_power_w: 3000,
      planning_current_a: 0,
      previous_step_id: 'low',
    }, {
      deviceId: 'dev-1',
    });
    expect(deps.markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith({
      deviceId: 'dev-1',
      desiredStepId: 'max',
      previousStepId: 'low',
      issuedAtMs: expect.any(Number),
    });
  });

  it('does not repeat initialization when the assumed lowest step remains the planned target', async () => {
    const { executor, desiredSteppedTrigger, deps } = buildExecutor(
      undefined,
      steppedSnapshot({
        reportedStepId: undefined,
        binaryControlObservation: onoffObservation(true),
      }),
      {
        getSteppedLoadCommandSession: () => ({
          initializationAssumedStepId: 'low',
          hasPriorStepCommand: false,
          unansweredStepCommands: { kind: 'none' as const },
        }),
      },
    );

    const plan = steppedPlan({
      reportedStepId: undefined,
      selectedStepId: 'low',
      desiredStepId: 'low',
    });
    expect(executor.hasStablePlanActuation(buildExecutionPlan(plan))).toBe(false);
    await expect(executor.applyPlanActions(buildExecutionPlan(plan))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 0,
    }));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deps.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
  });

  // Regression: prod 2026-06-03 — a Høiax water heater (binaryCapabilityId 'onoff')
  // deferred to its cheap window, the step was written, but the onoff read came back
  // non-boolean so `binaryControlObservation` was absent and `currentOn` defaulted to
  // the optimistic `true`. The plan kept the device (assumed on) while the executor
  // never issued the binary-on, leaving it at 0 kW with status on_track.
  it('does not re-issue a binary-on for a kept stepped load already observed on', async () => {
    const { executor, deviceManager } = buildExecutor(
      undefined,
      steppedSnapshot({
        binaryControl: { on: true },
        selectedStepId: 'max',
        reportedStepId: 'max',
        binaryControlObservation: onoffObservation(true),
      }),
    );

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({ selectedStepId: 'max', desiredStepId: 'max' })));

    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('still restores a kept stepped load observed off (trusted off evidence)', async () => {
    const { executor, deviceManager } = buildExecutor(
      undefined,
      steppedSnapshot({
        binaryControl: { on: false },
        selectedStepId: 'max',
        reportedStepId: 'max',
        binaryControlObservation: onoffObservation(false),
      }),
    );

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({ selectedStepId: 'max', desiredStepId: 'max' })));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('passes the producer-resolved per-step installation current for stepped-load flow commands', async () => {
    const { executor, desiredSteppedTrigger } = buildExecutor();

    // The producer (EV target-power profile builder) stamps `planningCurrentA`
    // onto each step; the executor reads it off the desired step instead of
    // re-deriving it from the target-power preset config.
    await expect(executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      steppedLoadProfile: {
        steps: [
          { id: 'off', planningPowerW: 0, planningCurrentA: 0 },
          { id: 'low', planningPowerW: 1250, planningCurrentA: 1250 / 230 },
          { id: 'max', planningPowerW: 3000, planningCurrentA: 3000 / 230 },
        ],
      },
    })))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 1,
      commandRequestCount: 1,
    }));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith({
      step_id: 'max',
      planning_power_w: 3000,
      planning_current_a: 3000 / 230,
      previous_step_id: 'low',
    }, {
      deviceId: 'dev-1',
    });
  });

  it('emits zero installation current when the step carries no planningCurrentA', async () => {
    const { executor, desiredSteppedTrigger } = buildExecutor();

    // Capability-built / non-preset profiles carry no per-step current, which is
    // the same zero the old watts-per-amp path produced for a missing preset.
    await expect(executor.applyPlanActions(buildExecutionPlan(steppedPlan()))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 1,
      commandRequestCount: 1,
    }));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith({
      step_id: 'max',
      planning_power_w: 3000,
      planning_current_a: 0,
      previous_step_id: 'low',
    }, {
      deviceId: 'dev-1',
    });
  });

  it('projects target updates after awaited stepped-load work in the same cycle', async () => {
    const snapshot = [{
      id: 'dev-1',
      expectedPowerKw: 1,
      name: 'Tank',
      binaryCapabilityId: 'onoff' as const,
      canSetControl: true,
      available: true,
      binaryControl: { on: true },
      binaryControlObservation: onoffObservation(true),
    }];
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(
      undefined,
      snapshot,
      { getSteppedLoadCommandSession: () => ({
        hasPriorStepCommand: true,
        unansweredStepCommands: { kind: 'none' as const },
      }) },
    );
    desiredSteppedTrigger.trigger.mockImplementation(async () => {
      Object.assign(snapshot[0], {
        targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
      });
      return true;
    });

    await expect(executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentTarget: 18,
      currentTemperature: 18,
      plannedTarget: 23,
    })))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 1,
      commandRequestCount: 1,
    }));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalled();
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'target_temperature', 23);
  });

  it('counts native stepped-load commands as command requests without concrete device writes', async () => {
    const {
      executor, deviceManager, desiredSteppedTrigger, nativeSteppedAdapters,
    } = buildExecutor(undefined, [{
      id: 'dev-1',
      name: 'Tank',
      binaryCapabilityId: 'onoff',
      canSetControl: true,
      available: true,
      binaryControl: { on: true },
      binaryControlObservation: onoffObservation(true),
    }], {
      getSteppedLoadCommandSession: () => ({
        hasPriorStepCommand: true,
        unansweredStepCommands: { kind: 'none' as const },
      }),
    });
    nativeSteppedAdapters.observe('dev-1', { ...HOMEY_DEVICE_FIELDS,
      id: 'dev-1',
      name: 'Tank',
      ownerUri: 'homey:app:no.hoiax',
      binaryCapabilityId: 'onoff',
      capabilities: ['onoff', 'max_power_3000'],
      capabilitiesObj: {
        onoff: { value: true },
        max_power_3000: { value: '1' },
      },
    } as HomeyDeviceLike);

    await expect(executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      controlAdapter: {
        activationAvailable: true,
        activationEnabled: true,
      },
    })))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 1,
    }));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'max_power_3000', '3');
    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      commandTransport: 'native_capability',
      desiredStepId: 'max',
    }));
  });

  it('marks stable keep step-up intent as actuatable while the selected step remains lower', () => {
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(steppedPlan()))).toBe(true);
  });

  it('marks stable keep step-down intent as actuatable while the selected step remains higher', () => {
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(steppedPlan({
      selectedStepId: 'max',
      desiredStepId: 'low',
    })))).toBe(true);
  });

  it('does not send a stale lower step through a Flow after command authority is removed', async () => {
    const plan = steppedPlan({
      controllable: false,
      selectedStepId: 'max',
      reportedStepId: 'max',
      desiredStepId: 'low',
      lastDesiredStepId: 'low',
      reason: { code: PLAN_REASON_CODES.capacityControlOff },
    });
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(
      undefined,
      steppedSnapshot({ reportedStepId: 'max' }),
    );

    expect(executor.hasStablePlanActuation(buildExecutionPlan(plan))).toBe(false);
    await expect(executor.applyPlanActions(buildExecutionPlan(plan))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 0,
    }));
    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it('retains an explicit step-only lifecycle release after ordinary authority ends', async () => {
    const plan = steppedPlan({
      controllable: false,
      binaryCapabilityId: undefined,
      selectedStepId: 'max',
      reportedStepId: 'max',
      desiredStepId: 'max',
      releaseShedStepId: 'low',
      deferredReleaseIntent: { kind: 'shed_release', posture: { kind: 'step', stepId: 'low' } },
      reason: { code: PLAN_REASON_CODES.capacityControlOff },
    });
    const { executor, desiredSteppedTrigger } = buildExecutor(
      undefined,
      steppedSnapshot({
        binaryCapabilityId: undefined,
        binaryControl: undefined,
        reportedStepId: 'max',
      }),
      {},
    );

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      { deviceId: 'dev-1' },
    );
  });

  it('does not re-send a stepped release while its own step command awaits confirmation', async () => {
    // The release drives the device to its release rung (`low`) while the plan's
    // own step decision stays at `max`. Once the release command is issued and
    // awaiting confirmation, a rebuild before the device reports back must not
    // send it again: the in-flight command is judged against the step the
    // release sends.
    const plan = steppedPlan({
      controllable: false,
      binaryCapabilityId: undefined,
      selectedStepId: 'max',
      reportedStepId: 'max',
      desiredStepId: 'max',
      releaseShedStepId: 'low',
      deferredReleaseIntent: { kind: 'shed_release', posture: { kind: 'step', stepId: 'low' } },
      reason: { code: PLAN_REASON_CODES.capacityControlOff },
    });
    // The executor's command session, written as the store records an issued command.
    let command: NonNullable<ExecutableSteppedLoadCommandSession['command']> | undefined;
    const { executor, desiredSteppedTrigger } = buildExecutor(
      undefined,
      steppedSnapshot({
        binaryCapabilityId: undefined,
        binaryControl: undefined,
        reportedStepId: 'max',
      }),
      {
        markSteppedLoadDesiredStepIssued: vi.fn((issued: { desiredStepId: string }) => {
          command = { stepId: issued.desiredStepId, status: 'pending', retryCount: 0 };
        }),
        getSteppedLoadCommandSession: () => (command ? issuedStepSession(command) : {
          hasPriorStepCommand: false,
          unansweredStepCommands: { kind: 'none' as const },
        }),
      },
    );

    await executor.applyPlanActions(buildExecutionPlan(plan));
    expect(command).toEqual(expect.objectContaining({ stepId: 'low', status: 'pending' }));
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledTimes(1);
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      { deviceId: 'dev-1' },
    );
  });

  // A kept device's plan reason other than keep / restore need: a restore held
  // on headroom (not a restore-admission hold), and a restore-admission hold.
  const keptDeviceHoldReasons = [
    {
      code: PLAN_REASON_CODES.insufficientHeadroom,
      needKw: 1.75,
      availableKw: 0.5,
      admissionMarginKw: 0.25,
      penaltyExtraKw: null,
      swapReserveKw: null,
      effectiveAvailableKw: null,
    },
    { code: PLAN_REASON_CODES.meterSettling, remainingSec: 30 },
  ] as const;

  it.each(keptDeviceHoldReasons)('steps a kept, running device down under plan reason $code', async (reason) => {
    // A hold blocks raising a device, never lowering it: the step-down is
    // written, and the binary axis is left alone.
    const plan = steppedPlan({
      selectedStepId: 'max',
      reportedStepId: 'max',
      desiredStepId: 'low',
      reason,
    });
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(
      undefined,
      steppedSnapshot({ reportedStepId: 'max' }),
    );

    expect(executor.hasStablePlanActuation(buildExecutionPlan(plan))).toBe(true);
    await expect(executor.applyPlanActions(buildExecutionPlan(plan))).resolves.toEqual(expect.objectContaining({
      commandRequestCount: 1,
    }));
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      { deviceId: 'dev-1' },
    );
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      effectiveTransition: 'step_down_while_on',
      desiredStepId: 'low',
      binaryTarget: null,
    }));
  });

  it.each(keptDeviceHoldReasons)('does not step a kept, running device up under plan reason $code', async (reason) => {
    const plan = steppedPlan({ reason });
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(undefined, steppedSnapshot());

    expect(executor.hasStablePlanActuation(buildExecutionPlan(plan))).toBe(false);
    await executor.applyPlanActions(buildExecutionPlan(plan));
    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it.each(keptDeviceHoldReasons)('does not step a kept device observed off under plan reason $code', async (reason) => {
    const plan = steppedPlan({
      currentState: 'off' as const,
      selectedStepId: 'max',
      reportedStepId: 'max',
      desiredStepId: 'low',
      reason,
    });
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(
      undefined,
      steppedSnapshot({ binaryControl: { on: false }, reportedStepId: 'max' }),
    );

    expect(executor.hasStablePlanActuation(buildExecutionPlan(plan))).toBe(false);
    await executor.applyPlanActions(buildExecutionPlan(plan));
    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  // The plan judges a held step-down against its own view of the device; the
  // write is checked against the device's latest report, which can land while
  // the plan is being built.
  const fourStepProfile = {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'low', planningPowerW: 1250 },
      { id: 'medium', planningPowerW: 2000 },
      { id: 'max', planningPowerW: 3000 },
    ],
  };

  it.each(keptDeviceHoldReasons)('does not raise a held device whose report dropped below the planned step under $code', async (reason) => {
    const plan = steppedPlan({
      steppedLoadProfile: fourStepProfile,
      selectedStepId: 'max',
      reportedStepId: 'max',
      desiredStepId: 'medium',
      reason,
    });
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(
      undefined,
      steppedSnapshot({ steppedLoadProfile: fourStepProfile, reportedStepId: 'low' }),
    );

    expect(executor.hasStablePlanActuation(buildExecutionPlan(plan))).toBe(true);
    await expect(executor.applyPlanActions(buildExecutionPlan(plan))).resolves.toEqual(expect.objectContaining({
      commandRequestCount: 0,
    }));
    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_skipped',
      reasonCode: 'not_below_reported_step',
      desiredStepId: 'medium',
      reportedStepId: 'low',
    }));
  });

  it('does not resume a held step-only device reported at its off step', async () => {
    // No on/off handle: the step axis alone says the device is off, and a
    // positive step written to it would start it under the hold.
    const plan = steppedPlan({
      selectedStepId: 'max',
      reportedStepId: 'max',
      desiredStepId: 'low',
      reason: { code: PLAN_REASON_CODES.meterSettling, remainingSec: 30 },
    });
    const stepOnlyPlan: DevicePlan = {
      ...plan,
      devices: plan.devices.map((device) => withBinaryDiscriminant({
        ...device, currentOn: undefined,
      }) as DevicePlanDevice),
    };
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(
      undefined,
      steppedSnapshot({ binaryCapabilityId: undefined, binaryControl: undefined, reportedStepId: 'off' }),
    );

    expect(executor.hasStablePlanActuation(buildExecutionPlan(stepOnlyPlan))).toBe(true);
    await expect(executor.applyPlanActions(buildExecutionPlan(stepOnlyPlan))).resolves.toEqual(expect.objectContaining({
      commandRequestCount: 0,
    }));
    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_skipped',
      reasonCode: 'not_below_reported_step',
      desiredStepId: 'low',
      reportedStepId: 'off',
    }));
  });

  it.each(['low', 'off'])('reads a newer report without waiting for another device write (report %s)', async (
    laterReport,
  ) => {
    // Two held devices, each planned max -> medium. As the first write starts,
    // the second device reports a lower step. Its `medium` would now raise it
    // under the hold, so dispatch must use that report before issuing its write.
    const heldDevice = (id: string) => steppedPlan({
      id,
      steppedLoadProfile: fourStepProfile,
      selectedStepId: 'max',
      reportedStepId: 'max',
      desiredStepId: 'medium',
      reason: { code: PLAN_REASON_CODES.meterSettling, remainingSec: 30 },
    }).devices[0]!;
    const plan: DevicePlan = { ...steppedPlan(), devices: [heldDevice('dev-1'), heldDevice('dev-2')] };
    const snapshot = [
      ...steppedSnapshot({ steppedLoadProfile: fourStepProfile, reportedStepId: 'max' }),
      ...steppedSnapshot({ id: 'dev-2', steppedLoadProfile: fourStepProfile, reportedStepId: 'max' }),
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);
    const writes: string[] = [];
    let markFirstWriteStarted!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => { markFirstWriteStarted = resolve; });
    let releaseFirstWrite!: () => void;
    const firstWriteReleased = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    deviceManager.requestSteppedLoadStep.mockImplementation(async ({ deviceId, desiredStepId }) => {
      writes.push(`${deviceId}:${desiredStepId}`);
      if (deviceId === 'dev-1') {
        Object.assign(snapshot[1]!, { reportedStepId: laterReport });
        markFirstWriteStarted();
        await firstWriteReleased;
      }
      return { requested: true, acknowledged: true as const, transport: 'flow' as const };
    });

    const applying = executor.applyPlanActions(buildExecutionPlan(plan));
    await firstWriteStarted;
    try {
      await vi.waitFor(() => {
        expect(logCapture.events).toContainEqual(expect.objectContaining({
          event: 'stepped_load_command_skipped',
          reasonCode: 'not_below_reported_step',
          deviceId: 'dev-2',
        }));
      });
    } finally {
      releaseFirstWrite();
      await applying;
    }

    expect(writes).toEqual(['dev-1:medium']);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_skipped',
      reasonCode: 'not_below_reported_step',
      deviceId: 'dev-2',
      desiredStepId: 'medium',
      reportedStepId: laterReport,
    }));
  });

  it('does not mark stable stepped step-up intent actuatable while the same command is pending', () => {
    const { executor } = buildExecutor(undefined, undefined, {
      getSteppedLoadCommandSession: () => issuedStepSession({ stepId: 'max', status: 'pending', retryCount: 0 }),
    });

    expect(executor.hasStablePlanActuation(buildExecutionPlan(steppedPlan({
      lastDesiredStepId: 'max',
      lastStepCommandIssuedAt: Date.now() - 1_000,
      stepCommandStatus: 'pending',
    })))).toBe(false);
  });

  it('does not mark a stepped step-up actuatable while a probe rung outside the confirmed ladder is in flight', () => {
    // An EV target-power probe commands a rung the configured ladder does not
    // hold yet, so the plan device carries no `lastDesiredStepId` for it; the
    // command in flight is still the plan's desired step.
    const { executor } = buildExecutor(undefined, undefined, {
      getSteppedLoadCommandSession: () => issuedStepSession({ stepId: 'max', status: 'pending', retryCount: 0 }),
    });

    expect(executor.hasStablePlanActuation(buildExecutionPlan(steppedPlan({
      lastDesiredStepId: undefined,
      stepCommandStatus: 'pending',
    })))).toBe(false);
  });

  it('does not mark stable stepped step-up intent actuatable during retry backoff', () => {
    const { executor } = buildExecutor(undefined, undefined, {
      getSteppedLoadCommandSession: () => issuedStepSession({
        stepId: 'max', status: 'stale', retryCount: 0, nextRetryAtMs: Date.now() + 30_000,
      }),
    });

    expect(executor.hasStablePlanActuation(buildExecutionPlan(steppedPlan({
      lastDesiredStepId: 'max',
      stepCommandStatus: 'stale',
      nextStepCommandRetryAtMs: Date.now() + 30_000,
    })))).toBe(false);
  });

  // Prod incident 2026-07-25: a flow-backed EV charger sat off for 6+ minutes with
  // its target step already confirmed at the lowest active step. Phase 1 of
  // restore-from-off (prepare the step) ran on the cycle the plan action signature
  // changed; phase 2 (write the binary on) needed a LATER cycle, but by then the
  // signature was identical (`keep` / same desiredStepId — the signature carries no
  // observed state) and `hasStableSteppedLoadStepActuation` returns false once the
  // step axis has nothing left to do. So the plan-apply gate never invoked the
  // executor and the binary-on was never issued.
  const preparedRestoreFromOffPlan = (overrides: Record<string, unknown> = {}): DevicePlan => steppedPlan({
    currentState: 'off' as const,
    plannedState: 'keep',
    boostActive: false,
    selectedStepId: 'low',
    reportedStepId: 'low',
    desiredStepId: 'low',
    reason: {
      code: PLAN_REASON_CODES.restoreNeed,
      fromTarget: 'off',
      toTarget: 'low',
      needKw: 1.5,
      headroomKw: null,
    },
    ...overrides,
  });

  it('marks a prepared stepped restore-from-off actuatable so the binary-on still fires', () => {
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(preparedRestoreFromOffPlan()))).toBe(true);
  });

  it('marks a prepared stepped restore-from-off actuatable under a plain keep reason', () => {
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(preparedRestoreFromOffPlan({
      reason: KEEP_REASON,
    })))).toBe(true);
  });

  it('does not mark a stepped restore-from-off actuatable before the step is reported', () => {
    // Phase 1 has been commanded but the device has not reported the step back:
    // the transition is still `step_preparation`, and the signature change that
    // issued the step command is what drives that cycle.
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(preparedRestoreFromOffPlan({
      reportedStepId: undefined,
    })))).toBe(false);
  });

  it('does not mark a prepared stepped restore-from-off actuatable once the device reads on', () => {
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(preparedRestoreFromOffPlan({
      currentState: 'on' as const,
    })))).toBe(false);
  });

  it('does not mark a prepared stepped restore-from-off actuatable during a restore hold', () => {
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(preparedRestoreFromOffPlan({
      reason: { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 120 },
    })))).toBe(false);
  });

  it('does not mark a prepared stepped restore-from-off actuatable while a binary command is pending', () => {
    const { executor, deps } = buildExecutor();
    deps.pendingBinaryCommandStore.record('dev-1', { desired: true, startedMs: Date.now() });

    expect(executor.hasStablePlanActuation(buildExecutionPlan(preparedRestoreFromOffPlan({
      binaryCommandPending: true,
    })))).toBe(false);
  });

  it('still marks a prepared stepped restore-from-off actuatable while only a turn-off is pending', () => {
    // Only a pending turn-ON holds the stable binary work back, as the plan
    // device's `binaryCommandPending` (a pending turn-on) did before the stable
    // work moved behind the execution contract.
    const { executor, deps } = buildExecutor();
    deps.pendingBinaryCommandStore.record('dev-1', { desired: false, startedMs: Date.now() });

    expect(executor.hasStablePlanActuation(buildExecutionPlan(preparedRestoreFromOffPlan()))).toBe(true);
  });

  it('marks a prepared stepped restore-from-off actuatable for an EV charger regrouped like production', () => {
    // The motivating device is an EV charger, and the plan device carries no
    // `evChargingState` at all, so `isCommandableNow(dev)` is always false
    // here. Guard that this gate never starts depending on it again.
    const { executor } = buildExecutor();
    const plan = preparedRestoreFromOffPlan({
      isEvCharger: true,
      objectiveKind: 'ev_soc',
      commandableNow: true,
      boostSupported: false,
      boostRequested: false,
      hasStandingDemand: true,
      surplusTracking: false,
      confirmedNotDrawing: false,
    });
    const evPlan: DevicePlan = { ...plan, devices: [plan.devices[0]!] };

    // The plug-state does NOT ride on the plan device — `toPlanDevice` resolves it
    // into `commandableNow` / `commandabilityReason` / `objectiveSessionInactive`
    // and strips the raw field. There is no EV cluster on the plan types
    // (owner ruling, `lib/plan/AGENTS.md`).
    expect(evPlan.devices[0]).not.toHaveProperty('evChargingState');
    expect(evPlan.devices[0]).toHaveProperty('objectiveKind', 'ev_soc');
    expect(executor.hasStablePlanActuation(buildExecutionPlan(evPlan))).toBe(true);
  });

  it('still marks a prepared stepped restore-from-off actuatable right after the step preparation', () => {
    // The step-preparation command stamps `lastDeviceRestoreMs` too, so an age
    // check on that field would delay the binary-on by a full cooldown and miss
    // the window: observed live 2026-07-25 20:04, where the plan left
    // `restore_need` for `shed` 12 s after the step was confirmed. The bound on
    // repeat attempts comes from the reason allow-set instead — see the
    // `cooldown_restore` case above.
    const { executor, state } = buildExecutor();
    state.actuation.lastDeviceRestoreMs['dev-1'] = Date.now() - 1_000;

    expect(executor.hasStablePlanActuation(buildExecutionPlan(preparedRestoreFromOffPlan()))).toBe(true);
  });

  const evDeadlinePlan = (
    overrides: Partial<DevicePlanDevice>
      & BinaryControlDiscriminantProbe
      & {
        currentTarget?: number;
        evChargingState?: string;
        binaryCapabilityId?: string;
      } = {},
  ): DevicePlan => ({
    meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}),
    devices: [pd({
      id: 'ev-1',
      name: 'EV Charger',
      // `currentOn` is derived from `binaryControl` per-case (paused default = off,
      // charging override = on); a hardcoded `currentState: 'on' as const` would contradict
      // the paused default's off-state now that consumers read `currentOn`.
      plannedState: 'keep',
      boostActive: false,
      controllable: true,
      reason: KEEP_REASON,
      isEvCharger: true,
      binaryCapabilityId: 'evcharger_charging',
      evChargingState: 'plugged_in_paused',
      binaryControl: { on: false },
      deferredReleaseIntent: { kind: 'binary_restore' },
      ...overrides,
    })],
    chargingPhaseDecisions: [],
    inverterDecisions: [],
    storageReleases: [],
  });

  it('marks stable EV deadline resume actuatable while the charger remains paused', () => {
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(evDeadlinePlan()))).toBe(true);
  });

  it('marks stable EV deadline pause actuatable while the charger remains charging', () => {
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(evDeadlinePlan({
      evChargingState: 'plugged_in_charging',
      binaryControl: { on: true },
      deferredReleaseIntent: { kind: 'binary_release' },
    })))).toBe(true);
  });

  it('does not mark stable EV deadline actuation while a binary command is pending', () => {
    const { executor, deps } = buildExecutor();
    deps.pendingBinaryCommandStore.record('ev-1', { desired: true, startedMs: Date.now() });

    expect(executor.hasStablePlanActuation(buildExecutionPlan(evDeadlinePlan({
      binaryCommandPending: true,
    })))).toBe(false);
  });

  it('still marks stable EV deadline actuation while only a turn-off is pending', () => {
    const { executor, deps } = buildExecutor();
    deps.pendingBinaryCommandStore.record('ev-1', { desired: false, startedMs: Date.now() });

    expect(executor.hasStablePlanActuation(buildExecutionPlan(evDeadlinePlan()))).toBe(true);
    expect(executor.hasStablePlanActuation(buildExecutionPlan(evDeadlinePlan({
      evChargingState: 'plugged_in_charging',
      binaryControl: { on: true },
      deferredReleaseIntent: { kind: 'binary_release' },
    })))).toBe(true);
  });

  it('does not mark an unplugged charger stable for a deadline resume', () => {
    // Pins the newly-live half of `hasStableBinaryReleaseActuation`: it reads the
    // producer-resolved `commandableNow` off the plan device. Before that bit was
    // carried across `planDevicesBase`, the predicate re-derived from a stripped
    // `evChargingState`, resolved every EV to "state unknown", and was therefore
    // dead in production — so the positive case above passed for the wrong reason
    // and this negative case could not fail. `plugged_out` is one of the two
    // states that genuinely blocks actuation, so it must read false here.
    const { executor } = buildExecutor();

    expect(executor.hasStablePlanActuation(buildExecutionPlan(evDeadlinePlan({
      evChargingState: 'plugged_out',
    })))).toBe(false);
  });

  it('does not wait for stepped-load flow execution before completing apply', async () => {
    const { executor, desiredSteppedTrigger, state, deps } = buildExecutor(
      undefined,
      steppedSnapshot(),
    );
    desiredSteppedTrigger.trigger.mockImplementation(() => new Promise<void>(() => {}));

    const outcome = await Promise.race([
      executor.applyPlanActions(buildExecutionPlan(steppedPlan())).then(() => 'resolved'),
      new Promise<'pending'>((resolve) => {
        setTimeout(() => resolve('pending'), 0);
      }),
    ]);

    expect(outcome).toBe('resolved');
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith({
      step_id: 'max',
      planning_power_w: 3000,
      planning_current_a: 0,
      previous_step_id: 'low',
    }, {
      deviceId: 'dev-1',
    });
    expect(deps.markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith({
      deviceId: 'dev-1',
      desiredStepId: 'max',
      previousStepId: 'low',
      issuedAtMs: expect.any(Number),
    });
    expect(state.actuation.lastRestoreMs).toEqual(expect.any(Number));
  });

  it('does not re-trigger a stepped-load command while the same desired step is pending', async () => {
    const { executor, desiredSteppedTrigger, deps } = buildExecutor(
      undefined,
      steppedSnapshot({
        binaryControlObservation: onoffObservation(true),
      }),
      { getSteppedLoadCommandSession: () => issuedStepSession({ stepId: 'max', status: 'pending', retryCount: 0 }) },
    );

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      lastDesiredStepId: 'max',
      stepCommandStatus: 'pending',
    })));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deps.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
  });

  it('does not re-trigger a stale stepped-load command before its retry backoff elapses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-12T11:00:00.000Z'));

    try {
      const now = Date.now();
      const { executor, desiredSteppedTrigger, deps } = buildExecutor(
        undefined,
        steppedSnapshot({
          binaryControl: { on: true },
          binaryControlObservation: onoffObservation(true),
        }),
        { getSteppedLoadCommandSession: () => issuedStepSession({
          stepId: 'max', status: 'stale', retryCount: 0, nextRetryAtMs: now + 20_000,
        }) },
      );

      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        lastDesiredStepId: 'max',
        stepCommandStatus: 'stale',
        lastStepCommandIssuedAt: now - 10_000,
        nextStepCommandRetryAtMs: now + 20_000,
      })));

      expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
      expect(deps.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a stale stepped-load command after its retry backoff elapses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-12T11:00:00.000Z'));

    try {
      const now = Date.now();
      const { executor, desiredSteppedTrigger, deps } = buildExecutor();

      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        lastDesiredStepId: 'max',
        stepCommandStatus: 'stale',
        lastStepCommandIssuedAt: now - 40_000,
        nextStepCommandRetryAtMs: now - 1,
      })));

      expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith({
        step_id: 'max',
        planning_power_w: 3000,
        planning_current_a: 0,
        previous_step_id: 'low',
      }, {
        deviceId: 'dev-1',
      });
      expect(deps.markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith({
        deviceId: 'dev-1',
        desiredStepId: 'max',
        previousStepId: 'low',
        issuedAtMs: expect.any(Number),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a stale stepped-load command when the device sits below the desired step and last desired matches', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-12T11:00:00.000Z'));

    try {
      const now = Date.now();
      const { executor, desiredSteppedTrigger, deps } = buildExecutor();

      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        selectedStepId: 'low',
        lastDesiredStepId: 'max',
        stepCommandStatus: 'stale',
        lastStepCommandIssuedAt: now - 40_000,
        nextStepCommandRetryAtMs: now - 1,
      })));

      expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith({
        step_id: 'max',
        planning_power_w: 3000,
        planning_current_a: 0,
        previous_step_id: 'low',
      }, {
        deviceId: 'dev-1',
      });
      expect(deps.markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith({
        deviceId: 'dev-1',
        desiredStepId: 'max',
        previousStepId: 'low',
        issuedAtMs: expect.any(Number),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores a stepped device to on when it has keep intent but currentOn is false', async () => {
    const snapshot = steppedSnapshot({
      binaryControl: { on: false },
      selectedStepId: 'low',
      reportedStepId: 'low',
    });
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      reportedStepId: 'low',
      desiredStepId: 'low', // no step change needed
    })));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'binary_command_succeeded',
      deviceName: 'Tank',
      desired: true,
    }));
  });

  it('does not restore a stepped device when planned state is shed', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'off',
    })));

    // Raw snapshot has currentOn=false, so decideBinaryControl skips both shed-off
    // and restore — no binary command issued
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it('does not issue a step-UP command for a shed device with a non-zero desiredStepId', async () => {
    // Regression: applySteppedLoadCommand must never restore a shed device.
    // Poisoned state: shed device has desiredStepId='low' (stale from an interrupted
    // step-down sequence) while selectedStepId has already reached 'off'.
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'low', // intentionally illegal: shed + upward step target
    })));

    // Step trigger must not fire — that would be a restore, not a shed
    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    // Binary restore must not be issued either
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it.each([
    { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 30 },
    { code: PLAN_REASON_CODES.meterSettling, remainingSec: 30 },
  ] as const)('does not issue stepped shed preparation for restore-admission hold reason $code', async (reason) => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, desiredSteppedTrigger, deviceManager, deps } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'max',
      desiredStepId: 'off',
      shedAction: 'turn_off',
      reason,
    })));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deps.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it.each([
    { code: PLAN_REASON_CODES.cooldownShedding, remainingSec: 30 },
    { code: PLAN_REASON_CODES.startupStabilization },
  ] as const)('does not issue stepped shed preparation for already-off shed-window hold reason $code', async (reason) => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, desiredSteppedTrigger, deviceManager, deps } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'max',
      desiredStepId: 'off',
      shedAction: 'turn_off',
      reason,
    })));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deps.markSteppedLoadDesiredStepIssued).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it.each([
    { code: PLAN_REASON_CODES.cooldownShedding, remainingSec: 30 },
    { code: PLAN_REASON_CODES.startupStabilization },
  ] as const)('still enforces shed actuation for on stepped devices during hold reason $code', async (reason) => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, desiredSteppedTrigger, deviceManager, deps } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'max',
      desiredStepId: 'off',
      shedAction: 'turn_off',
      reason,
    })));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deps.markSteppedLoadDesiredStepIssued).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'dev-1',
      desiredStepId: 'low',
      previousStepId: 'max',
    }));
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
  });

  it.each([
    { code: PLAN_REASON_CODES.cooldownShedding, remainingSec: 30 },
    { code: PLAN_REASON_CODES.startupStabilization },
  ] as const)('uses live snapshot to enforce shed actuation during hold reason $code', async (reason) => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'max',
      desiredStepId: 'off',
      shedAction: 'turn_off',
      reason,
    })));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
  });

  it('keep-invariant enforcement does not restore a shed stepped device even when desiredStepId is non-zero', async () => {
    // Regression: applySteppedLoadRestore checks plannedState === 'keep' and must
    // not fire for a shed device even if desiredStepId points to a non-off step.
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'low', // restore-related field; must not trigger invariant restore
    })));

    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
    // A restore dispatch logs its turn-on; `binary_command_applied` would need a
    // confirming observation this case never delivers, so it is not the signal.
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'binary_command_succeeded',
      deviceId: 'dev-1',
      desired: true,
    }));
  });

  it('does not restore a stepped device when it is already on', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        binaryControlObservation: onoffObservation(true),
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      desiredStepId: 'low',
    })));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it('does not actuate stepped restore work while meter settling holds an off keep device', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      selectedStepId: 'off',
      desiredStepId: 'low',
      reason: fixtureDeviceReason('meter settling (30s remaining)'),
    })));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it('distinguishes turn_off skip reasons when no control path exists', async () => {
    const noTargetsSnapshot = [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Tank',
        available: true,
        binaryControl: { on: true },
      },
    ];
    const noTargets = buildExecutor(undefined, noTargetsSnapshot);
    await noTargets.executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'off',
    })));

    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'binary_command_failed',
      reasonCode: 'control_request_failed',
      deviceId: 'dev-1',
      deviceName: 'Tank',
      desired: false,
      logContext: 'capacity',
    }));

    const missingCapabilitySnapshot = [
      {
        id: 'dev-1',
        expectedPowerKw: 1,
        name: 'Heater',
        available: true,
        binaryControl: { on: true },
        targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
      },
    ];
    const missingCapability = buildExecutor(undefined, missingCapabilitySnapshot);
    // Named for its own snapshot, so the assertion below cannot be met by the
    // first half's event still in the capture.
    await missingCapability.executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      name: 'Heater',
      currentState: 'on' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'off',
    })));

    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'binary_command_failed',
      reasonCode: 'control_request_failed',
      deviceId: 'dev-1',
      deviceName: 'Heater',
      desired: false,
      logContext: 'capacity',
    }));
  });

  it('turns on before reasserting the restore step for a stepped device at its off-step', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'low', // step change will be issued
    })));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    // The desired step is reasserted immediately after activation.
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(
      deviceManager.setCapability.mock.invocationCallOrder[0],
    ).toBeLessThan(desiredSteppedTrigger.trigger.mock.invocationCallOrder[0]!);
  });

  it('reasserts the lowest restore step after turning on a stepped device with a stale higher step', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'max',
      desiredStepId: 'max',
    })));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('leaves a stepped device on when its post-activation step command cannot be issued', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);
    deviceManager.requestSteppedLoadStep.mockResolvedValueOnce({ requested: false, reason: 'command_unavailable' });

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'max',
      desiredStepId: 'max',
    })));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_skipped',
      reasonCode: 'command_unavailable',
      desiredStepId: 'low',
      deviceId: 'dev-1',
      deviceName: 'Tank',
    }));
  });

  it('turns on and reasserts the step despite an earlier pending step command', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'max',
      desiredStepId: 'max',
      lastDesiredStepId: 'low',
      stepCommandStatus: 'pending',
    })));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
  });

  it('turns on and reasserts the step despite an earlier step retry backoff', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const now = Date.now();
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'max',
      desiredStepId: 'max',
      lastDesiredStepId: 'low',
      stepCommandStatus: 'stale',
      nextStepCommandRetryAtMs: now + 30_000,
    })));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
  });

  it('sets onoff=false for a shed stepped device at its off-step', async () => {
    // The plan sees currentState='off' (from decorated snapshot), but the raw
    // snapshot still has currentOn=true (the onoff capability hasn't been set
    // to false yet). decideBinaryControl operates on raw snapshots, so it sees
    // the true value and issues the command.
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, deviceManager, state } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'off',
    })));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
    expect(state.pendingBinaryCommands['dev-1']).toMatchObject({ desired: false });
    expect(logCapture.findEvent('binary_command_applied')).toBeUndefined();
  });

  it('prepares a turn_off stepped shed at the lowest non-zero step before binary off', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, desiredSteppedTrigger, deviceManager, state, deps } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on' as const,
      plannedState: 'shed',
      boostActive: false,
      shedAction: 'turn_off',
      selectedStepId: 'max',
      desiredStepId: 'off',
      // The planner took this shed all the way to the floor, so the decided end
      // state IS the binary axis and the two-phase descent is what it asks for.
      plannedShedStepId: 'off',
    })));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      desiredStepId: 'low',
      plannedDesiredStepId: 'off',
      commandPurpose: 'step_preparation',
      stepPreparationPurpose: 'prepare_for_off',
      effectiveTransition: 'full_shed_to_off',
      binaryTarget: false,
    }));
    expect(state.pendingBinaryCommands['dev-1']).toMatchObject({ desired: false });
    expect(logCapture.findEvent('binary_command_applied')).toBeUndefined();
    expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    expect(state.actuation.lastDeviceControlledMs['dev-1']).toBeUndefined();
    expect((deps.homey.settings.set as ReturnType<typeof vi.fn>)).not.toHaveBeenCalledWith(
      LAST_CONTROLLED_KEY,
      expect.objectContaining({ 'dev-1': expect.any(Number) }),
    );
  });

  it('keeps step preparation before binary off while another device write waits', async () => {
    const { executor, deviceManager } = buildExecutor(undefined, [
      { id: 'slow', name: 'Slow device', binaryCapabilityId: 'onoff', canSetControl: true,
        available: true, binaryControl: { on: true } },
      ...steppedSnapshot({ reportedStepId: 'max' }),
    ]);
    let releaseSlowWrite!: () => void;
    const slowWrite = new Promise<void>((resolve) => { releaseSlowWrite = resolve; });
    let releasePreparation!: () => void;
    const preparation = new Promise<void>((resolve) => { releasePreparation = resolve; });
    deviceManager.setCapability.mockImplementation(async (deviceId: string) => {
      if (deviceId === 'slow') await slowWrite;
    });
    deviceManager.requestSteppedLoadStep.mockImplementation(async () => {
      await preparation;
      return { requested: true, acknowledged: true as const, transport: 'flow' as const };
    });
    const plan = steppedPlan({
      currentState: 'on', plannedState: 'shed', shedAction: 'turn_off',
      selectedStepId: 'max', reportedStepId: 'max', desiredStepId: 'off', plannedShedStepId: 'off',
    });
    plan.devices.unshift(pd({
      currentDrawKw: 1,
      id: 'slow', name: 'Slow device', controllable: true, binaryCapabilityId: 'onoff',
      binaryControl: { on: true }, currentState: 'on', plannedState: 'shed', shedAction: 'turn_off',
      reason: CAPACITY_REASON,
    }));
    const applying = executor.applyPlanActions(buildExecutionPlan(plan));
    try {
      await vi.waitFor(() => {
        expect(deviceManager.requestSteppedLoadStep).toHaveBeenCalledWith(expect.objectContaining({
          deviceId: 'dev-1', desiredStepId: 'low',
        }));
      });
      expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', false);
      releasePreparation();
      await vi.waitFor(() => {
        expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
      });
    } finally {
      releasePreparation();
      releaseSlowWrite();
      await applying;
    }
    await expect(applying).resolves.toMatchObject({ deviceWriteCount: 2, commandRequestCount: 1 });
  });

  it.each([false, true])('sheds to an intermediate rung while Flow feedback backoff is %s', async (backedOff) => {
    // The sibling of the two-phase test above, and the whole point of the shed
    // behaviour being a FLOOR: same `turn_off` device, same ladder, but this
    // cycle decided `low` — the rung its relief was priced at. The step write is
    // the whole actuation; reaching for the binary handle here would cut the
    // load the rung was chosen to keep running.
    const state = createPlanEngineState();
    const emitDeviceLimitEvent = vi.fn();
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(state, snapshot, {
      emitDeviceLimitEvent,
      getSteppedLoadCommandSession: () => ({
        hasPriorStepCommand: false,
        unansweredStepCommands: { kind: 'none' },
        ...(backedOff && { flowStepRetryAtMs: Date.now() + 900_000 }),
      }),
    });

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on' as const,
      plannedState: 'shed',
      boostActive: false,
      shedAction: 'turn_off',
      reportedStepId: 'max',
      selectedStepId: 'max',
      desiredStepId: 'low',
      plannedShedStepId: 'low',
      reason: CAPACITY_REASON,
    })));

    expect(emitDeviceLimitEvent).not.toHaveBeenCalled();
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      effectiveTransition: 'step_down_while_on',
      desiredStepId: 'low',
      previousStepId: 'max',
    }));
    // No step-preparation phase, so nothing claims a binary transition is coming.
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      effectiveTransition: 'full_shed_to_off',
    }));
    expect(state.pendingBinaryCommands['dev-1']).toBeUndefined();
  });

  it('backs off a shed step command when the live step is already below the intended rung', async () => {
    const profile = { steps: [...steppedProfile.steps, { id: 'medium', planningPowerW: 2000 }] };
    const { executor, desiredSteppedTrigger } = buildExecutor(
      undefined, steppedSnapshot({ steppedLoadProfile: profile, reportedStepId: 'low' }), {
        getSteppedLoadCommandSession: () => ({
          hasPriorStepCommand: false, unansweredStepCommands: { kind: 'none' },
          flowStepRetryAtMs: Date.now() + 900_000,
        }),
      },
    );

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on', plannedState: 'shed', shedAction: 'turn_off',
      steppedLoadProfile: profile, reportedStepId: 'max', selectedStepId: 'max',
      desiredStepId: 'medium', plannedShedStepId: 'medium',
    })));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
  });

  it.each(['low', 'max'])('only applies a waiting step shed below the live %s rung', async (reportedStepId) => {
    const profile = { steps: [...steppedProfile.steps, { id: 'medium', planningPowerW: 2000 }] };
    const { executor, desiredSteppedTrigger } = buildExecutor(
      undefined, steppedSnapshot({ steppedLoadProfile: profile, reportedStepId }),
    );

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on', plannedState: 'shed', shedAction: 'set_step', waitingForTaskPlan: true,
      steppedLoadProfile: profile, reportedStepId: 'max', selectedStepId: 'max',
      desiredStepId: 'medium', plannedShedStepId: 'medium',
    })));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledTimes(reportedStepId === 'max' ? 1 : 0);
  });

  it.each([false, true])('records shed actuation for a stepped reduction only under capacity pressure (non-capacity hold: %s)', async (nonCapacityHold) => {
    const state = createPlanEngineState();
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(state, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on' as const,
      plannedState: 'shed',
      boostActive: false,
      shedAction: 'set_step',
      reportedStepId: 'max',
      selectedStepId: 'max',
      desiredStepId: 'low',
      ...(nonCapacityHold ? { nonCapacityHoldShed: true as const } : {}),
    })));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    if (nonCapacityHold) {
      expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
      expect(state.restoreBackoff.lastInstabilityMs).toBeNull();
    } else {
      expect(state.actuation.lastDeviceShedMs['dev-1']).toEqual(expect.any(Number));
    }
    expect(state.actuation.lastDeviceRestoreMs['dev-1']).toBeUndefined();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      effectiveTransition: 'step_down_while_on',
      desiredStepId: 'low',
      previousStepId: 'max',
    }));
  });

  it('records restore actuation when a plan-mode restore starts by moving from off-step to low', async () => {
    const state = createPlanEngineState();
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
        controlModel: 'stepped_load' as const,
        steppedLoadProfile: steppedProfile,
        reportedStepId: 'off',
      },
    ];
    const { executor, deps } = buildExecutor(state, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'max',
    })));

    expect(state.actuation.lastDeviceRestoreMs['dev-1']).toEqual(expect.any(Number));
    expect(state.actuation.lastDeviceControlledMs['dev-1']).toEqual(expect.any(Number));
    expect((deps.homey.settings.set as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      LAST_CONTROLLED_KEY,
      expect.objectContaining({ 'dev-1': expect.any(Number) }),
    );
    expect(state.activationAttemptByDevice['dev-1']).toEqual(expect.objectContaining({
      startedMs: expect.any(Number),
    }));
  });

  it('batches last-controlled persistence to one settings write per plan application', async () => {
    const state = createPlanEngineState();
    const snapshot = [
      {
        id: 'dev-restore',
        name: 'Restore Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
      {
        id: 'dev-shed',
        name: 'Shed Heater',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, deps } = buildExecutor(state, snapshot);

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 2,
        softLimitKw: 5,
        headroomKw: 3}),
      devices: [
        pd({
          id: 'dev-restore',
          name: 'Restore Heater',
          currentState: 'off' as const,
          plannedState: 'keep',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 21,
          controllable: true,
        }),
        pd({
          id: 'dev-shed',
          name: 'Shed Heater',
          currentState: 'on' as const,
          plannedState: 'shed',
          boostActive: false,
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 21,
          controllable: true,
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    const settingsCalls = (deps.homey.settings.set as ReturnType<typeof vi.fn>).mock.calls
      .filter(([key]) => key === LAST_CONTROLLED_KEY);
    expect(settingsCalls.length).toBeLessThanOrEqual(1);
    if (settingsCalls[0]) {
      expect(settingsCalls[0][1]).toEqual(expect.objectContaining({
        'dev-restore': expect.any(Number),
        'dev-shed': expect.any(Number),
      }));
    }
  });

  it('does not set onoff=false for a shed stepped device the plan parked at a step', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'low',
      desiredStepId: 'low',
      // The decision, not the policy: the plan parks this device at `low`. A
      // `turn_off` behaviour is only the floor, so the binary axis is not this
      // device's end state and must stay untouched.
      plannedShedStepId: 'low',
    })));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });

  it('does not set onoff=false for a keep stepped device at off-step', async () => {
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: true },
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'low',
    })));

    // setCapability should not be called with false — only step trigger fires
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', false);
  });

  it('skips onoff=false when raw snapshot already shows device off', async () => {
    // When the raw onoff capability is already false, decideBinaryControl detects
    // the device is already in the desired state and skips the command.
    const snapshot = [
      {
        id: 'dev-1',
        name: 'Tank',
        binaryCapabilityId: 'onoff',
        canSetControl: true,
        available: true,
        binaryControl: { on: false },
      },
    ];
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'shed',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'off',
    })));

    expect(deviceManager.setCapability).not.toHaveBeenCalled();
  });
});

describe('PlanExecutor stepped load reconciliation loop', () => {
  const steppedProfile = {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'low', planningPowerW: 1250 },
      { id: 'max', planningPowerW: 3000 },
    ],
  };

  const steppedPlan = (
    overrides: Partial<DevicePlanDevice>
      & SteppedDiscriminantProbe
      & TemperatureDiscriminantProbe
      & {
        binaryCapabilityId?: string;
      } = {},
  ): DevicePlan => ({
    meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}),
    devices: [pd({
      id: 'dev-1',
      name: 'Tank',
      currentState: 'on' as const,
      plannedState: 'keep',
      boostActive: false,
      controllable: true,
      binaryCapabilityId: 'onoff',
      reason: KEEP_REASON,
      steppedLoadProfile: steppedProfile,
      reportedStepId: 'low',
      selectedStepId: 'low',
      desiredStepId: 'low',
      ...overrides,
    })],
    chargingPhaseDecisions: [],
    inverterDecisions: [],
    storageReleases: [],
  });

  const buildSnapshot = (
    // `selectedStepId` is a plan-device field, not an observed-snapshot field
    // (the snapshot carries `reportedStepId`); accepted on the loose override so
    // call sites can mirror the plan's selected step, then spread inertly.
    overrides: Partial<
      TransportDeviceSnapshot & EvObservedProbe
      & SteppedLoadDescriptorProbe & ReportedStepObservedProbe
    > & { selectedStepId?: string } = { binaryControl: { on: false } },
  ): (TransportDeviceSnapshot & EvObservedProbe & SteppedLoadDescriptorProbe)[] => {
    const { selectedStepId: _selectedStepId, ...snapshotOverrides } = overrides;
    return [transportSnapshotFixture({
      id: 'dev-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Tank',
      binaryCapabilityId: 'onoff' as const,
      canSetControl: true,
      available: true,
      binaryControl: { on: false },
      targets: [],
      controlModel: 'stepped_load' as const,
      steppedLoadProfile: steppedProfile,
      ...snapshotOverrides,
    })];
  };

  it('restores a keep device turned off externally', async () => {
    // The plan a rebuild decides from that observation: still keep, now off.
    const plan = steppedPlan({ currentState: 'off' as const, selectedStepId: 'low', reportedStepId: 'low', desiredStepId: 'low' });

    const { executor, deviceManager } = buildExecutor(undefined, buildSnapshot({
      binaryControl: { on: false },
      selectedStepId: 'low',
      reportedStepId: 'low',
    }));
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('restores then reasserts the desired step when live state only has fallback evidence', async () => {
    const plan = steppedPlan({
      currentState: 'off' as const,
      // Fallback-only state: no reported step, selectedStepId is the planning
      // fallback.
      selectedStepId: 'low',
      reportedStepId: undefined,
      desiredStepId: 'low',
    });

    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(
      undefined,
      buildSnapshot({ binaryControl: { on: false } }),
    );
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('re-issues the step command for a keep device found at its off-step', async () => {
    const plan = steppedPlan({ currentState: 'off' as const, selectedStepId: 'off', reportedStepId: undefined, desiredStepId: 'low' });

    const { executor, desiredSteppedTrigger } = buildExecutor(undefined, buildSnapshot({ binaryControl: { on: false } }));
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      deviceId: 'dev-1',
      previousStepId: 'off',
      desiredStepId: 'low',
      plannedDesiredStepId: 'low',
      commandPurpose: 'post_activation_step',
      stepPreparationPurpose: null,
      effectiveTransition: 'restore_from_off_at_low',
      binaryTarget: true,
      transitionPhase: 'post_activation',
    }));
  });

  it('does not count a stepped-load trigger request as a concrete device write', async () => {
    const plan = steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'low',
    });
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(
      undefined,
      buildSnapshot({ binaryControl: { on: true }, binaryControlObservation: onoffObservation(true) }),
    );

    await expect(executor.applyPlanActions(buildExecutionPlan(plan))).resolves.toEqual(expect.objectContaining({
      deviceWriteCount: 0,
      commandRequestCount: 1,
    }));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      actuationSuffix: expect.anything(),
    }));
  });

  it('does not use the keep invariant to restore a stepped load rejected for headroom', async () => {
    const snapshot = buildSnapshot({
      binaryControl: { on: false },
      selectedStepId: 'off',
    });
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    const plan = steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'low',
      reason: {
        code: PLAN_REASON_CODES.insufficientHeadroom,
        needKw: 1.475,
        availableKw: 0.93,
        admissionMarginKw: -0.545,
        penaltyExtraKw: null,
        swapReserveKw: null,
        effectiveAvailableKw: null,
      },
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'binary_command_applied',
      desiredBinaryState: true,
    }));
  });

  it('re-issues step command when keep device has onoff=true but step is at off', async () => {
    // Raw snapshot has currentOn=true (onoff not violated), but selectedStepId='off'
    // with desiredStepId='low' — only stepNeedsAdjustment is true.
    // The decorated snapshot derives currentState='off' from the off-step, which
    // lets applySteppedLoadRestore enter.
    const snapshot = buildSnapshot({
      binaryControl: { on: true },
      binaryControlObservation: onoffObservation(true),
      reportedStepId: 'off',
    });
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    const plan = steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'low',
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    // Step command should be issued to move from off -> low
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    // decideBinaryControl is called with desired=true, but raw snapshot already
    // has currentOn=true so it detects "already on" and skips the command.
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', false);
  });

  it('does not log current_state restore skip when a keep device is already on but needs a higher step', async () => {
    const snapshot = buildSnapshot({
      binaryControl: { on: true },
      binaryControlObservation: onoffObservation(true),
      reportedStepId: 'low',
    });
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    const plan = steppedPlan({
      currentState: 'on' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      desiredStepId: 'max',
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'max', previous_step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_command_skipped',
      reasonCode: 'current_state',
      deviceId: 'dev-1',
    }));
  });

  it('treats a matching in-flight stepped restore as pending instead of no keep violation', async () => {
    // Genuinely-on device (trusted onoff observation) with a step command in
    // flight: the step deferral applies and no defensive binary-on is needed.
    const snapshot = buildSnapshot({ binaryControl: { on: true }, binaryControlObservation: onoffObservation(true) });
    const { executor, desiredSteppedTrigger } = buildExecutor(undefined, snapshot, {
      getSteppedLoadCommandSession: () => issuedStepSession({ stepId: 'max', status: 'pending', retryCount: 0 }),
    });

    const plan = steppedPlan({
      currentState: 'on' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      desiredStepId: 'max',
      lastDesiredStepId: 'max',
      lastStepCommandIssuedAt: Date.now() - 1_000,
      stepCommandStatus: 'pending',
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_skipped',
      reasonCode: 'waiting_for_confirmation',
      deviceId: 'dev-1',
    }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'restore_command_skipped',
      reasonCode: 'waiting_for_confirmation',
      desiredStepId: 'max',
      deviceId: 'dev-1',
    }));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_command_skipped',
      reasonCode: 'no_keep_violation',
      deviceId: 'dev-1',
    }));
    expect(logCapture.events.every((e) => typeof e.msg !== 'string' || !e.msg.includes('violates keep invariant: step='))).toBe(true);
  });

  // Regression for the exact prod shape: the step command is awaiting confirmation
  // (a matching restore attempt exists) AND the onoff observation is unknown. The
  // step-attempt deferral must NOT suppress the defensive binary-on — otherwise the
  // device sits at 0 kW for the whole pending window.
  it('treats a stepped restore retry window as backoff instead of no keep violation', async () => {
    const snapshot = buildSnapshot({ binaryControl: { on: true } });
    const now = Date.now();
    const { executor, desiredSteppedTrigger } = buildExecutor(undefined, snapshot, {
      getSteppedLoadCommandSession: () => issuedStepSession({
        stepId: 'max', status: 'stale', retryCount: 0, nextRetryAtMs: now + 30_000,
      }),
    });

    const plan = steppedPlan({
      currentState: 'on' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      desiredStepId: 'max',
      lastDesiredStepId: 'max',
      stepCommandStatus: 'stale',
      nextStepCommandRetryAtMs: now + 30_000,
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_skipped',
      reasonCode: 'retry_backoff',
      deviceId: 'dev-1',
    }));
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'restore_command_skipped',
      reasonCode: 'retry_backoff',
      deviceId: 'dev-1',
    }));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_command_skipped',
      reasonCode: 'no_keep_violation',
      deviceId: 'dev-1',
    }));
    expect(logCapture.events.every((e) => typeof e.msg !== 'string' || !e.msg.includes('violates keep invariant: step='))).toBe(true);
  });

  it('keeps snapshot gating before re-issuing a step restore for an off-step keep device', async () => {
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(undefined, []);

    const plan = steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'low',
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).not.toHaveBeenCalled();
    expect(deviceManager.setCapability).not.toHaveBeenCalled();
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'restore_command_skipped',
      reasonCode: 'missing_snapshot',
      deviceId: 'dev-1',
    }));
  });

  it('restores binary before reasserting the step when both onoff and step are violated', async () => {
    // Both violations: raw snapshot has currentOn=false AND selectedStepId='off'
    // while desiredStepId='low'. The binary axis and stepNeedsAdjustment should both be violated.
    const snapshot = buildSnapshot({
      binaryControl: { on: false },
      selectedStepId: 'off',
    });
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    const plan = steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'off',
      desiredStepId: 'low',
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    // Step command follows binary activation in the same cycle.
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    // Both violations should be logged
    expect(logCapture.events.some((e) => typeof e.msg === 'string' && e.msg.includes('violates keep invariant: onoff='))).toBe(true);
    expect(logCapture.events.some((e) => typeof e.msg === 'string' && e.msg.includes('violates keep invariant: step=off (off-step)'))).toBe(true);
  });

  it('restores then re-issues the low-step command when low is only assumed', async () => {
    const snapshot = buildSnapshot({
      binaryControl: { on: false },
      selectedStepId: 'low',
    });
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    const plan = steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      desiredStepId: 'low',
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('reasserts selectedStepId after activation when it is only fallback evidence', async () => {
    const snapshot = buildSnapshot({
      binaryControl: { on: false },
      selectedStepId: 'low',
    });
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    const plan = steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      desiredStepId: 'low',
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('reasserts even a reported step after activation', async () => {
    const snapshot = buildSnapshot({
      binaryControl: { on: false },
      selectedStepId: 'low',
      reportedStepId: 'low',
    });
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    const plan = steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      reportedStepId: 'low',
      desiredStepId: 'low',
    });

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('does not pass planner restore holds into stepped executor logging', async () => {
    const snapshot = buildSnapshot({ binaryControl: { on: true } });
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'on' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      desiredStepId: 'max',
      reason: { code: PLAN_REASON_CODES.meterSettling, remainingSec: 30 },
    })));

    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_command_skipped',
      reasonCode: 'restore_not_admitted',
    }));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      blockedByPlanReasonCode: expect.anything(),
    }));
  });

  it('does not apply target updates while a stepped restore is held by planner admission', async () => {
    const snapshot = buildSnapshot({
      binaryControl: { on: true },
      targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
      expectedPowerKw: 1,
    });
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
      currentState: 'off' as const,
      plannedState: 'keep',
      boostActive: false,
      selectedStepId: 'low',
      desiredStepId: 'max',
      currentTarget: 18,
      currentTemperature: 18,
      plannedTarget: 23,
      reason: { code: PLAN_REASON_CODES.meterSettling, remainingSec: 30 },
    })));

    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'target_temperature', 23);
  });

  it('re-issues the shed step when an external actor raises the step', async () => {
    const plan = steppedPlan({
      currentState: 'on' as const,
      plannedState: 'shed',
      boostActive: false,
      shedAction: 'set_step',
      releaseShedStepId: 'low',
      selectedStepId: 'max',
      reportedStepId: 'max',
      desiredStepId: 'low',
    });

    const { executor, desiredSteppedTrigger } = buildExecutor(undefined, buildSnapshot({ binaryControl: { on: true } }));
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_command_requested',
      deviceId: 'dev-1',
      previousStepId: 'max',
      desiredStepId: 'low',
      plannedDesiredStepId: 'low',
      commandPurpose: 'step_adjustment',
      stepPreparationPurpose: null,
      effectiveTransition: 'step_down_while_on',
      binaryTarget: null,
    }));
  });

  it('issues the shed down-step when no step report backs the selected step', async () => {
    const plan = steppedPlan({
      currentState: 'on' as const,
      plannedState: 'shed',
      boostActive: false,
      shedAction: 'set_step',
      releaseShedStepId: 'low',
      selectedStepId: 'max',
      desiredStepId: 'low',
      reportedStepId: undefined,
      lastDesiredStepId: 'low',
    });

    const { executor, desiredSteppedTrigger } = buildExecutor(undefined, buildSnapshot({ binaryControl: { on: true } }));
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      reasonCode: 'step_up_blocked',
    }));
  });

  it('normalizes a shed-constrained keep restore after binary activation', async () => {
    const snapshot = buildSnapshot({ binaryControl: { on: false } });
    const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

    const plan: DevicePlan = {
      meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}),
      devices: [
        pd({
          id: 'shed-1',
          name: 'Heater',
          currentState: 'off' as const,
          plannedState: 'shed',
          boostActive: false,
          controllable: true,
          binaryCapabilityId: 'onoff',
          reason: CAPACITY_REASON,
        }),
        pd({
          id: 'dev-1',
          name: 'Tank',
          currentState: 'off' as const,
          plannedState: 'keep',
          boostActive: false,
          controllable: true,
          binaryCapabilityId: 'onoff',
          reason: KEEP_REASON,
          steppedLoadProfile: steppedProfile,
          selectedStepId: 'max',
          desiredStepId: 'max',
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    };

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low', previous_step_id: 'max' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_keep_invariant_shed_blocked',
    }));
  });

  it('allows keep-invariant restore at the lowest active step even before step telemetry arrives', async () => {
    const snapshot = buildSnapshot({ binaryControl: { on: false } });
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    const plan: DevicePlan = {
      meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}),
      devices: [
        pd({
          id: 'shed-1',
          name: 'Heater',
          currentState: 'off' as const,
          plannedState: 'shed',
          boostActive: false,
          controllable: true,
          reason: CAPACITY_REASON,
        }),
        pd({
          id: 'dev-1',
          name: 'Tank',
          currentState: 'off' as const,
          plannedState: 'keep',
          boostActive: false,
          controllable: true,
          reason: KEEP_REASON,
          steppedLoadProfile: steppedProfile,
          selectedStepId: 'off',
          desiredStepId: 'low', // at lowestNonZeroStep — allowed
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    };

    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('restores a keep-invariant device before its step is reported', async () => {
    const snapshot = buildSnapshot({ binaryControl: { on: false } });
    const { executor, deviceManager } = buildExecutor(undefined, snapshot);

    const plan = steppedPlan({ currentState: 'off' as const, selectedStepId: 'off', desiredStepId: 'max' });
    await executor.applyPlanActions(buildExecutionPlan(plan));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
  });

  it('does not emit restore_keep_invariant_shed_blocked for a true off restore while devices remain shed', async () => {
    const snapshot = buildSnapshot({ binaryControl: { on: false } });
    const state = createPlanEngineState();
    const { executor } = buildExecutor(state, snapshot);

    const plan: DevicePlan = {
      meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}),
      devices: [
        pd({
          id: 'shed-1', name: 'Heater', currentState: 'off' as const, plannedState: 'shed',
          controllable: true, reason: CAPACITY_REASON,
        }),
        pd({
          id: 'dev-1', name: 'Tank', currentState: 'off' as const, plannedState: 'keep',
          controllable: true, reason: KEEP_REASON,
          steppedLoadProfile: steppedProfile,
          selectedStepId: 'off',
          desiredStepId: 'max',
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    };

    await executor.applyPlanActions(buildExecutionPlan(plan));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_keep_invariant_shed_blocked',
    }));
  });

  it('normalizes stale desired steps to the same lowest restore step while devices remain shed', async () => {
    // Custom profile with off/low/medium/max so we can test desiredStepId transitions
    const multiStepProfile = {
      steps: [
        { id: 'off', planningPowerW: 0 },
        { id: 'low', planningPowerW: 1250 },
        { id: 'medium', planningPowerW: 2000 },
        { id: 'max', planningPowerW: 3000 },
      ],
    };
    const snapshot = buildSnapshot({ binaryControl: { on: false } });
    const state = createPlanEngineState();
    const { executor, desiredSteppedTrigger, deviceManager } = buildExecutor(state, snapshot);

    const shedDevice = withFixtureResidualKw({
      recordRestoreOnTargetApply: false,
      priceTargetShift: { kind: 'none' as const },
      binaryCommandPending: false,
      id: 'shed-1', name: 'Heater', currentState: 'off' as const, plannedState: 'shed' as const,
      deviceType: 'onoff' as const, isEvCharger: false, isBatteryOrSolar: false, storageHold: { kind: 'none' as const },
      control: fixtureControlPosture({ controllable: true }),
      available: true, reason: CAPACITY_REASON, boostActive: false,
      hasStandingDemand: true,
      surplusTracking: false,
      confirmedNotDrawing: false,
      binaryCapabilityId: 'onoff' as const, currentOn: false, commandableNow: true,
      currentDrawKw: 0, expectedPowerKw: 1, expectedPowerSource: 'default' as const,
    });
    const steppedDevice = (desiredStepId: string) => (withFixtureResidualKw({
      recordRestoreOnTargetApply: false,
      priceTargetShift: { kind: 'none' as const },
      binaryCommandPending: false,
      id: 'dev-1', name: 'Tank', currentState: 'off' as const, plannedState: 'keep' as const,
      deviceType: 'onoff' as const, isEvCharger: false, isBatteryOrSolar: false, storageHold: { kind: 'none' as const },
      control: fixtureControlPosture({ controllable: true }),
      available: true, reason: KEEP_REASON, commandableNow: true,
      boostActive: false, hasStandingDemand: true,
      currentDrawKw: 0, expectedPowerKw: 1, expectedPowerSource: 'default' as const,
      controlModel: 'stepped_load' as const,
      binaryCapabilityId: 'onoff' as const, currentOn: false,
      steppedLoadProfile: multiStepProfile,
      selectedStepId: 'off',
      surplusTracking: false,
      desiredStepId,
    }));

    await executor.applyPlanActions(
      buildExecutionPlan({ meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}), devices: [shedDevice, steppedDevice('medium')], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] }),
    );
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_keep_invariant_shed_blocked',
    }));

    desiredSteppedTrigger.trigger.mockClear();
    deviceManager.setCapability.mockClear();
    await executor.applyPlanActions(
      buildExecutionPlan({ meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}), devices: [shedDevice, steppedDevice('max')], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] }),
    );
    expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ step_id: 'low' }),
      expect.objectContaining({ deviceId: 'dev-1' }),
    );
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', false);
  });

  it('keeps shed-block dedupe state clear across admitted off restores', async () => {
    const snapshot = buildSnapshot({ binaryControl: { on: false } });
    const state = createPlanEngineState();
    const { executor, deviceManager } = buildExecutor(state, snapshot);

    const blockedPlan: DevicePlan = {
      meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}),
      devices: [
        pd({
          id: 'shed-1', name: 'Heater', currentState: 'off' as const, plannedState: 'shed',
          controllable: true, reason: CAPACITY_REASON,
        }),
        pd({
          id: 'dev-1', name: 'Tank', currentState: 'off' as const, plannedState: 'keep',
          controllable: true, reason: KEEP_REASON,
          steppedLoadProfile: steppedProfile,
          selectedStepId: 'max',
          desiredStepId: 'max',
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    };
    const admittedPlan: DevicePlan = {
      meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}),
      devices: [
        pd({
          id: 'dev-1', name: 'Tank', currentState: 'off' as const, plannedState: 'keep',
          controllable: true, reason: KEEP_REASON,
          steppedLoadProfile: steppedProfile,
          selectedStepId: 'off',
          desiredStepId: 'max',
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    };

    await executor.applyPlanActions(buildExecutionPlan(blockedPlan));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_keep_invariant_shed_blocked',
    }));

    deviceManager.setCapability.mockClear();
    await executor.applyPlanActions(buildExecutionPlan(admittedPlan));
    expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', false);

    await executor.applyPlanActions(buildExecutionPlan(blockedPlan));
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_keep_invariant_shed_blocked',
    }));
  });

  it('does not block keep restore when a planner-shed stepped device has no executable shed intent', async () => {
    // Bug regression: when a stepped shed device has shedAction='set_step' but no resolvable
    // step (no commandStepId, no plannedStepId), its executable steppedLoad intent is null.
    // The keep-invariant gate must read the executable shed set, not the planner shed set,
    // so this phantom shed does not block unrelated restores.
    const snapshot = buildSnapshot({
      binaryControl: { on: false },
      selectedStepId: 'max',
      reportedStepId: 'max',
    });
    const state = createPlanEngineState();
    const { executor, deviceManager } = buildExecutor(state, snapshot);

    const plan: DevicePlan = {
      meta: buildPlanMeta({ totalKw: 1, softLimitKw: 5, headroomKw: 4}),
      devices: [
        pd({
          // Underspecified stepped shed: set_step but no resolvable step.
          // buildExecutableSteppedLoadIntent returns null for this device.
          id: 'shed-1',
          name: 'Heater',
          currentState: 'off' as const,
          plannedState: 'shed',
          boostActive: false,
          controllable: true,
          reason: CAPACITY_REASON,
          steppedLoadProfile: steppedProfile,
          shedAction: 'set_step',
          selectedStepId: undefined,
          desiredStepId: undefined,
        }),
        pd({
          // Keep device that drifted off: planner thought it was on at max, snapshot says off.
          // Step is materialized at 'max' in the snapshot, so the binary restore can proceed.
          // Projection produces desired.on=true, desired.stepId='max', so the keep-invariant
          // gate would fire if it consulted the planner shed set rather than the executable
          // shed set.
          id: 'dev-1',
          name: 'Tank',
          currentState: 'on' as const,
          plannedState: 'keep',
          boostActive: false,
          controllable: true,
          reason: KEEP_REASON,
          steppedLoadProfile: steppedProfile,
          selectedStepId: 'max',
          desiredStepId: 'max',
        }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    };

    await executor.applyPlanActions(buildExecutionPlan(plan));

    // Restore must NOT be gated by the phantom shed-1.
    expect(logCapture.events).not.toContainEqual(expect.objectContaining({
      event: 'restore_keep_invariant_shed_blocked',
      deviceId: 'dev-1',
    }));
    // Binary restore should be issued for dev-1.
    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    // The dropped underspecified shed intent must be surfaced via structured log,
    // including the actuation mode so plan vs reconcile drops stay distinguishable.
    expect(logCapture.events).toContainEqual(expect.objectContaining({
      event: 'stepped_load_shed_intent_dropped',
      reasonCode: 'underspecified_set_step',
      deviceId: 'shed-1',
    }));
  });

  // -------------------------------------------------------------------------
  // Group 3: stepped-load turn_on (keep) actuation semantics
  // Tests marked it.fails() document desired behavior not yet implemented.
  // -------------------------------------------------------------------------

  describe('turn_on (keep) actuation semantics (Group 3)', () => {
    // Test 3.1: device has a non-zero step but onoff is false. Activation can
    // reset a vendor-side step, so reassert even an already reported value.
    it('sends onoff=true then reasserts an already non-zero step', async () => {
      const snapshot = buildSnapshot({
        binaryControl: { on: false },
        selectedStepId: 'low',
        reportedStepId: 'low',
      });
      const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        currentState: 'off' as const,
        plannedState: 'keep',
        boostActive: false,
        selectedStepId: 'low',
        reportedStepId: 'low',
        desiredStepId: 'low', // non-zero, matches selected — no step change
      })));

      // Binary must be restored
      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
      expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
        expect.objectContaining({ step_id: 'low' }),
        expect.objectContaining({ deviceId: 'dev-1' }),
      );
    });

    // Test 3.2: desiredStepId has been pre-normalized to 'low' (lowest non-zero) before
    // the executor runs. With the correct desiredStepId in place, the executor must issue
    // binary ON and then the normalized step command in the same cycle.
    // Note: this passes because desiredStepId is explicitly set to 'low' here.
    // The companion planDevices test (it.fails) covers the normalization gap.
    it('issues step command when desiredStepId is pre-normalized to lowest non-zero and step is at off-step', async () => {
      const snapshot = buildSnapshot({
        binaryControl: { on: false },
        selectedStepId: 'off',
      });
      const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        currentState: 'off' as const,
        plannedState: 'keep',
        boostActive: false,
        selectedStepId: 'off',
        desiredStepId: 'low', // pre-normalized to lowest non-zero
      })));

      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
      // Step command from off → low
      expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
        expect.objectContaining({ step_id: 'low' }),
        expect.objectContaining({ deviceId: 'dev-1' }),
      );
    });

    // Test 3.3: selectedStepId is unknown while binary onoff is false.
    // Restore must re-enter at the lowest non-zero step rather than trusting a stale
    // desiredStepId, so the load becomes deterministic again.
    it('normalizes unknown-step restore after binary activation', async () => {
      const snapshot = buildSnapshot({ binaryControl: { on: false } });
      const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        currentState: 'off' as const,
        plannedState: 'keep',
        boostActive: false,
        selectedStepId: undefined as unknown as string, // unknown
        desiredStepId: 'max', // non-zero intended step
      })));

      // Step command must normalize to the lowest non-zero step.
      expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
        expect.objectContaining({ step_id: 'low' }),
        expect.objectContaining({ deviceId: 'dev-1' }),
      );
      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    });

    it('reasserts a known non-zero step after binary activation', async () => {
      const snapshot = buildSnapshot({
        binaryControl: { on: false },
        selectedStepId: 'low',
        reportedStepId: 'low',
      });
      const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        currentState: 'off' as const,
        plannedState: 'keep',
        boostActive: false,
        selectedStepId: 'low',
        reportedStepId: 'low',
        desiredStepId: 'low',
      })));

      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
      expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
        expect.objectContaining({ step_id: 'low' }),
        expect.objectContaining({ deviceId: 'dev-1' }),
      );
    });

    it('sends binary restore before the normalization step', async () => {
      const snapshot = [
        {
          id: 'dev-1',
          name: 'Tank',
          binaryCapabilityId: 'onoff',
          canSetControl: true,
          available: true,
          binaryControl: { on: false },
        },
      ];
      const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        currentState: 'off' as const,
        plannedState: 'keep',
        boostActive: false,
        selectedStepId: undefined as unknown as string,
        desiredStepId: 'max',
      })));

      expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
        expect.objectContaining({ step_id: 'low' }),
        expect.objectContaining({ deviceId: 'dev-1' }),
      );
      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
    });

    // Test 3.4 / Regression 5.2 (executor layer): when both desiredStepId and selectedStepId
    // are the off-step, the executor must still issue a step command to the lowest non-zero
    // step — it must not leave the device at zero-step after turning binary on.
    // Current: only binary on is sent because desiredStepId='off'=selectedStepId, so
    // applySteppedLoadCommand sees no change and skips.
    it('issues step command to lowest non-zero step when both desiredStepId and selectedStepId are zero-usage', async () => {
      const snapshot = [
        {
          id: 'dev-1',
          name: 'Tank',
          binaryCapabilityId: 'onoff',
          canSetControl: true,
          available: true,
          binaryControl: { on: false },
        },
      ];
      const { executor, deviceManager, desiredSteppedTrigger } = buildExecutor(undefined, snapshot);

      // Both desiredStepId and selectedStepId are off-step — un-normalized state
      // that planDevices currently produces for a restored device shed to off-step.
      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        currentState: 'off' as const,
        plannedState: 'keep',
        boostActive: false,
        selectedStepId: 'off',
        desiredStepId: 'off', // un-normalized: should still trigger step command to 'low'
      })));

      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', true);
      // A step command to the lowest non-zero step must also be issued
      expect(desiredSteppedTrigger.trigger).toHaveBeenCalledWith(
        expect.objectContaining({ step_id: 'low' }),
        expect.objectContaining({ deviceId: 'dev-1' }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // Group 2 executor + Regression 5.1: stepped-load turn_off actuation
  // -------------------------------------------------------------------------

  describe('turn_off shed actuation (Group 2 executor / Regression 5.1)', () => {
    it('uses raw snapshot state for binary shed-off when decorated currentState is stale', async () => {
      const snapshot = [
        {
          id: 'dev-1',
          name: 'Tank',
          binaryCapabilityId: 'onoff',
          canSetControl: true,
          available: true,
          binaryControl: { on: true },
        },
      ];
      const { executor, deviceManager } = buildExecutor(undefined, snapshot);

      await executor.applyPlanActions(buildExecutionPlan({
        meta: buildPlanMeta({
          totalKw: 1,
          softLimitKw: 5,
          headroomKw: 4}),
        devices: [
          pd({
            currentDrawKw: 1,
            id: 'dev-1',
            name: 'Tank',
            currentState: 'off' as const,
            plannedState: 'shed',
            boostActive: false,
            currentTarget: 21,
            currentTemperature: 21,
            plannedTarget: 21,
            controllable: true,
            binaryCapabilityId: 'onoff',
            reason: CAPACITY_REASON,
          }),
        ],
        chargingPhaseDecisions: [],
        inverterDecisions: [],
        storageReleases: [],
      }));

      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
    });

    // Test 2.4: binary is already off; the executor must not re-enable it.
    it('does not re-enable binary when device is already off at a non-lowest step', async () => {
      const snapshot = [
        {
          id: 'dev-1',
          name: 'Tank',
          binaryCapabilityId: 'onoff',
          canSetControl: true,
          available: true,
          binaryControl: { on: false }, // binary already off
        },
      ];
      const { executor, deviceManager } = buildExecutor(undefined, snapshot);

      // Device is shed with turn_off at a non-off step; binary is already off.
      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        currentState: 'off' as const,  // off because binary is false
        plannedState: 'shed',
        boostActive: false,
        shedAction: 'turn_off',
        selectedStepId: 'low', // not at off-step yet
        desiredStepId: 'off',  // intended lowest
      })));

      // Binary must NOT be re-enabled (no onoff=true)
      expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'onoff', true);
    });

    // Regression 5.1: turn_off shed must send onoff=false immediately, even before the
    // step has reached the off-step. Current: applySteppedLoadShedOff only fires once
    // selectedStepId is already the off-step — binary off is deferred too long.
    it('sends onoff=false immediately, without waiting to reach off-step (Regression 5.1)', async () => {
      const snapshot = [
        {
          id: 'dev-1',
          name: 'Tank',
          binaryCapabilityId: 'onoff',
          canSetControl: true,
          available: true,
          binaryControl: { on: true }, // binary still on
        },
      ];
      const { executor, deviceManager } = buildExecutor(undefined, snapshot);

      // Device is planned to shed with turn_off. It is currently at a non-off step.
      // The contract says onoff=false must be sent as part of the turn_off action,
      // not only after the step has already stepped down to the off-step.
      await executor.applyPlanActions(buildExecutionPlan(steppedPlan({
        currentState: 'on' as const,
        plannedState: 'shed',
        boostActive: false,
        shedAction: 'turn_off',
        selectedStepId: 'low', // NOT at off-step
        desiredStepId: 'off',  // intended lowest step (per contract)
      })));

      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
    });
  });

  // The charger re-shed cooldown deadlock (prod 2026-07-26): a held stepped EV
  // charger got a real `evcharger_charging=false` write on every rebuild (the
  // already-matched skip is disabled for chargers), and every write restamped
  // the GLOBAL shed cooldown via `recordShedActuation` — freezing every restore
  // in the house. These pin the two independent halves of the fix at the
  // applyPlanActions level.
  describe('charger shed re-assert (cooldown-freeze P0, prod 2026-07-26)', () => {
    const trustedOffObservation = {
      valid: true as const,
      capabilityId: 'evcharger_charging',
      observedValue: false,
      observedCapabilityIds: ['evcharger_charging'],
      observedAtMs: 1,
      source: 'device_update' as const,
    };
    const chargerSnapshot = (overrides: Record<string, unknown>) => ([{
      id: 'dev-1',
      expectedPowerKw: 1,
      name: 'Elbillader',
      binaryCapabilityId: 'evcharger_charging',
      canSetControl: true,
      available: true,
      controlModel: 'stepped_load' as const,
      steppedLoadProfile: steppedProfile,
      targets: [],
      ...overrides,
    }]);
    const chargerShedPlan = () => steppedPlan({
      name: 'Elbillader',
      currentState: 'off' as const,
      plannedState: 'shed',
      boostActive: false,
      shedAction: 'turn_off',
      binaryCapabilityId: 'evcharger_charging',
      selectedStepId: 'low',
      desiredStepId: 'off',
      reason: CAPACITY_REASON,
    });

    it('skips the off-write when the resolved binary state is already off', async () => {
      const state = createPlanEngineState();
      const { executor, deviceManager } = buildExecutor(state, chargerSnapshot({
        binaryControl: { on: false },
        binaryControlObservation: trustedOffObservation,
      }));

      await executor.applyPlanActions(buildExecutionPlan(chargerShedPlan()));

      expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'evcharger_charging', false);
      expect(state.restoreBackoff.lastInstabilityMs).toBeNull();
      expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    });

    it('skips off for a paused charger when the binary command axis is already off', async () => {
      const state = createPlanEngineState();
      const { executor, deviceManager } = buildExecutor(state, chargerSnapshot({
        binaryControl: { on: false },
        binaryControlObservation: trustedOffObservation,
      }));

      await executor.applyPlanActions(buildExecutionPlan(chargerShedPlan()));

      expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'evcharger_charging', false);
      expect(state.restoreBackoff.lastInstabilityMs).toBeNull();
      expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    });

    it('stamps the shed cooldown for a real shed of a charging charger', async () => {
      const state = createPlanEngineState();
      const { executor, deviceManager } = buildExecutor(state, chargerSnapshot({
        binaryControl: { on: true },
        binaryControlObservation: { ...trustedOffObservation, observedValue: true },
      }));

      await executor.applyPlanActions(buildExecutionPlan(chargerShedPlan()));

      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'evcharger_charging', false);
      const pending = state.pendingBinaryCommands['dev-1'];
      syncPendingBinaryCommands(
        createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        [{
          id: 'dev-1', name: 'Charger',
          binaryCommandConfirmation: {
            state: 'observed', observedValue: false, observedAtMs: pending.startedMs + 1,
          },
        }],
        'device_update',
        (params) => executor.handleConfirmedBinaryCommand(params),
      );
      expect(typeof state.restoreBackoff.lastInstabilityMs).toBe('number');
      expect(typeof state.actuation.lastDeviceShedMs['dev-1']).toBe('number');
    });

    it('records a hold\u2019s turn-off as a release, not a capacity shed', async () => {
      // A smart task's deferred hour (or "Only PELS starts this device") is a planning
      // decision, not capacity pressure: the same off-write must not start the shed
      // cooldown or note instability, which would hold every other off device in the
      // home at each hour a task defers (owner ruling, 2026-09-25).
      const state = createPlanEngineState();
      const { executor, deviceManager } = buildExecutor(state, chargerSnapshot({
        binaryControl: { on: true },
        binaryControlObservation: { ...trustedOffObservation, observedValue: true },
      }));
      const plan = chargerShedPlan();
      plan.devices[0] = { ...plan.devices[0], nonCapacityHoldShed: true };

      await executor.applyPlanActions(buildExecutionPlan(plan));

      expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'evcharger_charging', false);
      const pending = state.pendingBinaryCommands['dev-1'];
      syncPendingBinaryCommands(
        createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        [{
          id: 'dev-1', name: 'Charger',
          binaryCommandConfirmation: {
            state: 'observed', observedValue: false, observedAtMs: pending.startedMs + 1,
          },
        }],
        'device_update',
        (params) => executor.handleConfirmedBinaryCommand(params),
      );
      expect(state.restoreBackoff.lastInstabilityMs).toBeNull();
      expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    });

    it('skips off from the resolved binary state even without observation metadata', async () => {
      // Planner inputs are already producer-resolved. Missing observation
      // metadata does not turn a strict `binaryControl.on === false` into an
      // unknown value or justify a redundant write.
      const state = createPlanEngineState();
      const { executor, deviceManager } = buildExecutor(state, chargerSnapshot({
        binaryControl: { on: false },
      }));

      await executor.applyPlanActions(buildExecutionPlan(chargerShedPlan()));

      expect(deviceManager.setCapability).not.toHaveBeenCalledWith('dev-1', 'evcharger_charging', false);
      expect(state.restoreBackoff.lastInstabilityMs).toBeNull();
      expect(state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    });
  });
});

test('applies an admitted vehicle handoff on a stable charger step', async () => {
  const step = { id: '6a', planningCurrentA: 6, planningPowerW: 1380 };
  const profile = { steps: [{ id: 'off', planningPowerW: 0 }, step] };
  const handoff = { kind: 'charger_current_handoff' as const, deviceId: 'charger',
    step, accountedDrawKw: 1.15 };
  const apply = vi.fn<Actuator['apply']>().mockResolvedValue({ kind: handoff.kind, requested: true });
  const state = createPlanEngineState();
  const { executor } = buildExecutor(state, [{
    id: 'charger', name: 'Charger', isEvCharger: true, available: true, canSetControl: true,
    evChargingState: 'plugged_in_charging', binaryCapabilityId: 'evcharger_charging', binaryControl: { on: true },
    steppedLoadProfile: profile, reportedStepId: step.id, reportedStepPowerW: step.planningPowerW,
  }], {
    actuator: { canTurnOnDevice: () => true, resolveTemperatureTarget: (_id, value) => value, apply,
      hasChargerCurrentHandoff: () => true },
  });
  const device = steppedPlanDevice({
    id: 'charger', name: 'Charger', isEvCharger: true, currentState: 'on', plannedState: 'keep',
    controllable: true, binaryControl: { on: true }, binaryCapabilityId: 'evcharger_charging',
    steppedLoadProfile: profile, selectedStepId: step.id, desiredStepId: step.id, reportedStepId: step.id,
  });
  const plan = buildExecutionPlan({
    meta: buildPlanMeta({ totalKw: 3, softLimitKw: 5, headroomKw: 2 }),
    devices: [{ ...device, admittedChargerCurrentHandoff: handoff }],
    chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [],
  });
  expect(executor.hasStablePlanActuation(plan)).toBe(true);
  await expect(executor.applyPlanActions(plan)).resolves.toMatchObject({ commandRequestCount: 1 });
  expect(apply).toHaveBeenCalledExactlyOnceWith(handoff);
});

describe('PlanExecutor appliance starts', () => {
  it('keeps room for an appliance start as for a last-resort start, and holds restores until the meter reads after it', () => {
    const state = createPlanEngineState();
    const { executor } = buildExecutor(state);
    const atMs = 1_800_000_000_000;
    executor.recordApplianceStart({ deviceId: 'dw', maximumW: 2000, atMs });
    expect(state.actuation.lastRestoreMs).toBe(atMs);
    expect(state.actuation.readRestoreDrawEvidence()).toContainEqual(expect.objectContaining({
      deviceId: 'dw', restoredAtMs: atMs,
      lastResortReserve: { maximumW: 2000, untilMs: atMs + state.restoreBackoff.restoreCooldownMs },
    }));
    const heater = buildPlanDevice({
      id: 'heater', priority: 2, currentOn: false, currentDrawKw: 0, expectedPowerKw: 1,
      control: { managed: true, commandAuthority: true }, commandableNow: true, shedAction: 'turn_off',
    });
    const restoreAfter = (nowTs: number, measurementTs: number) => applyRestorePlanForSpec({
      planDevices: [heater], context: buildPlanContextFixture({ nowTs }),
      power: buildMeasuredPower({ headroomKw: 7, capacityHeadroomKw: 7 }), state, sheddingActive: false,
      deps: {
        getShedBehavior: () => ({ action: 'turn_off' }),
        powerTracker: partialDouble<PowerTrackerState>({ lastTimestamp: measurementTs }),
        temperatureSetpoints: new Map(), structuredLog: testLogger,
      },
    }).planDevices[0];
    // Past the cooldown, but no reading since the start: the heater waits.
    const pastCooldown = atMs + state.restoreBackoff.restoreCooldownMs + 1;
    expect(buildPlannedBinaryCommand(restoreAfter(pastCooldown, atMs - 1)!)).toBeUndefined();
    expect(buildPlannedBinaryCommand(restoreAfter(pastCooldown, pastCooldown)!)).toMatchObject({ desiredOn: true });
  });
});
