import type { TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { withAcceptedCompletion } from '../../lib/objectives/deferredObjectives/completionDiagnostic';
import { withDeadlineRecovery } from '../../lib/objectives/deferredObjectives/taskEvaluationProducer';
import { resolvedTrajectoryStatus } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import {
  applyDeferredAdmissionToInput,
  applyDeferredObjectiveAdmission,
  buildDeferredDemandDeviceIds,
} from '../../lib/objectives/deferredObjectives/admission';
import { resolveDeferredHoldCauses } from '../../lib/objectives/deferredObjectives/decorationController';
import { resolveModePreparationAdmission } from '../../lib/objectives/deferredObjectives/modePreparationAdmission';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives';
import type { DeferredObjectiveHorizonPlan } from '../../lib/objectives/deferredObjectives';
import type { PlanInputDevice, BinaryControlDiscriminantProbe } from '../../lib/plan/planTypes';
import { withBinaryDiscriminant } from '../../lib/plan/planTypes';
import { fixtureControlPosture, withFixtureResidualKw } from '../utils/planTestUtils';

const buildEvDevice = (
  overrides: Partial<PlanInputDevice> & BinaryControlDiscriminantProbe & {
    id: string;
    // Fixture shorthands for the control posture, resolved by the shared
    // resolver exactly as `toPlanDevice` does.
    controllable?: boolean; managed?: boolean; commandAuthority?: boolean;
  },
): PlanInputDevice => withBinaryDiscriminant(withFixtureResidualKw({
  name: overrides.id,
  targets: [],
  isEvCharger: true,
  isBatteryOrSolar: false,
  deviceType: 'onoff',
  binaryCapabilityId: 'evcharger_charging',
  binaryControl: { on: true },
  ...overrides,
  control: fixtureControlPosture(overrides),
  available: overrides.available ?? true,
})) as PlanInputDevice;

const buildDiagnostic = (overrides: Partial<DeferredObjectiveDiagnostic> & { deviceId: string; completion?: TaskEvaluation['completion']; planningInactive?: boolean }): DeferredObjectiveDiagnostic => {
  const diagnostic = {
    objectiveId: `${overrides.deviceId}:temperature`,
    objectiveKind: 'temperature',
    enforcement: 'soft',
    trajectory: { kind: 'resolved', status: 'on_track' },
    reasonCode: 'planned_with_margin',
    targetPercent: null,
    currentPercent: null,
    targetTemperatureC: 65,
    currentTemperatureC: 50,
    deadlineAtMs: Date.UTC(2026, 4, 11, 7, 0, 0),
    deadlineLocalTime: '07:00',
    energyNeededKWh: 1.5,
    kWhPerUnitBanded: 0.5,
    rateConfidence: 'high',
    kwhPerUnitSource: 'learned',
    horizonBucketCount: 6,
    expectedStepId: 'low',
    ...overrides,
  } as DeferredObjectiveDiagnostic;
  const requestedTarget = diagnostic.objectiveKind === 'temperature'
    ? diagnostic.targetTemperatureC ?? 65 : diagnostic.targetPercent ?? 80;
  return {
    ...diagnostic,
    completion: overrides.completion ?? { kind: 'unmet' },
    evaluation: overrides.evaluation ?? {
      deviceId: diagnostic.deviceId,
      deadlineAtMs: diagnostic.deadlineAtMs!,
      requestedTarget,
      progress: { kind: 'known', value: 50, direction: 'increasing' },
      completion: overrides.completion ?? { kind: 'unmet' },
      planning: diagnostic.horizonPlan && !overrides.planningInactive
        ? { kind: 'allocated', plan: diagnostic.horizonPlan } : { kind: 'inactive' },
      permissions: {
        budgetExempt: diagnostic.budgetExemptApplied === true,
        limitLowerPriority: diagnostic.limitLowerPriorityApplied === true,
        pauseLowerPriority: diagnostic.pauseLowerPriorityApplied === true,
      },
      targetControl: diagnostic.objectiveKind === 'temperature'
        ? { kind: 'temperature', value: requestedTarget } : { kind: 'none' },
    },
  };
};

const buildHorizonPlan = (overrides: Partial<DeferredObjectiveHorizonPlan> = {}): DeferredObjectiveHorizonPlan => ({
  objectiveId: 'dev:temperature',
  kind: 'temperature',
  enforcement: 'soft',
  status: 'on_track',
  statusDetail: 'planned_with_margin',
  horizonStartMs: 0,
  horizonEndMs: 6 * 3600_000,
  planningEndMs: 6 * 3600_000,
  deadlineMarginMs: 0,
  energyNeededKWh: 1.5,
  plannedUsefulEnergyKWh: 1.5,
  unplannedUsefulEnergyKWh: 0,
  expectedStepId: 'low',
  currentBucket: {
    bucketId: 'b0',
    sourceBucketId: 'b0',
    plannedUsefulEnergyKWh: 1.5,
    keepCharging: false, booked: true,
    expectedStepId: 'low',
  },
  plannedBuckets: [],
  usesDeadlineReserve: false,
  budgetContributedToShortfall: false,
  currentHourFacts: { aheadOfHourMilestone: false, cheaperHourAhead: false, coldStartFeasible: false },
  // Self-consistent with the booked current bucket above. Cases that mean "the task
  // booked nothing here" override the bucket and the claim together — the producer
  // resolves both from the same allocation, so a fixture that moved only one would
  // describe a plan the producers cannot emit.
  currentHourClaim: 'claimed',
  ...overrides,
});

describe('mode preparation admission', () => {
  const nowMs = Date.UTC(2026, 4, 11, 6);
  const atMs = Date.UTC(2026, 4, 11, 7);
  const preparation = { scheduleId: 'morning', occurrenceKey: '2026-05-11|07:00', atMs, mode: 'Home' };
  const heater = buildEvDevice({
    id: 'heater', isEvCharger: false, deviceType: 'temperature', controlModel: 'binary_power',
    commandAuthority: true, startPolicyInForce: 'pels_only',
  });

  it('claims only a preparation setpoint in the booked interval', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'heater', preparation,
      horizonPlan: buildHorizonPlan({
        plannedBuckets: [{
          id: 'b0', sourceBucketId: 'b0', startMs: nowMs, endMs: atMs,
          durationHours: 1, price: 10, reserve: false, current: true,
          usefulEnergyCapacityKWh: 1.5, plannedUsefulEnergyKWh: 1.5, keepCharging: false, booked: true,
        }],
      }),
      budgetExemptApplied: true, limitLowerPriorityApplied: true, pauseLowerPriorityApplied: true,
    });
    const admission = resolveModePreparationAdmission({ diagnostic, evaluation: diagnostic.evaluation }, heater, nowMs);
    expect(admission?.claimEndsAtMs).toBe(atMs);

    expect(admission?.decision).toEqual({
      kind: 'mode_preparation', budgetExempt: false,
      temperature: { kind: 'claimed', target: { mode: 'Home', at: '07:00', targetC: 65 } },
    });
    const result = applyDeferredAdmissionToInput([heater], new Map([[heater.id, admission!.decision]]));
    expect(result.devices[0]).toEqual({ ...heater, modePreparationTemperature: admission!.decision.temperature });
    expect(result.forceShedSet.size + result.lentAuthorityDeviceIds.size + result.externalOffHoldLiftedDeviceIds.size).toBe(0);
    expect(resolveModePreparationAdmission({ diagnostic, evaluation: diagnostic.evaluation }, {
      ...heater, externalOffHoldActive: true,
    }, nowMs)).toBeUndefined();
  });

  it('keeps the ordinary device posture in a released final-hour preparation interval', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'heater', preparation,
      horizonPlan: buildHorizonPlan({ currentHourClaim: 'released', currentBucket: null }),
    });
    expect(withDeadlineRecovery(diagnostic, nowMs)).toBe(diagnostic);
    const report = { diagnostic, evaluation: diagnostic.evaluation };
    expect(resolveModePreparationAdmission(report, heater, nowMs)).toBeUndefined();
    const userTask = buildDiagnostic({
      deviceId: 'heater',
      horizonPlan: buildHorizonPlan({ currentHourClaim: 'released', currentBucket: null }),
    });
    expect(withDeadlineRecovery(userTask, nowMs).evaluation.planning).toMatchObject({
      kind: 'allocated', plan: { currentHourClaim: 'claimed', runsOnAvailablePower: true },
    });
  });
});

