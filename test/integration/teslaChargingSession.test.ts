import { saveChargingCurrent } from '../helpers/saveChargingCurrent';
import { PassThrough } from 'node:stream';
import type Homey from 'homey';
import { getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import { withholdInvalidModelCapabilities } from '../../lib/device/transport/deviceReadContract';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { isEvObserved } from '../../packages/shared-domain/src/evObservedState';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices, onObservedState, onObservedStateRefresh } from '../helpers/deviceTransportHarness';
import { emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance, setMockGeolocation } from '../mocks/homey';
import { setRestClient } from '../../lib/device/transport/managerHomeyApi';
import { createRootLogger, getLogger, setRootLogger } from '../../lib/logging/logger';
import { TeslaChargingSession } from '../../lib/device/tesla/session';
import { applyNativeEvWiringOverlay } from '../../lib/device/nativeEvWiring';
import { resolveDeviceClassKey } from '../../lib/device/transport/managerHelpers';
import { acknowledgedTeslaCurrent, confirmedTeslaCurrent } from '../../lib/device/tesla/charging';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { createChargingFlowWritesStore } from '../../lib/flowApi/acceptedFlowConflictStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { HOMEY_FLOW_API_KEY } from '../../lib/device/transport/homeyActionAccess';
import { stubHttpRequest } from '../helpers/httpRequestStub';

const firstReadViolation = (device: HomeyDeviceLike) => withholdInvalidModelCapabilities(device).violations[0] ?? null;

const now = Date.parse('2026-10-13T10:00:00Z');
const cap = <T>(value: T, time = Date.now()) => ({ value, lastUpdated: new Date(time).toISOString() });
function devices(): HomeyDeviceLike[] {
  return [
    { ...HOMEY_DEVICE_FIELDS, id: 'battery', name: 'Car battery', class: 'sensor', driverId: 'homey:app:com.tesla.car:battery',
      data: { id: 'vehicle-1' }, capabilities: ['charging_on', 'charging_state', 'measure_charge_power', 'measure_soc_level'],
      capabilitiesObj: { charging_on: cap(true), charging_state: cap('Charging'), measure_charge_power: cap(4),
        measure_soc_level: cap(55), charging_port_cable: cap('IEC'), measure_charge_phases: cap(3) } },
    { ...HOMEY_DEVICE_FIELDS, id: 'location', name: 'Location', class: 'sensor', capabilities: ['measure_location_latitude', 'measure_location_longitude'], driverId: 'homey:app:com.tesla.car:location', data: { id: 'vehicle-1' },
      capabilitiesObj: { measure_location_latitude: cap(60), measure_location_longitude: cap(10) } },
    { ...HOMEY_DEVICE_FIELDS, id: 'car', name: 'Car', class: 'car', capabilities: ['car_state', 'car_shift_state', 'measure_car_drive_speed'], driverId: 'homey:app:com.tesla.car:car', data: { id: 'vehicle-1' },
      capabilitiesObj: { car_state: cap('online'), measure_car_drive_speed: cap(0), car_shift_state: cap('P') } },
  ];
}
const identityShapes = ['qualified', 'owner'] as const;
type IdentityShape = typeof identityShapes[number];
function devicesWithIdentity(shape: IdentityShape): HomeyDeviceLike[] {
  return devices().map(device => {
    if (shape === 'qualified') return device;
    return { ...device, driverId: device.driverId.split(':').at(-1)!, ownerUri: 'homey:app:com.tesla.car' };
  });
}
function session() { return new TeslaChargingSession({ coordinates: () => ({ latitude: 60, longitude: 10 }) }); }
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(now);
  // The hub location is read through the owner Web API; serve it from the mock even after a
  // spec replaced the REST client.
  setMockGeolocation(60, 10);
  setRestClient({ get: (path) => mockHomeyInstance.api.get(path),
    put: (path, body) => mockHomeyInstance.api.put(path, body) });
});
afterEach(() => { vi.useRealTimers(); setMockGeolocation(59.91, 10.75); });

test.each(identityShapes)('normalizes the %s charging sensor into EV capabilities, watts and state without becoming a home battery', (shape) => {
  const battery = devicesWithIdentity(shape)[0]!;
  expect(resolveDeviceClassKey(battery)).toBe('evcharger');
  const result = applyNativeEvWiringOverlay(battery, battery.capabilities!, battery.capabilitiesObj as import('../../lib/device/managerControl').DeviceCapabilityMap);
  expect(result.binaryWriteCapabilityId).toBe('charging_on');
  // `charging_on` follows the car's charging state, so it is no switch.
  expect(result.controlAdapter).toMatchObject({ binaryAxis: 'charging_activity', activityOffEvidence: 'other' });
  expect(result.capabilityObj.measure_power?.value).toBe(4000);
  expect(result.capabilityObj.evcharger_charging_state?.value).toBe('plugged_in_charging');
});

test.each(identityShapes)('validates %s Tesla vendor observations before admission', (shape) => {
  const battery = devicesWithIdentity(shape)[0]!;
  expect(firstReadViolation({ ...battery, capabilitiesObj: {
    ...battery.capabilitiesObj, charging_state: cap('invalid'),
  } })).toEqual({ reason: 'unexpected_value', capabilityId: 'charging_state', valueKind: 'string' });
});

test.each(['owner'] as const)('matches %s companions with a qualified battery and vice versa', (shape) => {
  const split = devicesWithIdentity(shape);
  const qualified = devices();
  for (const initial of [[split[0]!, ...qualified.slice(1)], [qualified[0]!, ...split.slice(1)]]) {
    const owner = session(); owner.observeDevices(initial);
    expect(owner.isAllowed('battery')).toBe(true);
  }
});

test.each([
  { driverId: 'battery', ownerUri: 'homey:app:foreign' },
  { driverId: 'homey:app:foreign:battery', ownerUri: 'homey:app:com.tesla.car' },
])('rejects non-Tesla battery identity %j', (identity) => {
  const battery = { ...devices()[0]!, ...identity };
  expect(resolveDeviceClassKey(battery)).toBeNull();
  const owner = session(); owner.observeDevices([battery, ...devices().slice(1)]);
  expect(owner.isAllowed('battery')).toBe(false);
});

test('rejects a foreign companion even with matching vehicle data', () => {
  const initial = devicesWithIdentity('owner');
  initial[1]!.ownerUri = 'homey:app:foreign';
  const owner = session(); owner.observeDevices(initial);
  expect(owner.isAllowed('battery')).toBe(false);
});

test('keeps a split Tesla energy device distinct from vehicle charging', () => {
  const device = { ...devicesWithIdentity('owner')[0]!, driverId: 'energy_battery', class: 'battery' };
  const adapter = getDeviceAdapter(device);
  expect(adapter).toBe(getDeviceAdapter({ ...device, driverId: 'homey:app:com.tesla.car:energy_battery' }));
  expect(resolveDeviceClassKey(device)).toBe('battery');
  expect(adapter.currentBindings(device)).toEqual([]);
});

