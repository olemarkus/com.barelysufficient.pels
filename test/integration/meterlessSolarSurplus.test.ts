import { ChargingInstallationPlan } from '../../lib/plan/chargingInstallationPlan';
import { withHomeOperatingMode } from '../../lib/plan/operatingModeDecisionScope';
import { buildIdentityDecorationBundle } from '../../lib/plan/planBuilderDecoration';
import { buildExecutableDeviceIntent } from '../../lib/plan/planExecutionProjection';
import { buildPriceOnlyPlan } from '../../lib/plan/priceOnlyPlan';
import { isSteppedLoadDevice } from '../../lib/plan/planSteppedLoad';
import type { PlanInputDevice } from '../../lib/plan/planTypes';
import type { DeferredDecorationBundle } from '../../packages/planner-types/src/deferredDecoration';
import type { StoragePlanInputKind } from '../../packages/planner-types/src/planInputDevice';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { fixtureTemperatureSetpoints, fixtureModeRead } from '../helpers/temperatureSetpointsFixture';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { buildPlanInputDevice, steppedInputDevice } from '../utils/planTestUtils';

// A home without a whole-home meter: the net draw is estimated from the power
// kept for the house, the managed devices' draw, a home battery's measured
// charge and the production.
const START_MS = Date.UTC(2026, 5, 1, 10);

const planAt = (
  devices: PlanInputDevice[], netBeforeDevicesKw: number | null,
  decisions: DeferredDecorationBundle['decisionsByDeviceId'] = new Map(),
  wiring: Partial<ReturnType<typeof planBuilderWiring>> = {},
) => {
  const state = createPlanEngineState();
  const deps = { ...planBuilderWiring(), getNetBeforeDevicesKw: () => netBeforeDevicesKw, ...wiring };
  const build = (minutes: number) => withHomeOperatingMode({ mode: 'price_only', generation: 1 }, () => (
    buildPriceOnlyPlan(devices, deps, state, ({ devices: admitted }) => new ChargingInstallationPlan({
      ...buildIdentityDecorationBundle(admitted), decisionsByDeviceId: decisions,
    }), START_MS + minutes * 60_000)
  ));
  build(0);
  const plan = build(3);
  if (!plan) throw new Error('Expected a price-only plan');
  return new Map(plan.devices.map(device => [device.id, device]));
};

const pump = (overrides = {}) => buildPlanInputDevice({
  id: 'pump', surplusOnly: true, controllable: true, binaryControl: { on: false },
  measuredPowerKw: 0, expectedPowerKw: 1, ...overrides,
});
const charger = (overrides = {}) => steppedInputDevice({
  id: 'charger', surplusTracking: true, controllable: true, binaryControl: { on: true },
  selectedStepId: 'low', desiredStepId: 'low', currentDrawKw: 0, ...overrides,
});

