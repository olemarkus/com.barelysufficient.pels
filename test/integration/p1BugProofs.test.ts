import { NO_CHARGING_PHASE_OWNER } from '../../lib/ports/chargingPhases';
import { buildExecutionPlan } from '../../lib/plan/planExecutionProjection';
import { createTestPlanExecutor } from '../utils/planEngineStateFixture';
import { NO_INVERTER_EXECUTION } from '../../lib/ports/inverterControl';
import { withDeviceConfiguration, buildInitialPlanDevicesForSpec } from '../utils/planTestUtils';
import { NO_STORAGE_RELIEF } from '../../lib/plan/battery/storageRelief';
import { recordPowerSampleForApp } from '../../lib/power/sampleIngest';
import type CapacityGuard from '../../lib/power/capacityGuard';
import type { PlanExecutorDeps } from '../../lib/executor/planExecutor';
import type { MeteredPlanInputDevice, PlanInputDevice } from '../../lib/plan/planTypes';
import { isMeteredPlanDevice } from '../../lib/plan/planMeteredDevice';
import { withBinaryDiscriminant } from '../../lib/plan/planTypes';
import { getHighestKnownPowerKw } from '../../lib/observer/observedPower';
import { getOffDevices, getSteppedRestoreCandidates } from '../../lib/plan/restore/devices';
import { estimateRestorePower } from '../../lib/plan/restore/accounting';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { createDeviceActuator } from '../../lib/actuator/deviceActuator';
import { resolveSheddingLatch } from '../../lib/plan/shedding/sheddingLatch';
import { reportShortfallToGuard } from '../../lib/plan/shedding/shortfallVerdict';
import { NO_SHEDDING_OUTCOME } from '../../lib/plan/planState';
import type { PendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { buildMeasuredPower, buildPlanContextFixture } from '../utils/planContextPowerFixture';
import { partialDouble } from '../helpers/partialDouble';
import { sumControlledUsageKwFor } from '../../lib/power/usageAttribution';
import {
  buildPlanDevice,
  buildPlanMeta,
  steppedInputDevice,
  steppedPlanDevice,
  withFixtureResidualKw,
  fixtureControlPosture,
} from '../utils/planTestUtils';
import { withGetSnapshotByDeviceId } from '../utils/deviceObservationMock';
import { fixtureDeviceReason } from '../utils/deviceReasonTestUtils';
import { deviceSurfacesFixture } from '../utils/deviceSnapshotFixture';
import { noStorageTransport } from '../helpers/storageTransportStub';
import { testLogger } from '../utils/testLogger';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';

const buildPlanningContext = (devices: ReturnType<typeof steppedInputDevice>[]) => buildPlanContextFixture({
  nowTs: Date.UTC(2025, 0, 1, 0, 0, 0),
  gridImportLimitKw: null,
  gridImportTargetKw: null,
  devices,
  temperatureSetpoints: new Map(),
  hourBucketKey: '2025-01-01T00',
  hourUsedKWh: 0,
  capacityPeriodMinutes: 60 as const,
  capacityPeriodCoverageComplete: true,
  softLimit: 5,
  capacitySoftLimit: 5,
  dailySoftLimit: null,
  budgetPaceKw: null,
  projectedExemptKw: null,
  softLimitSource: 'capacity' as const,
  budgetKWh: 0,
  usedKWh: 0,
  minutesRemaining: 60,
});

const buildExecutor = (snapshot: Array<Record<string, unknown>>) => {
  const deviceManager = withGetSnapshotByDeviceId({
    getSnapshot: vi.fn().mockReturnValue(snapshot),
    setCapability: vi.fn().mockResolvedValue(undefined),
  });
  const state = createPlanEngineState();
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
    // This proof never drives a step write; supply an actuator over the device
    // manager's writes so the executor's stepped binding has a seam to call.
      actuator: createDeviceActuator({
requestCarWake: async () => false,
requestChargingPhaseControl: async () => false,
requestProductionControl: async () => { throw new Error('Unexpected inverter control'); },
requestTargetPowerControlClaim: async () => ({ kind: 'not_sent' as const }),
        canTurnOnDevice: () => true,
        resolveTemperatureTarget: (_deviceId, desired) => desired,
        requestSteppedLoadStep: async () => ({ requested: false, reason: 'command_unavailable' }),
        ...noStorageTransport,
      requestBinaryControl: async (deviceId, desired) => {
        await deviceManager.setCapability(deviceId, 'onoff', desired);
        return undefined;
      },
      requestTemperatureTarget: async (_deviceId, desired) => desired,
    }),
    getPowerTracker: () => ({}),
    getCapacityPaceKw: () => 9.5,
    getShortfallThresholdKw: () => 0,
    getCapacityDryRun: () => false,
    getOperatingMode: () => 'Home',
    steppedCommandStore: { recordNativeStepRejection: vi.fn(), retainNativeStepRejections: vi.fn() },
    retireStepDown: vi.fn(),
    markSteppedLoadDesiredStepIssued: vi.fn(),
    trackFlowStepAttempt: vi.fn(),
    syncLivePlanStateAfterTargetActuation: vi.fn(),
    getSteppedLoadCommandSession: () => ({
      hasPriorStepCommand: false,
      stepCommandPending: false,
      unansweredStepCommands: { kind: 'none' as const },
    }),
    pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
    storageLane: { kind: 'none' },
    inverterLane: NO_INVERTER_EXECUTION,
  };
  return {
    executor: createTestPlanExecutor(deps, state),
    deviceManager,
  };
};

