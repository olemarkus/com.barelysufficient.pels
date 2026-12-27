import { CHARGER_HANDOFF_RECORD_PREFIX } from '../../lib/device/transport/chargerCurrentHandoffStore';
import type { ChargerCurrentHandoff } from '../../packages/planner-types/src/chargerCurrentHandoff';
import { createEmptyEvCarLinkSnapshot } from '../../lib/device/evCarLinkSnapshot';
import type Homey from 'homey';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getLogger } from '../../lib/logging/logger';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance, setMockGeolocation } from '../mocks/homey';
import { setRestClient } from '../../lib/device/transport/managerHomeyApi';

const logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') };
const carId = 'car';
const chargerId = 'wall-charger';
const at = new Date(Date.now() - 60_000).toISOString();
const reading = (value: unknown) => ({ value, lastUpdated: at });
const writable = (value: unknown) => ({ ...reading(value), setable: true });

function car(): HomeyDeviceLike {
  const capabilitiesObj = {
    charging_status: reading('Stopped'),
    charging_control: writable(false),
    charger_power: reading(0),
    charging_amps: { ...writable(5), min: 1, max: 16, step: 1 },
    shift_state: reading('P'),
    vehicle_state_status: reading('Asleep'),
    measure_latitude: reading(60),
    measure_longitude: reading(10),
    measure_battery: { ...reading(57), value: 57 },
    charge_limit: reading(0.8),
  };
  return { ...HOMEY_DEVICE_FIELDS, id: carId, name: 'Car', class: 'car',
    driverId: 'homey:app:com.adamnoren.tessie:car', ownerUri: 'homey:app:com.adamnoren.tessie',
    capabilitiesObj, capabilities: Object.keys(capabilitiesObj) };
}

function charger(): HomeyDeviceLike {
  return { ...HOMEY_DEVICE_FIELDS, id: chargerId, name: 'Wall charger', class: 'evcharger',
    driverId: 'homey:app:no.easee:charger', ownerUri: 'homey:app:no.easee',
    capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'],
    capabilitiesObj: { evcharger_charging: { ...writable(false), value: false },
      evcharger_charging_state: { ...reading('plugged_in_paused'), value: 'plugged_in_paused' },
      measure_power: { ...reading(0), value: 0 } } };
}

/** A Wallbox Charger added while its app filed chargers under Homey's `socket` class. */
function socketClassCharger(): HomeyDeviceLike {
  return { ...charger(), class: 'socket',
    driverId: 'homey:app:nl.xseth.wallbox:wallbox', ownerUri: 'homey:app:nl.xseth.wallbox' };
}

/** The same car's charging device in Tesla Car & Energy: a route through the car, not a charger. */
function teslaChargingDevice(): HomeyDeviceLike {
  const capabilitiesObj = {
    charging_on: writable(false),
    measure_charge_current_max: { ...writable(16), min: 6, max: 16, step: 1 },
    measure_power: { ...reading(0), value: 0 },
  };
  return { ...HOMEY_DEVICE_FIELDS, id: 'tesla-charging', name: 'Battery & charging', class: 'sensor',
    driverId: 'homey:app:com.tesla.car:battery', ownerUri: 'homey:app:com.tesla.car',
    capabilitiesObj, capabilities: Object.keys(capabilitiesObj) };
}

async function start(devices: HomeyDeviceLike[], physicalControl = false, sessionSinceMs?: number, manageCar = true) {
  let link: ReturnType<typeof createEmptyEvCarLinkSnapshot> = createEmptyEvCarLinkSnapshot();
  if (sessionSinceMs !== undefined) link = { ...link, sessions: { [chargerId]: { carId, sinceMs: sessionSinceMs } } };
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
    settings: {
      getDeviceTargetPowerConfig: () => ({ enabled: true, preset: 'ev_charger_1_phase' }),
      getEvCarAssociationCarIds: (id) => id === chargerId ? [carId] : [],
      isManaged: (id) => id !== carId || manageCar,
      isManagedFilterActive: () => true,
      isControllable: (id) => id === carId || physicalControl,
    },
    nativeWiring: { resolveNativeWiringEnabled: () => physicalControl },
  }, undefined, sessionSinceMs === undefined ? {} : { evCarLinkSnapshotAccess: {
    get: () => link, set: (snapshot) => { link = snapshot; },
  } });
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, devices);
  return transport;
}

