// SDK-boundary e2e for the EV car-to-charger link probe.
//
// WHAT THIS PROBES: a `car` or `vehicle` — which PELS otherwise drops entirely at
// `SUPPORTED_DEVICE_CLASSES` — is nonetheless observed, correlated against a real
// EV charger's plug transitions, and reported through structured logs. The probe
// still writes nothing to the CAR, and a charger the user has not opted in keeps
// its `stateOfCharge` entirely its own — that arm is what protects every
// existing install. Opting a charger in is what lets the car's level become the
// charger's.
//
// HOW IT IS SIMULATED: through real Homey signals only — official capabilities
// (`ev_charging_state`, `measure_battery` on the car; `evcharger_charging`,
// `evcharger_charging_state`, `measure_power` on the charger), the real device
// fetch, and the real clock. No PELS internal is mocked; the probe is observed
// through its structured log output and through `api.put` capability writes.
//
// State changes are delivered ONLY by mutating the mock devices and letting the
// app's own periodic device refresh read them back through
// `manager/devices/device`. No internal hook is called: the probe has to pick a
// class `car` device out of the raw fetch itself, which is the path that keeps
// working when the live feed is down.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { mockHomeyInstance, resetMockHomey, setMockDrivers, MockDevice, MockDriver } from '../mocks/homey';
import { createApp, cleanupApps, getLatestTargetSnapshotForTests } from '../utils/appTestUtils';
import { createActivePlanStore } from '../../lib/objectives/deferredObjectives/activePlanStore';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  EV_CAR_ASSOCIATIONS,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import api from '../../api';
import { httpResponse } from '../helpers/httpResponse';
import { decodeReportMessage } from '../helpers/supportReportEvidenceFixtures';
import { createEvCarLinkRepository } from '../../lib/device/evCarLinkStore';
import type { DecoratedDeviceSnapshot } from '../../packages/contracts/src/types';
import { drainUntil } from '../utils/asyncDrain';
import type { DeviceStateOfChargeSnapshot } from '../../packages/contracts/src/types';
import { stubHttpRequest } from '../helpers/httpRequestStub';
import type { HttpRequester } from '../../lib/utils/httpRequest';

const CAR_ID = 'polestar';
const CHARGER_ID = 'elbillader';

type LinkEvent = {
  event?: string;
  carId?: string;
  chargerId?: string;
  source?: string;
  subReason?: string;
  stoppedAtSocPct?: number | null;
};

const driveHomeEnergy = (netW: number | (() => number)): void => {
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      const W = typeof netW === 'number' ? netW : netW();
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W } }] };
    }
    return originalGet(path);
  });
};

/**
 * A live whole-home meter: its reading moves by a few watts on every poll. A
 * constant feed under a charger switching 7 kW on and off is a frozen meter,
 * which PELS answers with its fail-closed pass (`lib/power/heldReading.ts`).
 */
const liveHomeW = (baseW: number): (() => number) => {
  let poll = 0;
  return () => {
    poll += 1;
    return baseW + (poll % 5);
  };
};

const flushDetached = async (rounds = 12): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => { process.nextTick(resolve); });
  }
};

/** Both supported Homey classes expose the same official EV capabilities. */
const buildCar = async (deviceClass = 'car'): Promise<MockDevice> => {
  const name = deviceClass === 'vehicle' ? 'Ioniq 5' : 'Polestar';
  const car = new MockDevice(CAR_ID, name, ['ev_charging_state', 'measure_battery'], deviceClass);
  await car.setCapabilityValue('ev_charging_state', 'plugged_out');
  await car.setCapabilityValue('measure_battery', 40);
  return car;
};

const buildCharger = async (): Promise<MockDevice> => {
  const charger = new MockDevice(
    CHARGER_ID,
    'Elbillader',
    ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
    'evcharger',
  );
  await charger.setCapabilityValue('evcharger_charging', false);
  await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
  await charger.setCapabilityValue('measure_power', 0);
  return charger;
};

