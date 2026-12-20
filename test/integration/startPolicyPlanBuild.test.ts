import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { isSmartTaskHoldReason } from '../../lib/planContract/planDecisionSemantics';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { decorateWithoutDeferredObjectives } from '../../lib/plan/planBuilderDecoration';
import {
  applyDeferredAdmissionToInput,
  type DeferredAdmissionDecision,
} from '../../lib/objectives/deferredObjectives/admission';
import { buildExecutableDeviceIntent } from '../utils/executionDecisionFixture';
import { hasBinaryCommand } from '../../lib/executor/executablePlan';
import { resolvePlannedShedTargetKind } from '../../lib/plan/planActionMaterialization';
import { POWER_SAMPLE_STALE_SHED_TIMEOUT_MS } from '../../lib/power/sampleFreshness';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import type {
  BinaryControlDiscriminantProbe, MeteredDiscriminantProbe, PlanInputDevice, TemperatureDiscriminantProbe,
} from '../../lib/plan/planTypes';
import { inputDevice, steppedProfile } from '../utils/planConvergenceFixtures';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { fixtureTemperatureSetpoints } from '../helpers/temperatureSetpointsFixture';
import { withCapacityPace } from '../helpers/capacityPaceFixture';
import { configuredHardCap } from '../helpers/configuredHardCap';

/**
 * The "Only PELS starts this device" policy, driven through a WHOLE plan build.
 *
 * This spec exists because the first version of the feature was proved only by
 * unit tests on the hold resolver and by `buildInitialPlanDevices` in isolation.
 * Both bypass `finalizePlanDevices`, and therefore bypassed
 * `validatePlanReasonPair` — which rejects any reason code not listed as legal
 * for the device's planned state. The reason was missing from the codes legal for `shed`,
 * so every `pels_only` device threw in test and would have logged
 * `plan_reason_pair_invalid` on every production build, forever, for a state that
 * is permanent by design.
 *
 * The lesson is the assertion: a new plan reason is not landed until a full build
 * has produced it.
 */

/**
 * A decoration seam driven by a REAL admission decision.
 *
 * The decision value is the input a smart task's allocator produces; everything
 * downstream of it — the authority term, the release intent, and the
 * `startPolicyHoldLifted` stamp this suite is about — runs through the real
 * `applyDeferredAdmissionToInput`. Hand-building the bundle instead would assert
 * the fixture rather than the producer.
 */
const decorateWithDecision = (
  deviceId: string,
  decision: DeferredAdmissionDecision,
) => (input: { devices: PlanInputDevice[] }) => {
  const decisions = new Map([[deviceId, decision]]);
  const admission = applyDeferredAdmissionToInput(input.devices, decisions);
  return {
    ...admission, evTaskBooking: 'not_booked' as const,
  };
};

const plannedDecision: DeferredAdmissionDecision = {
  kind: 'planned',
  budgetExempt: false,
  engageBoost: false,
  reservesStartupPower: false,
  releaseIntent: 'binary_restore',
};

const idleDecision: DeferredAdmissionDecision = { kind: 'idle', budgetExempt: false, holdCause: 'cheaper_hours' };

/** Not governing the device at all, so the hold stays (owner ruling, 2026-09-10). */
const inactiveDecision: DeferredAdmissionDecision = { kind: 'inactive', budgetExempt: false };

/** 0.8 kW usable: a 1 kW charger does not fit. */
const TIGHT_CAPACITY = {
  capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 1, marginKw: 0.2, periodMinutes: 60,
} as const;

const buildBuilder = (
  overrides: Partial<ConstructorParameters<typeof PlanBuilder>[0]> = {},
): PlanBuilder => new PlanBuilder({
  ...planBuilderWiring(),
  capacityGuard: createTestCapacityGuard({ homeId: 'main' }),
  // Deliberately roomy: no capacity pressure anywhere, so the only thing that can
  // put a device in the shed set is the posture under test.
  getCapacitySettings: () => configuredHardCap({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 50, marginKw: 0.2, periodMinutes: 60 }),
  getPowerTracker: () => ({ lastTimestamp: Date.now(), lastPowerW: 500 }),
  // Default: no smart tasks, so the policy acts on its own. The cases that need
  // one override this with `decorateWithDecision`, which drives real admission.
  decorateDeferredObjectives: decorateWithoutDeferredObjectives,
  ...overrides,
}, createPlanEngineState());