test('admits a home AC session and retains it while stationary telemetry stays quiet', () => {
  const owner = session(); owner.observeDevices(devices());
  expect(owner.isAllowed('battery')).toBe(true);
  vi.advanceTimersByTime(2 * 60 * 60_000);
  expect(owner.isAllowed('battery')).toBe(true);
});

test('admits a home AC session while telemetry leaves the shift state unreported, until a gear is reported', () => {
  const initial = devices();
  initial[2]!.capabilitiesObj!.car_shift_state = { value: null, lastUpdated: null };
  const owner = session(); owner.observeDevices(initial);
  expect(owner.isAllowed('battery')).toBe(true);
  owner.observeCapability('car', 'car_shift_state', 'D');
  expect(owner.isAllowed('battery')).toBe(false);
});

test('keeps an unreported shift state from admitting a car whose cable is not on AC', () => {
  const initial = devices();
  initial[2]!.capabilitiesObj!.car_shift_state = { value: null, lastUpdated: null };
  initial[0]!.capabilitiesObj!.charging_port_cable = cap('CCS');
  const owner = session(); owner.observeDevices(initial);
  expect(owner.isAllowed('battery')).toBe(false);
});

test('rejects antipodal coordinates despite floating-point distance rounding', () => {
  const owner = new TeslaChargingSession({ coordinates: () => ({ latitude: 2.5, longitude: 0 }) });
  const initial = devices();
  initial[1]!.capabilitiesObj!.measure_location_latitude = cap(-2.5);
  initial[1]!.capabilitiesObj!.measure_location_longitude = cap(180);
  owner.observeDevices(initial);
  expect(owner.isAllowed('battery')).toBe(false);
});

test.each([
  ['location', 'measure_location_latitude', 61],
  ['car', 'measure_car_drive_speed', 10],
  ['car', 'car_shift_state', 'D'],
  ['battery', 'charging_state', 'Disconnected'],
  ['battery', 'charging_state', 'Complete'],
  ['battery', 'charging_port_cable', 'CCS'],
  ['battery', 'measure_charge_power_dc', 20],
])('revokes home control on %s %s', (deviceId, capabilityId, value) => {
  const owner = session(); const initial = devices();
  if (capabilityId === 'measure_charge_power_dc') initial[0]!.capabilitiesObj!.measure_charge_power_dc = cap(0);
  owner.observeDevices(initial);
  expect(owner.isAllowed('battery')).toBe(true);
  owner.observeCapability(String(deviceId), String(capabilityId), value);
  expect(owner.isAllowed('battery')).toBe(false);
});

test('a replug at the same parked position restores control from the unchanged coordinates', () => {
  const owner = session(); owner.observeDevices(devices()); expect(owner.isAllowed('battery')).toBe(true);
  vi.advanceTimersByTime(3 * 60 * 60_000);
  owner.observeCapability('battery', 'charging_state', 'Disconnected');
  expect(owner.isAllowed('battery')).toBe(false);
  owner.observeCapability('battery', 'charging_state', 'Stopped');
  expect(owner.isAllowed('battery')).toBe(true);
});

test('a session started after a restart accepts coordinates dated when the car parked', () => {
  const parked = devices();
  vi.advanceTimersByTime(4 * 60 * 60_000);
  const owner = session(); owner.observeDevices(parked);
  expect(owner.isAllowed('battery')).toBe(true);
});

test('matches sibling vehicle identities and refuses ambiguous locations', () => {
  const owner = session(); const initial = devices(); initial[1]!.data = { id: 'different-car' };
  owner.observeDevices(initial); expect(owner.isAllowed('battery')).toBe(false);
  owner.observeDevices(devices()); expect(owner.isAllowed('battery')).toBe(true);
  owner.observeDevice({ ...devices()[1]!, id: 'other-location' });
  expect(owner.isAllowed('battery')).toBe(false);
});

test('a reconnect discards pre-gap observations and re-establishes the session from the next full read', () => {
  const owner = session(); const initial = devices(); owner.setTrustEpoch('connected:0'); owner.observeDevices(initial);
  expect(owner.isAllowed('battery')).toBe(true);
  vi.advanceTimersByTime(60 * 60_000); owner.setTrustEpoch('connected:1');
  expect(owner.isAllowed('battery')).toBe(false);
  owner.observeDevices(initial);
  expect(owner.isAllowed('battery')).toBe(true);
});

test('current ceiling needs fresh actual current and power; lower draw is valid', () => {
  const caps = { measure_charge_current_max: cap(16), measure_charge_current: cap(6, now - 1), measure_charge_power: cap(4) };
  expect(confirmedTeslaCurrent(caps)).toBeUndefined();
  caps.measure_charge_current = cap(6);
  expect(confirmedTeslaCurrent(caps)?.value).toBe(16);
  caps.measure_charge_current = cap(20);
  expect(confirmedTeslaCurrent(caps)).toBeUndefined();
});

test('a running limit echo acknowledges the current; fresh actual current and power confirm it', () => {
  // The Tesla app sets the limit as soon as the vehicle accepts the command;
  // actual current and power arrive only with its next poll.
  const caps = { charging_on: cap(true, now - 60_000), charging_state: cap('Charging', now - 60_000),
    measure_charge_current_max: cap(20), measure_charge_current: cap(24, now - 60_000),
    measure_charge_power: cap(16.5, now - 60_000) };
  expect(acknowledgedTeslaCurrent(caps)).toEqual({ value: 20, lastUpdated: cap(20).lastUpdated, setable: false });
  expect(confirmedTeslaCurrent(caps)).toBeUndefined();

  caps.measure_charge_current = cap(20, now + 15 * 60_000);
  caps.measure_charge_power = cap(13.8, now + 15 * 60_000);
  expect(confirmedTeslaCurrent(caps)?.value).toBe(20);
  expect(acknowledgedTeslaCurrent({ ...caps, measure_charge_current_max: cap(40) })).toBeUndefined();
});

test('a stopped vehicle reports its prepared current without refreshing unchanged zero measurements', () => {
  const caps = { charging_on: cap(false, now - 1000), charging_state: cap('Stopped', now - 1000),
    measure_charge_current_max: cap(6), measure_charge_current: cap(0, now - 1000),
    measure_charge_power: cap(0, now - 1000) };
  expect(confirmedTeslaCurrent(caps)).toEqual({ value: 6, lastUpdated: cap(6).lastUpdated, setable: false });
  expect(caps.measure_charge_power).toEqual(cap(0, now - 1000));
  expect(caps.charging_on.value).toBe(false);
});

