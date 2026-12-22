/**
 * SDK-boundary e2e for a charger's target battery level ("charge to N%").
 *
 * Every input crosses the Homey boundary: the charger device's `measure_battery`
 * (the car's level, as a Tesla-as-charger or a car-cloud-relaying integration
 * reports it),
 * its plug state, the whole-home meter reading (which is what rebuilds the
 * plan), the settings key, prices and the smart task. Every assertion reads
 * what PELS wrote back to the charger, plus the published plan's reason. No
 * planner, admission or actuator internal is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  DAILY_BUDGET_ENABLED,
  DEVICE_TARGET_POWER_CONFIGS,
  EV_CAR_ASSOCIATIONS,
  EV_CHARGE_TARGET_SETTINGS,
  MANAGED_DEVICES,
  NATIVE_EV_WIRING_DEVICES,
  OPERATING_MODE_SETTING,
  OVERSHOOT_BEHAVIORS,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending, drainUntil } from '../utils/asyncDrain';
import api from '../../api';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { createActivePlanStore } from '../../lib/objectives/deferredObjectives/activePlanStore';

const CHARGER_ID = 'target-charger';
const START_MS = Date.UTC(2026, 0, 1, 17, 5);

type ChargerSetup = {
  /** The battery level on the charger device, or none: a charger that has not reported one. */
  levelPercent: number | null;
  chargeBeforeLevelKnown: boolean;
  /** A current-controlled charger, whose lowest step still charges. */
  stepped?: boolean;
  /** The hard cap; the default leaves ample headroom. */
  capacityLimitKw?: number;
};

const buildCharger = async (setup: ChargerSetup): Promise<MockDevice> => {
  const capabilities = ['measure_power', 'evcharger_charging', 'evcharger_charging_state'];
  const charger = new MockDevice(
    CHARGER_ID,
    'Target charger',
    setup.levelPercent === null ? capabilities : [...capabilities, 'measure_battery'],
    'evcharger',
  );
  await charger.setCapabilityValue('measure_power', 7_000);
  if (setup.levelPercent !== null) await charger.setCapabilityValue('measure_battery', setup.levelPercent);
  await charger.setCapabilityValue('evcharger_charging', true);
  await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
  return charger;
};

/** Hour 17 is cheap, every other hour dear, so a smart task books the hour it starts in. */
const cheapNowPrices = () => Array.from({ length: 24 }, (_, hour) => (hour === 17 ? 5 : 50));

const seedPercentageTask = (): void => {
  mockHomeyInstance.settings.set(`deferred_objective.${CHARGER_ID}`, {
    enabled: true,
    kind: 'ev_soc',
    enforcement: 'soft',
    targetPercent: 80,
    deadlineAtMs: START_MS + 4 * 60 * 60 * 1000,
  });
};

const boot = async (setup: ChargerSetup): Promise<MockDevice> => {
  const charger = await buildCharger(setup);
  setMockDrivers({ ev: new MockDriver('ev', [charger]) });
  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(CAPACITY_LIMIT_KW, setup.capacityLimitKw ?? 20);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(DAILY_BUDGET_ENABLED, false);
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(MANAGED_DEVICES, { [CHARGER_ID]: true });
  // Power-limit control on: the standing command authority the hold needs.
  settings.set(CONTROLLABLE_DEVICES, { [CHARGER_ID]: true });
  settings.set(NATIVE_EV_WIRING_DEVICES, { [CHARGER_ID]: true });
  if (setup.stepped) {
    settings.set(DEVICE_TARGET_POWER_CONFIGS, {
      [CHARGER_ID]: { enabled: true, preset: 'ev_charger_1_phase', max: 7_360 },
    });
    // Power limiting parks it at its lowest current, which still charges. The
    // target must turn it off instead.
    settings.set(OVERSHOOT_BEHAVIORS, { [CHARGER_ID]: { action: 'set_step' } });
  }
  settings.set('capacity_priorities', { Home: { [CHARGER_ID]: 1 } });
  settings.set('price_optimization_enabled', true);
  seedHourlyFlowPricesForTests(Date.UTC(2026, 0, 1), cheapNowPrices());
  settings.set(EV_CHARGE_TARGET_SETTINGS, {
    [CHARGER_ID]: { targetPercent: 30, chargeBeforeLevelKnown: setup.chargeBeforeLevelKnown },
  });
  // The whole-home reading is what rebuilds the plan; it follows the charger.
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/energy/live'
      ? {
        items: [{
          type: 'cumulative',
          id: 'meter-main',
          values: { W: 500 + Number(await charger.getCapabilityValue('measure_power')) },
        }],
      }
      : originalGet(path)
  ));
  return charger;
};