const seedSettings = (): void => {
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 20);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  // Only the charger is managed. The car is never opted in by the user and is
  // not even a supported class — the probe has to find it regardless.
  mockHomeyInstance.settings.set('controllable_devices', { [CHARGER_ID]: true });
  mockHomeyInstance.settings.set('managed_devices', { [CHARGER_ID]: true });
  mockHomeyInstance.settings.set('capacity_priorities', { Home: { [CHARGER_ID]: 1 } });
};

describe('EV car-to-charger link probe (SDK-boundary e2e)', () => {
  let events: LinkEvent[];

  const spyLogs = (app: { log: (...args: unknown[]) => void }): void => {
    const origLog = app.log.bind(app);
    // eslint-disable-next-line no-param-reassign -- intentional test log spy
    app.log = (...args: unknown[]) => {
      for (const arg of args) {
        if (typeof arg !== 'string') continue;
        try {
          const parsed = JSON.parse(arg) as LinkEvent;
          if (typeof parsed.event === 'string' && parsed.event.startsWith('ev_car_')) events.push(parsed);
        } catch { /* non-JSON log line */ }
      }
      return origLog(...args);
    };
  };

  const of = (event: string): LinkEvent[] => events.filter((entry) => entry.event === event);

  /** The charger's state-of-charge as transport currently holds it. */
  const socOf = (snapshot: ReturnType<typeof getLatestTargetSnapshotForTests>) => (
    (snapshot.find((device) => device.id === CHARGER_ID) as {
      stateOfCharge?: DeviceStateOfChargeSnapshot;
    } | undefined)?.stateOfCharge
  );

  /**
   * The charger as the settings UI receives it — through the registered
   * `ui_devices` endpoint handler, not the composer beneath it, so endpoint
   * registration and routing are part of what this asserts.
   */
  const chargerFromUi = async (): Promise<DecoratedDeviceSnapshot> => {
    const payload = await api.ui_devices({ homey: mockHomeyInstance as never });
    const charger = payload.devices.find((device: DecoratedDeviceSnapshot) => device.id === CHARGER_ID);
    if (!charger) throw new Error('charger missing from the settings-UI devices payload');
    return charger;
  };

  /** Advance `minutes` of app time, flushing detached work as timers fire. */
  const pumpMinutes = async (minutes: number): Promise<void> => {
    for (let i = 0; i < minutes; i += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      await flushDetached(4);
    }
  };

  beforeEach(() => {
    events = [];
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('links the car to the charger from a coincident plug-in, then reports the car stopping on its own', async () => {
    vi.setSystemTime(Date.UTC(2026, 0, 15, 22, 15, 0));
    const car = await buildCar();
    const charger = await buildCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    driveHomeEnergy(liveHomeW(3_000));

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    spyLogs(app);
    await app.onInit();

    // Both sides observed at least once, so later changes read as plug edges
    // rather than first observations.
    await pumpMinutes(2);

    // Plug in. Both devices change together; the :25 refresh reads both.
    await car.setCapabilityValue('ev_charging_state', 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging', true);
    await charger.setCapabilityValue('measure_power', 7_000);
    await pumpMinutes(8);

    // The :55 refresh is past the settle window, so the pairing can be decided.
    await pumpMinutes(32);
    await drainUntil(() => of('ev_car_link_resolved').length > 0);

    const resolved = of('ev_car_link_resolved');
    expect(resolved[0]).toMatchObject({
      carId: CAR_ID,
      chargerId: CHARGER_ID,
      source: 'coincidence',
    });

    // The car reaches its own charge limit: still connected, no longer charging,
    // while the charger still reports a live session and draw collapses.
    await car.setCapabilityValue('measure_battery', 80);
    await car.setCapabilityValue('ev_charging_state', 'plugged_in');
    await charger.setCapabilityValue('measure_power', 0);

    // Two more refreshes: the first sees the stop, the second is past the dwell.
    await pumpMinutes(62);
    await drainUntil(() => of('ev_car_self_stopped').length > 0);

    expect(of('ev_car_self_stopped')[0]).toMatchObject({
      carId: CAR_ID,
      chargerId: CHARGER_ID,
      subReason: 'car_not_charging',
      stoppedAtSocPct: 80,
    });

    // The probe never writes to the car.
    const carWrites = putSpy.mock.calls.filter(([path]: unknown[]) => (
      typeof path === 'string' && path.startsWith(`manager/devices/device/${CAR_ID}/capability/`)
    ));
    expect(carWrites).toEqual([]);

    // With no car ticked for this charger, its state-of-charge stays untouched —
    // the default every existing install runs on.
    const snapshot = getLatestTargetSnapshotForTests();
    const chargerSnapshot = snapshot.find((device) => device.id === CHARGER_ID);
    expect(chargerSnapshot).toBeDefined();
    expect((chargerSnapshot as { stateOfCharge?: unknown }).stateOfCharge).toBeUndefined();

    // The car itself stays out of the managed snapshot entirely.
    expect(snapshot.find((device) => device.id === CAR_ID)).toBeUndefined();
  });

  /** Plug the pair in together, charge, and wait for the link to resolve. */
  const plugInAndLink = async (
    car: MockDevice,
    charger: MockDevice,
  ): Promise<void> => {
    await pumpMinutes(2);
    await car.setCapabilityValue('ev_charging_state', 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging', true);
    await charger.setCapabilityValue('measure_power', 7_000);
    await pumpMinutes(40);
    await drainUntil(() => of('ev_car_link_resolved').length > 0);
  };

  it('banks the car\'s stop when the charger ends the session with the car still plugged in', async () => {
    // Production, 2026-09-26: at the car's own 70 % limit the Easee read
    // `plugged_out` with the car still connected, and the car reported
    // `plugged_in` after it. That tore the link down before the car said anything.
    vi.setSystemTime(Date.UTC(2026, 0, 15, 22, 15, 0));
    const car = await buildCar();
    const charger = await buildCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    driveHomeEnergy(liveHomeW(3_000));
    const app = createApp();
    spyLogs(app);
    await app.onInit();
    await plugInAndLink(car, charger);

    await car.setCapabilityValue('measure_battery', 70);
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await charger.setCapabilityValue('measure_power', 0);
    await pumpMinutes(1);
    await car.setCapabilityValue('ev_charging_state', 'plugged_in');
    // The car must stay connected past the confirm window before its stop counts.
    await pumpMinutes(15);
    await drainUntil(() => of('ev_car_self_stopped').length > 0);

    expect(of('ev_car_self_stopped')[0]).toMatchObject({
      carId: CAR_ID,
      chargerId: CHARGER_ID,
      subReason: 'car_not_charging',
      stoppedAtSocPct: 70,
      chargerState: 'plugged_out',
    });
    await pumpMinutes(5);
    expect(createEvCarLinkRepository(app.getUserdataDatabase()).read(Date.now())).toMatchObject({
      version: 2,
      cars: { [CAR_ID]: { stopSocPct: [70] } },
    });
  });

  it('does not bank the car sitting idle after PELS paused the charger', async () => {
    // A PELS pause reads exactly like a car stop from the car's side: the car
    // reports connected-but-not-charging either way.
    vi.setSystemTime(Date.UTC(2026, 0, 15, 22, 15, 0));
    const car = await buildCar();
    const charger = await buildCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    let homeW = 3_000;
    driveHomeEnergy(() => homeW);
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    spyLogs(app);
    await app.onInit();
    await plugInAndLink(car, charger);

    // The home goes far over the 20 kW cap, so PELS turns the charger off.
    homeW = 30_000;
    await pumpMinutes(2);
    const pauseWrites = putSpy.mock.calls.filter(([path, body]: unknown[]) => (
      path === `manager/devices/device/${CHARGER_ID}/capability/evcharger_charging`
      && (body as { value?: unknown } | undefined)?.value === false
    ));
    expect(pauseWrites.length).toBeGreaterThan(0);
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in');
    await charger.setCapabilityValue('measure_power', 0);
    await car.setCapabilityValue('measure_battery', 64);
    await car.setCapabilityValue('ev_charging_state', 'plugged_in');
    await pumpMinutes(65);

    expect(of('ev_car_self_stopped')).toEqual([]);
    const persisted = createEvCarLinkRepository(app.getUserdataDatabase()).read(Date.now());
    expect(persisted?.cars[CAR_ID]).toBeUndefined();
  });

  it('reports a session elsewhere when the car plugs in with no charger transition', async () => {
    vi.setSystemTime(Date.UTC(2026, 0, 15, 22, 15, 0));
    const car = await buildCar();
    const charger = await buildCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    driveHomeEnergy(liveHomeW(3_000));

    const app = createApp();
    spyLogs(app);
    await app.onInit();
    await pumpMinutes(2);

    // Car charges at work: the home charger never moves.
    await car.setCapabilityValue('ev_charging_state', 'plugged_in_charging');
    // Allow the five-minute car poll, then both coincidence windows to close.
    await pumpMinutes(46);
    await drainUntil(() => of('ev_car_session_elsewhere').length > 0);

    expect(of('ev_car_session_elsewhere')[0]).toMatchObject({ carId: CAR_ID });
    // No link, so no vote was cast for this pair.
    expect(of('ev_car_link_resolved')).toEqual([]);
  });

  it.each([
    { deviceClass: 'car', name: 'Polestar', reportDelayMinutes: 0 },
    { deviceClass: 'vehicle', name: 'Ioniq 5', reportDelayMinutes: 15 },
  ])('adopts $deviceClass battery updates with a $reportDelayMinutes-minute reporting delay', async ({
    deviceClass, name, reportDelayMinutes,
  }) => {
    vi.setSystemTime(Date.UTC(2026, 0, 15, 22, 15, 0));
    const car = await buildCar(deviceClass);
    const charger = await buildCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    // The user ticks this car for this charger BEFORE the session, which is the
    // only difference from the first scenario.
    mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds: [CAR_ID] } });
    driveHomeEnergy(liveHomeW(3_000));

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    spyLogs(app);
    await app.onInit();
    await pumpMinutes(2);

    expect(await api.ui_recommendation_cars({ homey: mockHomeyInstance as never })).toMatchObject({
      cars: [{ id: CAR_ID, name }],
    });

    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging', true);
    await charger.setCapabilityValue('measure_power', 7_000);
    await pumpMinutes(reportDelayMinutes);
    expect((await chargerFromUi()).associatedCar).toBeUndefined();
    await car.setCapabilityValue('ev_charging_state', 'plugged_in_charging');
    await pumpMinutes(40);
    await drainUntil(() => of('ev_car_link_resolved').length > 0);

    // A level the car reports DURING the session lands on the charger.
    await car.setCapabilityValue('measure_battery', 63);
    // This test disables the live feed, so the next five-minute device poll
    // delivers the battery reading. Production also accepts realtime updates;
    // the correlation tick only reuses observations already received.
    await pumpMinutes(6);
    await drainUntil(() => socOf(getLatestTargetSnapshotForTests())?.report.percent === 63);

    expect(socOf(getLatestTargetSnapshotForTests())).toMatchObject({
      report: { percent: 63 },
      source: { kind: 'car', carId: CAR_ID },
      level: { kind: 'known', percent: 63 },
    });
    expect(getLatestTargetSnapshotForTests().find((device) => device.id === CAR_ID)).toBeUndefined();
    expect((await chargerFromUi()).associatedCar).toMatchObject({ carId: CAR_ID, carName: name, socPct: 63 });
    expect(putSpy.mock.calls.filter(([path]: unknown[]) => (
      typeof path === 'string' && path.startsWith(`manager/devices/device/${CAR_ID}/capability/`)
    ))).toEqual([]);

    // Unplug ends the association, and the car's level goes with it: there is no
    // car, so there is no battery to report.
    await car.setCapabilityValue('ev_charging_state', 'plugged_out');
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('measure_power', 0);
    await pumpMinutes(40);

    expect(socOf(getLatestTargetSnapshotForTests())).toBeUndefined();
  });

  it('times out, confirms a cached-unplugged car through Flow, and plans its percentage task on meter input', async () => {
    vi.setSystemTime(Date.UTC(2026, 0, 15, 12, 15, 0));
    const car = await buildCar();
    const charger = await buildCharger();
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_paused');
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    const settings = mockHomeyInstance.settings;
    settings.set('price_optimization_enabled', true);
    settings.set('native_ev_wiring_devices', { [CHARGER_ID]: true });
    seedHourlyFlowPricesForTests(Date.UTC(2026, 0, 15), Array.from({ length: 24 }, () => 50));
    settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds: [CAR_ID] } });
    settings.set(`deferred_objective.${CHARGER_ID}`, {
      enabled: true, kind: 'ev_soc', enforcement: 'soft', targetPercent: 80,
      deadlineAtMs: Date.now() + 3 * 60 * 60 * 1000,
    });
    driveHomeEnergy(liveHomeW(3_000));
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    spyLogs(app);
    await app.onInit();
    await pumpMinutes(3);

    const flow = mockHomeyInstance.flow;
    const isWaiting = flow._conditionCardListeners.ev_car_association_waiting;
    await expect(isWaiting({ charger: CHARGER_ID })).resolves.toBe(true);
    expect((await chargerFromUi()).associatedCar).toBeUndefined();
    expect(socOf(getLatestTargetSnapshotForTests())?.level.kind).not.toBe('known');
    const crossings = flow._triggerCardTriggers.ev_car_association_waiting ?? [];
    const matches = await Promise.all(crossings.map((crossing) => (
      flow._triggerCardRunListeners.ev_car_association_waiting(
        { charger: CHARGER_ID, minutes: 1 }, crossing.state,
      )
    )));
    expect(matches.filter(Boolean)).toHaveLength(1);
    expect(crossings[matches.indexOf(true)].tokens).toEqual({ charger_name: 'Elbillader' });

    // The user accepts the notification. No car plug-in event is invented, and
    // this Flow action has no meter-reading or direct plan-rebuild side effect.
    const storedPlans = () => createActivePlanStore(app.getUserdataDatabase()).read();
    const planBeforeConfirmation = JSON.stringify(storedPlans());
    await expect(flow._actionCardListeners.confirm_ev_car_association({
      charger: { id: CHARGER_ID }, car: { id: CAR_ID },
    })).resolves.toBe(true);
    await flushDetached();
    expect(JSON.stringify(storedPlans())).toBe(planBeforeConfirmation);
    await expect(isWaiting({ charger: CHARGER_ID })).resolves.toBe(false);
    expect(socOf(getLatestTargetSnapshotForTests())).toMatchObject({
      source: { kind: 'car', carId: CAR_ID },
      level: { kind: 'known', percent: 40 },
    });
    // A Flow's battery level for the charger neither replaces nor re-dates the car's.
    const carLevel = structuredClone(socOf(getLatestTargetSnapshotForTests()));
    for (const percent of [70, 70]) {
      await flow._actionCardListeners.report_evcharger_battery_level({ device: CHARGER_ID, battery_percent: percent });
      await flushDetached();
      expect(socOf(getLatestTargetSnapshotForTests())).toEqual(carLevel);
    }
    expect((await chargerFromUi()).associatedCar).toMatchObject({
      carId: CAR_ID, chargingState: 'plugged_out', confirmed: true, socPct: 40,
    });
    expect(of('ev_car_link_confirmed')).toHaveLength(1);
    expect((await chargerFromUi()).carConfirmation).toMatchObject({ carId: CAR_ID, available: true });

    // Periodic Homey Energy readings now let the normal planner consume the
    // adopted level and book energy for the still-requested 80% target.
    const emittedBefore = crossings.length;
    await pumpMinutes(2);
    expect(storedPlans()?.plansByDeviceId[CHARGER_ID]?.latest?.energyNeededKWh).toBeGreaterThan(0);
    expect(flow._triggerCardTriggers.ev_car_association_waiting).toHaveLength(emittedBefore);
    expect(putSpy.mock.calls.filter(([path]: unknown[]) => (
      typeof path === 'string' && path.startsWith(`manager/devices/device/${CAR_ID}/capability/`)
    ))).toEqual([]);

    car.setAvailable(false);
    await pumpMinutes(6);
    expect((await chargerFromUi()).carConfirmation).toMatchObject({ carId: CAR_ID, available: false });
    expect((await chargerFromUi()).associatedCar).toBeUndefined();
    expect(socOf(getLatestTargetSnapshotForTests())).toBeUndefined();
    await expect(isWaiting({ charger: CHARGER_ID })).resolves.toBe(false);
    expect(flow._triggerCardTriggers.ev_car_association_waiting).toHaveLength(emittedBefore);

    await api.ui_car_association_clear({ homey: mockHomeyInstance as never, body: { chargerId: CHARGER_ID } });
    expect((await chargerFromUi()).carConfirmation).toBeUndefined();
    await expect(isWaiting({ charger: CHARGER_ID })).resolves.toBe(true);
    expect(settings.get(EV_CAR_ASSOCIATIONS)).toEqual({ [CHARGER_ID]: { carIds: [CAR_ID] } });

    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await pumpMinutes(6);
    expect((await chargerFromUi()).associatedCar).toBeUndefined();
    expect(socOf(getLatestTargetSnapshotForTests())).toBeUndefined();
  });

  // The association reaches the settings UI through the real `/ui_devices`
  // composer, which is the only consumer. Asserting through that seam (rather
  // than a transport accessor) is what proves the value actually survives to a
  // reader: an earlier design stamped it onto the device snapshot, where the
  // observed-state projection dropped it and every device re-parse wiped it.
  it('stops serving a Flow-reported battery level as soon as a car is selected', async () => {
    // Selecting a car used to leave the charger's earlier level in the
    // snapshot until the next scheduled re-parse, while the charger page said
    // the charger had no battery level and boost and Smart tasks still used it.
    vi.setSystemTime(Date.UTC(2026, 0, 15, 22, 15, 0));
    const car = await buildCar();
    const charger = await buildCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    driveHomeEnergy(liveHomeW(3_000));

    const app = createApp();
    spyLogs(app);
    await app.onInit();
    await pumpMinutes(2);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_paused');
    // This mock updates the API read, without publishing a capability event.
    // Let the regular device poll discover the plug-in before reporting SoC.
    await pumpMinutes(6);
    expect(getLatestTargetSnapshotForTests().find((device) => device.id === CHARGER_ID))
      .toMatchObject({ evChargingState: 'plugged_in_paused' });
    // How the reporting owner fed the level before selecting a car.
    const report = mockHomeyInstance.flow._actionCardListeners.report_evcharger_battery_level;
    await report({ device: CHARGER_ID, battery_percent: 70 });
    await flushDetached();
    expect(socOf(getLatestTargetSnapshotForTests())?.level).toMatchObject({ kind: 'known', percent: 70 });

    let finishRefresh!: () => void;
    const blocked = new Promise<void>((resolve) => { finishRefresh = resolve; });
    const refresh = vi.spyOn(app, 'refreshTargetDevicesSnapshot').mockImplementationOnce(() => blocked);
    mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds: [CAR_ID] } });
    await flushDetached();
    expect(refresh).toHaveBeenCalledOnce();

    // The settings now select a car, but the settings refresh has not yet
    // published the change. A Flow report must withdraw the previous level.
    expect(socOf(getLatestTargetSnapshotForTests())?.level).toMatchObject({ kind: 'known', percent: 70 });
    try {
      await report({ device: CHARGER_ID, battery_percent: 71 });
      await flushDetached();
      expect(socOf(getLatestTargetSnapshotForTests())?.level.kind).not.toBe('known');
    } finally {
      finishRefresh();
      refresh.mockRestore();
    }
    await flushDetached();

    // Clearing the selection, as the charger page advises, brings the Flow's
    // latest level straight back.
    mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, {});
    await flushDetached();
    expect(socOf(getLatestTargetSnapshotForTests())?.level).toMatchObject({ kind: 'known', percent: 71 });
  });

  it('keeps what the charger waited for and a hours-late car report for a problem report', async () => {
    vi.setSystemTime(Date.UTC(2026, 9, 24, 14, 30, 0));
    const car = await buildCar();
    const charger = await buildCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds: [CAR_ID] } });
    driveHomeEnergy(liveHomeW(3_000));
    const app = createApp();
    spyLogs(app);
    await app.onInit();
    await pumpMinutes(2);

    // The charger reports the plug-in; the car app keeps saying unplugged.
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in');
    const pluggedInAtMs = Date.now();
    await pumpMinutes(45);
    expect(of('ev_car_link_unmatched')).toEqual([expect.objectContaining({
      chargerId: CHARGER_ID, reason: 'no_connected_car', connection: expect.objectContaining({ seen: 'plug_in' }),
    })]);
    const overview = await api.ui_plan({ homey: app.homey });
    expect(overview.plan?.devices?.find((device) => device.id === CHARGER_ID)?.status).toMatchObject({
      factText: 'Plugged in · no battery level',
      reason: { text: 'Could not identify the connected car. Confirm it in the charger’s Car section.' },
    });

    // Twelve hours later the car app finally says plugged in.
    await vi.advanceTimersByTimeAsync(12 * 60 * 60 * 1000);
    await car.setCapabilityValue('ev_charging_state', 'plugged_in');
    await pumpMinutes(45);
    expect(of('ev_car_link_late_car_report')).toEqual([expect.objectContaining({ chargerId: CHARGER_ID, carId: CAR_ID })]);
    expect((await chargerFromUi()).associatedCar).toBeUndefined();

    const prepared = await api.support_report_prepare({ homey: app.homey, body: {
      subject: { kind: 'device', homeId: 'main', deviceId: CHARGER_ID },
      problem: 'The car was never linked.', expected: 'Link the car.', occurredAtMs: pluggedInAtMs, historyWindow: 'day',
    } });
    if (!prepared.ok) throw new Error(prepared.code);
    const document = decodeReportMessage(prepared.report.message);
    if (document.activity.state !== 'available') throw new Error('activity unavailable');
    expect(document.activity.entries).toEqual(expect.arrayContaining([expect.objectContaining({
      deviceId: CHARGER_ID,
      usageMsg: 'Plugged in · no battery level',
      statusMsg: 'Could not identify the connected car. Confirm it in the charger’s Car section.',
    })]));
    expect(document.sections.find((section) => section.title === 'Current car link')?.values).toMatchObject({
      role: 'charger', selection: 'selected', cars: [expect.objectContaining({ carId: CAR_ID, state: 'plugged_in' })],
    });
    if (document.deviceEvents.state !== 'available') throw new Error('kept device events unavailable');
    const kept = document.deviceEvents.entries.map((entry) => entry.event);
    expect(kept).toEqual(expect.arrayContaining([
      'ev_car_link_plug_edge', 'ev_car_link_waiting_started', 'ev_car_link_unmatched', 'ev_car_link_late_car_report',
    ]));
    expect(kept.indexOf('ev_car_link_unmatched')).toBeLessThan(kept.indexOf('ev_car_link_late_car_report'));
  }, 90_000); // Thirteen simulated hours also exercise the app's periodic background work.

  it('sends a report about the charger when it could not identify the car, once the owner turned it on', async () => {
    vi.setSystemTime(Date.UTC(2026, 9, 24, 14, 30, 0));
    const car = await buildCar();
    const charger = await buildCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds: [CAR_ID] } });
    mockHomeyInstance.settings.set('event_diagnostics_reports', true);
    driveHomeEnergy(liveHomeW(3_000));
    const fetchMock = vi.fn<HttpRequester>().mockImplementation(async (_url, options) => (
      httpResponse(options?.method === 'POST' ? 'event-reference' : { origin: 'appstore' })
    ));
    stubHttpRequest(fetchMock);
    const posts = () => fetchMock.mock.calls.filter(([, options]) => options?.method === 'POST');
    const app = createApp();
    spyLogs(app);
    await app.onInit();
    await pumpMinutes(2);

    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in');
    await pumpMinutes(45);
    expect(of('ev_car_link_unmatched')).toHaveLength(1);
    // A report is gzipped on the real thread pool, which fake timers do not wait for.
    await vi.waitFor(() => expect(posts()).toHaveLength(1), { timeout: 10_000 });
    const { message } = JSON.parse(String(posts()[0]?.[1]?.body)) as { message: string };
    const document = decodeReportMessage(message);
    expect(document.trigger).toBe('event');
    expect(document.request.subject).toEqual({ kind: 'device', homeId: 'main', deviceId: CHARGER_ID });
    if (document.deviceEvents.state !== 'available') throw new Error('kept device events unavailable');
    expect(document.deviceEvents.entries.map((entry) => entry.event)).toContain('ev_car_link_unmatched');

    // The charger keeps failing; one report a day is enough.
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await pumpMinutes(5);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in');
    await pumpMinutes(45);
    expect(of('ev_car_link_unmatched')).toHaveLength(2);
    expect(posts()).toHaveLength(1);
  });

  it('serves the associated car to the settings UI only for a car the user ticked', async () => {
    vi.setSystemTime(Date.UTC(2026, 0, 15, 22, 15, 0));
    const car = await buildCar();
    const charger = await buildCharger();
    setMockDrivers({ driverA: new MockDriver('driverA', [car, charger]) });
    seedSettings();
    driveHomeEnergy(liveHomeW(3_000));

    const app = createApp();
    spyLogs(app);
    await app.onInit();
    await pumpMinutes(2);

    await car.setCapabilityValue('ev_charging_state', 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await charger.setCapabilityValue('evcharger_charging', true);
    await charger.setCapabilityValue('measure_power', 7_000);
    await pumpMinutes(40);
    await drainUntil(() => of('ev_car_link_resolved').length > 0);

    // The probe has matched the pair, but the user has ticked nothing: the
    // default for every existing install must stay invisible.
    expect((await chargerFromUi()).associatedCar).toBeUndefined();
    // The match itself is still offered, so the owner can see it before
    // selecting the car and giving up a working battery-level Flow.
    expect(await api.ui_recommendation_cars({ homey: mockHomeyInstance as never })).toEqual({
      state: 'resolved',
      cars: [{
        id: CAR_ID,
        name: 'Polestar',
        available: true,
        matchHistory: {
          state: 'resolved',
          chargerMatches: [{ chargerId: CHARGER_ID, lastMatchedAtMs: expect.any(Number) }],
        },
      }],
    });

    // Tick the car for this charger.
    mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds: [CAR_ID] } });
    await flushDetached();

    expect((await chargerFromUi()).associatedCar).toMatchObject({
      carId: CAR_ID,
      carName: 'Polestar',
      chargingState: 'plugged_in_charging',
      socPct: 40,
    });

    // A car the user did NOT tick never associates, even though the probe still
    // holds the same live session for it.
    mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds: ['some-other-car'] } });
    await flushDetached();
    expect((await chargerFromUi()).associatedCar).toBeUndefined();

    // Unplug: the association ends immediately, without waiting for a refresh.
    mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, { [CHARGER_ID]: { carIds: [CAR_ID] } });
    await flushDetached();
    expect((await chargerFromUi()).associatedCar).toBeDefined();

    // Homey retains cached capability values while a device is unavailable.
    // PELS must stop serving those values immediately, then resume the same
    // connected session once usable telemetry returns — no physical replug.
    car.setAvailable(false);
    await pumpMinutes(30);
    expect((await chargerFromUi()).associatedCar).toBeUndefined();
    expect(socOf(getLatestTargetSnapshotForTests())).toBeUndefined();

    car.setAvailable(true);
    await car.setCapabilityValue('measure_battery', 41);
    await pumpMinutes(30);
    expect((await chargerFromUi()).associatedCar).toMatchObject({
      carId: CAR_ID,
      socPct: 41,
    });
    expect(socOf(getLatestTargetSnapshotForTests())).toMatchObject({
      report: { percent: 41 },
      source: { kind: 'car', carId: CAR_ID },
    });

    await car.setCapabilityValue('ev_charging_state', 'plugged_out');
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await charger.setCapabilityValue('evcharger_charging', false);
    await charger.setCapabilityValue('measure_power', 0);
    await pumpMinutes(40);

    expect((await chargerFromUi()).associatedCar).toBeUndefined();
  });
});