test.each([
  ['charging_on', true], ['charging_state', 'Charging'], ['charging_state', 'Starting'],
  ['charging_state', 'Disconnected'], ['charging_state', 'Complete'],
  ['measure_charge_current', 0.1], ['measure_charge_power', 0.001],
])('does not relax running confirmation for %s=%s', (id, value) => {
  const caps = { charging_on: cap(false, now - 1000), charging_state: cap('Stopped', now - 1000),
    measure_charge_current_max: cap(6), measure_charge_current: cap(0, now - 1000),
    measure_charge_power: cap(0, now - 1000), [id]: cap(value, now - 1000) };
  expect(confirmedTeslaCurrent(caps)).toBeUndefined();
});

test.each(['charging_on', 'charging_state', 'measure_charge_current', 'measure_charge_power'])(
  'paused preparation requires dated %s evidence', (id) => {
    const caps = { charging_on: cap(false), charging_state: cap('Stopped'),
      measure_charge_current_max: cap(6), measure_charge_current: cap(0, now - 1000),
      measure_charge_power: cap(0, now - 1000), [id]: undefined };
    expect(confirmedTeslaCurrent(caps)).toBeUndefined();
  },
);

test('realtime prepared-current feedback changes the step without inventing power or starting the vehicle', async () => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') },
    {
      settings: {
        getDeviceTargetPowerConfig: () => ({ enabled: true, preset: 'ev_charger_3_phase',
          min: 0, max: 11040, step: 1380, excludeMin: 1, excludeMax: 4140 }),
      },
    });
  try {
    await initWithLiveFeed(transport);
    const initial = devices();
    const powerAt = Date.now() - 1000;
    Object.assign(initial[0]!.capabilitiesObj!, { charging_on: cap(false), charging_state: cap('Stopped'),
      measure_charge_current_max: cap(16), measure_charge_current: cap(0, powerAt),
      measure_charge_power: cap(0, powerAt) });
    await seedTransportDevices(transport, initial);
    await emitCapability('battery', 'measure_charge_current_max', 6);
    expect(transport.getSnapshot()[0]).toMatchObject({ reportedStepId: '6a',
      measuredPowerKw: 0, measuredPowerObservedAtMs: powerAt, binaryControl: { on: false } });
    // A running ceiling echo still needs newer actual measurements.
    await emitCapability('battery', 'charging_on', true);
    await emitCapability('battery', 'charging_state', 'Charging');
    await emitCapability('battery', 'measure_charge_current_max', 8);
    expect(transport.getSnapshot()[0]).toMatchObject({ reportedStepId: '6a' });
    await emitCapability('battery', 'measure_charge_current', 8);
    await emitCapability('battery', 'measure_charge_power', 5.52);
    expect(transport.getSnapshot()[0]).toMatchObject({ reportedStepId: '8a', measuredPowerKw: 5.52 });
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

test('a realtime limit echo while charging publishes an acknowledged step, not a reported one', async () => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') },
    {
      settings: {
        getDeviceTargetPowerConfig: () => ({ enabled: true, preset: 'ev_charger_3_phase',
          min: 0, max: 11040, step: 1380, excludeMin: 1, excludeMax: 4140 }),
      },
    });
  try {
    await initWithLiveFeed(transport);
    const initial = devices();
    const polledAt = Date.now() - 60_000;
    Object.assign(initial[0]!.capabilitiesObj!, { measure_charge_current_max: cap(16, polledAt),
      measure_charge_current: cap(16, polledAt), measure_charge_power: cap(11, polledAt) });
    await seedTransportDevices(transport, initial);
    expect(transport.getSnapshot()[0]).toMatchObject({ reportedStepId: '16a',
      acknowledgedStep: { stepId: '16a', observedAtMs: polledAt } });

    const echoedAt = Date.now();
    await emitCapability('battery', 'measure_charge_current_max', 8);

    expect(transport.getSnapshot()[0]).toMatchObject({ reportedStepId: '16a', acknowledgedStep: {
      stepId: '8a', observedAtMs: expect.toSatisfy((atMs: number) => atMs >= echoedAt) } });
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

test.each(identityShapes)('transport discovers %s Tesla, permits home start/stop without a key, and blocks new commands and revokes power when away', async (shape) => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: {
    method: 'flow', confirmation: 'vehicle',
  } });
  const trigger = vi.fn().mockResolvedValue(true);
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') },
    {
      settings: { getDeviceTargetPowerConfig: () => ({ enabled: true, preset: 'ev_charger_3_phase' }) },
    }, undefined,
    { getFlowTriggerCard: () => ({ trigger }) });
  try {
    await initWithLiveFeed(transport);
    const [battery] = await seedTransportDevices(transport, devicesWithIdentity(shape));
    expect(battery).toMatchObject({ id: 'battery', isEvCharger: true, deviceClass: 'evcharger', available: true,
      measuredPowerKw: 4, binaryWriteCapabilityId: 'charging_on' });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get: vi.fn(), put });
    await transport.setCapability('battery', 'evcharger_charging', false);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toContain('charging_on');
    await transport.requestSteppedLoadStep({ deviceId: 'battery',
      profile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: '6a', planningPowerW: 4140 }] },
      desiredStepId: '6a', planningPowerW: 4140, planningCurrentA: 6 });
    expect(trigger).toHaveBeenCalledWith({
      step_id: '6a', planning_power_w: 4140, planning_current_a: 6, previous_step_id: '',
    }, { deviceId: 'battery' });
    await emitCapability('location', 'measure_location_latitude', 61);
    expect(transport.getSnapshot()[0]).toMatchObject({ available: false, measuredPowerKw: 0 });
    await expect(transport.setCapability('battery', 'evcharger_charging', true)).rejects.toThrow('at home');
    await expect(transport.requestSteppedLoadStep({ deviceId: 'battery',
      profile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: '6a', planningPowerW: 4140 }] },
      desiredStepId: '6a', planningPowerW: 4140, planningCurrentA: 6 })).rejects.toThrow('at home');
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

test('transport permits home start/stop for a split Tesla whose shift state telemetry never reported', async () => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  try {
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
      { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') },
      { settings: { getDeviceTargetPowerConfig: () => ({ enabled: true, preset: 'ev_charger_3_phase' }) } });
    await initWithLiveFeed(transport);
    const initial = devicesWithIdentity('owner');
    initial[2]!.capabilitiesObj!.car_shift_state = { value: null, lastUpdated: null };
    const [battery] = await seedTransportDevices(transport, initial);
    expect(battery).toMatchObject({ id: 'battery', isEvCharger: true, available: true });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get: vi.fn(), put });
    await transport.setCapability('battery', 'evcharger_charging', false);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toContain('charging_on');
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