beforeEach(() => {
  setMockGeolocation(60, 10);
  setRestClient({ get: (path) => mockHomeyInstance.api.get(path),
    put: (path, body) => mockHomeyInstance.api.put(path, body) });
  mockHomeyInstance.settings.set('charging_current_control', { [carId]: { method: 'built_in', confirmation: 'vehicle' } });
});

afterEach(() => {
  mockHomeyInstance.settings.unset('charging_current_control');
  mockHomeyInstance.settings.unset(`${CHARGER_HANDOFF_RECORD_PREFIX}${chargerId}`);
  vi.restoreAllMocks();
  setMockGeolocation(59.91, 10.75);
});

test('sets current through Tessie, waits for preparation and sends both charging switch commands', async () => {
  const transport = await start([car()]);
  const view = () => transport.getSnapshotByDeviceId(carId);
  expect(view()).toMatchObject({ deviceClass: 'evcharger', available: true, reportedStepPowerW: 1150,
    controlAdapter: { currentControl: 'built_in', activationOrder: 'current_before_start' } });
  const put = vi.fn().mockResolvedValue(undefined);
  setRestClient({ get: (path) => mockHomeyInstance.api.get(path), put });
  await expect(transport.setCapability(carId, 'evcharger_charging', true)).rejects.toThrow('Prepare');
  const profile = view()!.steppedLoadProfile!;
  expect(view()?.targetPowerConfig?.max).toBe(3680);
  await expect(transport.requestSteppedLoadStep({
    deviceId: carId, profile, desiredStepId: '6a', planningCurrentA: 6, planningPowerW: 1380,
  })).resolves.toMatchObject({ requested: true, transport: 'native_capability' });
  await expect(transport.setCapability(carId, 'evcharger_charging', true)).rejects.toThrow('Prepare');
  await emitCapability(carId, 'charging_amps', 6, put.mock.calls[0]![1].transactionId);
  await expect(transport.setCapability(carId, 'evcharger_charging', true)).rejects.toThrow('Prepare');
  await emitCapability(carId, 'charging_amps', 6);
  await transport.setCapability(carId, 'evcharger_charging', true);
  await transport.setCapability(carId, 'evcharger_charging', false);
  expect(put.mock.calls.map(([path, body]) => [String(path).split('/').at(-1), body.value]))
    .toEqual([['charging_amps', 6], ['charging_control', true], ['charging_control', false]]);
  await expect(transport.setCapability(carId, 'charging_amps', 17)).rejects.toThrow('supported range');
});

test('revokes control when the car leaves home or loses charging-state evidence', async () => {
  const transport = await start([car()]);
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(true);
  await emitCapability(carId, 'measure_latitude', 61);
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(false);
  await expect(transport.setCapability(carId, 'charging_amps', 6)).rejects.toThrow('at home');
  await emitCapability(carId, 'measure_latitude', 60);
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(true);
  await emitCapability(carId, 'charging_status', 'NoPower');
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(false);
});

test('holds the car for a managed charger that Homey files under another class', async () => {
  const transport = await start([car(), socketClassCharger()], true);
  expect(transport.getSnapshotByDeviceId(carId)).toMatchObject({ available: false,
    controlAdapter: { unavailableStatus: { reasonText: 'PELS controls charging through Wall charger' } } });
});

test('does not hold the car for a managed device that charges through a car', async () => {
  const transport = await start([car(), teslaChargingDevice()], true);
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(true);
});