const charger = (
  startPolicy: 'unrestricted' | 'pels_only',
  binaryControl: { on: boolean } = { on: true },
): PlanInputDevice => inputDevice({
  id: 'charger',
  name: 'Charger',
  binaryCapabilityId: 'onoff',
  binaryControl,
  currentState: binaryControl.on ? 'on' : 'off',
  currentDrawKw: binaryControl.on ? 1 : 0,
  expectedPowerKw: 1,
  // The case the feature exists for: managed, but the owner has Power-limit
  // control OFF. The policy is what gives PELS the lever at all.
  controllable: false,
  managed: true,
  commandAuthority: startPolicy === 'pels_only',
  startPolicy,
});

/** The Aug-31 production shape: a stepped charger with a configured `set_step` floor. */
const steppedCharger = (startPolicy: 'unrestricted' | 'pels_only', on = true): PlanInputDevice => inputDevice({
  id: 'charger',
  name: 'Charger',
  binaryCapabilityId: 'onoff',
  binaryControl: { on },
  currentState: on ? 'on' : 'off',
  currentDrawKw: on ? 3 : 0,
  expectedPowerKw: 3,
  steppedLoadProfile: steppedProfile,
  selectedStepId: on ? 'max' : 'off',
  desiredStepId: on ? 'max' : 'off',
  controllable: false,
  managed: true,
  commandAuthority: startPolicy === 'pels_only',
  startPolicy,
});

/** A thermostat that also has an on/off handle, with a configured setback floor. */
const thermostat = (
  startPolicy: 'unrestricted' | 'pels_only', state: 'idle' | 'heating' = 'heating',
): PlanInputDevice => {
  const loose: Partial<PlanInputDevice>
  & BinaryControlDiscriminantProbe
  & MeteredDiscriminantProbe
  & TemperatureDiscriminantProbe & {
    deviceType?: 'temperature' | 'onoff';
    binaryCapabilityId?: string;
    controllable?: boolean; managed?: boolean; commandAuthority?: boolean;
  } = {
    id: 'heater',
    name: 'Heater',
    deviceType: 'temperature',
    binaryCapabilityId: 'onoff',
    binaryControl: { on: true },
    currentState: 'on',
    currentDrawKw: state === 'idle' ? 0 : 2,
    expectedPowerKw: 2,
    currentTemperature: state === 'idle' ? 22 : 21,
    currentTarget: 22,
    targets: [{ id: 'target_temperature', value: 22, unit: '°C' }],
    controllable: false,
    managed: true,
    commandAuthority: startPolicy === 'pels_only',
    startPolicy,
  };
  return inputDevice(loose);
};