describe('applyDeferredObjectiveAdmission', () => {
  it('returns planned with the requested minimum step when the current bucket has planned energy', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'dev1',
      horizonPlan: buildHorizonPlan(),
    });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation));
    expect(decisions.get('dev1')).toEqual({ kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: false, deadlineFloorTargetC: 65 });
  });

  it('adds an EV resume intent for an EV objective in a planned bucket', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'ev1',
      objectiveId: 'ev1:ev_soc',
      objectiveKind: 'ev_soc',
      targetPercent: 80,
      currentPercent: 40,
      kWhPerUnitBanded: 1,
      horizonPlan: buildHorizonPlan({ kind: 'ev_soc', objectiveId: 'ev1:ev_soc' }),
    });
    const device = buildEvDevice({ id: 'ev1', controlModel: 'binary_power' });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]);
    expect(decisions.get('ev1')).toEqual({
      kind: 'planned',
      budgetExempt: false,
      engageBoost: false,
      reservesStartupPower: false,
      releaseIntent: 'binary_restore',
    });
  });

  it('returns idle when the current bucket has no planned energy', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'dev1',
      horizonPlan: buildHorizonPlan({
        currentBucket: { bucketId: 'b1', sourceBucketId: 'b1', plannedUsefulEnergyKWh: 0, keepCharging: false, booked: false, expectedStepId: null },
        currentHourClaim: 'released',
      }),
    });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation));
    expect(decisions.get('dev1')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours', deadlineFloorTargetC: 65 });
  });

  it('adds an EV pause intent for an EV objective in an idle bucket', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'ev1',
      objectiveId: 'ev1:ev_soc',
      objectiveKind: 'ev_soc',
      targetPercent: 80,
      currentPercent: 40,
      kWhPerUnitBanded: 1,
      horizonPlan: buildHorizonPlan({
        kind: 'ev_soc',
        objectiveId: 'ev1:ev_soc',
        currentBucket: { bucketId: 'b1', sourceBucketId: 'b1', plannedUsefulEnergyKWh: 0, keepCharging: false, booked: false, expectedStepId: null },
        currentHourClaim: 'released',
      }),
    });
    const device = buildEvDevice({ id: 'ev1', controlModel: 'binary_power' });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]);
    expect(decisions.get('ev1')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours', releaseIntent: 'binary_release' });
  });

  it('routes a stepped-load EV charger by control modality, not as binary', () => {
    // A stepped EV charger (controlModel 'stepped_load') with an ev_soc objective: release
    // routing keys on control modality, so it does NOT use the binary release/restore path.
    // Idle → shed_release (the executor disables via the binary handle); planned → no
    // releaseIntent (the planner's normal stepped lane restores it at the planned step).
    const device = buildEvDevice({ id: 'ev1', controllable: false, controlModel: 'stepped_load' });
    const idle = buildDiagnostic({
      deviceId: 'ev1',
      objectiveKind: 'ev_soc',
      horizonPlan: buildHorizonPlan({
        kind: 'ev_soc',
        objectiveId: 'ev1:ev_soc',
        currentBucket: { bucketId: 'b1', sourceBucketId: 'b1', plannedUsefulEnergyKWh: 0, keepCharging: false, booked: false, expectedStepId: null },
        currentHourClaim: 'released',
      }),
    });
    expect(applyDeferredObjectiveAdmission(([idle]).map((diagnostic) => diagnostic.evaluation), [device]).get('ev1'))
      .toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours', releaseIntent: 'shed_release' });

    const planned = buildDiagnostic({
      deviceId: 'ev1',
      objectiveKind: 'ev_soc',
      horizonPlan: buildHorizonPlan({ kind: 'ev_soc', objectiveId: 'ev1:ev_soc' }),
    });
    const plannedDecision = applyDeferredObjectiveAdmission(([planned]).map((diagnostic) => diagnostic.evaluation), [device]).get('ev1');
    expect(plannedDecision).toMatchObject({ kind: 'planned' });
    expect(plannedDecision).not.toHaveProperty('releaseIntent');
  });

  it('routes a stepped EV charger and a stepped water heater through identical branches', () => {
    // Non-negotiable: when it comes to stepped-load / shedding, the planner must not tell an EV
    // charger apart from a stepped water heater (e.g. Connected 300). Both are controlModel
    // 'stepped_load'; only their objective unit (SoC% vs °C) differs, which never reaches the
    // release routing. Their control branches agree; only the heater carries a temperature floor.
    const evCharger = buildEvDevice({ id: 'dev', controllable: false, controlModel: 'stepped_load' });
    const waterHeater: PlanInputDevice = withFixtureResidualKw({
      available: true,
      id: 'dev', name: 'dev', targets: [],
      control: fixtureControlPosture({ controllable: false }), controlModel: 'stepped_load',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      commandableNow: true, objectiveSessionInactive: false, waitingForCarAssociation: false,
      currentDrawKw: 0,
      boostSupported: false,
      boostRequested: false,
      hasStandingDemand: true,
      surplusTracking: false,
      confirmedNotDrawing: false,
      isEvCharger: false,
      isBatteryOrSolar: false,
      deviceType: 'onoff',
    });
    const idleHorizon = {
      currentBucket: { bucketId: 'b1', sourceBucketId: 'b1', plannedUsefulEnergyKWh: 0, keepCharging: false, booked: false, expectedStepId: null },
      currentHourClaim: 'released' as const,
    };
    for (const horizon of [{}, idleHorizon]) {
      const evDecision = applyDeferredObjectiveAdmission(
        ([buildDiagnostic({ deviceId: 'dev', objectiveKind: 'ev_soc', horizonPlan: buildHorizonPlan({ kind: 'ev_soc', ...horizon }) })]).map((diagnostic) => diagnostic.evaluation),
        [evCharger],
      ).get('dev');
      const heaterDecision = applyDeferredObjectiveAdmission(
        ([buildDiagnostic({ deviceId: 'dev', objectiveKind: 'temperature', horizonPlan: buildHorizonPlan({ kind: 'temperature', ...horizon }) })]).map((diagnostic) => diagnostic.evaluation),
        [waterHeater],
      ).get('dev');
      expect(heaterDecision).toEqual({ ...evDecision, deadlineFloorTargetC: 65 });
    }
  });

  it('returns idle when the current bucket is missing entirely', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'dev1',
      horizonPlan: buildHorizonPlan({ currentBucket: null, currentHourClaim: 'released' }),
    });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation));
    expect(decisions.get('dev1')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours', deadlineFloorTargetC: 65 });
  });

  // An hour the plan wants on price, or a hour of a task that cannot finish, is booked
  // even when the forecast left it no room: it carries 0 kWh, promises nothing, and is
  // claimed like any booked hour. The device is driven on whatever capacity is free,
  // with the task's permissions.
  const bookedEmptyHour = {
    currentBucket: { bucketId: 'b1', sourceBucketId: 'b1', plannedUsefulEnergyKWh: 0, keepCharging: false, booked: true, expectedStepId: null },
    status: 'cannot_meet' as const,
    statusDetail: 'target_cannot_be_met' as const,
    plannedUsefulEnergyKWh: 0.5,
    unplannedUsefulEnergyKWh: 1,
    currentHourClaim: 'claimed' as const,
  };

  it('plans a hour booked at 0 kWh like any booked hour', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'dev1',
      trajectory: { kind: 'resolved', status: 'cannot_meet' },
      horizonPlan: buildHorizonPlan(bookedEmptyHour),
    });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation));
    // The deadline floor is what lets a thermostat heat if capacity turns out to be free.
    expect(decisions.get('dev1')).toEqual({
      kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: false, deadlineFloorTargetC: 65,
    });
    expect(buildDeferredDemandDeviceIds(decisions)).toEqual(new Set(['dev1']));
  });

  it('asks a binary EV charger to charge in a hour booked at 0 kWh', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'ev1',
      objectiveId: 'ev1:ev_soc',
      objectiveKind: 'ev_soc',
      trajectory: { kind: 'resolved', status: 'cannot_meet' },
      horizonPlan: buildHorizonPlan({ kind: 'ev_soc', objectiveId: 'ev1:ev_soc', ...bookedEmptyHour }),
    });
    const device = buildEvDevice({ id: 'ev1', controllable: false, controlModel: 'binary_power' });
    const decision = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]).get('ev1');
    // A resume request, not a start: the planner still admits it on real capacity.
    expect(decision).toMatchObject({ kind: 'planned', releaseIntent: 'binary_restore' });
  });

  it('carries the budget exemption, but not escalation, into a hour booked at 0 kWh', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'ev1',
      objectiveId: 'ev1:ev_soc',
      objectiveKind: 'ev_soc',
      trajectory: { kind: 'resolved', status: 'cannot_meet' },
      budgetExemptApplied: true,
      limitLowerPriorityApplied: true,
      pauseLowerPriorityApplied: true,
      horizonPlan: buildHorizonPlan({ kind: 'ev_soc', objectiveId: 'ev1:ev_soc', ...bookedEmptyHour }),
    });
    const device = buildEvDevice({ id: 'ev1', controllable: false, controlModel: 'binary_power' });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]);
    const applied = applyDeferredAdmissionToInput([device], decisions);
    // Managed through the authority the task lends, never force-shed.
    expect(applied.devices[0]?.control.commandAuthority).toBe(true);
    expect(applied.forceShedSet.has('ev1')).toBe(false);
    expect(applied.devices[0]?.budgetExempt).toBe(true);
    // Nothing is promised in this hour, so the task takes no capacity from others:
    // boost there could take an hour a higher-priority task reserved.
    expect(applied.devices[0]).not.toHaveProperty('forceBoostActive');
    expect(applied.devices[0]?.reservesStartupPower).toBeUndefined();
  });

  // A satisfied task keeps governing its device until the deadline (owner ruling
  // 2026-10-17): an hour it did not book holds the device in its release posture,
  // at the task's setpoint rather than the mode's.
  const satisfiedUnbooked = {
    completion: { kind: 'target_reached' } as const,
    trajectory: { kind: 'resolved', status: 'satisfied' } as const,
    horizonPlan: buildHorizonPlan({
      status: 'satisfied', currentBucket: null, plannedUsefulEnergyKWh: 0, currentHourClaim: 'released',
    }),
  };

  it('holds a satisfied temperature task\'s device in an hour it did not book, at the task\'s setpoint', () => {
    const diagnostic = buildDiagnostic({ deviceId: 'dev1', ...satisfiedUnbooked });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation));
    expect(decisions.get('dev1')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'task_done', deadlineFloorTargetC: 65 });
  });

  it('holds a satisfied task the same way on a device it near-target accepted', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'dev1', ...satisfiedUnbooked, completion: { kind: 'accepted_near_target' },
    });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation));
    expect(decisions.get('dev1')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'task_done', deadlineFloorTargetC: 65 });
  });

  const batteryHold = {
    kind: 'battery_hold', hold: { kind: 'target_reached', targetPercent: 80 },
  } as const;

  it('lends authority to hold a charger off at its task’s percentage target', () => {
    const diagnostic = buildDiagnostic({ deviceId: 'ev1', objectiveKind: 'ev_soc', ...satisfiedUnbooked });
    const device = buildEvDevice({ id: 'ev1', controllable: false, controlModel: 'binary_power' });
    const decisions = applyDeferredObjectiveAdmission([{ ...diagnostic.evaluation, targetControl: batteryHold }], [device]);
    const applied = applyDeferredAdmissionToInput([device], decisions);
    expect(applied.lentAuthorityDeviceIds.has('ev1')).toBe(true);
    expect(applied.devices[0].chargeTargetHold).toEqual(batteryHold.hold);
  });

  it.each([false, true])('holds a shared charger at its task’s target with solar surplus %s', (surplusTracking) => {
    const diagnostic = buildDiagnostic({ deviceId: 'ev1', objectiveKind: 'ev_soc', ...satisfiedUnbooked });
    const device = buildEvDevice({
      id: 'ev1', controllable: true, controlModel: 'binary_power', surplusTracking,
      controlAdapter: {
        kind: 'capability_adapter', activationRequired: false, activationEnabled: false,
        chargingInstallation: { id: 'installation', mainId: 'ev2', memberIds: ['ev2', 'ev1'] },
      },
    });
    const decisions = applyDeferredObjectiveAdmission([{ ...diagnostic.evaluation, targetControl: batteryHold }], [device]);
    const applied = applyDeferredAdmissionToInput([device], decisions);
    expect(applied.devices[0].chargeTargetHold).toEqual(batteryHold.hold);
  });

  it('releases a satisfied cap-off heater through its configured posture', () => {
    const diagnostic = buildDiagnostic({ deviceId: 'heater1', ...satisfiedUnbooked });
    const device = buildEvDevice({ id: 'heater1', controllable: false });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]);
    expect(decisions.get('heater1')).toEqual({
      kind: 'idle', budgetExempt: false, holdCause: 'task_done', deadlineFloorTargetC: 65, releaseIntent: 'shed_release',
    });
  });

  it('holds a satisfied cap-on heater off through the planner, with no release intent', () => {
    const diagnostic = buildDiagnostic({ deviceId: 'heater2', ...satisfiedUnbooked });
    const device = buildEvDevice({ id: 'heater2', controllable: true });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]);
    expect(decisions.get('heater2')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'task_done', deadlineFloorTargetC: 65 });
    const applied = applyDeferredAdmissionToInput([device], decisions);
    expect(applied.forceShedSet.has('heater2')).toBe(true);
    expect(applied.devices[0]).toMatchObject({ deferredHold: 'off', deadlineFloorTargetC: 65 });
  });

  it('lets a satisfied task top up in an hour it booked, without its rescue permissions', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'dev1',
      trajectory: { kind: 'resolved', status: 'satisfied' },
      budgetExemptApplied: true,
      limitLowerPriorityApplied: true,
      pauseLowerPriorityApplied: true,
      horizonPlan: buildHorizonPlan(),
    });
    const accepted = withAcceptedCompletion(diagnostic.evaluation, { kind: 'accepted_near_target' });
    expect(accepted.permissions).toEqual({ budgetExempt: false, limitLowerPriority: false, pauseLowerPriority: false });
    const decisions = applyDeferredObjectiveAdmission([accepted]);
    expect(decisions.get('dev1')).toEqual({
      kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: false, deadlineFloorTargetC: 65,
    });
  });

  it('returns inactive for an invalid verdict and for no verdict at all', () => {
    const trajectories = [
      { label: 'invalid', trajectory: { kind: 'resolved', status: 'invalid' } as const },
      {
        label: 'unavailable',
        trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' } as const,
      },
    ];
    for (const { label, trajectory } of trajectories) {
      const diagnostic = buildDiagnostic({
        deviceId: `dev_${label}`,
        planningInactive: true,
        trajectory,
        horizonPlan: undefined,
      });
      const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation));
      expect(decisions.get(`dev_${label}`)).toEqual({ kind: 'inactive', budgetExempt: false });
    }
  });

  it('keeps driving the device best-effort when the planner reports cannot_meet', () => {
    // The lowest-step commitment can under-allocate when the user's need exceeds the
    // per-bucket budget headroom (e.g. 1.5 kWh need / 1h on a 1 kW low + 2 kW high
    // device). Even though the planner cannot guarantee the target, the current
    // bucket still carries a positive allocation; we keep the device admitted so it
    // can run at the lowest step and the capacity guard is free to step up when
    // headroom appears at runtime.
    const diagnostic = buildDiagnostic({
      deviceId: 'dev1',
      trajectory: { kind: 'resolved', status: 'cannot_meet' },
      horizonPlan: buildHorizonPlan({
        status: 'cannot_meet',
        statusDetail: 'target_cannot_be_met',
        plannedUsefulEnergyKWh: 1,
        unplannedUsefulEnergyKWh: 0.5,
        currentBucket: { bucketId: 'b0', sourceBucketId: 'b0', plannedUsefulEnergyKWh: 1, keepCharging: false, booked: true, expectedStepId: 'low' },
      }),
    });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation));
    expect(decisions.get('dev1')).toEqual({ kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: false, deadlineFloorTargetC: 65 });
  });

  it('returns inactive when the horizon plan is missing', () => {
    const diagnostic = buildDiagnostic({ deviceId: 'dev1', horizonPlan: undefined });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation));
    expect(decisions.get('dev1')).toEqual({ kind: 'inactive', budgetExempt: false });
  });

  it('produces one decision per diagnostic device id', () => {
    const decisions = applyDeferredObjectiveAdmission(([
      buildDiagnostic({ deviceId: 'dev_a', horizonPlan: buildHorizonPlan() }),
      buildDiagnostic({ deviceId: 'dev_b', trajectory: { kind: 'unavailable', reasonCode: 'objective_progress_stale' }, horizonPlan: undefined }),
    ]).map((diagnostic) => diagnostic.evaluation));
    expect(decisions.size).toBe(2);
    expect(decisions.get('dev_a')?.kind).toBe('planned');
    expect(decisions.get('dev_b')?.kind).toBe('inactive');
  });

  it('marks the decision budget-exempt when exempt-from-budget is applied to the plan', () => {
    const planned = buildDiagnostic({ deviceId: 'dev1', budgetExemptApplied: true, horizonPlan: buildHorizonPlan() });
    expect(applyDeferredObjectiveAdmission(([planned]).map((diagnostic) => diagnostic.evaluation)).get('dev1'))
      .toEqual({ kind: 'planned', budgetExempt: true, engageBoost: false, reservesStartupPower: false, deadlineFloorTargetC: 65 });

  });

  it('does not turn an idle rescue plan into a standing budget exemption', () => {
    const idle = buildDiagnostic({
      deviceId: 'dev1',
      budgetExemptApplied: true,
      horizonPlan: buildHorizonPlan({
        currentBucket: {
          bucketId: 'b1',
          sourceBucketId: 'b1',
          plannedUsefulEnergyKWh: 0,
          keepCharging: false, booked: false,
          expectedStepId: null,
        },
        currentHourClaim: 'released',
      }),
    });
    const decisions = applyDeferredObjectiveAdmission(([idle]).map((diagnostic) => diagnostic.evaluation));
    expect(decisions.get('dev1')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours', deadlineFloorTargetC: 65 });

    const device = buildEvDevice({ id: 'dev1', controllable: true });
    const { devices } = applyDeferredAdmissionToInput([device], decisions);
    expect(devices[0]?.budgetExempt).toBe(false);
  });

  it('sets budgetExempt on the device input cap-agnostically when the decision is budget-exempt', () => {
    const planned = buildDiagnostic({ deviceId: 'dev1', budgetExemptApplied: true, horizonPlan: buildHorizonPlan() });
    const decisions = applyDeferredObjectiveAdmission(([planned]).map((diagnostic) => diagnostic.evaluation));
    const capOnDevice = buildEvDevice({ id: 'dev1', controllable: true });
    const { devices } = applyDeferredAdmissionToInput([capOnDevice], decisions);
    expect(devices[0]?.budgetExempt).toBe(true);
  });

  it('engages boost on a planned limit-lower-priority task, but not once it is satisfied', () => {
    const planned = buildDiagnostic({ deviceId: 'dev1', limitLowerPriorityApplied: true, horizonPlan: buildHorizonPlan() });
    expect(applyDeferredObjectiveAdmission(([planned]).map((diagnostic) => diagnostic.evaluation)).get('dev1'))
      .toEqual({ kind: 'planned', budgetExempt: false, engageBoost: true, reservesStartupPower: false, deadlineFloorTargetC: 65 });

    const satisfied = buildDiagnostic({
      deviceId: 'dev2',
      completion: { kind: 'target_reached' },
      trajectory: { kind: 'resolved', status: 'satisfied' },
      limitLowerPriorityApplied: true,
      horizonPlan: buildHorizonPlan({
        status: 'satisfied', currentBucket: null, plannedUsefulEnergyKWh: 0, currentHourClaim: 'released',
      }),
    });
    expect(applyDeferredObjectiveAdmission(([satisfied]).map((diagnostic) => diagnostic.evaluation)).get('dev2'))
      .toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'task_done', deadlineFloorTargetC: 65 });
  });

  it('sets forceBoostActive on the device input for a planned limit-lower-priority task', () => {
    const planned = buildDiagnostic({ deviceId: 'dev1', limitLowerPriorityApplied: true, horizonPlan: buildHorizonPlan() });
    const decisions = applyDeferredObjectiveAdmission(([planned]).map((diagnostic) => diagnostic.evaluation));
    const device = buildEvDevice({ id: 'dev1', controllable: true });
    const { devices } = applyDeferredAdmissionToInput([device], decisions);
    // Admission only requests the boost (kind-agnostic); the boost resolvers decide whether
    // it resolves to temperatureBoost or evBoost by device kind.
    expect(devices[0]?.forceBoostActive).toBe(true);
  });

  it('sets reservesStartupPower (boost-free) on a planned pause-lower-priority task, not once satisfied', () => {
    const planned = buildDiagnostic({ deviceId: 'dev1', pauseLowerPriorityApplied: true, horizonPlan: buildHorizonPlan() });
    expect(applyDeferredObjectiveAdmission(([planned]).map((diagnostic) => diagnostic.evaluation)).get('dev1'))
      .toEqual({ kind: 'planned', budgetExempt: false, engageBoost: false, reservesStartupPower: true, deadlineFloorTargetC: 65 });

    const satisfied = buildDiagnostic({
      deviceId: 'dev2',
      completion: { kind: 'target_reached' },
      trajectory: { kind: 'resolved', status: 'satisfied' },
      pauseLowerPriorityApplied: true,
      horizonPlan: buildHorizonPlan({
        status: 'satisfied', currentBucket: null, plannedUsefulEnergyKWh: 0, currentHourClaim: 'released',
      }),
    });
    expect(applyDeferredObjectiveAdmission(([satisfied]).map((diagnostic) => diagnostic.evaluation)).get('dev2'))
      .toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'task_done', deadlineFloorTargetC: 65 });
  });

  it('sets reservesStartupPower on the device input WITHOUT forceBoostActive (pause is boost-free)', () => {
    const planned = buildDiagnostic({ deviceId: 'dev1', pauseLowerPriorityApplied: true, horizonPlan: buildHorizonPlan() });
    const decisions = applyDeferredObjectiveAdmission(([planned]).map((diagnostic) => diagnostic.evaluation));
    const device = buildEvDevice({ id: 'dev1', controllable: true });
    const { devices } = applyDeferredAdmissionToInput([device], decisions);
    expect(devices[0]?.reservesStartupPower).toBe(true);
    expect(devices[0]?.forceBoostActive).toBeUndefined();
  });

  it('keeps pause and boost independent when both permissions are applied', () => {
    const planned = buildDiagnostic({
      deviceId: 'dev1', limitLowerPriorityApplied: true, pauseLowerPriorityApplied: true, horizonPlan: buildHorizonPlan(),
    });
    const decisions = applyDeferredObjectiveAdmission(([planned]).map((diagnostic) => diagnostic.evaluation));
    const device = buildEvDevice({ id: 'dev1', controllable: true });
    const { devices } = applyDeferredAdmissionToInput([device], decisions);
    expect(devices[0]?.reservesStartupPower).toBe(true);
    expect(devices[0]?.forceBoostActive).toBe(true);
  });

  it('idles a price-deferred current hour and emits shed_release for a cap-off device', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      horizonPlan: buildHorizonPlan({ currentHourFacts: { aheadOfHourMilestone: true, cheaperHourAhead: true, coldStartFeasible: false }, currentHourClaim: 'released' }),
    });
    const device = buildEvDevice({ id: 'heater1', controllable: false });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]);
    expect(decisions.get('heater1')).toEqual({
      kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours', deadlineFloorTargetC: 65, releaseIntent: 'shed_release',
    });
  });

  it('idles a price-deferred current hour with no release intent for a cap-on device', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      horizonPlan: buildHorizonPlan({ currentHourFacts: { aheadOfHourMilestone: true, cheaperHourAhead: true, coldStartFeasible: false }, currentHourClaim: 'released' }),
    });
    const device = buildEvDevice({ id: 'heater1', controllable: true });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]);
    expect(decisions.get('heater1')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours', deadlineFloorTargetC: 65 });
  });

  it('pauses a price-deferred EV charger', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'ev1',
      objectiveKind: 'ev_soc',
      horizonPlan: buildHorizonPlan({ kind: 'ev_soc', objectiveId: 'ev1:ev_soc', currentHourFacts: { aheadOfHourMilestone: true, cheaperHourAhead: true, coldStartFeasible: false }, currentHourClaim: 'released' }),
    });
    const device = buildEvDevice({ id: 'ev1', controlModel: 'binary_power' });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]);
    expect(decisions.get('ev1')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours', releaseIntent: 'binary_release' });
  });

  it('leaves a charger on a solar-surplus setting to that setting in an hour the task skips', () => {
    const waiting = buildDiagnostic({
      deviceId: 'ev1',
      objectiveKind: 'ev_soc',
      horizonPlan: buildHorizonPlan({ kind: 'ev_soc', objectiveId: 'ev1:ev_soc', currentHourFacts: { aheadOfHourMilestone: true, cheaperHourAhead: true, coldStartFeasible: false }, currentHourClaim: 'released' }),
    });
    for (const posture of [{ surplusTracking: true }, { surplusOnly: true as const, surplusTracking: false }]) {
      const device = buildEvDevice({ id: 'ev1', controlModel: 'binary_power', controllable: true, ...posture });
      const decisions = applyDeferredObjectiveAdmission([waiting.evaluation], [device]);
      // No pause intent and no task hold: the surplus posture holds and runs it.
      expect(decisions.get('ev1')).toEqual({ kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours' });
      const applied = applyDeferredAdmissionToInput([device], decisions);
      expect(applied.forceShedSet.has('ev1')).toBe(false);
      expect(applied.devices[0]?.deferredHold).toBeUndefined();
    }
    // Without a surplus setting the task still holds it.
    const plain = buildEvDevice({ id: 'ev1', controlModel: 'binary_power', controllable: true, surplusTracking: false });
    const held = applyDeferredAdmissionToInput([plain], applyDeferredObjectiveAdmission([waiting.evaluation], [plain]));
    expect(held.forceShedSet.has('ev1')).toBe(true);
  });

  it('still lets the task run a surplus-setting charger in an hour it booked', () => {
    const booked = buildDiagnostic({
      deviceId: 'ev1', objectiveKind: 'ev_soc', horizonPlan: buildHorizonPlan({ kind: 'ev_soc', objectiveId: 'ev1:ev_soc' }),
    });
    const device = buildEvDevice({ id: 'ev1', controlModel: 'binary_power', controllable: true, surplusTracking: true });
    expect(applyDeferredObjectiveAdmission([booked.evaluation], [device]).get('ev1')).toMatchObject({ kind: 'planned' });
  });
});