test.each(['car first', 'charger first'])('matches Tessie to its managed charger on plug-in (%s)', async (order) => {
  const unpluggedCar = car();
  unpluggedCar.capabilitiesObj.charging_status = reading('Disconnected');
  const unpluggedCharger = charger();
  unpluggedCharger.capabilitiesObj.evcharger_charging_state = {
    value: 'plugged_out', lastUpdated: at,
  };
  const transport = await start([unpluggedCar, unpluggedCharger], true);
  expect(transport.getSnapshotByDeviceId(carId)).toMatchObject({ available: false,
    controlAdapter: { unavailableStatus: { reasonText: 'PELS controls charging through Wall charger' } } });
  expect(transport.readCarAssociationCandidates()).toMatchObject({
    state: 'resolved', cars: [{ id: carId, available: true }],
  });
  expect(transport.getAssociatedCar(chargerId)).toBeUndefined();
  const connectCar = () => emitCapability(carId, 'charging_status', 'Stopped');
  const connectCharger = () => emitCapability(chargerId, 'evcharger_charging_state', 'plugged_in_paused');
  if (order === 'car first') {
    await connectCar();
    await connectCharger();
  } else {
    await connectCharger();
    await connectCar();
  }
  expect(transport.getAssociatedCar(chargerId)).toMatchObject({ carId, socPct: 57 });
  await emitCapability(carId, 'charge_limit', 0.9);
  expect(transport.getSnapshotByDeviceId(chargerId)?.stateOfCharge?.level)
    .toMatchObject({ percent: 57, carChargeLimitPercent: 90 });
  await expect(transport.setCapability(carId, 'charging_amps', 6)).rejects.toThrow('Wall charger');
});

test('a monitor-only physical charger does not take Tessie control', async () => {
  const transport = await start([car(), charger()]);
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(true);
});


test('a running limit change is only acknowledged until fresh draw fits the requested limit', async () => {
  const running = car();
  running.capabilitiesObj.charging_status = reading('Charging');
  running.capabilitiesObj.charging_control = writable(true);
  running.capabilitiesObj.charging_amps = { ...writable(16), max: 16 };
  running.capabilitiesObj.charger_power = reading(3);
  const transport = await start([running]);
  const view = () => transport.getSnapshotByDeviceId(carId);
  expect(view()).toMatchObject({ reportedStepId: '16a', measuredPowerKw: 3 });

  await emitCapability(carId, 'charging_amps', 8);
  expect(view()).toMatchObject({ reportedStepId: '16a', acknowledgedStep: { stepId: '8a' } });
  await emitCapability(carId, 'charger_power', 2.5);
  expect(view()).toMatchObject({ reportedStepId: '16a', measuredPowerKw: 2.5 });
  await emitCapability(carId, 'charger_power', 1.7);
  expect(view()).toMatchObject({ reportedStepId: '8a', measuredPowerKw: 1.7 });
});


test('can pause a charging car whose reported ceiling is below the smallest PELS step', async () => {
  const running = car();
  running.capabilitiesObj.charging_status = reading('Charging');
  running.capabilitiesObj.charging_control = writable(true);
  running.capabilitiesObj.charging_amps = { ...writable(5), min: 1, max: 5 };
  running.capabilitiesObj.charger_power = reading(1);
  const transport = await start([running]);
  const put = vi.fn().mockResolvedValue(undefined);
  setRestClient({ get: (path) => mockHomeyInstance.api.get(path), put });
  await expect(transport.setCapability(carId, 'charging_amps', 6)).rejects.toThrow('supported range');
  await transport.setCapability(carId, 'evcharger_charging', false);
  expect(put).toHaveBeenCalledOnce();
  expect(put.mock.calls[0]![0]).toContain('charging_control');
  expect(put.mock.calls[0]![1]).toMatchObject({ value: false });
});