const pump = async (minutes: number): Promise<void> => {
  for (let minute = 0; minute < minutes; minute += 1) {
    await vi.advanceTimersByTimeAsync(60_000);
    await drainPending();
  }
};

type AppUnderTest = ReturnType<typeof createApp>;

const plannedReason = (app: AppUnderTest) => (
  app.planService.getLatestPlanSnapshot()?.devices.find((device) => device.id === CHARGER_ID)?.reason
);

describe('EV charge target (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'Date', 'setTimeout', 'setInterval', 'setImmediate',
        'clearTimeout', 'clearInterval', 'clearImmediate', 'performance',
      ],
    });
    vi.setSystemTime(START_MS);
    resetMockHomey();
    setMockDrivers({});
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([false, true])('charges below its target and turns the charger off once it reaches it (stepped=%s)', async (stepped) => {
    const charger = await boot({ levelPercent: 25, chargeBeforeLevelKnown: true, stepped });
    const app = createApp();
    await app.onInit();
    await pump(3);
    expect(await charger.getCapabilityValue('evcharger_charging')).toBe(true);

    await charger.setCapabilityValue('measure_battery', 30);
    await pump(3);
    expect(await charger.getCapabilityValue('evcharger_charging')).toBe(false);
    expect(plannedReason(app)).toEqual({ code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 30 });
  });

  it('turns a current-controlled charger off at its target while the house is also short of power', async () => {
    // A capacity shed alone would park it at its lowest current, which still
    // charges; reaching the target must still mean off.
    const charger = await boot({ levelPercent: 30, chargeBeforeLevelKnown: true, stepped: true, capacityLimitKw: 1.5 });
    const app = createApp();
    await app.onInit();
    await pump(5);
    expect(await charger.getCapabilityValue('evcharger_charging')).toBe(false);
  });

  it('holds the charger off with no battery level when the owner chose to wait for one', async () => {
    const charger = await boot({ levelPercent: null, chargeBeforeLevelKnown: false });
    const app = createApp();
    await app.onInit();
    await pump(3);
    expect(await charger.getCapabilityValue('evcharger_charging')).toBe(false);
    expect(plannedReason(app)).toEqual({ code: PLAN_REASON_CODES.awaitingBatteryLevel });
  });

  it('allows normal charging with a disabled target and a retained wait-for-level preference', async () => {
    const charger = await boot({ levelPercent: null, chargeBeforeLevelKnown: false });
    mockHomeyInstance.settings.set(EV_CHARGE_TARGET_SETTINGS, {
      [CHARGER_ID]: { disabled: true, chargeBeforeLevelKnown: false },
    });
    const app = createApp();
    await app.onInit();
    await pump(3);

    expect(await charger.getCapabilityValue('evcharger_charging')).toBe(true);
    expect(plannedReason(app)?.code).not.toBe(PLAN_REASON_CODES.awaitingBatteryLevel);
  });

  it.each([false, true])('holds a percentage task before and after its Flow reports a met target (power-limit control=%s)', async (powerLimitControl) => {
    const charger = await boot({ levelPercent: null, chargeBeforeLevelKnown: true });
    mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [CHARGER_ID]: powerLimitControl });
    seedPercentageTask();
    const app = createApp();
    await app.onInit();
    await pump(3);

    expect(await charger.getCapabilityValue('evcharger_charging')).toBe(false);
    expect(plannedReason(app)).toEqual({ code: PLAN_REASON_CODES.awaitingBatteryLevel });

    await charger.setCapabilityValue('measure_power', 0);
    await mockHomeyInstance.flow._actionCardListeners.report_evcharger_battery_level({
      device: CHARGER_ID,
      battery_percent: 85,
    });
    await pump(3);

    expect(await charger.getCapabilityValue('evcharger_charging')).toBe(false);
    expect(plannedReason(app)).toEqual({ code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 80 });
  });

  it('shows an unplugged charger after a percentage task was waiting for its battery level', async () => {
    const charger = await boot({ levelPercent: null, chargeBeforeLevelKnown: true, stepped: true });
    seedPercentageTask();
    const app = createApp();
    await app.onInit();
    await pump(3);
    expect(plannedReason(app)?.code).toBe(PLAN_REASON_CODES.awaitingBatteryLevel);

    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await charger.setCapabilityValue('measure_power', 0);
    await pump(3);

    const plan = app.planService.getLatestPlanSnapshot()?.devices.find(({ id }) => id === CHARGER_ID);
    expect(plan?.chargeTargetHeld).toBeUndefined();
    const card = app.planService.getLatestPlanSnapshotForUi()?.devices?.find(({ id }) => id === CHARGER_ID);
    expect(card?.status.factText).toContain('Unplugged');
    expect(card?.status.reason?.text ?? '').not.toContain('Waiting for battery level');
  });

  it('lets a smart task booked in this hour charge past the target', async () => {
    const charger = await boot({ levelPercent: 50, chargeBeforeLevelKnown: true });
    seedPercentageTask();
    const app = createApp();
    await app.onInit();
    await pump(5);
    expect(await charger.getCapabilityValue('evcharger_charging')).toBe(true);
    expect(app.planService.getPlanDevices().find((device) => device.id === CHARGER_ID)?.chargeTargetHold)
      .toEqual({ kind: 'target_reached', targetPercent: 30 });
  });
});