describe('planned admission temperature floor', () => {
  it('includes the temperature target for a planned temperature diagnostic', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      targetTemperatureC: 65,
      horizonPlan: buildHorizonPlan(),
    });
    const device = buildEvDevice({ id: 'heater1', controllable: true });
    const decisions = applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation), [device]);
    expect(decisions.get('heater1')).toMatchObject({ kind: 'planned', deadlineFloorTargetC: 65 });
    expect(applyDeferredAdmissionToInput([device], decisions).devices[0]).toHaveProperty('deadlineFloorTargetC', 65);
  });

  it('skips EV diagnostics', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'ev1',
      objectiveId: 'ev1:ev_soc',
      objectiveKind: 'ev_soc',
      targetPercent: 80,
      currentPercent: 40,
      kWhPerUnitBanded: 1,
      horizonPlan: buildHorizonPlan({ kind: 'ev_soc', objectiveId: 'ev1:ev_soc' }),
    });
    expect(applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation)).get(diagnostic.deviceId)).not.toHaveProperty('deadlineFloorTargetC');
  });

  it('keeps the task setpoint in an hour the task did not book', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      horizonPlan: buildHorizonPlan({
        currentBucket: { bucketId: 'b1', sourceBucketId: 'b1', plannedUsefulEnergyKWh: 0, keepCharging: false, booked: false, expectedStepId: null },
        currentHourClaim: 'released',
      }),
    });
    expect(applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation)).get(diagnostic.deviceId)).toHaveProperty('deadlineFloorTargetC', 65);
  });

  it('keeps the task setpoint in a price-deferred hour', () => {
    // The released hour holds the device through its shed posture: off for a device
    // with an off handle, the setpoint limit for a setpoint-only one. Neither reads
    // the kept setpoint, so the task's floor cannot run the device in this hour;
    // it only keeps the mode target from being written over the task's.
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      targetTemperatureC: 65,
      horizonPlan: buildHorizonPlan({ currentHourFacts: { aheadOfHourMilestone: true, cheaperHourAhead: true, coldStartFeasible: false }, currentHourClaim: 'released' }),
    });
    expect(applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation)).get(diagnostic.deviceId)).toHaveProperty('deadlineFloorTargetC', 65);
  });
});

