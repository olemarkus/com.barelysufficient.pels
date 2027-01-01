import type CapacityGuard from '../../lib/power/capacityGuard';
import { NO_STORAGE_RELIEF } from '../../lib/plan/battery/storageRelief';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { NO_SHEDDING_OUTCOME } from '../../lib/plan/planState';
import { isReliefExhausted, reportShortfallToGuard } from '../../lib/plan/shedding/shortfallVerdict';
import type { PlanSheddingResult, SheddingDeps } from '../../lib/plan/shedding/types';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { buildMeasuredPower, buildPlanContextFixture } from '../utils/planContextPowerFixture';
import { buildPlanInputDevice } from '../utils/planTestUtils';
import { testLogger } from '../utils/testLogger';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../../lib/ports/controlCommandConfirmation';

const guardDouble = () => ({
  recordPlanVerdict: vi.fn().mockResolvedValue(undefined),
  recordCompletePeriodReading: vi.fn().mockResolvedValue(undefined),
  recordShortfallUnavailable: vi.fn(),
}) as unknown as CapacityGuard;

/** A selection that re-asserts an earlier shed of `deviceId` and decides nothing new. */
const heldSelection = (deviceId: string): PlanSheddingResult => ({
  shedSet: new Set([deviceId]),
  shedReasons: new Map(),
  shedStepTargets: new Map(),
  storageSetpoints: new Map(),
  outcome: NO_SHEDDING_OUTCOME,
  pendingReliefKw: 0,
});