describe('P1 bug proofs', () => {
  it('separates what an off device will draw when restored from what it is drawing now', () => {
    // The original proof asserted these were the SAME number — live usage equal to
    // the highest known configured demand. That is the defect: an off device
    // measuring a true 0 W was booked at its nameplate, and `sampleIngest` wrote
    // that into the persisted managed/background split. Restore admission still
    // reserves the configured demand (it is about to be switched on); live usage
    // reports the meter.
    const device = buildPlanDevice({
      currentState: 'off',
      plannedState: 'keep',
      boostActive: false,
      currentDrawKw: 0,
      expectedPowerKw: 2,
      planningPowerKw: 4,
    });

    const highestKnown = getHighestKnownPowerKw(device)?.kw ?? 0;
    expect(estimateRestorePower(device)).toBe(highestKnown);
    expect(sumControlledUsageKwFor([device], (item) => item.control.commandAuthority)).toBe(0);
  });

  it('keeps shedding active after a single sample just above the restore margin', () => {
    const state = createPlanEngineState();
    const inOvershoot = { actionable: true, shedActionable: true };
    const clear = { actionable: false, shedActionable: false };

    // The latch is threaded build to build, so the proof is that a single
    // sample 0.21 kW above the restore margin — short of the 0.4 kW clear
    // threshold — does not release it.
    state.sheddingActive = resolveSheddingLatch(buildPlanContextFixture(), buildMeasuredPower({ headroomKw: -0.05 }), state, inOvershoot, new Set());
    expect(state.sheddingActive).toBe(true);

    state.sheddingActive = resolveSheddingLatch(buildPlanContextFixture(), buildMeasuredPower({ headroomKw: 0.21 }), state, clear, new Set());
    expect(state.sheddingActive).toBe(true);

    state.sheddingActive = resolveSheddingLatch(buildPlanContextFixture(), buildMeasuredPower({ headroomKw: -0.05 }), state, inOvershoot, new Set());
    expect(state.sheddingActive).toBe(true);
  });

  it('passes the in-flight shed summary to shortfall logging', async () => {
    const capacityGuard = {
      recordPlanVerdict: vi.fn().mockResolvedValue(undefined),
      recordReading: vi.fn().mockResolvedValue(undefined),
      recordCompletePeriodReading: vi.fn().mockResolvedValue(undefined),
    } as unknown as CapacityGuard;
    const state = createPlanEngineState();
    const context = buildPlanContextFixture({
      shortfallThresholdKw: 5,
      devices: [
        withBinaryDiscriminant(withFixtureResidualKw({
          available: true,
          id: 'shed',
          expectedPowerKw: 1, expectedPowerSource: 'default',
          name: 'Shed',
          commandableNow: true,
          objectiveSessionInactive: false, waitingForCarAssociation: false,
          boostSupported: false,
          boostRequested: false,
          hasStandingDemand: true,
          surplusTracking: false,
          confirmedNotDrawing: false,
          targets: [],
          binaryControl: { on: true },
          currentOn: true,
          control: fixtureControlPosture({ controllable: true }),
          binaryCapabilityId: 'onoff',
          currentDrawKw: 0,
          deviceType: 'onoff',
          isEvCharger: false,
          isBatteryOrSolar: false,
        })) as PlanInputDevice,
        withBinaryDiscriminant(withFixtureResidualKw({
          available: true,
          currentDrawKw: 1,
          id: 'stale',
          expectedPowerKw: 1, expectedPowerSource: 'default',
          name: 'Stale',
          commandableNow: true,
          objectiveSessionInactive: false, waitingForCarAssociation: false,
          boostSupported: false,
          boostRequested: false,
          hasStandingDemand: true,
          surplusTracking: false,
          confirmedNotDrawing: false,
          targets: [],
          binaryControl: { on: true },
          currentOn: true,
          control: fixtureControlPosture({ controllable: true }),
          binaryCapabilityId: 'onoff',
          deviceType: 'onoff',
          isEvCharger: false,
          isBatteryOrSolar: false,
        })) as PlanInputDevice,
      ],
      softLimitSource: 'capacity',
    });

    await reportShortfallToGuard(
      context,
      buildMeasuredPower({ drawKw: 6, headroomKw: -1, capacityBreached: true }),
      state,
      {
        shedSet: new Set(['shed']),
        shedReasons: new Map(),
        shedStepTargets: new Map(),
        storageSetpoints: new Map(),
        outcome: NO_SHEDDING_OUTCOME,
        pendingReliefKw: 0,
      },
      {
        structuredLog: testLogger,
        capacityGuard,
        powerTracker: { lastTimestamp: 100 } as PowerTrackerState,
        getShedBehavior: () => ({ action: 'turn_off' }),
        // In flight per the executor's command store, not per a field on the
        // device: the plan-input seam does not carry binary command state.
        pendingBinaryCommandStore: partialDouble<PendingBinaryCommandStore>({
          hasActiveCommand: (deviceId: string) => deviceId === 'shed',
          hasActiveTurnOff: () => false,
        }),
      },
      NO_STORAGE_RELIEF,
    );

    expect(capacityGuard.recordPlanVerdict).toHaveBeenCalledWith(6, 5, expect.objectContaining({
      remainingActionableControlledLoad: true,
      controlledDevices: 2,
      plannedShedDevices: 1,
      pendingPlannedShedDevices: 1,
      activePlannedShedDevices: 1,
      // The 'stale' device is trusted-on via its latched binary state, so it counts active.
      activeControlledDevices: 2,
      zeroDrawControlledDevices: 1,
      pendingControlledDevices: 1,
      summarySource: 'plan_input',
    }));
  });

  // Behaviour change (resolved-control refactor): binary/stepped devices have no
  // 'unknown' on/off state. With no off-evidence the device resolves to
  // `currentOn: true` and the label `on`, so the stepped device at an active step
  // below its top is an eligible step-up restore candidate.
  it('treats stepped devices with no off-evidence as on for restore eligibility', () => {
    const devices = [
      buildPlanDevice({
        id: 'binary',
        name: 'Binary heater',
        currentState: 'on',
        plannedState: 'keep',
        boostActive: false,
      }),
      steppedPlanDevice({
        id: 'stepped',
        name: 'Tank',
        currentState: 'on',
        plannedState: 'keep',
        boostActive: false,
        steppedLoadProfile: {
          steps: [
            { id: 'off', planningPowerW: 0 },
            { id: 'low', planningPowerW: 1250 },
            { id: 'max', planningPowerW: 3000 },
          ],
        },
        selectedStepId: 'low',
        desiredStepId: 'low',
      }),
    ];

    expect(getOffDevices(devices)).toHaveLength(0);
    expect(getSteppedRestoreCandidates(devices)).toHaveLength(1);
  });

  it('uses the same controlled/uncontrolled split in planning and power tracking for stepped off-step devices', async () => {
    let tracker = {};
    const rawDevice = withBinaryDiscriminant({
      ...steppedInputDevice({
        id: 'dev-step',
        name: 'Tank',
        selectedStepId: 'off',
        currentState: 'off',
        expectedPowerKw: 1.25,
        // Parked at its off step and drawing nothing — its own meter says so.
        currentDrawKw: 0,
      }),
      binaryControl: { on: false },
      currentOn: false,
    }) as MeteredPlanInputDevice;

    const planState = createPlanEngineState();
    const [planDevice] = buildInitialPlanDevicesForSpec({
      context: buildPlanningContext([rawDevice]),
      state: planState,
      deps: {
        getInferredSurplusKw: () => 0,
        getShedBehavior: () => ({ action: 'set_step' }),
        getPriceOptimizationSettings: () => ({}),
        pendingBinaryCommandStore: createPendingBinaryCommandStore(planState.pendingBinaryCommands, fixedConfirmationWindows),
      },
    });

    if (!isMeteredPlanDevice(planDevice)) throw new Error('fixture: the stepped device has a power reading');
    const plannerControlledKw = sumControlledUsageKwFor(
      [planDevice],
      (device) => device.control.commandAuthority,
    );
    await recordPowerSampleForApp({
      generationSegments: [],
      currentPowerW: 1250,
      nowMs: Date.UTC(2025, 0, 1, 0, 0, 0),
      timeZone: 'UTC',
      capacitySettings: { limitKw: 10, marginKw: 0.2, periodMinutes: 60 },
      getDeviceSurfaces: () => [deviceSurfacesFixture(rawDevice)],
      readTaskBudgetExemptDeviceIds: () => new Set(),
      getPowerTracker: () => tracker,
      updateObjectiveProfiles: ({ state }) => state,
      schedulePlanRebuild: vi.fn().mockResolvedValue(undefined),
      saveState: (nextState) => {
        tracker = nextState;
      },
    });

    // The proof is AGREEMENT between the two paths: the planner's managed sum and
    // the power tracker's split must describe this device the same way. The tank
    // is off and drawing nothing, so it contributes 0 to managed usage and the
    // whole 1.25 kW house reading lands in background — where it belongs.
    expect(plannerControlledKw).toBeCloseTo(
      ((tracker as { lastControlledPowerW?: number }).lastControlledPowerW ?? 0) / 1000,
      6,
    );
    expect(1.25 - plannerControlledKw).toBeCloseTo(
      ((tracker as { lastUncontrolledPowerW?: number }).lastUncontrolledPowerW ?? 0) / 1000,
      6,
    );
  });

  it('uses raw onoff state, not stale currentState, when deciding whether a shed device still needs an off command', async () => {
    const { executor, deviceManager } = buildExecutor([{
      id: 'dev-1',
      name: 'Heater',
      binaryCapabilityId: 'onoff',
      canSetControl: true,
      available: true,
      binaryControl: { on: true },
      currentOn: true,
    }]);

    await executor.applyPlanActions(buildExecutionPlan({
      meta: buildPlanMeta({
        totalKw: 5,
        softLimitKw: 4,
        headroomKw: -1}),
      devices: [buildPlanDevice({
        id: 'dev-1',
        name: 'Heater',
        currentState: 'off',
        plannedState: 'shed',
        boostActive: false,
        currentTarget: 21,
        currentTemperature: 21,
        plannedTarget: 21,
        binaryCapabilityId: 'onoff',
        reason: fixtureDeviceReason('shed due to capacity'),
      })],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }));

    expect(deviceManager.setCapability).toHaveBeenCalledWith('dev-1', 'onoff', false);
  });
});