describe('resolveDeferredHoldCauses', () => {
  // Driven through the real admission: the hold causes cover the devices the task's
  // decision holds idle this hour, so the framing and the hold cannot disagree.
  const holdCausesFor = (diagnostic: DeferredObjectiveDiagnostic) => (
    resolveDeferredHoldCauses(applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation)))
  );

  it('flags a price-deferred device as waiting for cheaper hours, even when at_risk with a booked current bucket', () => {
    // Price-deferral release: the device is idled because a cheaper hour can carry
    // the load, so it gets the "waiting for cheaper hours" framing — not capacity /
    // daily-budget framing (which would miscount the pause as starvation), even
    // though the current bucket still carries booked energy.
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      trajectory: { kind: 'resolved', status: 'at_risk' },
      horizonPlan: buildHorizonPlan({
        status: 'at_risk',
        statusDetail: 'feasible_above_floor',
        currentHourFacts: { aheadOfHourMilestone: true, cheaperHourAhead: true, coldStartFeasible: false },
        currentHourClaim: 'released',
      }),
    });
    expect(holdCausesFor(diagnostic).get('heater1')).toBe('cheaper_hours');
  });

  it('does not flag a normally-planned device that is running this hour', () => {
    const diagnostic = buildDiagnostic({ deviceId: 'heater1', horizonPlan: buildHorizonPlan() });
    expect(holdCausesFor(diagnostic).has('heater1')).toBe(false);
  });

  it('flags an at_risk task holding its device off in an hour it released', () => {
    // A stepped water heater's task is normally `at_risk / feasible_above_floor`:
    // the floor schedule undershoots and only climbing fits. An hour it booked
    // nothing into is still `released`, so admission idles the device and holds it
    // off. The card must say the task is waiting, not blame the house's limit.
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      trajectory: { kind: 'resolved', status: 'at_risk' },
      reasonCode: 'feasible_above_floor',
      horizonPlan: buildHorizonPlan({
        status: 'at_risk',
        statusDetail: 'feasible_above_floor',
        currentBucket: null,
        currentHourClaim: 'released',
      }),
    });
    expect(holdCausesFor(diagnostic).get('heater1')).toBe('cheaper_hours');
  });

  it('says a satisfied task holds its device as done, not waiting for cheaper hours', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      completion: { kind: 'target_reached' },
      trajectory: { kind: 'resolved', status: 'satisfied' },
      horizonPlan: buildHorizonPlan({
        status: 'satisfied', currentBucket: null, plannedUsefulEnergyKWh: 0, currentHourClaim: 'released',
      }),
    });
    expect(holdCausesFor(diagnostic).get('heater1')).toBe('task_done');
  });

  it('does not flag an hour the task still needs', () => {
    // Nothing booked, but the task cannot finish without the hour, so the hour is
    // claimed. The device is not waiting for anything cheaper.
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      trajectory: { kind: 'resolved', status: 'at_risk' },
      horizonPlan: buildHorizonPlan({
        status: 'at_risk',
        statusDetail: 'limited_by_daily_budget',
        currentBucket: null,
        currentHourClaim: 'claimed',
      }),
    });
    expect(holdCausesFor(diagnostic).has('heater1')).toBe(false);
  });
});