// Over the hard-cap threshold with the only managed device already limited: the
// verdict is "nothing left" either way. Whether it is also "out of options"
// turns on whether that limit has landed.
describe('reportShortfallToGuard', () => {
  it('suppresses incidents while the first Belgian quarter is incomplete', async () => {
    const state = createPlanEngineState();
    const capacityGuard = guardDouble();

    await reportShortfallToGuard(
      buildPlanContextFixture({ shortfallThresholdKw: 0,
        capacityPeriodMinutes: 15,
        capacityPeriodCoverageComplete: false,
        devices: [],
      }),
      buildMeasuredPower({ drawKw: 1, headroomKw: -1, capacityBreached: true }),
      state,
      heldSelection('missing'),
      {
        structuredLog: testLogger,
        capacityGuard,
        powerTracker: {},
        pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        getShedBehavior: () => ({ action: 'turn_off' }),
      },
      NO_STORAGE_RELIEF,
    );

    expect(capacityGuard.recordShortfallUnavailable).toHaveBeenCalledOnce();
    expect(capacityGuard.recordPlanVerdict).not.toHaveBeenCalled();
    expect(capacityGuard.recordCompletePeriodReading).not.toHaveBeenCalled();
  });

  it('restores threshold authority from a complete-period reading', async () => {
    const state = createPlanEngineState();
    const capacityGuard = guardDouble();

    await reportShortfallToGuard(
      buildPlanContextFixture({ shortfallThresholdKw: 5, devices: [] }),
      buildMeasuredPower({ drawKw: 4, headroomKw: 1, capacityBreached: false }),
      state,
      heldSelection('missing'),
      {
        structuredLog: testLogger,
        capacityGuard,
        powerTracker: {},
        pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        getShedBehavior: () => ({ action: 'turn_off' }),
      },
      NO_STORAGE_RELIEF,
    );

    expect(capacityGuard.recordCompletePeriodReading).toHaveBeenCalledWith(4, 5);
    expect(capacityGuard.recordPlanVerdict).not.toHaveBeenCalled();
  });

  it('reports shed relief in flight while the limit PELS sent is unconfirmed', async () => {
    const state = createPlanEngineState();
    state.pendingBinaryCommands.heater = { dispatchState: 'accepted', desired: false, startedMs: Date.now() - 5_000 , confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS};
    const capacityGuard = guardDouble();

    await reportShortfallToGuard(
      buildPlanContextFixture({ shortfallThresholdKw: 5,
        devices: [buildPlanInputDevice({ id: 'heater', currentDrawKw: 2, binaryControl: { on: true }, controllable: true })],
      }),
      buildMeasuredPower({ drawKw: 7, headroomKw: -2, capacityBreached: true }),
      state,
      heldSelection('heater'),
      {
        structuredLog: testLogger,
        capacityGuard,
        powerTracker: { lastTimestamp: 100 } as PowerTrackerState,
        pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        getShedBehavior: () => ({ action: 'turn_off' }),
      },
      NO_STORAGE_RELIEF,
    );

    expect(capacityGuard.recordPlanVerdict).toHaveBeenCalledWith(7, 5, expect.objectContaining({
      remainingActionableControlledLoad: false,
      shedReliefInFlight: true,
    }));
  });

  it('reports none in flight once the limit has landed', async () => {
    const state = createPlanEngineState();
    const capacityGuard = guardDouble();

    await reportShortfallToGuard(
      buildPlanContextFixture({ shortfallThresholdKw: 5,
        devices: [buildPlanInputDevice({ id: 'heater', currentDrawKw: 0, binaryControl: { on: false }, controllable: true })],
      }),
      buildMeasuredPower({ drawKw: 7, headroomKw: -2, capacityBreached: true }),
      state,
      heldSelection('heater'),
      {
        structuredLog: testLogger,
        capacityGuard,
        powerTracker: { lastTimestamp: 100 } as PowerTrackerState,
        pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        getShedBehavior: () => ({ action: 'turn_off' }),
      },
      NO_STORAGE_RELIEF,
    );

    expect(capacityGuard.recordPlanVerdict).toHaveBeenCalledWith(7, 5, expect.objectContaining({
      remainingActionableControlledLoad: false,
      shedReliefInFlight: false,
    }));
  });

  it('reports relief in flight while the reading has not yet shown a shed that landed', async () => {
    const state = createPlanEngineState();
    const capacityGuard = guardDouble();

    await reportShortfallToGuard(
      buildPlanContextFixture({ shortfallThresholdKw: 5,
        devices: [buildPlanInputDevice({ id: 'heater', currentDrawKw: 0, binaryControl: { on: false }, controllable: true })],
      }),
      buildMeasuredPower({ drawKw: 7, headroomKw: -2, capacityBreached: true }),
      state,
      // The heater's own meter reads it off; the main meter still carries its 2 kW.
      { ...heldSelection('heater'), pendingReliefKw: 2 },
      {
        structuredLog: testLogger,
        capacityGuard,
        powerTracker: { lastTimestamp: 100 } as PowerTrackerState,
        pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        getShedBehavior: () => ({ action: 'turn_off' }),
      },
      NO_STORAGE_RELIEF,
    );

    expect(capacityGuard.recordPlanVerdict).toHaveBeenCalledWith(7, 5, expect.objectContaining({
      remainingActionableControlledLoad: false,
      shedReliefInFlight: true,
    }));
  });

  it('counts a shed whose command the store has in flight in the plan-input summary', async () => {
    const state = createPlanEngineState();
    // In flight per the executor's command store: the plan input carries no
    // binary command state of its own.
    state.pendingBinaryCommands.shed = { dispatchState: 'accepted', desired: false, startedMs: Date.now() - 5_000,
      confirmationWindowMs: CONTROL_COMMAND_CONFIRMATION_MS };
    const capacityGuard = guardDouble();

    await reportShortfallToGuard(
      buildPlanContextFixture({ shortfallThresholdKw: 5,
        devices: [
          buildPlanInputDevice({ id: 'shed', currentDrawKw: 0, binaryControl: { on: true }, controllable: true }),
          buildPlanInputDevice({ id: 'running', currentDrawKw: 1, binaryControl: { on: true }, controllable: true }),
        ],
      }),
      buildMeasuredPower({ drawKw: 6, headroomKw: -1, capacityBreached: true }),
      state,
      heldSelection('shed'),
      {
        structuredLog: testLogger,
        capacityGuard,
        powerTracker: { lastTimestamp: 100 } as PowerTrackerState,
        pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        getShedBehavior: () => ({ action: 'turn_off' }),
      },
      NO_STORAGE_RELIEF,
    );

    expect(capacityGuard.recordPlanVerdict).toHaveBeenCalledWith(6, 5, expect.objectContaining({
      remainingActionableControlledLoad: true,
      controlledDevices: 2,
      plannedShedDevices: 1,
      pendingPlannedShedDevices: 1,
      activePlannedShedDevices: 1,
      activeControlledDevices: 2,
      zeroDrawControlledDevices: 1,
      pendingControlledDevices: 1,
      summarySource: 'plan_input',
    }));
  });
});