test('recovers home charging permission after a future-dated vehicle report', async () => {
  const initial = car();
  initial.capabilitiesObj.measure_latitude = { value: 61, lastUpdated: Date.now() + 60_000 };
  const transport = await start([initial]);
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(false);

  await emitCapability(carId, 'measure_latitude', 60);
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(true);
});

test('a fresh power report restores the route after a whole-device read with missing power', async () => {
  const initial = car();
  const transport = await start([initial]);
  emitDeviceUpdate({ ...initial, capabilitiesObj: { ...initial.capabilitiesObj, charger_power: { value: null } } });
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(false);

  await emitCapability(carId, 'charger_power', 0);
  expect(transport.getSnapshotByDeviceId(carId)?.available).toBe(true);
  const put = vi.fn().mockResolvedValue(undefined);
  setRestClient({ get: (path) => mockHomeyInstance.api.get(path), put });
  await transport.setCapability(carId, 'charging_amps', 6);
  expect(put.mock.calls[0]![0]).toContain('charging_amps');
});


const handoff: ChargerCurrentHandoff = { kind: 'charger_current_handoff', deviceId: chargerId, accountedDrawKw: 0,
  step: { id: '6a', planningCurrentA: 6, planningPowerW: 1380 } };

function currentLimitedCharger() {
  const device = charger();
  device.capabilities.push('target_charger_current');
  device.capabilitiesObj.target_charger_current = { ...writable(32), min: 0, max: 32, step: 1 };
  return device;
}

test('raises the manually low Tessie limit only after the matched Easee reports the planned current', async () => {
  const transport = await start([car(), currentLimitedCharger()], true, Date.parse(at) - 1000);
  expect(transport.getAssociatedCar(chargerId)?.carId).toBe(carId);
  const put = vi.fn().mockResolvedValue(undefined);
  setRestClient({ get: (path) => mockHomeyInstance.api.get(path), put });
  expect(transport.chargerHandoffs.hasWork(handoff)).toBe(false);
  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(false);

  await emitCapability(chargerId, 'target_charger_current', 6);
  expect(transport.chargerHandoffs.hasWork(handoff)).toBe(true);
  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(true);
  expect(put).toHaveBeenCalledOnce();
  expect(put.mock.calls[0]![0]).toContain('/car/capability/charging_amps');
  expect(put.mock.calls[0]![1]).toMatchObject({ value: 16 });
  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(false);
  await expect(transport.setCapability(carId, 'evcharger_charging', true)).rejects.toThrow('Wall charger');
  await expect(transport.setCapability(carId, 'evcharger_charging', false)).rejects.toThrow('Wall charger');
  await emitCapability(chargerId, 'target_charger_current', 8);
  expect(transport.chargerHandoffs.read(chargerId)).toMatchObject({ state: 'pending', step: { id: '8a' } });
});

test('backs off a ceiling write when the car repeatedly reports a lower current', async () => {
  const startedAt = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
  const device = currentLimitedCharger();
  device.capabilitiesObj.target_charger_current = { ...writable(6), min: 0, max: 32, step: 1 };
  const transport = await start([car(), device], true, Date.parse(at) - 1000);
  const put = vi.fn().mockResolvedValue(undefined);
  setRestClient({ get: (path) => mockHomeyInstance.api.get(path), put });

  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(true);
  clock.mockReturnValue(startedAt + 1);
  await emitCapability(carId, 'charging_amps', 5);
  clock.mockReturnValue(startedAt + 120_000);
  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(true);

  clock.mockReturnValue(startedAt + 120_001);
  await emitCapability(carId, 'charging_amps', 5, put.mock.calls[1]![1].transactionId);
  clock.mockReturnValue(startedAt + 120_002);
  await emitCapability(carId, 'charging_amps', 5);
  clock.mockReturnValue(startedAt + 180_000);
  await emitCapability(carId, 'charging_amps', 5);
  clock.mockReturnValue(startedAt + 240_001);
  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(false);
  clock.mockReturnValue(startedAt + 240_002);
  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(true);

  clock.mockReturnValue(startedAt + 240_003);
  await emitCapability(carId, 'charging_amps', 5);
  transport.tickEvCarLink(Date.now());
  clock.mockReturnValue(startedAt + 360_003);
  expect(transport.chargerHandoffs.hasWork(handoff)).toBe(false);
  expect(put).toHaveBeenCalledTimes(3);
  clock.mockReturnValue(startedAt + 540_003);
  expect(transport.chargerHandoffs.hasWork(handoff)).toBe(true);
});