/**
 * The property the split exists for: a diagnostic that could not be computed
 * carries no verdict at all, so no consumer can read a data problem as a
 * trajectory claim. Before the split this was a `status: 'unknown'` arm sitting
 * beside the real verdicts, and forgetting to branch on it shipped a bug —
 * gating the external-off overlay on the live status reverted every surface to a
 * cached "On track" while the device was held off.
 */
describe('a diagnostic with no trajectory', () => {
  it('answers no verdict, not a wrong one', () => {
    const diagnostic = buildDiagnostic({
      deviceId: 'heater1',
      trajectory: { kind: 'unavailable', reasonCode: 'objective_missing_charge_rate' },
      horizonPlan: undefined,
    });

    expect(resolvedTrajectoryStatus(diagnostic)).toBeUndefined();
    // Not `on_track`, not `satisfied`, not `cannot_meet` — no status at all.
    for (const status of ['on_track', 'at_risk', 'cannot_meet', 'satisfied', 'invalid'] as const) {
      expect(resolvedTrajectoryStatus(diagnostic)).not.toBe(status);
    }
    expect(applyDeferredObjectiveAdmission(([diagnostic]).map((diagnostic) => diagnostic.evaluation)).get('heater1'))
      .toEqual({ kind: 'inactive', budgetExempt: false });
  });
});