test('live built-in current selection rejects old Flow feedback before its snapshot refresh', async () => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: {
    method: 'flow', confirmation: 'vehicle',
  } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') },
    {
      settings: { getDeviceTargetPowerConfig: () => ({ enabled: true, preset: 'ev_charger_3_phase' }) },
    });
  try {
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, devices());
    expect(transport.reportSteppedLoadActualStep('battery', '6a', 4140)).toMatchObject({ kind: 'accepted' });
    const before = structuredClone(transport.getSnapshot()[0]);
    stubHttpRequest(vi.fn().mockResolvedValue({ status: 200, ok: true,
      headers: { get: () => 'mock-homey-id' }, json: async () => ({ intersectedScopes: ['homey.flow'] }) }));
    await transport.chargingAccess.save({ key: 'test-private-key' });
    setRestClient({ get: vi.fn().mockResolvedValue({}), put: vi.fn() });
    await saveChargingCurrent(transport.chargingCurrentControl, 'battery', { method: 'built_in', confirmation: 'vehicle' });
    // No successful device refresh has projected the committed method yet.
    expect(transport.getSnapshot()[0]?.controlAdapter?.currentControl).toBeUndefined();
    expect(transport.reportSteppedLoadActualStep('battery', '16a', 11040)).toEqual({ kind: 'native_control' });
    expect(transport.getSnapshot()[0]).toEqual(before);
  } finally {
    transport.chargingAccess.remove();
    mockHomeyInstance.settings.unset('charging_current_control');
    vi.unstubAllGlobals();
  }
});


test('rejects a future coordinate even when the other coordinate is fresh', () => {
  const owner = session(); const initial = devices();
  initial[1]!.capabilitiesObj!.measure_location_latitude = cap(60, now + 60_000);
  owner.observeDevices(initial);
  expect(owner.isAllowed('battery')).toBe(false);
});

test('removing the car companion revokes authorization until a complete home session is observed', () => {
  const owner = session(); const initial = devices(); owner.observeDevices(initial);
  expect(owner.isAllowed('battery')).toBe(true);
  owner.retainDevices([initial[0]!, initial[1]!], 'complete');
  expect(owner.isAllowed('battery')).toBe(false);
  expect(owner.observedIds()).not.toContain('car');
});

test('removing the location companion leaves a stationary AC session admitted on its car checks', () => {
  const owner = session(); const initial = devices(); owner.observeDevices(initial);
  owner.retainDevices([initial[0]!, initial[2]!], 'complete');
  expect(owner.isAllowed('battery')).toBe(true);
  expect(owner.missingCompanion('battery')).toBe('vehicle_location');
});