/**
 * A linked car whose level, read off the car, crosses its charger's target. A
 * parked car loses a little charge, so a whole-percent level can read the target
 * and one point under it in turn. Once the car has reached its target, the
 * charger charges again only after the level falls past the resume margin
 * (3 points); a car that has not reached it this session still charges to it.
 */
describe('EV charge target with a linked car (SDK-boundary e2e)', () => {
  const CAR = 'linked-car';
  const LINKED_CHARGER = 'linked-charger';

  const buildLinked = async (carLevel: number) => {
    const car = new MockDevice(CAR, 'Car', ['ev_charging_state', 'measure_battery'], 'car');
    await car.setCapabilityValue('ev_charging_state', 'plugged_out');
    await car.setCapabilityValue('measure_battery', carLevel);
    const charger = new MockDevice(
      LINKED_CHARGER, 'Linked charger', ['evcharger_charging', 'evcharger_charging_state', 'measure_power'], 'evcharger',
    );
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await charger.setCapabilityValue('measure_power', 0);
    setMockDrivers({ ev: new MockDriver('ev', [car, charger]) });
    const settings = mockHomeyInstance.settings;
    settings.set('power_source', 'homey_energy');
    settings.set('homey_energy_meter_device_id', 'meter-main');
    settings.set(CAPACITY_LIMIT_KW, 20);
    settings.set(CAPACITY_MARGIN_KW, 0);
    settings.set(CAPACITY_DRY_RUN, false);
    settings.set(DAILY_BUDGET_ENABLED, false);
    settings.set(OPERATING_MODE_SETTING, 'Home');
    settings.set(MANAGED_DEVICES, { [LINKED_CHARGER]: true });
    settings.set(CONTROLLABLE_DEVICES, { [LINKED_CHARGER]: true });
    settings.set('capacity_priorities', { Home: { [LINKED_CHARGER]: 1 } });
    settings.set(EV_CAR_ASSOCIATIONS, { [LINKED_CHARGER]: { carIds: [CAR] } });
    settings.set(EV_CHARGE_TARGET_SETTINGS, {
      [LINKED_CHARGER]: { targetPercent: 80, chargeBeforeLevelKnown: true },
    });
    // A live meter that follows the charger: a constant feed is a frozen meter.
    let poll = 0;
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
      if (path !== 'manager/energy/live') return originalGet(path);
      poll += 1;
      const chargerW = Number(await charger.getCapabilityValue('measure_power'));
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 3_000 + chargerW + (poll % 5) } }] };
    });
    const put = vi.spyOn(mockHomeyInstance.api, 'put');
    return {
      car,
      charger,
      /** Every switch-on PELS sent the charger. */
      turnOns: () => put.mock.calls.filter(([path, body]) => (
        path === `manager/devices/device/${LINKED_CHARGER}/capability/evcharger_charging`
        && (body as { value?: unknown }).value === true
      )).length,
    };
  };

  type Linked = Awaited<ReturnType<typeof buildLinked>>;

  // The charger answers PELS's switch: it draws while on and pauses while off.
  const followSwitch = async ({ charger }: Linked): Promise<void> => {
    const on = await charger.getCapabilityValue('evcharger_charging') === true;
    const state = on ? 'plugged_in_charging' : 'plugged_in_paused';
    if (await charger.getCapabilityValue('evcharger_charging_state') !== state) {
      await charger.setCapabilityValue('evcharger_charging_state', state);
    }
    const watts = on ? 7_000 : 0;
    if (Number(await charger.getCapabilityValue('measure_power')) !== watts) {
      await charger.setCapabilityValue('measure_power', watts);
    }
  };

  /** Minutes of app time; each minute brings meter readings and the charger answers PELS. */
  const run = async (linked: Linked, minutes: number, eachMinute?: () => void): Promise<void> => {
    for (let minute = 0; minute < minutes; minute += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      await drainPending();
      await followSwitch(linked);
      eachMinute?.();
    }
  };

  const planned = (app: AppUnderTest) => (
    app.planService.getLatestPlanSnapshot()?.devices.find((device) => device.id === LINKED_CHARGER)
  );

  const chargerLevel = (app: AppUnderTest) => {
    const device = app.planService.getPlanDevices().find(({ id }) => id === LINKED_CHARGER) as {
      stateOfCharge?: { level: { kind: string; percent?: number } };
    } | undefined;
    return device?.stateOfCharge?.level;
  };

  /** Plug the car in on the charger and wait for PELS to adopt its level. */
  const plugInAndLink = async (app: AppUnderTest, linked: Linked, carLevel: number): Promise<void> => {
    await run(linked, 2);
    await linked.charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await linked.charger.setCapabilityValue('evcharger_charging', true);
    await linked.charger.setCapabilityValue('measure_power', 7_000);
    await linked.car.setCapabilityValue('ev_charging_state', 'plugged_in_charging');
    await run(linked, 40);
    await drainUntil(() => chargerLevel(app)?.percent === carLevel);
  };

  /** The car reports a new level; the device poll brings it to the charger. */
  const carReads = async (app: AppUnderTest, linked: Linked, percent: number, eachMinute?: () => void) => {
    await linked.car.setCapabilityValue('measure_battery', percent);
    await run(linked, 7, eachMinute);
    expect(chargerLevel(app)?.percent).toBe(percent);
  };

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'Date', 'setTimeout', 'setInterval', 'setImmediate',
        'clearTimeout', 'clearInterval', 'clearImmediate', 'performance',
      ],
    });
    vi.setSystemTime(Date.UTC(2026, 0, 15, 22, 15, 0));
    resetMockHomey();
    setMockDrivers({});
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('holds a car that reached its target while its level reads one point under it, and charges again past the margin', async () => {
    const linked = await buildLinked(80);
    const app = createApp();
    await app.onInit();
    await plugInAndLink(app, linked, 80);

    // 1. At the target: held off.
    expect(await linked.charger.getCapabilityValue('evcharger_charging')).toBe(false);
    expect(planned(app)?.reason).toEqual({ code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 80 });

    // 2. The level reads 79 and 80 in turn: no restart, and the plan never keeps it.
    const turnOnsAtTarget = linked.turnOns();
    const heldState = planned(app)?.plannedState;
    expect(heldState).not.toBe('keep');
    const plannedStates = new Set<string | undefined>();
    const watchPlan = () => { plannedStates.add(planned(app)?.plannedState); };
    for (const percent of [79, 80, 79, 80, 79]) await carReads(app, linked, percent, watchPlan);
    expect(linked.turnOns()).toBe(turnOnsAtTarget);
    // A kept charger that is off is what restores it at its lowest step.
    expect(plannedStates).toEqual(new Set([heldState]));
    expect(await linked.charger.getCapabilityValue('evcharger_charging')).toBe(false);
    expect(planned(app)?.reason).toEqual({ code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 80 });
    // The device page says the same as the card.
    const fromUi = (await api.ui_devices({ homey: mockHomeyInstance as never })).devices
      .find((device: { id: string }) => device.id === LINKED_CHARGER);
    expect(fromUi).toMatchObject({ stateOfChargeSessionHighPercent: 80 });

    // 3. Past the margin: charges again.
    await carReads(app, linked, 76);
    expect(linked.turnOns()).toBeGreaterThan(turnOnsAtTarget);
    expect(await linked.charger.getCapabilityValue('evcharger_charging')).toBe(true);
  });

  it('holds a percentage smart task that reached its target through a one-point dip, and charges again past the margin', async () => {
    const linked = await buildLinked(75);
    const settings = mockHomeyInstance.settings;
    // No standing charge target: the smart task's own percentage is the only hold.
    settings.set(EV_CHARGE_TARGET_SETTINGS, {});
    // A current-controlled charger: a restart would bring it back at its lowest step.
    settings.set(DEVICE_TARGET_POWER_CONFIGS, {
      [LINKED_CHARGER]: { enabled: true, preset: 'ev_charger_1_phase', max: 7_360 },
    });
    settings.set(OVERSHOOT_BEHAVIORS, { [LINKED_CHARGER]: { action: 'set_step' } });
    settings.set('price_optimization_enabled', true);
    // The next two hours are cheap, so the task books the hours it runs in.
    const nowMs = Date.now();
    seedHourlyFlowPricesForTests(
      Date.UTC(2026, 0, 15, 22), Array.from({ length: 26 }, (_, hour) => (hour < 2 ? 5 : 50)),
    );
    settings.set(`deferred_objective.${LINKED_CHARGER}`, {
      enabled: true, kind: 'ev_soc', enforcement: 'soft', targetPercent: 80, deadlineAtMs: nowMs + 8 * 60 * 60 * 1000,
    });
    const app = createApp();
    await app.onInit();
    const activePlan = () => createActivePlanStore(app.getUserdataDatabase()).read()?.plansByDeviceId[LINKED_CHARGER];
    const liveCompletion = () => activePlan()?.liveCompletion;
    await plugInAndLink(app, linked, 75);
    expect(await linked.charger.getCapabilityValue('evcharger_charging')).toBe(true);

    // 1. The car reaches the task's 80 %: the task is met and holds the charger off.
    await carReads(app, linked, 80);
    expect(await linked.charger.getCapabilityValue('evcharger_charging')).toBe(false);
    expect(liveCompletion()).toEqual({ kind: 'satisfied' });

    // 2. The level reads 79 and 80 in turn: the task stays met without a new
    // plan, and the charger is neither switched on nor kept (which would
    // restore it at its lowest step).
    const turnOnsAtTarget = linked.turnOns();
    const revisionAtTarget = activePlan()?.latest?.revision;
    const heldState = planned(app)?.plannedState;
    expect(heldState).not.toBe('keep');
    const plannedStates = new Set<string | undefined>();
    const completions = new Set<string | undefined>();
    const reasons = new Set<string>();
    const watch = () => {
      plannedStates.add(planned(app)?.plannedState);
      completions.add(liveCompletion()?.kind);
      reasons.add(JSON.stringify(planned(app)?.reason));
    };
    for (const percent of [79, 80, 79]) await carReads(app, linked, percent, watch);
    expect(linked.turnOns()).toBe(turnOnsAtTarget);
    expect(plannedStates).toEqual(new Set([heldState]));
    expect(completions).toEqual(new Set(['satisfied']));
    expect(reasons).toEqual(new Set([
      JSON.stringify({ code: PLAN_REASON_CODES.chargeTargetReached, targetPercent: 80 }),
    ]));
    expect(activePlan()?.latest?.revision).toBe(revisionAtTarget);
    expect(await linked.charger.getCapabilityValue('evcharger_charging')).toBe(false);

    // 3. Past the margin the task is open again and charges the car back up.
    await carReads(app, linked, 76);
    expect(liveCompletion()).not.toEqual({ kind: 'satisfied' });
    expect(linked.turnOns()).toBeGreaterThan(turnOnsAtTarget);
    expect(await linked.charger.getCapabilityValue('evcharger_charging')).toBe(true);
  });

  it('charges a car plugged in below its target up to the target', async () => {
    const linked = await buildLinked(78);
    const app = createApp();
    await app.onInit();
    await plugInAndLink(app, linked, 78);

    // 4. Plugged in at 78 with an 80% target: it charges.
    expect(await linked.charger.getCapabilityValue('evcharger_charging')).toBe(true);
    expect(planned(app)?.plannedState).toBe('keep');

    await carReads(app, linked, 80);
    expect(await linked.charger.getCapabilityValue('evcharger_charging')).toBe(false);
  });
});