test('exposes unsettled handoff power to planning after transport restarts', async () => {
  const device = currentLimitedCharger();
  device.capabilitiesObj.target_charger_current = { ...writable(6), min: 0, max: 32, step: 1 };
  const linkedSinceMs = Date.parse(at) - 1000;
  const transport = await start([car(), device], true, linkedSinceMs);
  const put = vi.fn().mockResolvedValue(undefined);
  setRestClient({ get: (path) => mockHomeyInstance.api.get(path), put });
  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(true);

  const restarted = await start([car(), device], true, linkedSinceMs);
  expect(restarted.chargerHandoffs.read(chargerId)).toEqual({ state: 'pending', step: handoff.step });
  await expect(restarted.chargerHandoffs.deliver(handoff)).resolves.toBe(false);
  expect(put).toHaveBeenCalledOnce();
});

test('keeps an unchanged charger limit eligible after manual car confirmation', async () => {
  const device = currentLimitedCharger();
  device.capabilitiesObj.target_charger_current = { ...writable(6), min: 0, max: 32, step: 1 };
  const transport = await start([car(), device], true, Date.parse(at) - 1000);
  transport.confirmCarAssociation(chargerId, carId);
  expect(transport.chargerHandoffs.hasWork(handoff)).toBe(true);
  await emitCapability(carId, 'charging_status', 'Disconnected');
  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(false);
});

test('withholds the handoff until the charger reports its current after a physical start', async () => {
  const device = currentLimitedCharger();
  device.capabilitiesObj.target_charger_current = { ...writable(6), min: 0, max: 32, step: 1 };
  device.capabilitiesObj.evcharger_charging_state = {
    ...reading('plugged_in_awaiting_start'), value: 'plugged_in_awaiting_start',
  };
  const transport = await start([car(), device], true, Date.parse(at) - 1000);
  const put = vi.fn().mockResolvedValue(undefined);
  setRestClient({ get: (path) => mockHomeyInstance.api.get(path), put });
  await transport.setCapability(chargerId, 'evcharger_charging', true);
  expect(put.mock.calls[0]![0]).toContain('/capability/evcharger_charging');
  await emitCapability(chargerId, 'evcharger_charging_state', 'plugged_in_charging');
  await expect(transport.chargerHandoffs.deliver(handoff)).resolves.toBe(false);
  await emitCapability(chargerId, 'target_charger_current', 6);
  expect(transport.chargerHandoffs.hasWork(handoff)).toBe(true);
});

test('uses plug changes from an unmanaged Tessie car for matching', async () => {
  const vehicle = car();
  vehicle.capabilitiesObj.charging_status = reading('Disconnected');
  const wall = charger();
  wall.capabilitiesObj.evcharger_charging_state = { ...reading('plugged_out'), value: 'plugged_out' };
  const transport = await start([vehicle, wall], true, undefined, false);
  expect(transport.getSnapshotByDeviceId(carId)).toBeUndefined();

  await emitCapability(chargerId, 'evcharger_charging_state', 'plugged_in_paused');
  await emitCapability(carId, 'charging_status', 'Stopped');
  expect(transport.getAssociatedCar(chargerId)?.carId).toBe(carId);
  await emitCapability(carId, 'charging_status', 'Disconnected');
  expect(transport.getAssociatedCar(chargerId)).toBeUndefined();
});