test.each([
  ['car', false], ['car', true],
] as const)('full refresh removes %s before publishing Tesla eligibility (ignored battery: %s)', async (removed, ignoredBattery) => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
  try {
    await initWithLiveFeed(transport);
    const initial = devices();
    await seedTransportDevices(transport, initial);
    expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({ available: true, measuredPowerKw: 4 });
    const published: boolean[] = [];
    onObservedStateRefresh(transport, () => {
      published.push(transport.getSnapshotByDeviceId('battery')?.available === true);
    });
    const remaining = initial.filter((device) => device.id !== removed);
    if (ignoredBattery) delete remaining[0]!.capabilitiesObj!.measure_soc_level;
    await seedTransportDevices(transport, remaining);
    expect(published).toEqual([false]);
    expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({ available: false, measuredPowerKw: 0 });
    await expect(transport.setCapability('battery', 'evcharger_charging', true)).rejects.toThrow('at home');
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

test('a full refresh without the location companion keeps the home session and reports the missing device', async () => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
  try {
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, devices().filter((device) => device.id !== 'location'));
    expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({ available: true, measuredPowerKw: 4 });
    const read = transport.chargingCurrentControl.describe({ status: 'unknown', reason: 'not read' });
    expect(read.find((entry) => entry.deviceId === 'battery')?.missingCompanion).toBe('vehicle_location');
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

test('a full refresh that drops the location payload at the parse keeps the session closed', async () => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
  try {
    await initWithLiveFeed(transport);
    const list = devices();
    // A payload without a capability list is dropped by `parseHomeyDevicePayload`.
    const { capabilities: _dropped, ...unparseable } = list[1]!;
    await seedTransportDevices(transport, [list[0]!, unparseable as HomeyDeviceLike, list[2]!]);
    expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({ available: false, measuredPowerKw: 0 });
    const read = transport.chargingCurrentControl.describe({ status: 'unknown', reason: 'not read' });
    expect(read.find((entry) => entry.deviceId === 'battery')?.missingCompanion).toBe('none');
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

test('transient empty and targeted reads preserve accepted Tesla companion membership', async () => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
  try {
    await initWithLiveFeed(transport);
    const initial = devices();
    await seedTransportDevices(transport, initial);
    await seedTransportDevices(transport, []);
    expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({ available: true, measuredPowerKw: 4 });
    await seedTransportDevices(transport, [initial[0]!], { targetedRefresh: true });
    expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({ available: true, measuredPowerKw: 4 });
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});


test.each(['device_update', 'device_fetch'] as const)(
  '%s retains malformed Tesla fields without revoking accepted home control', async (source) => {
    vi.useRealTimers();
    mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
      { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
    try {
      await initWithLiveFeed(transport);
      const initial = devices();
      await seedTransportDevices(transport, initial);
      const before = transport.getSnapshotByDeviceId('battery')!;
      if (!hasObservedMeasuredPower(before)) throw new Error('Expected Tesla power observation');
      const powerObservedAt = before.measuredPowerObservedAtMs;
      expect(Number.isFinite(powerObservedAt)).toBe(true);
      expect(before).toMatchObject({ available: true, measuredPowerKw: 4 });
      const malformed = initial.map((device) => ({ ...device, available: true,
        capabilitiesObj: { ...device.capabilitiesObj } }));
      delete malformed[0]!.capabilitiesObj.measure_soc_level;
      malformed[1]!.capabilitiesObj.measure_location_latitude = { value: 61 };
      malformed[2]!.capabilitiesObj.measure_car_drive_speed = { value: 30 };
      if (source === 'device_update') {
        for (const device of malformed) emitDeviceUpdate(device);
      } else {
        await seedTransportDevices(transport, malformed);
      }
      expect(transport.getSnapshot()[0]).toMatchObject({ available: true, measuredPowerKw: 4,
        measuredPowerObservedAtMs: powerObservedAt });
      const put = vi.fn().mockResolvedValue(undefined);
      setRestClient({ get: vi.fn(), put });
      await transport.setCapability('battery', 'evcharger_charging', false);
      expect(put).toHaveBeenCalledTimes(1);
      // A later complete companion read must still revoke the session.
      emitDeviceUpdate({ ...initial[1]!, capabilitiesObj: {
        ...initial[1]!.capabilitiesObj, measure_location_latitude: cap(61),
      } });
      expect(transport.getSnapshot()[0]).toMatchObject({ available: false, measuredPowerKw: 0 });
      await expect(transport.setCapability('battery', 'evcharger_charging', true)).rejects.toThrow('at home');
    } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
  },
);


test.each(['device_update', 'device_fetch'] as const)(
  '%s still accepts unavailability beside a malformed Tesla field', async (source) => {
    vi.useRealTimers();
    mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
      { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
    try {
      await initWithLiveFeed(transport);
      const initial = devices();
      await seedTransportDevices(transport, initial);
      expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({ available: true, measuredPowerKw: 4 });
      const partial = { ...initial[0]!, available: false,
        capabilitiesObj: { ...initial[0]!.capabilitiesObj } };
      delete partial.capabilitiesObj.measure_soc_level;
      if (source === 'device_update') emitDeviceUpdate(partial);
      else await seedTransportDevices(transport, [partial, ...initial.slice(1)]);
      expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({ available: false, measuredPowerKw: 0 });
      await expect(transport.setCapability('battery', 'evcharger_charging', true)).rejects.toThrow('at home');
    } finally {
      transport.destroy();
      mockHomeyInstance.settings.unset('charging_current_control');
    }
  },
);

test('fresh home evidence restores availability without restoring old power or overriding Homey unavailability', async () => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
  try {
    await initWithLiveFeed(transport);
    const initial = devices();
    initial[0]!.available = true;
    await seedTransportDevices(transport, initial);
    await emitCapability('location', 'measure_location_latitude', 61);
    const away = transport.getSnapshotByDeviceId('battery')!;
    if (!hasObservedMeasuredPower(away)) throw new Error('Expected excluded home-power observation');
    const excludedPowerAt = away.measuredPowerObservedAtMs;
    expect(Number.isFinite(excludedPowerAt)).toBe(true);
    expect(transport.getSnapshot()[0]).toMatchObject({ available: false, measuredPowerKw: 0 });
    const observed = vi.fn();
    onObservedState(transport, observed);
    await emitCapability('location', 'measure_location_latitude', 60);
    await emitCapability('location', 'measure_location_longitude', 10);
    expect(transport.getSnapshot()[0]).toMatchObject({ available: true, measuredPowerKw: 0,
      measuredPowerObservedAtMs: excludedPowerAt });
    expect(observed).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'battery',
      observed: expect.objectContaining({ available: true }) }));
    await emitCapability('battery', 'measure_charge_power', 3);
    expect(transport.getSnapshot()[0]).toMatchObject({ measuredPowerKw: 3 });
    emitDeviceUpdate({ ...initial[0]!, available: false });
    await emitCapability('location', 'measure_location_latitude', 60);
    await emitCapability('location', 'measure_location_longitude', 10);
    expect(transport.getSnapshot()[0]).toMatchObject({ available: false, measuredPowerKw: 0 });
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});


test.each([
  ['device_update', 'Calibrating'], ['device_update', 'NoPower'], ['device_update', 'Unknown'],
  ['device_fetch', 'Calibrating'], ['device_fetch', 'NoPower'], ['device_fetch', 'Unknown'],
] as const)('%s accepts %s as unavailable without inventing a plug observation', async (source, state) => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
  try {
    await initWithLiveFeed(transport);
    const initial = devices();
    await seedTransportDevices(transport, initial);
    const previous = transport.getSnapshot()[0]!;
    if (!isEvObserved(previous)) throw new Error('Expected Tesla EV observation');
    const plugObservedAt = previous.evChargingStateObservedAtMs;
    expect(previous.evChargingState).toBe('plugged_in_charging');
    expect(Number.isFinite(plugObservedAt)).toBe(true);
    const updated = initial.map((device) => device.id === 'battery'
      ? { ...device, capabilitiesObj: { ...device.capabilitiesObj, charging_state: cap(state) } } : device);
    if (source === 'device_update') emitDeviceUpdate(updated[0]);
    else await seedTransportDevices(transport, updated);
    expect(transport.getSnapshot()[0]).toMatchObject({ available: false, measuredPowerKw: 0,
      evChargingState: 'plugged_in_charging', evChargingStateObservedAtMs: plugObservedAt });
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get: vi.fn(), put });
    await expect(transport.setCapability('battery', 'evcharger_charging', true)).rejects.toThrow('at home');
    expect(put).not.toHaveBeenCalled();
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

test.each(['capability', 'device_update', 'device_fetch'] as const)(
  '%s publishes ended sessions, faults and recovery independently of control availability', async (source) => {
    vi.useRealTimers();
    mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
      { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
    const changes = vi.fn();
    onObservedState(transport, changes);
    try {
      await initWithLiveFeed(transport);
      const initial = devices();
      initial[0]!.capabilitiesObj.charging_state = cap('Disconnected');
      initial[0]!.capabilitiesObj.charging_on = cap(false);
      await seedTransportDevices(transport, initial);
      // A full read projects twice, including when there is no intervening event.
      await seedTransportDevices(transport, initial);
      expect(transport.deviceConfigurationStore.get('battery')?.controlAdapter?.unavailableStatus)
        .toEqual({ kind: 'idle', factText: null, reasonText: 'The car is unplugged' });

      for (const [state, status] of [
        ['Complete', { kind: 'idle', factText: 'Not charging', reasonText: 'The car finished charging' }],
        ['NoPower', { kind: 'idle', factText: null, reasonText: 'The charger is not supplying power' }],
        ['Unknown', { kind: 'idle', factText: null, reasonText: 'The car has not reported its charging state' }],
        ['Calibrating', { kind: 'idle', factText: null, reasonText: 'The car is preparing to charge' }],
        ['Disconnected', { kind: 'idle', factText: null, reasonText: 'The car is unplugged' }],
        ['Charging', undefined],
      ] as const) {
        changes.mockClear();
        if (source === 'capability') await emitCapability('battery', 'charging_state', state);
        else {
          initial[0]!.capabilitiesObj.charging_state = cap(state);
          if (source === 'device_update') emitDeviceUpdate(initial[0]!);
          else await seedTransportDevices(transport, initial);
        }
        expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({
          available: state === 'Charging',
        });
        expect(transport.deviceConfigurationStore.get('battery')?.controlAdapter?.unavailableStatus).toEqual(status);
        // Unknown -> Calibrating has the same presentation; the other edges change it.
        if (source !== 'device_fetch' && state !== 'Calibrating') expect(changes, state).toHaveBeenCalled();
        if (state === 'Charging') continue;
        const put = vi.fn().mockResolvedValue(undefined);
        setRestClient({ get: vi.fn(), put });
        await expect(transport.setCapability('battery', 'evcharger_charging', true)).rejects.toThrow('at home');
        expect(put).not.toHaveBeenCalled();
      }
    } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
  },
);

test.each(['Disconnected', 'Complete'])(
  'physical unavailability overrides the normal %s session on every projection', async (state) => {
    vi.useRealTimers();
    mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
      { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
    try {
      await initWithLiveFeed(transport);
      const initial = devices();
      initial[0]!.capabilitiesObj.charging_state = cap(state);
      await seedTransportDevices(transport, initial);
      expect(transport.getSnapshotByDeviceId('battery')?.controlAdapter?.unavailableStatus?.kind).toBe('idle');
      emitDeviceUpdate({ ...initial[0]!, available: false });
      expect(transport.getSnapshotByDeviceId('battery')).toMatchObject({ available: false,
        controlAdapter: { unavailableStatus: {
          kind: 'unavailable', factText: null, reasonText: 'Homey reports this device unavailable',
        } },
      });
      const owner = session();
      owner.observeDevices(initial);
      const snapshot = transport.getSnapshotByDeviceId('battery')!;
      const readSetup = () => ({ method: 'flow', confirmation: 'vehicle' } as const);
      expect(owner.project(owner.project(snapshot, readSetup), readSetup).controlAdapter?.unavailableStatus?.kind)
        .toBe('idle');
      owner.setTrustEpoch('reconnected');
      expect(owner.project(snapshot, readSetup)
        .controlAdapter?.unavailableStatus?.kind).toBe('unavailable');
    } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
  },
);

test('a Tesla first observed in Unknown state is not discovered as a manageable charger', async () => {
  vi.useRealTimers();
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
  await initWithLiveFeed(transport);
  const initial = devices();
  initial[0]!.capabilitiesObj!.charging_state = cap('Unknown');
  await seedTransportDevices(transport, initial);
  expect(transport.getSnapshot().find((device) => device.id === 'battery')).toBeUndefined();
});


test.each([2.5, undefined])('transport forwards projected power %s without inventing a zero sample', async (powerKw) => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'flow', confirmation: 'vehicle' } });
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') });
  try {
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, devices());
    // Exercise the common host's projection contract, independently of a vendor's current power policy.
    const project = vi.spyOn(transport.chargingCurrentControl, 'projectControl')
      .mockImplementation((snapshot) => ({ ...snapshot, measuredPowerKw: powerKw }));
    try {
      await emitCapability('location', 'measure_location_latitude', 60);
      expect(transport.getSnapshot()[0]).toMatchObject({ measuredPowerKw: powerKw ?? 4 });
    } finally { project.mockRestore(); }
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

test.each([
  ['no saved conflict', false],
  ['a saved conflict', true],
] as const)('the first refresh after a boot projects a selected built-in route with %s', async (_label, conflicted) => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'built_in', confirmation: 'vehicle' } });
  mockHomeyInstance.settings.set(HOMEY_FLOW_API_KEY, 'test-key');
  const acceptedFlowWrites = createChargingFlowWritesStore(openUserdataDatabase(IN_MEMORY_DATABASE));
  if (conflicted) {
    acceptedFlowWrites.write(new Map([['battery', new Map([['charge_current', new Map([['f1', 'Night charge']])]])]]));
  }
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') },
    { settings: { getDeviceTargetPowerConfig: () => ({ enabled: true, preset: 'ev_charger_3_phase' }) } },
    undefined, { acceptedFlowWrites });
  try {
    await initWithLiveFeed(transport);
    const [battery] = await seedTransportDevices(transport, devices());
    expect(battery?.controlAdapter?.currentControl).toBe(conflicted ? undefined : 'built_in');
  } finally {
    mockHomeyInstance.settings.unset('charging_current_control');
    mockHomeyInstance.settings.unset(HOMEY_FLOW_API_KEY);
  }
});