describe('isReliefExhausted', () => {
  const verdict = ({
    devices = [], drawKw = 7, gridTargetKw = 5, selection = {}, incidentActive = false,
    shedBehavior = { action: 'turn_off' }, prepare,
  }: {
    devices?: ReturnType<typeof buildPlanInputDevice>[];
    drawKw?: number;
    gridTargetKw?: number;
    selection?: Partial<PlanSheddingResult>;
    incidentActive?: boolean;
    shedBehavior?: ReturnType<SheddingDeps['getShedBehavior']>;
    prepare?: (state: ReturnType<typeof createPlanEngineState>) => void;
  }): boolean => {
    const state = createPlanEngineState();
    prepare?.(state);
    const overKw = drawKw - gridTargetKw;
    return isReliefExhausted(
      buildPlanContextFixture({
        devices, shortfallThresholdKw: 50, gridImportTargetKw: gridTargetKw, softLimit: gridTargetKw, softLimitSource: 'grid',
      }),
      buildMeasuredPower({ drawKw, headroomKw: -overKw, gridHeadroomKw: -overKw, gridBreached: overKw > 0 }),
      state,
      {
        shedSet: new Set(), shedReasons: new Map(), shedStepTargets: new Map(), storageSetpoints: new Map(),
        outcome: NO_SHEDDING_OUTCOME, pendingReliefKw: 0, ...selection,
      },
      {
        structuredLog: testLogger,
        capacityGuard: { isShortfallAlertConditionActive: () => incidentActive } as unknown as CapacityGuard,
        powerTracker: { lastTimestamp: 100 } as PowerTrackerState,
        pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
        getShedBehavior: () => shedBehavior,
      },
      NO_STORAGE_RELIEF,
    );
  };
  const heater = (currentDrawKw: number, on = true) => (
    buildPlanInputDevice({ id: 'heater', currentDrawKw, binaryControl: { on }, controllable: true })
  );

  it('is never so under the limit', () => {
    expect(verdict({ drawKw: 4 })).toBe(false);
  });

  it('is so once nothing managed draws power, whether it is switched on or not', () => {
    expect(verdict({})).toBe(true);
    expect(verdict({ devices: [heater(0, false)] })).toBe(true);
    expect(verdict({ devices: [heater(0)] })).toBe(true);
  });

  it('is not so while a device can still be turned down', () => {
    expect(verdict({ devices: [heater(2)] })).toBe(false);
  });

  it('is not so while a shed has yet to show on the meter', () => {
    expect(verdict({ devices: [heater(0, false)], selection: { shedSet: new Set(['heater']), pendingReliefKw: 2 } })).toBe(false);
  });

  it('follows an active hard-cap incident, whatever else is left', () => {
    const scene = { devices: [heater(2)], incidentActive: true, drawKw: 60, gridTargetKw: 55 };
    expect(verdict(scene)).toBe(true);
    expect(verdict({ ...scene, incidentActive: false })).toBe(false);
  });
});
