import {
  buildPlanCapacityStateSummary,
  buildPublishedPlanCapacityStateSummary,
  buildPlanDebugSummaryEvent,
  buildPlanDebugSummarySignatureFromEvent,
} from '../../lib/plan/planLogging';
import { planActionsEqual, planDetailsEqual } from '../../lib/plan/planChangeComparison';
import type { DevicePlan } from '../../lib/plan/planTypes';
import { fixtureDeviceReason, insufficientHeadroomFixtureReason } from '../utils/deviceReasonTestUtils';
import { buildPlanDevice, buildPlanMeta, buildUnmeasuredPlanMeta, fixtureControlPosture } from '../utils/planTestUtils';
import type { ShedReleasePosture } from '../../lib/planContract/releaseIntent';

const r = fixtureDeviceReason;
const KEEP_REASON = r('keep')!;
const CAPACITY_REASON = r('shed due to capacity')!;

const SNAPSHOT_SOURCE = { summarySource: 'plan_snapshot', summarySourceAtMs: 1234 } as const;

describe('plan logging helpers', () => {
  it.each<[ShedReleasePosture, ShedReleasePosture]>([
    [{ kind: 'target_value', target: 15 }, { kind: 'target_value', target: 18 }],
    [{ kind: 'binary_off' }, { kind: 'target_value', target: 15 }],
    [{ kind: 'step', stepId: 'low' }, { kind: 'step', stepId: 'mid' }],
  ])('changes the planned actions when only the release posture changes', (before, after) => {
    const device = buildPlanDevice({ deferredReleaseIntent: { kind: 'shed_release', posture: before } });
    const plan: DevicePlan = { meta: buildPlanMeta(), devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] };
    const changed: DevicePlan = {
      ...plan,
      devices: [{ ...device, deferredReleaseIntent: { kind: 'shed_release', posture: after } }],
    };
    expect(planActionsEqual(changed, plan)).toBe(false);
  });

  it('keeps the planned actions when only the observed setpoint behind a target command moves', () => {
    const heater = {
      id: 'dev-1', deviceType: 'temperature' as const, currentTarget: 18, currentTemperature: 18, plannedTarget: 21,
    };
    const device = buildPlanDevice(heater);
    const plan: DevicePlan = { meta: buildPlanMeta(), devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] };
    const observedMoved: DevicePlan = {
      ...plan,
      devices: [buildPlanDevice({ ...heater, currentTarget: 19, recordRestoreOnTargetApply: true })],
    };
    const desiredMoved: DevicePlan = {
      ...plan,
      devices: [buildPlanDevice({ ...heater, plannedTarget: 22 })],
    };
    expect(planActionsEqual(observedMoved, plan)).toBe(true);
    expect(planActionsEqual(desiredMoved, plan)).toBe(false);
  });

  it('keeps the planned actions when only the hold reason over the same planned setpoint changes', () => {
    // A thermostat held at its shed setpoint: under a restore cooldown the planner
    // emits no target command, under insufficient headroom it does, and nothing
    // about the decision moved. Whether a lifted hold still has a drifted setpoint
    // to correct is the drift predicate's question (`executorConvergence.test.ts`).
    const heldAt = (reason: DevicePlan['devices'][number]['reason']) => buildPlanDevice({
      id: 'dev-1', deviceType: 'temperature', currentTarget: 21, currentTemperature: 20, plannedTarget: 15,
      plannedState: 'shed', shedAction: 'set_temperature', shedTemperature: 15, reason,
    });
    const cooldown = heldAt(r('cooldown (restore, 60s remaining)')!);
    const headroom = heldAt(insufficientHeadroomFixtureReason({ needKw: 1, availableKw: 0.2 }));
    expect(cooldown.targetCommand).toBeUndefined();
    expect(headroom.targetCommand).toEqual(expect.objectContaining({ desired: 15 }));
    const planWith = (device: DevicePlan['devices'][number]): DevicePlan => ({
      meta: buildPlanMeta(), devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [],
    });
    expect(planActionsEqual(planWith(headroom), planWith(cooldown))).toBe(true);
  });

  it('counts an absent battery release as a change of actions and details even for an empty plan', () => {
    const empty = { devices: [], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] } as unknown as DevicePlan;
    const released: DevicePlan = {
      ...empty, chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [{ deviceId: 'battery', reason: 'not_admissible' }],
    };
    expect(planActionsEqual(released, empty)).toBe(false);
    expect(planDetailsEqual(released, empty)).toBe(false);
  });
  it('reads a rebuilt copy of the same plan as unchanged', () => {
    const plan = {
      meta: { headroomKw: 0 },
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
      devices: [
        {
          id: 'dev-1',
          name: 'Heater',
          currentDrawKw: 1,
          plannedState: 'keep',
          currentState: 'on',
          reason: KEEP_REASON,
          control: fixtureControlPosture({ controllable: true }),
        },
      ],
    } as unknown as DevicePlan;

    const copy = structuredClone(plan);
    expect(planActionsEqual(copy, plan)).toBe(true);
    expect(planDetailsEqual(copy, plan)).toBe(true);
    const shed = { ...plan, devices: [{ ...plan.devices[0]!, plannedState: 'shed' as const }] };
    expect(planActionsEqual(shed, plan)).toBe(false);
    expect(planDetailsEqual(shed, plan)).toBe(false);
  });

  it('builds capacity state summary counts with stable zero fields', () => {
    const plan = {
      meta: buildUnmeasuredPlanMeta(),
      devices: [
        {
          id: 'shed',
          name: 'Shed',
          plannedState: 'shed',
          binaryControl: { on: true },
          binaryCapabilityId: 'onoff',
          currentOn: true,
          currentState: 'on',
          currentDrawKw: 0,
          binaryCommandPending: true,
          control: fixtureControlPosture({ controllable: true }),
          reason: CAPACITY_REASON,
        },
        {
          id: 'stale',
          name: 'Stale',
          currentDrawKw: 1,
          plannedState: 'keep',
          binaryControl: { on: true },
          binaryCapabilityId: 'onoff',
          currentOn: true,
          currentState: 'unknown',
          control: fixtureControlPosture({ controllable: true }),
          reason: KEEP_REASON,
        },
        {
          id: 'cooldown',
          name: 'Cooldown',
          currentDrawKw: 1,
          plannedState: 'keep',
          binaryControl: { on: true },
          binaryCapabilityId: 'onoff',
          currentOn: true,
          currentState: 'on',
          reason: r('meter settling (10s remaining)'),
          control: fixtureControlPosture({ controllable: true }),
        },
        {
          id: 'penalty',
          name: 'Penalty',
          currentDrawKw: 1,
          plannedState: 'keep',
          binaryControl: { on: true },
          binaryCapabilityId: 'onoff',
          currentOn: true,
          currentState: 'on',
          reason: r('activation backoff (30s remaining)'),
          control: fixtureControlPosture({ controllable: true }),
        },
        {
          id: 'invariant',
          name: 'Invariant',
          currentDrawKw: 1,
          plannedState: 'keep',
          binaryControl: { on: true },
          binaryCapabilityId: 'onoff',
          currentOn: true,
          currentState: 'on',
          reason: r('shed invariant: low -> max blocked (1 device(s) shed, max step: low)'),
          control: fixtureControlPosture({ controllable: true }),
        },
        {
          id: 'manual',
          name: 'Manual',
          currentDrawKw: 1,
          plannedState: 'keep',
          binaryControl: { on: true },
          binaryCapabilityId: 'onoff',
          currentOn: true,
          currentState: 'on',
          control: fixtureControlPosture({ controllable: false }),
          reason: KEEP_REASON,
        },
      ] as unknown as DevicePlan['devices'],
    };

    expect(buildPlanCapacityStateSummary(plan, SNAPSHOT_SOURCE)).toEqual({
      controlledDevices: 5,
      plannedShedDevices: 1,
      pendingPlannedShedDevices: 1,
      activePlannedShedDevices: 1,
      // The 'stale' device (currentState 'unknown', currentOn true) is trusted-on
      // via its latched `currentOn`, so it counts active.
      activeControlledDevices: 5,
      zeroDrawControlledDevices: 1,
      pendingControlledDevices: 1,
      blockedByCooldownDevices: 1,
      blockedByPenaltyDevices: 1,
      blockedByInvariantDevices: 1,
      summarySource: 'plan_snapshot',
      summarySourceAtMs: 1234,
      controlledPowerW: null,
      uncontrolledPowerW: null,
      remainingReducibleControlledLoadW: 4000,
      remainingReducibleControlledLoad: true,
      remainingActionableControlledLoadW: 2000,
      remainingActionableControlledLoad: true,
      actuationInFlight: true,
    });
  });

  it('distinguishes actionable shortfall load from reducible live load', () => {
    const plan = {
      meta: buildUnmeasuredPlanMeta(),
      devices: [
        {
          id: 'cooldown',
          name: 'Cooldown',
          currentDrawKw: 1,
          plannedState: 'keep',
          binaryControl: { on: true },
          currentState: 'on',
          control: fixtureControlPosture({ controllable: true }),
          reason: r('meter settling (10s remaining)'),
        },
        {
          id: 'penalty',
          name: 'Penalty',
          currentDrawKw: 1,
          plannedState: 'keep',
          binaryControl: { on: true },
          currentState: 'on',
          control: fixtureControlPosture({ controllable: true }),
          reason: r('activation backoff (30s remaining)'),
        },
      ] as unknown as DevicePlan['devices'],
    };

    expect(buildPlanCapacityStateSummary(plan, SNAPSHOT_SOURCE)).toEqual(expect.objectContaining({
      remainingReducibleControlledLoadW: 2000,
      remainingReducibleControlledLoad: true,
      remainingActionableControlledLoadW: 0,
      remainingActionableControlledLoad: false,
    }));
  });

  it('keeps shed-invariant stepped restore blocks actionable for shortfall shedding', () => {
    const plan = {
      meta: buildUnmeasuredPlanMeta(),
      devices: [
        {
          id: 'invariant',
          name: 'Stepped load',
          currentDrawKw: 1,
          plannedState: 'keep',
          binaryControl: { on: true },
          currentState: 'on',
          control: fixtureControlPosture({ controllable: true }),
          reason: r('shed invariant: low -> max blocked (1 device(s) shed, max step: low)'),
        },
      ] as unknown as DevicePlan['devices'],
    };

    expect(buildPlanCapacityStateSummary(plan, SNAPSHOT_SOURCE)).toEqual(expect.objectContaining({
      blockedByInvariantDevices: 1,
      remainingReducibleControlledLoadW: 1000,
      remainingReducibleControlledLoad: true,
      remainingActionableControlledLoadW: 1000,
      remainingActionableControlledLoad: true,
    }));
  });

  it('does not count a stepped load at its configured shed step as remaining reducible', () => {
    const plan = {
      meta: buildPlanMeta({
        headroomKw: -0.5,
        totalKw: 4,
        softLimitKw: 0,
        capacitySoftLimitKw: 0,
        softLimitSource: 'capacity',
      }),
      devices: [
        {
          id: 'connected-300',
          name: 'Connected 300',
          plannedState: 'keep',
          binaryControl: { on: true },
          binaryCapabilityId: 'onoff',
          currentOn: true,
          currentState: 'on',
          control: fixtureControlPosture({ controllable: true }),
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'off', planningPowerW: 0 },
              { id: 'Low', planningPowerW: 1250 },
              { id: 'Medium', planningPowerW: 2500 },
            ],
          },
          selectedStepId: undefined,
          desiredStepId: 'Low',
          currentDrawKw: 1.193,
          expectedPowerKw: 1.25,
          shedAction: 'set_step',
          reason: r('shed invariant: Low -> Medium blocked (11 device(s) shed, max step: Low)'),
        },
      ] as unknown as DevicePlan['devices'],
    };

    expect(buildPlanCapacityStateSummary(plan, SNAPSHOT_SOURCE)).toEqual(expect.objectContaining({
      activeControlledDevices: 1,
      blockedByInvariantDevices: 1,
      remainingReducibleControlledLoadW: 0,
      remainingReducibleControlledLoad: false,
      remainingActionableControlledLoadW: 0,
      remainingActionableControlledLoad: false,
    }));
  });

  it('counts a stepped turn_off load at lowest active step as remaining reducible without an off step', () => {
    const plan = {
      meta: buildPlanMeta({
        headroomKw: -0.41,
        totalKw: 4.23,
        softLimitKw: 3.82,
        capacitySoftLimitKw: 4.5,
        softLimitSource: 'daily',
      }),
      devices: [
        {
          id: 'connected-300',
          name: 'Connected 300',
          plannedState: 'keep',
          binaryControl: { on: true },
          currentOn: true,
          currentState: 'on',
          control: fixtureControlPosture({ controllable: true }),
          budgetExempt: false,
          controlModel: 'stepped_load',
          steppedLoadProfile: {
            steps: [
              { id: 'Low', planningPowerW: 1250 },
              { id: 'Medium', planningPowerW: 1750 },
              { id: 'Max', planningPowerW: 3000 },
            ],
          },
          selectedStepId: 'Low',
          desiredStepId: 'Low',
          binaryCapabilityId: 'onoff',
          currentDrawKw: 1.193,
          expectedPowerKw: 1.25,
          shedAction: 'turn_off',
          reason: KEEP_REASON,
        },
      ] as unknown as DevicePlan['devices'],
    };

    expect(buildPlanCapacityStateSummary(plan, SNAPSHOT_SOURCE)).toEqual(expect.objectContaining({
      activeControlledDevices: 1,
      remainingReducibleControlledLoadW: 1193,
      remainingReducibleControlledLoad: true,
      remainingActionableControlledLoadW: 1193,
      remainingActionableControlledLoad: true,
    }));
  });

  // The budget-exempt rule reads the producer's resolved breach off the meta.
  // Over the grid target under a daily source, shedding spends an exempt device
  // (`allowedByLimitPolicy`), so the summary must count its load as reducible;
  // re-deriving a capacity-only breach from the figures said it was not.
  it('counts an exempt load as reducible under a daily source while a physical limit is breached', () => {
    const summaryFor = (physicalLimitBreached: boolean) => buildPlanCapacityStateSummary({
      meta: buildPlanMeta({
        powerIsMeasured: true,
        physicalLimitBreached,
        headroomKw: -0.7,
        totalKw: 4,
        softLimitKw: 2,
        capacitySoftLimitKw: null,
        softLimitSource: 'daily',
      }),
      devices: [{
        id: 'charger',
        name: 'Charger',
        plannedState: 'keep',
        binaryControl: { on: true },
        currentOn: true,
        currentState: 'on',
        control: fixtureControlPosture({ controllable: true }),
        budgetExempt: true,
        binaryCapabilityId: 'onoff',
        currentDrawKw: 1.4,
        expectedPowerKw: 1.4,
        shedAction: 'turn_off',
        reason: KEEP_REASON,
      }] as unknown as DevicePlan['devices'],
    }, SNAPSHOT_SOURCE);

    expect(summaryFor(true)).toEqual(expect.objectContaining({ remainingReducibleControlledLoadW: 1400 }));
    expect(summaryFor(false)).toEqual(expect.objectContaining({ remainingReducibleControlledLoadW: 0 }));
  });

  it('does not count a target device already at its shed temperature as remaining reducible', () => {
    const plan = {
      meta: buildPlanMeta({
        headroomKw: -0.8,
        totalKw: 4.8,
        softLimitKw: 4,
        capacitySoftLimitKw: 4,
        softLimitSource: 'capacity',
      }),
      devices: [
        {
          id: 'heater-at-shed-temp',
          name: 'Heater At Shed Temp',
          deviceType: 'temperature',
          currentDrawKw: 1,
          plannedState: 'keep',
          binaryControl: { on: true },
          currentState: 'on',
          currentTarget: 15,
          currentTemperature: 15,
          plannedTarget: 15,
          control: fixtureControlPosture({ controllable: true }),
          expectedPowerKw: 0.8,
          shedAction: 'set_temperature',
          shedTemperature: 15,
          reason: KEEP_REASON,
        },
      ] as unknown as DevicePlan['devices'],
    };

    expect(buildPlanCapacityStateSummary(plan, SNAPSHOT_SOURCE)).toEqual(expect.objectContaining({
      remainingReducibleControlledLoadW: 0,
      remainingReducibleControlledLoad: false,
      remainingActionableControlledLoadW: 0,
      remainingActionableControlledLoad: false,
    }));
  });

  it('omits the capacity summary for a published price-only decision', () => {
    expect(buildPublishedPlanCapacityStateSummary({
      plan: { meta: { operatingMode: 'price_only', generation: 1, powerIsMeasured: false },
        devices: [], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] },
      publishedAtMs: 1234,
    })).toBeNull();
  });

  it('has no summary at all when no plan has been published', () => {
    // Absence is the whole summary, not nineteen null fields a reader could
    // mistake for a plan that proved nothing is left.
    expect(buildPublishedPlanCapacityStateSummary(null)).toBeNull();
  });

  it('builds grouped structured debug summaries for restore-blocked and inactive devices', () => {
    const plan = {
      meta: {
        phase: { kind: 'off' },
        totalKw: 3.97,
        softLimitKw: 3.0,
        capacitySoftLimitKw: 4.0,
        dailySoftLimitKw: 3.0,
        softLimitSource: 'daily',
        powerIsMeasured: true,
        headroomKw: -0.97,
      },
      devices: [
        {
          id: 'dev-1',
          name: 'Heater 1',
          binaryControl: { on: false },
          currentState: 'off',
          currentDrawKw: 0,
          plannedState: 'shed',
          control: fixtureControlPosture({ controllable: true }),
          reason: insufficientHeadroomFixtureReason({ needKw: 0.98, availableKw: -0.97 }),
        },
        {
          id: 'dev-2',
          name: 'Heater 2',
          binaryControl: { on: false },
          currentState: 'off',
          currentDrawKw: 0,
          plannedState: 'shed',
          control: fixtureControlPosture({ controllable: true }),
          reason: insufficientHeadroomFixtureReason({ needKw: 1.1, availableKw: -0.97 }),
        },
        {
          id: 'ev-1',
          name: 'EV',
          binaryControl: { on: false },
          currentState: 'off',
          currentDrawKw: 0,
          plannedState: 'inactive',
          control: fixtureControlPosture({ controllable: true }),
          reason: r('inactive (charger is unplugged)'),
        },
      ],
    } as unknown as DevicePlan;

    expect(buildPlanDebugSummaryEvent(plan)).toEqual({
      event: 'plan_debug_summary',
      phase: { kind: 'off' },
      totalKw: 3.97,
      softLimitKw: 3,
      capacitySoftLimitKw: 4,
      dailySoftLimitKw: 3,
      softLimitSource: 'daily',
      headroomKw: -0.97,
      restoreBlockedCount: 2,
      restoreBlockedReasons: [{ reasonCode: 'insufficient_headroom', count: 2 }],
      inactiveCount: 1,
      inactiveReasons: [{ reasonCode: 'inactive', detail: 'charger is unplugged', count: 1 }],
    });
    expect(buildPlanDebugSummarySignatureFromEvent(buildPlanDebugSummaryEvent(plan)))
      .toBe(JSON.stringify(buildPlanDebugSummaryEvent(plan)));
  });

  it('groups legacy restore cooldown reasons under one restore-blocked bucket', () => {
    const plan = {
      meta: {
        phase: { kind: 'off' },
        totalKw: 2.2,
        softLimitKw: 3,
        capacitySoftLimitKw: 3,
        dailySoftLimitKw: null,
        softLimitSource: 'capacity',
        powerIsMeasured: true,
        headroomKw: 0.8,
      },
      devices: [
        {
          id: 'dev-1',
          name: 'Heater 1',
          binaryControl: { on: false },
          currentState: 'off',
          currentDrawKw: 0,
          plannedState: 'shed',
          control: fixtureControlPosture({ controllable: true }),
          reason: r('cooldown (restore, 45s remaining)'),
        },
        {
          id: 'dev-2',
          name: 'Heater 2',
          binaryControl: { on: false },
          currentState: 'off',
          currentDrawKw: 0,
          plannedState: 'shed',
          control: fixtureControlPosture({ controllable: true }),
          reason: r('cooldown (restore, 12s remaining)'),
        },
      ],
    } as unknown as DevicePlan;

    expect(buildPlanDebugSummaryEvent(plan)).toEqual(expect.objectContaining({
      restoreBlockedCount: 2,
      restoreBlockedReasons: [{ reasonCode: 'cooldown_restore', count: 2 }],
    }));
  });
});