test('a Flow setting the current holds the built-in route back for step requests and Flow reports until it is gone', async () => {
  vi.useRealTimers();
  mockHomeyInstance.settings.set('charging_current_control', { battery: { method: 'built_in', confirmation: 'vehicle' } });
  const trigger = vi.fn().mockResolvedValue(true);
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App,
    { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('test') },
    { settings: { getDeviceTargetPowerConfig: () => ({ enabled: true, preset: 'ev_charger_3_phase' }) } },
    undefined, { getFlowTriggerCard: () => ({ trigger }) });
  const step = { deviceId: 'battery',
    profile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: '6a', planningPowerW: 4140 }] },
    desiredStepId: '6a', planningPowerW: 4140, planningCurrentA: 6 };
  try {
    await initWithLiveFeed(transport);
    const initial = devices();
    initial[0]!.capabilitiesObj!.measure_charge_current_max = { ...cap(16), setable: true };
    // As the Flow scan does: accept the Flow list, then refresh the snapshot.
    transport.chargingCurrentControl.acceptFlowFacts({ evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {},
      writes: new Map([['battery', new Map([['charge_current', new Map([['f1', 'Night charge']])]])]]) });
    await seedTransportDevices(transport, initial);
    const put = vi.fn().mockResolvedValue(undefined);
    setRestClient({ get: vi.fn().mockResolvedValue({}), put });

    await expect(transport.requestSteppedLoadStep(step)).resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'flow' });
    expect(trigger).toHaveBeenCalledExactlyOnceWith({
      step_id: '6a', planning_power_w: 4140, planning_current_a: 6, previous_step_id: '',
    }, { deviceId: 'battery' });
    expect(put).not.toHaveBeenCalled();
    expect(transport.reportSteppedLoadActualStep('battery', '6a', 4140)).toMatchObject({ kind: 'accepted' });

    transport.chargingCurrentControl.acceptFlowFacts({ writes: new Map(), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {} });
    await seedTransportDevices(transport, initial);
    setRestClient({ get: vi.fn().mockResolvedValue({}), put });
    await expect(transport.requestSteppedLoadStep(step))
      .resolves.toEqual({ requested: true, acknowledged: true as const, transport: 'native_capability' });
    expect(put).toHaveBeenCalledOnce();
    expect(put.mock.calls[0]![0]).toContain('measure_charge_current_max');
    expect(put.mock.calls[0]![1]).toEqual(pelsCapabilityWrite(6));
    expect(trigger).toHaveBeenCalledOnce();
    expect(transport.reportSteppedLoadActualStep('battery', '6a', 4140)).toEqual({ kind: 'native_control' });
  } finally { mockHomeyInstance.settings.unset('charging_current_control'); }
});

