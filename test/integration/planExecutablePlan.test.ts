import { describe, expect, it } from 'vitest';
import { buildExecutablePlan, hasExecutableShedDevices } from '../utils/executionDecisionFixture';
import { buildExecutableObservedDeviceState } from '../../lib/executor/executablePlanProjection';
import {
  buildExecutableTargetCommand,
  buildExecutableTargetUpdate,
} from '../../lib/executor/executableTargetProjection';
import { hasReleaseCommand } from '../../lib/executor/executablePlan';
import { hasPlannedStep } from '../../lib/planContract/executionPlan';
import type { DevicePlan } from '../../lib/plan/planTypes';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { buildPlanDevice, buildPlanMeta, steppedPlanDevice } from '../utils/planTestUtils';
import { fixtureDeviceReason } from '../utils/deviceReasonTestUtils';
import { buildExecutionPlan } from '../../lib/plan/planExecutionProjection';

const planWithDevices = (devices: DevicePlan['devices']): DevicePlan => ({
  meta: buildPlanMeta({
    totalKw: 1,
    softLimitKw: 5,
    headroomKw: 4}),
  devices,
  chargingPhaseDecisions: [],
  inverterDecisions: [],
  storageReleases: [],
});

describe('planExecutablePlan', () => {
  it.each([false, true])('emits no binary command before power data, saved control=%s', (controllable) => {
    const device = buildPlanDevice({ id: 'needs-energy', unmetered: true, deviceType: 'onoff',
      currentState: 'off', currentOn: false, controllable, plannedState: 'keep' });
    const plan = planWithDevices([device]);
    const command = buildExecutablePlan(plan).devices[0];
    expect(command).not.toHaveProperty('binary');
    expect(buildExecutionPlan(plan).devices[0].stableOperations).not.toContain('uncontrolled_restore');
  });

  it('resumes the ordinary uncontrolled projection once power data returns', () => {
    const device = buildPlanDevice({ id: 'configured-energy', deviceType: 'onoff',
      currentDrawKw: 0, currentState: 'off', currentOn: false, controllable: false, plannedState: 'keep' });
    const plan = planWithDevices([device]);
    expect(buildExecutablePlan(plan).devices[0]).toMatchObject({ binary: { desiredOn: true, source: 'uncontrolled' } });
    expect(buildExecutionPlan(plan).devices[0].stableOperations).toContain('uncontrolled_restore');
  });

  describe('observed binary axis vs effective on', () => {
    // These two fields were ONE field whose meaning depended on which path
    // constructed it. They are separate because two different questions are
    // asked of the same device, and for a binary+stepped device parked at its
    // off step the honest answers differ.
    const steppedProfileAtOff = {
      steps: [
        { id: 'off', planningPowerW: 0 },
        { id: 'low', planningPowerW: 1250 },
      ],
    };

    it('answers both questions for a stepped device parked at its off rung with the switch armed', () => {
      const observed = buildExecutableObservedDeviceState({
        available: true,
        isEvCharger: false,
        id: 'dev-1',
        name: 'Tank',
        binaryControl: { on: true },
        reportedStepId: 'off',
        targets: [],
      }, steppedProfileAtOff);

      // The handle IS on — `shedReleaseActuation` must not treat a binary-off
      // write as a no-op here.
      expect(observed.observedBinaryAxis).toBe('on');
      // ...and the device is nonetheless off, so convergence has nothing to fix.
      expect(observed.observedEffectiveOn).toBe(false);
    });

    it('agrees on both fields for a pure-binary device', () => {
      const on = buildExecutableObservedDeviceState({
        available: true, isEvCharger: false, id: 'dev-1', name: 'Tank', binaryControl: { on: true }, targets: [],
      }, undefined);
      expect(on.observedBinaryAxis).toBe('on');
      expect(on.observedEffectiveOn).toBe(true);

      const off = buildExecutableObservedDeviceState({
        available: true, isEvCharger: false, id: 'dev-1', name: 'Tank', binaryControl: { on: false }, targets: [],
      }, undefined);
      expect(off.observedBinaryAxis).toBe('off');
      expect(off.observedEffectiveOn).toBe(false);
    });

    it('reads an unobserved binary control as on — "may draw, stays sheddable"', () => {
      const unobserved = buildExecutableObservedDeviceState({
        available: true, isEvCharger: false, id: 'dev-1', name: 'Tank', targets: [],
      }, undefined);
      expect(unobserved.observedBinaryAxis).toBe('on');
      expect(unobserved.observedEffectiveOn).toBe(true);
    });
  });

  it('projects executable plan devices as intent, not planner-device wrappers', () => {
    const steppedDevice = steppedPlanDevice({
      id: 'step-1',
      selectedStepId: 'low',
      desiredStepId: 'max',
      reportedStepId: 'low',
    });
    const binaryDevice = buildPlanDevice({
      id: 'binary-1',
      binarySwitchGeneration: 37,
    });

    const executablePlan = buildExecutablePlan(planWithDevices([steppedDevice, binaryDevice]));

    expect(executablePlan.devices).toHaveLength(2);
    expect(executablePlan.devices[0]).toMatchObject({
      id: 'step-1',
      name: steppedDevice.name,
      commandAuthority: true,
      steppedLoad: {
        id: 'step-1',
        desired: {
          stepId: 'max',
        },
      },
    });
    expect(executablePlan.devices[0]).not.toHaveProperty('planDevice');
    // Narrow FIRST and assert the narrowing succeeded, so the `current` check
    // cannot pass vacuously. The path form (`not.toHaveProperty('steppedLoad.current')`)
    // would: `toHaveProperty` throws on a null/undefined receiver and `.not` does
    // not invert a matcher error, so an absent `steppedLoad` would satisfy it.
    const steppedIntent = executablePlan.devices[0];
    expect(steppedIntent !== undefined && hasPlannedStep(steppedIntent)).toBe(true);
    if (steppedIntent !== undefined && hasPlannedStep(steppedIntent)) {
      expect(steppedIntent.steppedLoad).not.toHaveProperty('current');
    }
    // A stepped device gets no binary COMMAND this cycle: absence of the key is
    // the answer, replacing the old `binary: null` slot.
    expect(executablePlan.devices[0]).not.toHaveProperty('binary');
    expect(executablePlan.devices[1]).toMatchObject({
      id: 'binary-1',
      binary: {
        desiredOn: true,
        source: 'controlled',
        binarySwitchGeneration: 37,
      },
    });
    expect(executablePlan.devices[1]).not.toHaveProperty('steppedLoad');
  });

  it('projects target updates into the executor-facing command shape', () => {
    const thermostat = buildPlanDevice({
      id: 'thermostat-1',
      name: 'Thermostat',
      currentTarget: 16,
      currentTemperature: 16,
      plannedTarget: 21,
      // Planner-stamped at finalize: the observed setpoint sits at the
      // normalized shed floor and the plan raises it. The executor no longer
      // re-derives this from shed config — it copies the plan's fact.
      recordRestoreOnTargetApply: true,
      priceTargetShift: { kind: 'none' },
    });
    const intent = thermostat.targetCommand;
    const observed = buildExecutableObservedDeviceState({
      available: true,
      isEvCharger: false,
      id: 'thermostat-1',
      name: 'Thermostat',
      binaryControl: { on: true },
      targets: [{ id: 'target_temperature', value: 16, unit: '°C' }],
    }, undefined);

    expect(buildExecutableTargetUpdate(
      intent,
      observed,
    )).toEqual({
      deviceId: 'thermostat-1',
      name: 'Thermostat',
      desired: 21,
      observedValue: 16,
      isRestoring: true,
    });
  });

  it.each([
    ['mode target', {}, true],
    ['price target', { priceTargetShift: { kind: 'shifted', direction: 'raised', priceLevel: 'cheap' } }, true],
    ['capacity restore', { recordRestoreOnTargetApply: true }, undefined],
    ['capacity limit', { plannedState: 'shed', shedAction: 'set_temperature' }, undefined],
    ['owner override', { temporaryTemperatureActive: true }, undefined],
    ['manual hold', { manualTemperatureHold: { targetC: 21, releasesOnPriceLevelChange: true } }, undefined],
    ['mode preparation', { modePreparation: {
      scheduleId: 'schedule', mode: 'Home', at: '08:00', atMs: 480_000, targetC: 21, standing: true,
    } }, undefined],
    ['Smart task', { temperatureGoalControl: 'standing' }, undefined],
    ['surplus lift', { surplusAbsorbActive: true }, undefined],
  ] as const)('projects comfort contest pacing for %s', (_label, overrides, comfortTarget) => {
    const thermostat = buildPlanDevice({
      id: 'thermostat', currentTarget: 16, currentTemperature: 16, plannedTarget: 21, ...overrides,
    });
    const observed = buildExecutableObservedDeviceState({
      available: true, isEvCharger: false, id: 'thermostat', name: 'Thermostat',
      targets: [{ id: 'target_temperature', value: 16, unit: '°C' }],
    }, undefined);

    const command = buildExecutableTargetCommand(thermostat.targetCommand, observed);
    expect(command).not.toBeNull();
    expect(command?.comfortTarget).toBe(comfortTarget);
  });

  it('honors the plan-time restore stamp only while the write moves the setpoint the way the plan did', () => {
    // The planner's verdict is frozen at build time; the projection's
    // guard (pure diff domain: desired vs observed, no config) keeps a
    // drifted observation honest. Drift UPWARD but still below the desired
    // value: the write still raises — the stamp holds. Documented on
    // `ExecutableTargetIntent.recordRestoreOnTargetApply`.
    const thermostat = buildPlanDevice({
      id: 'thermostat-1',
      name: 'Thermostat',
      currentTarget: 16,
      currentTemperature: 16,
      plannedTarget: 21,
      recordRestoreOnTargetApply: true,
      priceTargetShift: { kind: 'none' },
    });
    const intent = thermostat.targetCommand;
    // Observed moved off the floor (a person nudged it to 17) after the build.
    const observed = buildExecutableObservedDeviceState({
      available: true,
      isEvCharger: false,
      id: 'thermostat-1',
      name: 'Thermostat',
      binaryControl: { on: true },
      targets: [{ id: 'target_temperature', value: 17, unit: '°C' }],
    }, undefined);

    expect(buildExecutableTargetUpdate(intent, observed)).toEqual({
      deviceId: 'thermostat-1',
      name: 'Thermostat',
      desired: 21,
      observedValue: 17,
      isRestoring: true,
    });
  });

  it('suppresses the restore stamp when the drifted observation makes the write a LOWERING one', () => {
    // The user moved the device to 22 between build and apply: writing 21 now
    // LOWERS the setpoint. Advancing the restore clocks for it would delay
    // legitimate restores by the backoff, so the raise-guard suppresses the
    // frozen verdict; the next rebuild re-classifies from the fresh
    // observation.
    const thermostat = buildPlanDevice({
      id: 'thermostat-1',
      name: 'Thermostat',
      currentTarget: 16,
      currentTemperature: 16,
      plannedTarget: 21,
      recordRestoreOnTargetApply: true,
      priceTargetShift: { kind: 'none' },
    });
    const intent = thermostat.targetCommand;
    const observed = buildExecutableObservedDeviceState({
      available: true,
      isEvCharger: false,
      id: 'thermostat-1',
      name: 'Thermostat',
      binaryControl: { on: true },
      targets: [{ id: 'target_temperature', value: 22, unit: '°C' }],
    }, undefined);

    expect(buildExecutableTargetUpdate(intent, observed)).toEqual({
      deviceId: 'thermostat-1',
      name: 'Thermostat',
      desired: 21,
      observedValue: 22,
      isRestoring: false,
    });
  });

  it('records a cooling unit resuming DOWN from its limit, and not once the observation moved past the target', () => {
    // A cooling unit is limited by raising its target, so its resume LOWERS
    // the setpoint (28 -> 22). The guard compares which side of the target the
    // observation is on now with the side the plan decided from, so it needs no
    // direction; a `desired > observed` check never recorded this resume at all.
    const coolingUnit = buildPlanDevice({
      id: 'ac-1',
      name: 'AC',
      currentTarget: 28,
      currentTemperature: 27,
      plannedTarget: 22,
      recordRestoreOnTargetApply: true,
      priceTargetShift: { kind: 'none' },
    });
    const intent = coolingUnit.targetCommand;
    const observedAt = (value: number) => buildExecutableObservedDeviceState({
      available: true,
      isEvCharger: false,
      id: 'ac-1',
      name: 'AC',
      binaryControl: { on: true },
      targets: [{ id: 'target_temperature', value, unit: '°C' }],
    }, undefined);

    expect(buildExecutableTargetUpdate(intent, observedAt(28))).toMatchObject({ desired: 22, isRestoring: true });
    // Someone set it to 20 between build and apply: writing 22 now RAISES it.
    expect(buildExecutableTargetUpdate(intent, observedAt(20))).toMatchObject({ desired: 22, isRestoring: false });
  });

  it('does not project binary intent for target-only devices', () => {
    const targetOnly = buildPlanDevice({
      id: 'target-only-1',
      name: 'Target only',
      currentState: 'not_applicable',
      plannedState: 'keep',
      binaryCapabilityId: undefined,
      currentTarget: 19,
      currentTemperature: 19,
      plannedTarget: 21,
    });

    const executablePlan = buildExecutablePlan(planWithDevices([targetOnly]));

    expect(executablePlan.devices[0]).toMatchObject({
      id: 'target-only-1',
      target: {
        deviceId: 'target-only-1',
        desired: 21,
        purpose: 'target_update',
      },
    });
    // The point of this case: a target-only device drives neither other axis.
    expect(executablePlan.devices[0]).not.toHaveProperty('binary');
    expect(executablePlan.devices[0]).not.toHaveProperty('steppedLoad');
  });

  it('projects a shed that lands on a setpoint as a target write and leaves the switch alone', () => {
    const thermostat = buildPlanDevice({
      id: 'thermostat-shed',
      name: 'Thermostat',
      deviceType: 'temperature',
      currentTarget: 21,
      currentTemperature: 21,
      plannedTarget: 16,
      plannedState: 'shed',
      plannedShedTargetKind: 'target_value',
    });

    const [command] = buildExecutablePlan(planWithDevices([thermostat])).devices;

    expect(command).toMatchObject({
      id: 'thermostat-shed',
      commandAuthority: true,
      target: { deviceId: 'thermostat-shed', desired: 16, purpose: 'shed_temperature', restoreFromTarget: 21 },
    });
    // The setpoint is the shed's end state, so the switch gets no command.
    expect(command).not.toHaveProperty('binary');
  });

  it.each([
    [{ code: PLAN_REASON_CODES.startupStabilization }],
    [{ code: PLAN_REASON_CODES.waitingForOtherDevices }],
  ] as const)('does not project EV deadline resume while restore admission is held by %s', (reason) => {
    const evCharger = buildPlanDevice({
      id: 'ev-1',
      name: 'EV Charger',
      isEvCharger: true,
      binaryCapabilityId: 'evcharger_charging',
      plannedState: 'keep',
      currentState: 'on',
      evChargingState: 'plugged_in_paused',
      deferredReleaseIntent: { kind: 'binary_restore' },
      reason,
    });

    const executablePlan = buildExecutablePlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [evCharger],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    });

    expect(executablePlan.devices[0]).not.toHaveProperty('release');
  });

  // The POSITIVE release case. Without this, `release` is the only command axis
  // with no projection test asserting it is ever attached — and since every
  // axis is now a conditional spread, dropping
  // `...(release ? { release } : {})` from `buildExecutableDeviceIntent` would
  // compile cleanly and silently stop the whole smart-task lifecycle release
  // path from actuating. It used to be a required `| null` property, so the
  // compiler caught that; now only this test does.
  it('projects a deferred release intent when restore admission is not held', () => {
    const evCharger = buildPlanDevice({
      id: 'ev-1',
      name: 'EV Charger',
      isEvCharger: true,
      binaryCapabilityId: 'evcharger_charging',
      plannedState: 'keep',
      currentState: 'on',
      evChargingState: 'plugged_in_paused',
      deferredReleaseIntent: { kind: 'binary_restore' },
    });

    const executablePlan = buildExecutablePlan({
      meta: buildPlanMeta({
        totalKw: 1,
        softLimitKw: 5,
        headroomKw: 4}),
      devices: [evCharger],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    });

    const intent = executablePlan.devices[0];
    expect(intent !== undefined && hasReleaseCommand(intent)).toBe(true);
    if (intent !== undefined && hasReleaseCommand(intent)) {
      expect(intent.release.kind).toBe('binary_restore');
      expect(intent.release.deviceId).toBe('ev-1');
    }
  });

  describe('hasExecutableShedDevices', () => {
    const shedReason = fixtureDeviceReason('shed due to capacity')!;

    it('detects shed posture from binary shed intent', () => {
      const plan = planWithDevices([
        buildPlanDevice({
          id: 'binary-shed',
          plannedState: 'shed',
          reason: shedReason,
        }),
      ]);
      expect(hasExecutableShedDevices(plan, buildExecutablePlan(plan))).toBe(true);
    });

    it('moves a refused stepped device to its shed step without sending the stop', () => {
      const shed = steppedPlanDevice({
        id: 'heater', plannedState: 'shed', shedAction: 'turn_off', plannedShedTargetKind: 'binary_off',
        currentState: 'on', selectedStepId: 'low', desiredStepId: 'low', reason: shedReason,
      });
      expect(buildExecutablePlan(planWithDevices([shed])).devices[0])
        .toMatchObject({ steppedLoad: { desiredOn: false } });
      const refused = { ...shed, commandableNow: false, commandabilityReason: 'binary_command_refused' as const };
      const device = buildExecutablePlan(planWithDevices([refused])).devices[0];
      expect(device).toHaveProperty('steppedLoad');
      expect(device).not.toHaveProperty('steppedLoad.desiredOn');
    });

    it('detects shed posture from stepped shed intent', () => {
      const plan = planWithDevices([
        steppedPlanDevice({
          id: 'stepped-shed',
          plannedState: 'shed',
          shedAction: 'turn_off',
          selectedStepId: 'low',
          reason: shedReason,
        }),
      ]);
      expect(hasExecutableShedDevices(plan, buildExecutablePlan(plan))).toBe(true);
    });

    it('detects shed posture from shed_temperature target intent', () => {
      const plan = planWithDevices([
        buildPlanDevice({
          id: 'thermostat-shed',
          plannedState: 'shed',
          shedAction: 'set_temperature',
          currentTarget: 21,
          currentTemperature: 21,
          plannedTarget: 16,
          reason: shedReason,
        }),
      ]);
      expect(hasExecutableShedDevices(plan, buildExecutablePlan(plan))).toBe(true);
    });

    it('does not count an underspecified set_step shed because its executable intent is null', () => {
      const plan = planWithDevices([
        steppedPlanDevice({
          id: 'underspecified',
          plannedState: 'shed',
          shedAction: 'set_step',
          selectedStepId: undefined,
          desiredStepId: undefined,
          reason: shedReason,
        }),
      ]);
      expect(hasExecutableShedDevices(plan, buildExecutablePlan(plan))).toBe(false);
    });

    it('counts a planner-shed device held by restore admission (cooldown) as shed posture', () => {
      // Cooldown-held shed devices are uncommandable but still semantically shed; the gate
      // must keep them in posture so unrelated stepped restores remain bounded.
      const plan = planWithDevices([
        buildPlanDevice({
          id: 'held-shed',
          plannedState: 'shed',
          reason: fixtureDeviceReason('meter settling (30s remaining)')!,
        }),
      ]);
      expect(hasExecutableShedDevices(plan, buildExecutablePlan(plan))).toBe(true);
    });

    it('returns false for a plan with only keep devices', () => {
      const plan = planWithDevices([buildPlanDevice()]);
      expect(hasExecutableShedDevices(plan, buildExecutablePlan(plan))).toBe(false);
    });

    it('keeps a hold on a device that refused its stop without sending the stop again', () => {
      // A surplus hold re-adds the device after shedding; while it waits out
      // its refusal backoff, the hold stands and no OFF reaches the executor.
      const held = buildPlanDevice({
        id: 'socket', plannedState: 'shed', surplusOnly: true, currentState: 'on', currentOn: true,
        reason: { code: PLAN_REASON_CODES.awaitingSolarSurplus },
      });
      const refused = { ...held, commandableNow: false, commandabilityReason: 'binary_command_refused' as const };
      expect(buildExecutablePlan(planWithDevices([held])).devices[0]).toMatchObject({ binary: { desiredOn: false } });
      const plan = planWithDevices([refused]);
      expect(plan.devices[0]?.plannedState).toBe('shed');
      expect(buildExecutablePlan(plan).devices[0]).not.toHaveProperty('binary');
    });

    it('does NOT count a "Run on solar surplus" hold as capacity-shed posture', () => {
      // A dump load merely waiting for export is an opt-in posture, not capacity
      // pressure — it must not bound unrelated stepped restores at their lowest step.
      const plan = planWithDevices([
        buildPlanDevice({
          id: 'pool-pump',
          plannedState: 'shed',
          surplusOnly: true,
          reason: { code: PLAN_REASON_CODES.awaitingSolarSurplus },
        }),
      ]);
      expect(hasExecutableShedDevices(plan, buildExecutablePlan(plan))).toBe(false);
    });

    it('still counts a surplusOnly device that is GENUINELY capacity-shed as posture', () => {
      // Discriminated on the reason code, not the surplusOnly flag: an engaged dump
      // load shed for capacity carries a `capacity` reason and MUST still block.
      const plan = planWithDevices([
        buildPlanDevice({
          id: 'pool-pump',
          plannedState: 'shed',
          surplusOnly: true,
          reason: shedReason,
        }),
      ]);
      expect(hasExecutableShedDevices(plan, buildExecutablePlan(plan))).toBe(true);
    });
  });

  it('uses observed state when projecting target updates', () => {
    const thermostat = buildPlanDevice({
      id: 'thermostat-1',
      name: 'Thermostat',
      currentTarget: 18,
      currentTemperature: 18,
      plannedTarget: 20,
    });
    const intent = thermostat.targetCommand;
    const observed = buildExecutableObservedDeviceState({
      available: true,
      isEvCharger: false,
      id: 'thermostat-1',
      name: 'Thermostat',
      binaryControl: { on: true },
      targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
    }, undefined);

    // An ordinary target raise (18 -> 20, not from a shed floor) carries no
    // planner restore stamp, so the update is not a restore.
    expect(buildExecutableTargetUpdate(
      intent,
      observed,
    )).toEqual({
      deviceId: 'thermostat-1',
      name: 'Thermostat',
      desired: 20,
      observedValue: 18,
      isRestoring: false,
      comfortTarget: true,
    });
  });
});