describe('start policy through a whole plan build', () => {
  beforeEach(() => {
    // The capacity-pace fixtures need an ordinary minute outside the end-of-hour drain.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 0, 1, 12, 37));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('produces a valid finalized plan for a pels_only device', async () => {
    // `validatePlanReasonPair` throws in the test tiers, so reaching the
    // assertion at all is half of what this proves.
    const plan = await buildBuilder().buildDevicePlanSnapshot([charger('pels_only')]);

    const device = plan.devices.find((entry) => entry.id === 'charger');
    expect(device?.plannedState).toBe('shed');
    expect(device?.reason?.code).toBe(PLAN_REASON_CODES.awaitingPelsStart);
  });

  it('leaves an unrestricted device alone when nothing is pressing on capacity', async () => {
    const plan = await buildBuilder().buildDevicePlanSnapshot([charger('unrestricted')]);

    const device = plan.devices.find((entry) => entry.id === 'charger');
    expect(device?.plannedState).not.toBe('shed');
    expect(device?.reason?.code).not.toBe(PLAN_REASON_CODES.awaitingPelsStart);
  });

  it('lets a smart task start a held device once its planned hour arrives', async () => {
    // The feature's headline promise, and the case the hold made unreachable: a
    // device the policy has already taken OFF is exactly the device a task has to
    // be able to start. While `getInactiveReason` read the owner's raw policy it
    // pinned this device `inactive` every cycle, and no start intent is ever built
    // for an inactive device — so "It runs when a smart task needs it to" was
    // false for every device the hold was working on.
    const plan = await buildBuilder({
      decorateDeferredObjectives: decorateWithDecision('charger', plannedDecision),
    }).buildDevicePlanSnapshot([charger('pels_only', { on: false })]);

    const device = plan.devices.find((entry) => entry.id === 'charger');
    expect(device?.plannedState).toBe('keep');
    expect(device?.reason?.code).not.toBe(PLAN_REASON_CODES.awaitingPelsStart);
    // Through the executor projection, because `plannedState: 'keep'` alone is
    // not a turn-on: the intent is what actually reaches a device write.
    const intent = buildExecutableDeviceIntent(device!, plan.meta, plan.ordinaryStartsHeld === true);
    expect(hasBinaryCommand(intent) ? intent.binary : undefined)
      .toMatchObject({ deviceId: 'charger', desiredOn: true });
  });

  describe('a device whose own task released this hour', () => {
    // The lift is deliberately narrow: `idle` means the task can finish without
    // this hour, typically waiting for a cheaper one. It GOVERNS the device without
    // driving it, so the device must stay off — but held by its task, whose reason
    // says what it waits for. Prod 2026-11-07: an already-off stepped charger read
    // a bare "Off" while its task waited for cheaper hours, because the posture
    // parked it `inactive` with its own reason.
    it.each([
      ['an on/off charger', () => charger('pels_only', { on: false })],
      ['a stepped charger', () => steppedCharger('pels_only', false)],
    ])('keeps %s off with the task\u2019s reason once it is off', async (_label, device) => {
      const plan = await buildBuilder({
        decorateDeferredObjectives: decorateWithDecision('charger', idleDecision),
      }).buildDevicePlanSnapshot([device()]);

      const planned = plan.devices.find((entry) => entry.id === 'charger');
      expect(planned?.plannedState).toBe('shed');
      expect(planned?.reason?.code).toBe(PLAN_REASON_CODES.deferredObjectiveAvoid);
      expect(planned?.deferredHoldActive).toBe(true);
      expect(planned?.nonCapacityHoldShed).toBe(true);
      const intent = buildExecutableDeviceIntent(planned!, plan.meta, plan.ordinaryStartsHeld === true);
      expect(hasBinaryCommand(intent) && intent.binary.desiredOn).not.toBe(true);
    });

    // A car above the charger's own battery level, with a task to charge it
    // further: the target keeps the charger off outside the task's booked hours,
    // but the task is what the car waits for, so its reason keeps the card.
    it.each([true, false])('keeps the task\u2019s reason over a reached charge target (on=%s)', async (on) => {
      const plan = await buildBuilder({
        decorateDeferredObjectives: decorateWithDecision('charger', idleDecision),
      }).buildDevicePlanSnapshot([{
        ...charger('unrestricted', { on }),
        chargeTargetHold: { kind: 'target_reached', targetPercent: 40 },
      }]);

      const planned = plan.devices.find((entry) => entry.id === 'charger');
      expect(planned).toMatchObject({
        plannedState: 'shed',
        reason: { code: PLAN_REASON_CODES.deferredObjectiveAvoid },
        deferredHoldActive: true,
      });
      const intent = buildExecutableDeviceIntent(planned!, plan.meta, plan.ordinaryStartsHeld === true);
      expect(hasBinaryCommand(intent) && intent.binary.desiredOn).not.toBe(true);
    });
  });

  it('takes a stepped device to OFF rather than the owner\u2019s configured rung', async () => {
    // The production shape: an EV charger whose Power limiting is configured
    // `set_step`. The hold's own intent is off, but the rung was priced from the
    // CONFIGURED floor before the override applied, and the materializer then read
    // that active rung as the decided end state — so the charger parked at its
    // lowest current and kept drawing under a switch promising PELS turns it off.
    const plan = await buildBuilder({
      getShedBehavior: () => ({ action: 'set_step' as const }),
    }).buildDevicePlanSnapshot([steppedCharger('pels_only')]);

    const device = plan.devices.find((entry) => entry.id === 'charger');
    expect(device?.plannedState).toBe('shed');
    expect(resolvePlannedShedTargetKind(device!)).toBe('binary_off');
  });

  it.each([
    { on: true, chargeTargetHold: { kind: 'none' } },
    { on: false, chargeTargetHold: { kind: 'none' } },
    { on: true, chargeTargetHold: { kind: 'target_reached', targetPercent: 40 } },
    { on: false, chargeTargetHold: { kind: 'target_reached', targetPercent: 40 } },
  ] as const)('leaves a stepped charger as observed during replanning (%j)', async ({ on, chargeTargetHold }) => {
    const plan = await buildBuilder({
      getShedBehavior: () => ({ action: 'set_step' }),
      decorateDeferredObjectives: decorateWithDecision('charger', { kind: 'waiting', budgetExempt: false }),
    }).buildDevicePlanSnapshot([{ ...steppedCharger('pels_only', on), chargeTargetHold }]);

    const device = plan.devices[0];
    expect(device).toMatchObject({ plannedState: on ? 'keep' : 'inactive', waitingForTaskPlan: true });
    const intent = buildExecutableDeviceIntent(device!, plan.meta, plan.ordinaryStartsHeld === true);
    expect(intent).not.toHaveProperty('binary');
    expect(intent).not.toHaveProperty('steppedLoad');
    expect(intent).not.toHaveProperty('release');
  });

  it('still holds a charger waiting for a battery reading while replanning', async () => {
    const plan = await buildBuilder({
      decorateDeferredObjectives: decorateWithDecision('charger', { kind: 'waiting', budgetExempt: false }),
    }).buildDevicePlanSnapshot([{
      ...steppedCharger('pels_only'),
      chargeTargetHold: { kind: 'awaiting_level' },
    }]);

    expect(plan.devices[0]).toMatchObject({
      plannedState: 'shed', reason: { code: PLAN_REASON_CODES.awaitingBatteryLevel },
    });
  });

  it('leaves a waiting thermostat with no withheld demand out of the smart task hold count', async () => {
    const plan = await buildBuilder({
      decorateDeferredObjectives: decorateWithDecision('heater', { kind: 'waiting', budgetExempt: false }),
    }).buildDevicePlanSnapshot([thermostat('pels_only', 'idle')]);
    const device = plan.devices[0]!;
    expect(device).toMatchObject({
      plannedState: 'keep', waitingForTaskPlan: true, reason: { code: PLAN_REASON_CODES.keep },
    });
    expect(isSmartTaskHoldReason(device.reason)).toBe(false);
    expect(device.targetCommand).toBeUndefined();
  });

  it('requires headroom to resume an off device when the waiting task gets its plan', async () => {
    let decision: DeferredAdmissionDecision = idleDecision;
    const builder = buildBuilder({
      getCapacitySettings: () => configuredHardCap(TIGHT_CAPACITY),
      getPowerTracker: () => withCapacityPace({ lastTimestamp: Date.now(), lastPowerW: 500 }, TIGHT_CAPACITY, 0.8),
      decorateDeferredObjectives: (input) => decorateWithDecision('charger', decision)(input),
    });
    const device = charger('unrestricted', { on: false });
    const idle = await builder.buildDevicePlanSnapshot([device]);
    expect(idle.devices[0]?.plannedState).toBe('shed');

    decision = { kind: 'waiting', budgetExempt: false };
    const wait = await builder.buildDevicePlanSnapshot([device]);
    expect(wait.devices[0]?.reason.code).toBe(PLAN_REASON_CODES.deferredObjectiveWaitingForPlan);

    decision = plannedDecision;
    const resume = await builder.buildDevicePlanSnapshot([device]);
    expect(resume.devices[0]?.reason.code).toBe(PLAN_REASON_CODES.insufficientHeadroom);
    const intent = buildExecutableDeviceIntent(resume.devices[0]!, resume.meta, resume.ordinaryStartsHeld === true);
    expect(hasBinaryCommand(intent) && intent.binary.desiredOn).toBe(false);
  });

  it('keeps holding a device whose task is inactive', async () => {
    // The blunt case the feature was built for: a task whose precondition failed
    // (an EV that will not report its state of charge) must leave the device
    // off, not running on a manual start.
    const plan = await buildBuilder({
      decorateDeferredObjectives: decorateWithDecision('charger', inactiveDecision),
    }).buildDevicePlanSnapshot([charger('pels_only', { on: false })]);

    const device = plan.devices.find((entry) => entry.id === 'charger');
    expect(device?.plannedState).toBe('inactive');
    expect(device?.reason?.code).toBe(PLAN_REASON_CODES.awaitingPelsStart);
  });

  it('does not start a held device in a booked hour the house has no room for', async () => {
    // The lift hands the device to ordinary admission; it does not start it, also
    // in a hour booked at 0 kWh because the forecast saw no room. With 0.3 kW of
    // room under the limit, the charger's 1 kW does not fit, so it stays off — for
    // capacity now, not for the start policy, and the resume request does not
    // override that.
    const plan = await buildBuilder({
      getCapacitySettings: () => configuredHardCap(TIGHT_CAPACITY),
      getPowerTracker: () => withCapacityPace({ lastTimestamp: Date.now(), lastPowerW: 500 }, TIGHT_CAPACITY, 0.8),
      decorateDeferredObjectives: decorateWithDecision('charger', plannedDecision),
    }).buildDevicePlanSnapshot([charger('pels_only', { on: false })]);

    const device = plan.devices.find((entry) => entry.id === 'charger');
    expect(device?.plannedState).toBe('shed');
    expect(device?.reason?.code).toBe(PLAN_REASON_CODES.insufficientHeadroom);
    const intent = buildExecutableDeviceIntent(device!, plan.meta, plan.ordinaryStartsHeld === true);
    expect(hasBinaryCommand(intent) ? intent.binary.desiredOn : false).toBe(false);
  });

  describe('an off device the previous plan did not keep is started through admission', () => {
    // Only a keep PELS decided with command authority stays a keep without
    // admission. Every other off device is a start, one plan later just as on
    // the first plan: 1 kW does not fit in 0.3 kW of room.
    const tightBuilder = (decide?: () => DeferredAdmissionDecision) => buildBuilder({
      getCapacitySettings: () => configuredHardCap(TIGHT_CAPACITY),
      getPowerTracker: () => withCapacityPace({ lastTimestamp: Date.now(), lastPowerW: 500 }, TIGHT_CAPACITY, 0.8),
      ...(decide ? { decorateDeferredObjectives: (input: { devices: PlanInputDevice[] }) => (
        decorateWithDecision('charger', decide())(input)
      ) } : {}),
    });
    const offCharger = (overrides: Parameters<typeof inputDevice>[0] = {}): PlanInputDevice => inputDevice({
      id: 'charger',
      name: 'Charger',
      binaryCapabilityId: 'onoff',
      binaryControl: { on: false },
      currentState: 'off',
      currentDrawKw: 0,
      expectedPowerKw: 1,
      controllable: true,
      managed: true,
      ...overrides,
    });
    const expectNotStarted = (plan: Awaited<ReturnType<PlanBuilder['buildDevicePlanSnapshot']>>) => {
      const device = plan.devices.find((entry) => entry.id === 'charger');
      expect(device?.plannedState).toBe('shed');
      expect(device?.reason?.code).toBe(PLAN_REASON_CODES.insufficientHeadroom);
      const intent = buildExecutableDeviceIntent(device!, plan.meta, plan.ordinaryStartsHeld === true);
      expect(hasBinaryCommand(intent) ? intent.binary.desiredOn : false).toBe(false);
    };

    it('when a booked hour lifts the hold the previous plan held it off under', async () => {
      let decision: DeferredAdmissionDecision = inactiveDecision;
      const builder = tightBuilder(() => decision);
      const held = await builder.buildDevicePlanSnapshot([charger('pels_only', { on: false })]);
      expect(held.devices.find((entry) => entry.id === 'charger')?.plannedState).toBe('inactive');

      decision = plannedDecision;
      expectNotStarted(await builder.buildDevicePlanSnapshot([charger('pels_only', { on: false })]));
    });

    it('when it comes back from unavailable', async () => {
      const builder = tightBuilder();
      const unavailable = await builder.buildDevicePlanSnapshot([
        offCharger({ commandableNow: false, commandabilityReason: 'device_unavailable' }),
      ]);
      expect(unavailable.devices.find((entry) => entry.id === 'charger')?.plannedState).toBe('inactive');

      expectNotStarted(await builder.buildDevicePlanSnapshot([offCharger()]));
    });

    it('when the owner turns Power-limit control on while it is off', async () => {
      const builder = tightBuilder();
      const uncontrolled = await builder.buildDevicePlanSnapshot([offCharger({ controllable: false })]);
      expect(uncontrolled.devices.find((entry) => entry.id === 'charger')?.plannedState).toBe('keep');

      expectNotStarted(await builder.buildDevicePlanSnapshot([offCharger()]));
    });

    it('and still starts it once there is room', async () => {
      let decision: DeferredAdmissionDecision = inactiveDecision;
      const builder = buildBuilder({
        decorateDeferredObjectives: (input) => decorateWithDecision('charger', decision)(input),
      });
      await builder.buildDevicePlanSnapshot([charger('pels_only', { on: false })]);

      decision = plannedDecision;
      const plan = await builder.buildDevicePlanSnapshot([charger('pels_only', { on: false })]);
      const device = plan.devices.find((entry) => entry.id === 'charger');
      expect(device?.plannedState).toBe('keep');
      const intent = buildExecutableDeviceIntent(device!, plan.meta, plan.ordinaryStartsHeld === true);
      expect(hasBinaryCommand(intent) ? intent.binary : undefined)
        .toMatchObject({ deviceId: 'charger', desiredOn: true });
    });
  });

  describe('with Power-limit control on, the policy does not apply', () => {
    // Owner ruling 2026-09-25. With power limiting on PELS already owns when the
    // device runs, so a baseline of off only overrode its own capacity decisions.
    // Production 2026-09-25: a pels_only EV charger with power limiting on sat
    // `awaiting_pels_start` at 46% from the moment its task's deadline passed,
    // with the house under its cap.
    const limitedCharger = (on: boolean): PlanInputDevice => inputDevice({
      id: 'charger',
      name: 'Charger',
      binaryCapabilityId: 'onoff',
      binaryControl: { on },
      currentState: on ? 'on' : 'off',
      currentDrawKw: on ? 1 : 0,
      expectedPowerKw: 1,
      controllable: true,
      managed: true,
      startPolicy: 'pels_only',
    });

    it('starts an off device with no smart task once there is room', async () => {
      const plan = await buildBuilder().buildDevicePlanSnapshot([limitedCharger(false)]);

      const device = plan.devices.find((entry) => entry.id === 'charger');
      expect(device?.plannedState).toBe('keep');
      expect(device?.reason?.code).not.toBe(PLAN_REASON_CODES.awaitingPelsStart);
      const intent = buildExecutableDeviceIntent(device!, plan.meta, plan.ordinaryStartsHeld === true);
      expect(hasBinaryCommand(intent) ? intent.binary : undefined)
        .toMatchObject({ deviceId: 'charger', desiredOn: true });
    });

    it('keeps it off for capacity, not the policy, when there is no room', async () => {
      const plan = await buildBuilder({
        getCapacitySettings: () => configuredHardCap(TIGHT_CAPACITY),
        getPowerTracker: () => withCapacityPace({ lastTimestamp: Date.now(), lastPowerW: 500 }, TIGHT_CAPACITY, 0.8),
      }).buildDevicePlanSnapshot([limitedCharger(false)]);

      const device = plan.devices.find((entry) => entry.id === 'charger');
      expect(device?.plannedState).toBe('shed');
      expect(device?.reason?.code).toBe(PLAN_REASON_CODES.insufficientHeadroom);
    });

    it('releases a device the hold turned off when the owner turns power limiting on', async () => {
      // The hold shed it while power limiting was off, which stamps it as a
      // baseline-off device. Turning power limiting on is not the owner
      // withdrawing the policy, so the release must not answer it with "Leave off
      // until turned on again": that would park it off exactly as before.
      const leaveOffOnRelease = vi.fn(() => 'released' as const);
      const builder = buildBuilder({ leaveOffOnRelease });
      const held = await builder.buildDevicePlanSnapshot([charger('pels_only')]);
      expect(held.devices.find((entry) => entry.id === 'charger')?.reason?.code)
        .toBe(PLAN_REASON_CODES.awaitingPelsStart);

      const plan = await builder.buildDevicePlanSnapshot([limitedCharger(false)]);

      expect(leaveOffOnRelease).not.toHaveBeenCalled();
      const device = plan.devices.find((entry) => entry.id === 'charger');
      expect(device?.plannedState).toBe('keep');
      const intent = buildExecutableDeviceIntent(device!, plan.meta, plan.ordinaryStartsHeld === true);
      expect(hasBinaryCommand(intent) ? intent.binary : undefined)
        .toMatchObject({ deviceId: 'charger', desiredOn: true });
    });
  });

  it('does not hold another stepped device at its lowest step while it holds a device off', async () => {
    // The hold honours a configuration, it is not a device limited for power, so
    // the restore-side shed invariant must not count it.
    const heater = inputDevice({
      id: 'heater',
      name: 'Heater',
      binaryCapabilityId: 'onoff',
      binaryControl: { on: true },
      currentState: 'on',
      currentDrawKw: 1.25,
      expectedPowerKw: 3,
      steppedLoadProfile: steppedProfile,
      selectedStepId: 'low',
      desiredStepId: 'max',
      controllable: true,
      managed: true,
    });
    const plan = await buildBuilder().buildDevicePlanSnapshot([charger('pels_only'), heater]);

    expect(plan.devices.find((entry) => entry.id === 'charger')?.reason?.code)
      .toBe(PLAN_REASON_CODES.awaitingPelsStart);
    const other = plan.devices.find((entry) => entry.id === 'heater');
    expect(other?.reason?.code).not.toBe(PLAN_REASON_CODES.shedInvariant);
    expect(other?.desiredStepId).toBe('max');
  });

  it('limits another stepped device one rung, not to its lowest step, while it holds a device off', async () => {
    // The shed side of the same rule: a binary device off because PELS shed it
    // forces a `set_step` device being shed to its lowest active step, but a device
    // held by its start policy is waiting for a smart task, not for power. Four
    // steps, so the next rung down (`mid`) and the lowest active step (`low`) differ.
    const heater = inputDevice({
      id: 'heater',
      name: 'Heater',
      binaryCapabilityId: 'onoff',
      binaryControl: { on: true },
      currentState: 'on',
      currentDrawKw: 3,
      expectedPowerKw: 3,
      steppedLoadProfile: {
        steps: [
          { id: 'off', planningPowerW: 0 },
          { id: 'low', planningPowerW: 1000 },
          { id: 'mid', planningPowerW: 2000 },
          { id: 'max', planningPowerW: 3000 },
        ],
      },
      selectedStepId: 'max',
      desiredStepId: 'max',
      controllable: true,
      managed: true,
    });
    let powerW = 4000;
    const builder = buildBuilder({
      getCapacitySettings: () => configuredHardCap({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2, periodMinutes: 60 }),
      getPowerTracker: () => withCapacityPace(({ lastTimestamp: Date.now(), lastPowerW: powerW }), ({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2, periodMinutes: 60 }), 5),
      getShedBehavior: (deviceId: string) => (
        deviceId === 'heater' ? { action: 'set_step' } : { action: 'turn_off' }
      ),
    });

    // Someone starts the charger outside PELS, and the hold turns it off again.
    const holding = await builder.buildDevicePlanSnapshot([charger('pels_only'), heater]);
    expect(holding.devices.find((entry) => entry.id === 'charger')?.plannedState).toBe('shed');

    // The charger now reads off, and the house goes 0.5 kW over.
    powerW = 5500;
    const plan = await builder.buildDevicePlanSnapshot([charger('pels_only', { on: false }), heater]);

    const limited = plan.devices.find((entry) => entry.id === 'heater');
    expect(limited?.plannedState).toBe('shed');
    expect(limited?.desiredStepId).toBe('mid');
  });

  it('still sheds the hold to OFF when the meter has gone silent', async () => {
    // The fail-closed pass sheds every candidate to its floor, and for this
    // device the floor is OFF — the policy carries its own shed intent, not the
    // owner's power-limiting one. Worth pinning here because the composed gate
    // blocks every further rebuild until a sample returns, so whatever this pass
    // decides is where the device stays for the whole outage.
    const plan = await buildBuilder({
      getShedBehavior: () => ({ action: 'set_step' as const }),
      getPowerTracker: () => ({
        lastTimestamp: Date.now() - POWER_SAMPLE_STALE_SHED_TIMEOUT_MS,
        lastPowerW: 4_400,
      }),
    }).buildDevicePlanSnapshot([steppedCharger('pels_only')]);

    const device = plan.devices.find((entry) => entry.id === 'charger');
    expect(device?.plannedState).toBe('shed');
    expect(device?.reason?.code).toBe(PLAN_REASON_CODES.awaitingPelsStart);
    expect(resolvePlannedShedTargetKind(device!)).toBe('binary_off');
  });

  it('sheds a device its own task holds to OFF when the meter has gone silent', async () => {
    // The task holds the device instead of the policy. The pass must still take
    // it OFF, not to the owner's limiting rung, where it would keep charging in
    // an hour its task released for the whole outage.
    const plan = await buildBuilder({
      getShedBehavior: () => ({ action: 'set_step' as const }),
      getPowerTracker: () => ({
        lastTimestamp: Date.now() - POWER_SAMPLE_STALE_SHED_TIMEOUT_MS - 60_000,
        lastPowerW: 4_400,
      }),
      decorateDeferredObjectives: decorateWithDecision('charger', idleDecision),
    }).buildDevicePlanSnapshot([steppedCharger('pels_only')]);

    const device = plan.devices.find((entry) => entry.id === 'charger');
    expect(device?.plannedState).toBe('shed');
    expect(resolvePlannedShedTargetKind(device!)).toBe('binary_off');
  });

  it('takes a thermostat to OFF rather than its configured limiting temperature', async () => {
    // Same defect on the temperature axis: the configured `set_temperature` floor
    // answers "how far down when the house is short of power", and borrowing it
    // here left the device pinned at its setback, still drawing.
    const plan = await buildBuilder({
      getShedBehavior: () => ({ action: 'set_temperature' as const, temperature: 16 }),
    }).buildDevicePlanSnapshot([thermostat('pels_only')]);

    const device = plan.devices.find((entry) => entry.id === 'heater');
    expect(device?.plannedState).toBe('shed');
    expect(device?.shedAction).toBe('turn_off');
    expect(resolvePlannedShedTargetKind(device!)).toBe('binary_off');
  });
  it('keeps a task-held thermostat OFF through a shed window, not at its limiting temperature', async () => {
    // The setpoint hold lane runs while any shed window is open (startup, a restore
    // or shed cooldown, an overshoot). It must not trade a smart task's OFF hold
    // for the configured setback, which still lets the thermostat heat to it.
    const setback = { action: 'set_temperature' as const, temperature: 16 };
    const state = createPlanEngineState();
    state.restoreBackoff.beginStartupBlock(Date.now());
    const builder = new PlanBuilder({
      ...planBuilderWiring(),
      capacityGuard: createTestCapacityGuard({ homeId: 'main' }),
      getCapacitySettings: () => configuredHardCap({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 50, marginKw: 0.2, periodMinutes: 60 }),
      getPowerTracker: () => ({ lastTimestamp: Date.now(), lastPowerW: 500 }),
      decorateDeferredObjectives: decorateWithDecision('heater', { ...idleDecision, deadlineFloorTargetC: 65 }),
      getShedBehavior: () => setback,
      prepareTemperatureSetpoints: fixtureTemperatureSetpoints({ getShedBehavior: () => setback }),
    }, state);
    const loose: Partial<PlanInputDevice>
    & BinaryControlDiscriminantProbe
    & MeteredDiscriminantProbe
    & TemperatureDiscriminantProbe & {
      deviceType?: 'temperature' | 'onoff';
      binaryCapabilityId?: string;
      controllable?: boolean; managed?: boolean;
    } = {
      id: 'heater', name: 'Heater', deviceType: 'temperature',
      binaryCapabilityId: 'onoff', binaryControl: { on: true }, currentState: 'on',
      currentDrawKw: 2, expectedPowerKw: 2, currentTemperature: 21, currentTarget: 22,
      targets: [{ id: 'target_temperature', value: 22, unit: '°C' }],
      controllable: true, managed: true,
    };
    const powerLimited = inputDevice(loose);
    const plan = await builder.buildDevicePlanSnapshot([powerLimited]);

    const device = plan.devices.find((entry) => entry.id === 'heater');
    expect(device?.plannedState).toBe('shed');
    expect(device?.shedAction).toBe('turn_off');
    expect(resolvePlannedShedTargetKind(device!)).toBe('binary_off');
  });
});