describe('home evidence log', () => {
  let lines: Record<string, unknown>[] = [];
  const evidenceLines = () => lines.filter((line) => line.event === 'tesla_home_evidence_changed');
  beforeEach(() => {
    lines = [];
    setRootLogger(createRootLogger({ write: (line: string) => { lines.push(JSON.parse(line)); } }, 'info'));
  });
  afterEach(() => { setRootLogger(createRootLogger(new PassThrough(), 'silent')); });

  test('names the failing check once per change of outcome', () => {
    const owner = session(); const [battery, location, car] = devices();
    owner.observeDevices([battery!, car!]);
    expect(owner.isAllowed('battery')).toBe(false);
    expect(owner.isAllowed('battery')).toBe(false);
    owner.observeDevices([location!]);
    expect(owner.isAllowed('battery')).toBe(true);
    expect(evidenceLines()).toMatchObject([
      { deviceId: 'battery', kind: 'failed', check: 'no_location_device' },
      { deviceId: 'battery', kind: 'home' },
    ]);
  });

  test('logs a session admitted without a location device', () => {
    const owner = session(); const [battery, , car] = devices();
    owner.retainDevices([battery!, car!], 'complete'); owner.observeDevices([battery!, car!]);
    expect(owner.isAllowed('battery')).toBe(true);
    expect(evidenceLines()).toMatchObject([{ deviceId: 'battery', kind: 'home_without_location' }]);
  });


  test('reports how far the car is from home without its position', () => {
    const owner = session(); const initial = devices();
    initial[1]!.capabilitiesObj!.measure_location_latitude = cap(60.01);
    owner.observeDevices(initial);
    expect(owner.isAllowed('battery')).toBe(false);
    expect(evidenceLines()).toMatchObject([{ kind: 'too_far', distanceFromHomeM: 1112 }]);
    expect(JSON.stringify(evidenceLines())).not.toContain('60.01');
  });

  test.each([
    ['car_not_online', 2, { car_state: cap('offline', now) }],
    ['car_in_gear', 2, { car_shift_state: cap('D', now) }],
    ['no_ac_cable', 0, { charging_port_cable: cap('', now) }],
  ] as const)('reports %s', (check, index, patch) => {
    const owner = session(); const initial = devices();
    initial[index] = { ...initial[index]!, capabilitiesObj: { ...initial[index]!.capabilitiesObj, ...patch } };
    owner.observeDevices(initial);
    expect(owner.isAllowed('battery')).toBe(false);
    expect(evidenceLines()).toMatchObject([{ kind: 'failed', check }]);
  });
});

describe('a vehicle without a Location & navigation device', () => {
  const unlocated = () => devices().filter((device) => device.id !== 'location');
  const fullRead = (owner: TeslaChargingSession, list: HomeyDeviceLike[]) => {
    owner.retainDevices(list, 'complete'); owner.observeDevices(list);
  };

  test('charges under control at home once a full device list shows it has none', () => {
    const owner = session();
    fullRead(owner, unlocated());
    expect(owner.isAllowed('battery')).toBe(true);
    expect(owner.missingCompanion('battery')).toBe('vehicle_location');
  });

  test('is not admitted on a partial device list: a dropped payload or a read across a trust gap', () => {
    const owner = session();
    owner.retainDevices(unlocated(), 'partial'); owner.observeDevices(unlocated());
    expect(owner.isAllowed('battery')).toBe(false);
    expect(owner.missingCompanion('battery')).toBe('none');
  });

  test('is not admitted on a live update before any full device list', () => {
    const owner = session();
    owner.observeDevices(unlocated());
    expect(owner.isAllowed('battery')).toBe(false);
    expect(owner.missingCompanion('battery')).toBe('none');
  });

  test('a trust gap waits for the next full device list again', () => {
    const owner = session(); owner.setTrustEpoch('connected:0');
    fullRead(owner, unlocated());
    expect(owner.isAllowed('battery')).toBe(true);
    owner.setTrustEpoch('connected:1'); owner.observeDevices(unlocated());
    expect(owner.isAllowed('battery')).toBe(false);
    fullRead(owner, unlocated());
    expect(owner.isAllowed('battery')).toBe(true);
  });

  test.each([
    ['moving', 2, { measure_car_drive_speed: cap(30) }],
    ['offline', 2, { car_state: cap('offline') }],
    ['on DC', 0, { measure_charge_power_dc: cap(120) }],
    ['without an AC cable', 0, { charging_port_cable: cap('') }],
  ] as const)('is still refused while %s', (_label, index, patch) => {
    const owner = session(); const list = devices();
    list[index] = { ...list[index]!, capabilitiesObj: { ...list[index]!.capabilitiesObj, ...patch } };
    fullRead(owner, list.filter((device) => device.id !== 'location'));
    expect(owner.isAllowed('battery')).toBe(false);
  });

  test('pairing the location device later puts the coordinates back in charge', () => {
    const owner = session();
    fullRead(owner, unlocated());
    const away = devices(); away[1]!.capabilitiesObj!.measure_location_latitude = cap(61);
    fullRead(owner, away);
    expect(owner.isAllowed('battery')).toBe(false);
    expect(owner.missingCompanion('battery')).toBe('none');
  });
});

describe('a car whose charging control is turned off', () => {
  // Field report (v3.34.1): a car charging at home read `Unavailable` for the
  // whole session because "Control charging through this car" was off. The
  // card must say what the device needs, not that PELS lost it.
  const snapshot = () => ({
    id: 'battery', name: 'Car battery', available: true, measuredPowerKw: 4,
    controlAdapter: { kind: 'capability_adapter', activationRequired: false, activationEnabled: false },
  }) as unknown as import('../../lib/device/transportDeviceSnapshot').TransportDeviceSnapshot;
  const off = { method: 'flow', confirmation: 'none' } as const;

  it('reads Manual with the switch it needs while the car charges at home', () => {
    const owner = session(); owner.observeDevices(devices());
    expect(owner.isAllowed('battery')).toBe(true);
    expect(owner.project(snapshot(), () => off).controlAdapter?.unavailableStatus).toEqual({
      kind: 'manual', factText: null,
      reasonText: 'Turn on “Control charging through this car” to let PELS control charging',
    });
  });

  it('keeps the plug facts of an ended session', () => {
    const initial = devices();
    initial[0]!.capabilitiesObj.charging_state = cap('Disconnected');
    const owner = session(); owner.observeDevices(initial);
    expect(owner.project(snapshot(), () => off).controlAdapter?.unavailableStatus)
      .toEqual({ kind: 'idle', factText: null, reasonText: 'The car is unplugged' });
  });

  it('still reads Unavailable when Homey reports the device unavailable', () => {
    const initial = devices();
    initial[0] = { ...initial[0]!, available: false };
    const owner = session(); owner.observeDevices(initial);
    expect(owner.project(snapshot(), () => off).controlAdapter?.unavailableStatus).toEqual({
      kind: 'unavailable', factText: null, reasonText: 'Homey reports this device unavailable',
    });
  });
});