/** A home battery measured at `signedPowerW`: positive charging, negative discharging. */
const battery = (signedPowerW: number): PlanInputDevice & StoragePlanInputKind => ({
  ...buildPlanInputDevice({
    id: 'battery', isBatteryOrSolar: true, commandAuthority: false, binaryControllable: false, currentDrawKw: 0,
  }),
  storage: {
    reading: 'observed',
    range: { minW: -3000, maxW: 3000, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
    handBackDeferred: false, signedPowerW, observedAtMs: START_MS, claimHeld: false, admissible: true,
    verdict: 'unverified', sent: { kind: 'none' }, deliveryCeilingW: 3000, canSetDischargePower: true,
    ownModeBalancesMeter: false, chargeCeilingW: 3000, ownModeGridCharge: { kind: 'observed' }, powerLimitControl: true,
  },
});

describe('solar surplus without a whole-home meter, with a home battery', () => {
  // 500 W kept for the house and 3 kW of production.
  const NET_KW = 0.5 - 3;

  it('counts what a charging battery already takes from the production', () => {
    expect(planAt([pump(), battery(3000)], NET_KW).get('pump')).toMatchObject({
      plannedState: 'shed', priceOnlyControl: 'solar', reason: { code: 'awaiting_solar_surplus' },
    });
  });

  it('runs the device while the battery is idle or discharging', () => {
    expect(planAt([pump(), battery(0)], NET_KW).get('pump')).toMatchObject({ plannedState: 'keep', priceOnlyControl: 'solar' });
    expect(planAt([pump(), battery(-3000)], NET_KW).get('pump')).toMatchObject({ plannedState: 'keep', priceOnlyControl: 'solar' });
  });

  it('never adds battery discharge to the surplus', () => {
    expect(planAt([pump(), battery(-3000)], -0.5).get('pump')).toMatchObject({ plannedState: 'shed' });
  });
});

describe('solar surplus without a whole-home meter', () => {
  it('runs an on/off device once the estimate covers it and holds it off before that', () => {
    expect(planAt([pump()], -1.1).get('pump')).toMatchObject({
      plannedState: 'shed', priceOnlyControl: 'solar', reason: { code: 'awaiting_solar_surplus' },
    });
    expect(planAt([pump()], -1.5).get('pump')).toMatchObject({ plannedState: 'keep', priceOnlyControl: 'solar' });
  });

  it('counts what another managed device already takes', () => {
    const heater = buildPlanInputDevice({ id: 'heater', controllable: true, measuredPowerKw: 1, currentDrawKw: 1 });
    const devices = planAt([pump(), heater], -1.5);
    expect(devices.get('pump')).toMatchObject({ plannedState: 'shed' });
    // Its owner gave it no job, so PELS only watches it.
    expect(devices.get('heater')?.priceOnlyControl).toBeUndefined();
    expect(devices.get('heater')?.control.commandAuthority).toBe(false);
  });

  it('sets a charger to a higher level when there is more solar', () => {
    const device = charger();
    if (!isSteppedLoadDevice(device)) throw new Error('Expected a stepped charger');
    const steps = device.steppedLoadProfile.steps.filter(({ planningPowerW }) => planningPowerW > 0);
    const [low, high] = [steps[0]!, steps.at(-1)!];
    const modest = planAt([charger()], -(low.planningPowerW / 1000 + 0.3)).get('charger');
    const plenty = planAt([charger()], -(high.planningPowerW / 1000 + 1)).get('charger');
    expect(modest).toMatchObject({ plannedState: 'keep', priceOnlyControl: 'solar', desiredStepId: low.id });
    expect(plenty).toMatchObject({ plannedState: 'keep', priceOnlyControl: 'solar' });
    expect(plenty).not.toMatchObject({ desiredStepId: low.id });
  });

  it('leaves the device to its task in an hour the task books', () => {
    const decisions: DeferredDecorationBundle['decisionsByDeviceId'] = new Map([['pump', { control: 'planned' }]]);
    expect(planAt([pump()], 0.5, decisions).get('pump')).toMatchObject({ plannedState: 'keep', priceOnlyControl: 'task' });
  });

  it('leaves alone a device its owner turned off', () => {
    const device = planAt([pump({ externalOffHoldActive: true })], -3).get('pump');
    expect(device?.priceOnlyControl).toBeUndefined();
    expect(device?.control.commandAuthority).toBe(false);
  });

  it('gives a thermostat with a saved solar switch no job in a home without panels', () => {
    const heater = buildPlanInputDevice({
      id: 'heater', deviceType: 'temperature', controllable: true, binaryControl: { on: true },
      targets: [{ id: 'target_temperature', value: 20, unit: '°C' }], currentTemperature: 19, measuredPowerKw: 0, expectedPowerKw: 1,
    });
    const wiring = {
      getPriceOptimizationSettings: () => ({
        heater: { enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: 2 },
      }),
      prepareTemperatureSetpoints: fixtureTemperatureSetpoints({ modes: fixtureModeRead({ Home: { heater: 21 } }) }),
    };
    expect(planAt([heater], 0.5, new Map(), wiring).get('heater')?.priceOnlyControl).toBe('temperature');
    const without = planAt([heater], null, new Map(), wiring).get('heater');
    expect(without?.priceOnlyControl).toBeUndefined();
    expect(without?.control.commandAuthority).toBe(false);
  });
});

describe('"Only PELS starts this device" without a whole-home meter', () => {
  // Power-limit control off and the start policy on: the policy is its own grant.
  const held = (overrides = {}) => buildPlanInputDevice({
    id: 'heater', controllable: false, commandAuthority: true, startPolicy: 'pels_only',
    binaryControl: { on: true }, measuredPowerKw: 1, currentDrawKw: 1, ...overrides,
  });

  it('turns off a device started outside a smart task', () => {
    const device = planAt([held()], null).get('heater');
    expect(device).toMatchObject({
      plannedState: 'shed', shedAction: 'turn_off', priceOnlyControl: 'start_policy',
      reason: { code: 'awaiting_pels_start' },
    });
    expect(device?.control.commandAuthority).toBe(true);
    // The executor's command: off, by PELS's own authority.
    expect(buildExecutableDeviceIntent(device!, { operatingMode: 'price_only', generation: 1, powerIsMeasured: false }, false))
      .toMatchObject({ commandAuthority: true, binary: { desiredOn: false } });
  });

  it('leaves the device to its task in an hour the task books', () => {
    const decisions: DeferredDecorationBundle['decisionsByDeviceId'] = new Map([['heater', { control: 'planned' }]]);
    expect(planAt([held({ startPolicyHoldLifted: true })], null, decisions).get('heater')).toMatchObject({
      plannedState: 'keep', priceOnlyControl: 'task',
    });
  });

  it('names the task as the reason while the task waits for a cheaper hour', () => {
    const decisions: DeferredDecorationBundle['decisionsByDeviceId'] = new Map([
      ['heater', { control: 'idle', holdCause: 'cheaper_hours', forceShed: true }],
    ]);
    expect(planAt([held({ deferredHold: 'off' })], null, decisions).get('heater')).toMatchObject({
      plannedState: 'shed', priceOnlyControl: 'task', reason: { code: 'deferred_objective_avoid' },
    });
  });

  it('turns off a running solar device even with surplus, and leaves an off one off', () => {
    const policy = { controllable: false, commandAuthority: true, startPolicy: 'pels_only' as const };
    const running = pump({ ...policy, binaryControl: { on: true }, measuredPowerKw: 1, currentDrawKw: 1 });
    expect(planAt([running], -3).get('pump')).toMatchObject({
      plannedState: 'shed', priceOnlyControl: 'solar', reason: { code: 'awaiting_pels_start' },
    });
    expect(planAt([pump(policy)], -3).get('pump')).toMatchObject({
      plannedState: 'inactive', priceOnlyControl: 'solar', reason: { code: 'awaiting_pels_start' },
    });
  });

  it('gives a device without the start policy no job', () => {
    const device = planAt([held({ startPolicy: 'unrestricted', commandAuthority: false })], null).get('heater');
    expect(device?.priceOnlyControl).toBeUndefined();
    expect(device?.control.commandAuthority).toBe(false);
  });
});

describe('a smart task booking a stepped device in a price-only home', () => {
  const heater = (overrides = {}) => steppedInputDevice({
    id: 'heater', controllable: true, binaryControl: { on: true },
    selectedStepId: 'low', desiredStepId: 'low', currentDrawKw: 1.25, ...overrides,
  });
  const stepFor = (bookedPowerKw: number | undefined, overrides = {}) => planAt(
    [heater(overrides)], null, new Map([['heater', { control: 'planned' as const, bookedPowerKw }]]),
  ).get('heater')?.desiredStepId;

  it('runs the highest rung the booking covers, within 1 W of its nameplate', () => {
    expect(stepFor(2)).toBe('medium');
    expect(stepFor(1.999)).toBe('medium');
    expect(stepFor(1.998)).toBe('low');
    expect(stepFor(5)).toBe('max');
  });

  it('runs the lowest active rung with no booked power or a booking below it', () => {
    expect(stepFor(undefined)).toBe('low');
    expect(stepFor(0.5)).toBe('low');
  });

  it('never runs above the accepted maximum', () => {
    expect(stepFor(5, { maximumStepId: 'medium' })).toBe('medium');
    expect(stepFor(undefined, { maximumStepPowerW: 1000 })).toBe('off');
  });

  it('takes the first rung in ladder order between two of the same nameplate', () => {
    const steppedLoadProfile = { steps: [
      { id: 'off', planningPowerW: 0 }, { id: 'low', planningPowerW: 1250 },
      { id: 'a-medium', planningPowerW: 2000 }, { id: 'b-medium', planningPowerW: 2000 },
    ] };
    expect(stepFor(2, { steppedLoadProfile })).toBe('a-medium');
  });

  it('never runs a rung named off, whatever its nameplate', () => {
    const steppedLoadProfile = { steps: [
      { id: 'low', planningPowerW: 1250 }, { id: 'off', planningPowerW: 2000 }, { id: 'max', planningPowerW: 3000 },
    ] };
    expect(stepFor(2, { steppedLoadProfile, selectedStepId: 'low' })).toBe('low');
  });
});