describe('a car Homey reports that PELS cannot place at home', () => {
  // Field report (v3.35.0): a car that paused and then fell asleep read
  // `Unavailable` while its Homey device stayed available. Unavailable is for
  // Homey's own unavailability; the card says what PELS waits for instead.
  const snapshot = () => ({
    id: 'battery', name: 'Car battery', available: true, measuredPowerKw: 0,
    controlAdapter: { kind: 'capability_adapter', activationRequired: false, activationEnabled: false },
  }) as unknown as import('../../lib/device/transportDeviceSnapshot').TransportDeviceSnapshot;
  const vehicle = { method: 'flow', confirmation: 'vehicle' } as const;
  type Patch = { device: 0 | 1 | 2; capabilitiesObj?: Record<string, ReturnType<typeof cap>>; available?: false };
  const statusWith = (patch: Patch) => {
    const initial = devices().map((device, index) => {
      const base = index === 0 ? { ...device, capabilitiesObj: {
        ...device.capabilitiesObj, charging_state: cap('Stopped'), charging_on: cap(false),
      } } : device;
      if (index !== patch.device) return base;
      return { ...base, ...(patch.available === false ? { available: false } : {}),
        capabilitiesObj: { ...base.capabilitiesObj, ...patch.capabilitiesObj } };
    });
    const owner = session(); owner.observeDevices(initial);
    return owner.project(snapshot(), () => vehicle).controlAdapter?.unavailableStatus;
  };

  it('says an offline car is offline', () => {
    expect(statusWith({ device: 2, capabilitiesObj: { car_state: cap('offline') } })).toEqual({
      kind: 'idle', factText: 'Paused', reasonText: 'The car is offline',
    });
  });

  // Field report (3.54.x): a smart task held the start, the paused car fell
  // asleep, and PELS never started it. An asleep car is still parked and
  // plugged in, and the Tesla app wakes it to send a command.
  it('keeps an asleep, paused car under control', () => {
    expect(statusWith({ device: 2, capabilitiesObj: { car_state: cap('asleep') } })).toBeUndefined();
  });

  it.each(['offline', 'ratelimit'])('refuses a car that reports %s', (state) => {
    const initial = devices();
    initial[0]!.capabilitiesObj!.charging_state = cap('Stopped');
    initial[2]!.capabilitiesObj!.car_state = cap(state);
    const owner = session(); owner.observeDevices(initial);
    expect(owner.isAllowed('battery')).toBe(false);
  });

  it('never reads Idle while the car still reports charging', () => {
    // Review 2026-11-14: a stale Car device with the battery still Charging
    // read "Idle · Charging".
    const initial = devices();
    initial[2]!.capabilitiesObj!.car_state = cap('offline');
    const owner = session(); owner.observeDevices(initial);
    expect(owner.project(snapshot(), () => vehicle).controlAdapter?.unavailableStatus).toEqual({
      kind: 'manual', factText: 'Charging', reasonText: 'The car is offline',
    });
  });

  // Field report (3.53.11): the car slept through a pause and then started
  // charging again. The battery reported Charging at once, but the Car device
  // kept its asleep state until the app's next poll, and the card read
  // "Charging" beside "The car is asleep or offline".
  it('admits a car whose Charging report is newer than its offline state', () => {
    const initial = devices();
    initial[2]!.capabilitiesObj!.car_state = cap('offline', now - 20 * 60_000);
    initial[0]!.capabilitiesObj!.charging_state = cap('Charging', now);
    const owner = session(); owner.observeDevices(initial);
    expect(owner.isAllowed('battery')).toBe(true);
    expect(owner.project(snapshot(), () => vehicle).controlAdapter?.unavailableStatus).toBeUndefined();
  });

  it('admits the car once a live Charging report follows its offline state', () => {
    const initial = devices();
    initial[2]!.capabilitiesObj!.car_state = cap('offline', now);
    initial[0]!.capabilitiesObj!.charging_state = cap('Stopped', now);
    const owner = session(); owner.observeDevices(initial);
    expect(owner.isAllowed('battery')).toBe(false);
    vi.advanceTimersByTime(60_000);
    owner.observeCapability('battery', 'charging_state', 'Charging');
    expect(owner.isAllowed('battery')).toBe(true);
  });

  it('keeps a car not online whose offline state is newer than its Charging report', () => {
    const initial = devices();
    initial[0]!.capabilitiesObj!.charging_state = cap('Charging', now - 20 * 60_000);
    initial[2]!.capabilitiesObj!.car_state = cap('offline', now);
    const owner = session(); owner.observeDevices(initial);
    expect(owner.isAllowed('battery')).toBe(false);
  });

  it('says a car away from home is not at home', () => {
    expect(statusWith({ device: 1, capabilitiesObj: { measure_location_latitude: cap(61) } })).toEqual({
      kind: 'manual', factText: 'Paused', reasonText: 'The car is not at home',
    });
  });

  it('says a moving car is driving', () => {
    expect(statusWith({ device: 2, capabilitiesObj: { measure_car_drive_speed: cap(30) } })).toEqual({
      kind: 'idle', factText: 'Paused', reasonText: 'The car is driving',
    });
  });

  it('names a missing home location', () => {
    const owner = new TeslaChargingSession({ coordinates: () => undefined });
    const initial = devices();
    initial[0]!.capabilitiesObj.charging_state = cap('Stopped');
    owner.observeDevices(initial);
    expect(owner.project(snapshot(), () => vehicle).controlAdapter?.unavailableStatus).toEqual({
      kind: 'manual', factText: 'Paused',
      reasonText: 'Set your Homey’s location so PELS can tell when the car is home',
    });
  });

  it('reads Idle with its plug state when it is not on an AC cable', () => {
    expect(statusWith({ device: 0, capabilitiesObj: { charging_port_cable: cap('<invalid>') } })).toEqual({
      kind: 'idle', factText: 'Paused', reasonText: 'No AC charging cable is connected',
    });
  });

  it('still reads Unavailable when Homey reports the battery unavailable', () => {
    expect(statusWith({ device: 0, available: false })).toEqual({
      kind: 'unavailable', factText: null, reasonText: 'Homey reports this device unavailable',
    });
  });
});

test('places the car by its Location device: home within 100 m of the hub, away beyond, unknown without one', () => {
  const owner = session(); const initial = devices(); owner.observeDevices(initial);
  expect(owner.carPresence('car')).toBe('home');
  expect(owner.carPresence('battery')).toBe('home');
  owner.observeCapability('location', 'measure_location_latitude', 60.01);
  expect(owner.carPresence('car')).toBe('away');
  owner.observeCapability('location', 'measure_location_latitude', 60.0005);
  expect(owner.carPresence('car')).toBe('home');
  owner.retainDevices([initial[0]!, initial[2]!], 'complete');
  expect(owner.carPresence('car')).toBeUndefined();
  expect(owner.carPresence('unknown-car')).toBeUndefined();
});

test('cannot place the car without the hub location or while its Location device is unavailable', () => {
  const withoutHome = new TeslaChargingSession({ coordinates: () => undefined });
  withoutHome.observeDevices(devices());
  expect(withoutHome.carPresence('car')).toBeUndefined();
  const owner = session(); const initial = devices();
  owner.observeDevices([initial[0]!, { ...initial[1]!, available: false }, initial[2]!]);
  expect(owner.carPresence('car')).toBeUndefined();
});
