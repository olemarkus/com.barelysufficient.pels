import { CONTROL_COMMAND_CONFIRMATION_MS } from '../../lib/ports/controlCommandConfirmation';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import type { HubHomeLocation } from '../../lib/device/hubHomeLocation';
import { DeviceAdapterSessions, getCapabilityAdapter, getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import { hasSharedChargingInstallation, resolveChargingCurrentAction } from '../../lib/device/chargingCurrentAdapter';
import { partialDouble } from '../helpers/partialDouble';
import { FuturehomeChargerSession } from '../../lib/device/futurehome/session';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { standardDeviceAdapter } from '../../lib/device/standardDeviceAdapter';
import { currentSettingCapabilities } from '../../lib/device/chargingCurrentFlowRoutes';

const cap = <T>(value: T) => ({ value, lastUpdated: new Date().toISOString() });
const setup = { method: 'flow', confirmation: 'vehicle' } as const;

function vehicle(id: string): HomeyDeviceLike[] {
  const data = { id };
  return [
    { ...HOMEY_DEVICE_FIELDS, id, name: id, class: 'sensor', data, driverId: 'homey:app:com.tesla.car:battery',
      capabilities: ['charging_on', 'charging_state', 'measure_charge_power', 'measure_soc_level'],
      capabilitiesObj: { charging_on: cap(true), charging_state: cap('Charging'), measure_charge_power: cap(4),
        measure_soc_level: cap(55), charging_port_cable: cap('IEC') } },
    { ...HOMEY_DEVICE_FIELDS, id: `${id}-car`, name: id, class: 'car', data, driverId: 'homey:app:com.tesla.car:car',
      capabilitiesObj: { car_state: cap('online'), car_shift_state: cap('P'), measure_car_drive_speed: cap(0) } },
    { ...HOMEY_DEVICE_FIELDS, id: `${id}-location`, name: id, class: 'sensor', data, driverId: 'homey:app:com.tesla.car:location',
      capabilitiesObj: { measure_location_latitude: cap(60), measure_location_longitude: cap(10) } },
  ];
}

function snapshot(device: HomeyDeviceLike): TransportDeviceSnapshot {
  return partialDouble<TransportDeviceSnapshot>({ id: device.id, capabilities: device.capabilities,
    available: true, measuredPowerKw: 4 });
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-15T10:00:00Z')); });
afterEach(() => { vi.useRealTimers(); });

test('the generic registry isolates two vehicle sessions and trust recovery', () => {
  const home = partialDouble<HubHomeLocation>({ coordinates: () => ({ latitude: 60, longitude: 10 }) });
  const sessions = new DeviceAdapterSessions(home);
  sessions.setTrustEpoch('connected:1');
  const first = vehicle('first');
  const second = vehicle('second');
  sessions.observeDevices([...first, ...second], Date.now());
  const firstSnapshot = snapshot(first[0]!);
  const secondSnapshot = snapshot(second[0]!);
  expect(sessions.project(firstSnapshot, () => setup).available).toBe(true);
  expect(sessions.project(secondSnapshot, () => setup).available).toBe(true);
  sessions.observeCapability('first-location', 'measure_location_latitude', 61);
  expect(sessions.project(firstSnapshot, () => setup)).toMatchObject({ available: false, measuredPowerKw: 0 });
  expect(sessions.project(secondSnapshot, () => setup).available).toBe(true);
  sessions.setTrustEpoch('disconnected:2');
  expect(sessions.project(secondSnapshot, () => setup)).toMatchObject({ available: false, measuredPowerKw: 0 });
  expect(sessions.controlEvents(secondSnapshot, 'measure_charge_power', 4)).toEqual([
    { capabilityId: 'measure_charge_power', value: 0 },
  ]);
});

test('supported current actions and installation membership are resolved by the binding owner', () => {
  const car = vehicle('car')[0]!;
  const charger: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS, id: 'charger', name: 'Charger', driverId: 'homey:app:com.zaptec:go',
    data: { installationId: 'site' }, capabilities: ['available_installation_current'] };
  const carBinding = getDeviceAdapter(car).currentBindings(car)[0]!;
  const chargerBinding = getDeviceAdapter(charger).currentBindings(charger)[0]!;
  expect(resolveChargingCurrentAction(carBinding, new Set(['homey:device:car:charge_current']), 10)?.args)
    .toEqual({ current: 10 });
  expect(carBinding.supportsAppAction).toBe(true);
  expect(chargerBinding.supportsAppAction).toBe(false);
  expect(() => resolveChargingCurrentAction(chargerBinding, new Set(['homey:device:charger:installation_current_control']), 10))
    .toThrow('does not support built-in current actions');
  // Even a sibling without a supported current-control driver belongs to the installation.
  expect(hasSharedChargingInstallation(chargerBinding, [charger, { ...HOMEY_DEVICE_FIELDS,
    id: 'other', name: 'Other charger', class: 'evcharger', driverId: 'homey:app:com.zaptec:other',
    data: { installationId: 'site' },
  }])).toBe(true);
});

test('an unrelated device retains standard behavior and exposes no integration control bindings', () => {
  const device: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS, id: 'heater', name: 'Heater', class: 'heater', capabilities: ['onoff'] };
  const adapter = getDeviceAdapter(device);
  expect(adapter.identity(device)).toBe(device);
  expect(adapter.currentBindings(device)).toEqual([]);
  expect(adapter.nativeCurrentControls).toEqual([]);
});

test('a Futurehome charger reports its sent current limit and only a one-phase installation', () => {
  const charger = (settings: Record<string, unknown>): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS, id: 'futurehome', name: 'Futurehome',
    class: 'evcharger', driverId: 'homey:app:no.futurehome:ev_charger', settings,
    capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'] });
  const read = (device: HomeyDeviceLike) => getDeviceAdapter(device)
    .overlay(device, device.capabilities ?? [], {}).capabilityObj.available_installation_current;
  expect(read(charger({ currentLimit: 16 }))).toEqual({ value: 16, setable: false });
  for (const currentLimit of [5, 33, 10.5, '16', null]) expect(read(charger({ currentLimit }))).toBeUndefined();
  expect(getDeviceAdapter(charger({ phases: 'one' })).phaseReport(charger({ phases: 'one' })))
    .toEqual({ kind: 'reported', preset: 'ev_charger_1_phase' });
  // Three phases may be an IT grid, which the three-phase preset does not model.
  expect(getDeviceAdapter(charger({ phases: 'three' })).phaseReport(charger({ phases: 'three' })))
    .toEqual({ kind: 'not_reported' });
});

test('an amina S reads its switch from onoff, its plug state from the EV status and its sent limit', () => {
  type Status = { onoff: boolean; ev_connected: boolean; power_delivered: boolean; charging_paused: boolean };
  const charger = (status: Partial<Status>, settings: Record<string, unknown> = {}): HomeyDeviceLike => ({
    ...HOMEY_DEVICE_FIELDS, id: 'amina', name: 'amina S', class: 'evcharger',
    driverId: 'homey:app:com.aminacharging:amina-s', settings,
    capabilities: ['onoff', 'ev_connected', 'power_delivered', 'charging_paused', 'measure_power'],
    capabilitiesObj: Object.fromEntries(Object.entries(status).map(([id, value]) => [id, { ...cap(value), setable: id === 'onoff' }])),
  });
  const overlay = (device: HomeyDeviceLike) => getDeviceAdapter(device)
    .overlay(device, device.capabilities ?? [], standardDeviceAdapter.observation(device));
  const plugState = (status: Partial<Status>) => overlay(charger(status)).capabilityObj.evcharger_charging_state?.value;
  const connected = { onoff: true, ev_connected: true, power_delivered: false, charging_paused: false };

  expect(plugState({ ...connected, ev_connected: false })).toBe('plugged_out');
  expect(plugState({ ev_connected: false })).toBe('plugged_out');
  expect(plugState({ ...connected, power_delivered: true })).toBe('plugged_in_charging');
  expect(plugState({ ...connected, onoff: false })).toBe('plugged_in_paused');
  expect(plugState({ ...connected, charging_paused: true })).toBe('plugged_in_paused');
  // Connected and enabled, but the car takes nothing.
  expect(plugState(connected)).toBe('plugged_in');
  // A missing status reading leaves the state unread.
  expect(plugState({ onoff: true, ev_connected: true, power_delivered: false })).toBeUndefined();

  const adapted = overlay(charger(connected, { maxCurrent: 16 }));
  expect(adapted).toMatchObject({ kind: 'adapted', binaryTarget: { kind: 'capability', writeCapabilityId: 'onoff',
    observationCapabilityId: 'evcharger_charging' } });
  expect(adapted.capabilities).toEqual(expect.arrayContaining(['evcharger_charging', 'evcharger_charging_state']));
  expect(adapted.capabilityObj.evcharger_charging?.value).toBe(true);
  expect(adapted.capabilityObj.available_installation_current).toEqual({ value: 16, setable: false });
  for (const maxCurrent of [5, 33, 10.5, '16', null]) {
    expect(overlay(charger(connected, { maxCurrent })).capabilityObj.available_installation_current).toBeUndefined();
  }

  // A live report carries the switch and the plug state derived from the device as it now reads.
  expect(getDeviceAdapter(charger(connected)).normalize(
    partialDouble({ controlAdapter: adapted.kind === 'adapted' ? adapted.controlAdapter : undefined, capabilities: [] }),
    'onoff', false, charger({ ...connected, onoff: false }),
  )).toEqual([
    { capabilityId: 'onoff', value: false },
    { capabilityId: 'evcharger_charging', value: false },
    { capabilityId: 'evcharger_charging_state', value: 'plugged_in_paused' },
  ]);

  const binding = getDeviceAdapter(charger(connected)).currentBindings(charger(connected))[0]!;
  expect(resolveChargingCurrentAction(binding, new Set(['homey:app:com.aminacharging:set_charging_current']), 10)?.args)
    .toEqual({ device: { id: 'amina' }, max: 10 });
  expect(getDeviceAdapter(charger(connected)).phaseReport(charger(connected, { singlePhase: true })))
    .toEqual({ kind: 'reported', preset: 'ev_charger_1_phase' });
  // Three phases may be an IT grid, which the three-phase preset does not model.
  expect(getDeviceAdapter(charger(connected)).phaseReport(charger(connected, { singlePhase: false })))
    .toEqual({ kind: 'not_reported' });
});

test('a go-e reads its switch from is_allowed, its plug state from the status and its current from current_limit', () => {
  type Status = { is_allowed: boolean; status: string; current_limit: number; num_phases: string };
  const charger = (status: Partial<Status>): HomeyDeviceLike => ({
    ...HOMEY_DEVICE_FIELDS, id: 'goe', name: 'go-e', class: 'evcharger',
    driverId: 'homey:app:com.go-e.charger:go-eCharger_V3',
    capabilities: ['is_allowed', 'is_charging', 'is_connected', 'status', 'current_limit', 'num_phases', 'measure_power'],
    capabilitiesObj: Object.fromEntries(Object.entries(status)
      .map(([id, value]) => [id, { ...cap(value), setable: id === 'is_allowed' || id === 'num_phases' }])),
  });
  const overlay = (device: HomeyDeviceLike) => getDeviceAdapter(device)
    .overlay(device, device.capabilities ?? [], standardDeviceAdapter.observation(device));
  const plugState = (status: Partial<Status>) => overlay(charger(status)).capabilityObj.evcharger_charging_state?.value;
  const waiting = { is_allowed: true, status: 'station_waiting' };

  expect(plugState({ ...waiting, status: 'station_idle' })).toBe('plugged_out');
  expect(plugState({ ...waiting, status: 'car_charging' })).toBe('plugged_in_charging');
  expect(plugState({ ...waiting, is_allowed: false })).toBe('plugged_in_paused');
  expect(plugState({ ...waiting, status: 'car_finished', is_allowed: false })).toBe('plugged_in_paused');
  // Connected and allowed, but the car takes nothing.
  expect(plugState(waiting)).toBe('plugged_in');
  expect(plugState({ ...waiting, status: 'car_finished' })).toBe('plugged_in_finished');
  // An error or an unknown status leaves the state unread.
  expect(plugState({ ...waiting, status: 'station_error' })).toBeUndefined();
  expect(plugState({ status: 'station_waiting' })).toBeUndefined();

  const adapted = overlay(charger({ ...waiting, current_limit: 16 }));
  expect(adapted).toMatchObject({ kind: 'adapted', binaryTarget: { kind: 'capability', writeCapabilityId: 'is_allowed',
    observationCapabilityId: 'evcharger_charging' }, controlAdapter: { activationOrder: 'current_before_start' } });
  expect(adapted.capabilities).toEqual(expect.arrayContaining(['evcharger_charging', 'evcharger_charging_state']));
  expect(adapted.capabilityObj.evcharger_charging?.value).toBe(true);
  expect(adapted.capabilityObj.available_installation_current).toMatchObject({ value: 16, setable: false });
  for (const currentLimit of [5, 33, 10.5]) {
    expect(overlay(charger({ ...waiting, current_limit: currentLimit })).capabilityObj.available_installation_current)
      .toBeUndefined();
  }

  const adapter = getDeviceAdapter(charger(waiting));
  const control = adapted.kind === 'adapted' ? adapted.controlAdapter : undefined;
  expect(adapter.normalize(partialDouble({ controlAdapter: control, capabilities: [] }), 'is_allowed', false,
    charger({ ...waiting, is_allowed: false }))).toEqual([
    { capabilityId: 'is_allowed', value: false },
    { capabilityId: 'evcharger_charging', value: false },
    { capabilityId: 'evcharger_charging_state', value: 'plugged_in_paused' },
  ]);
  expect(adapter.normalize(partialDouble({ controlAdapter: control, capabilities: [] }), 'current_limit', 10, charger(waiting))).toEqual([
    { capabilityId: 'current_limit', value: 10 },
    { capabilityId: 'available_installation_current', value: 10 },
  ]);

  const binding = adapter.currentBindings(charger(waiting))[0]!;
  expect(binding).toMatchObject({ current: { kind: 'action_only' }, scope: { kind: 'charger' } });
  expect(resolveChargingCurrentAction(binding, new Set(['homey:app:com.go-e.charger:change_current']), 10)?.args)
    .toEqual({ device: { id: 'goe' }, action_amps: 10 });
  expect(adapter.phaseReport(charger({ ...waiting, num_phases: '1' })))
    .toEqual({ kind: 'reported', preset: 'ev_charger_1_phase' });
  // Three is the app's default, not a reading, and may be an IT grid.
  expect(adapter.phaseReport(charger({ ...waiting, num_phases: '3' }))).toEqual({ kind: 'not_reported' });
});

test('a KEBA P30 reads its switch from onoff, its plug state from the status booleans and its current from charge_power', () => {
  type Status = { onoff: boolean; plug_status: boolean; charge_status: boolean; charge_power: number };
  const charger = (status: Partial<Status>, driver = 'keba-p30'): HomeyDeviceLike => ({
    ...HOMEY_DEVICE_FIELDS, id: 'keba', name: 'KEBA', class: 'evcharger',
    driverId: `homey:app:se.cohen.keba:${driver}`,
    capabilities: ['onoff', 'charge_power', 'plug_status', 'charge_status', 'charge_power_selector', 'measure_power'],
    capabilitiesObj: Object.fromEntries(Object.entries(status)
      .map(([id, value]) => [id, { ...cap(value), setable: id === 'onoff' }])),
  });
  const overlay = (device: HomeyDeviceLike) => getDeviceAdapter(device)
    .overlay(device, device.capabilities ?? [], standardDeviceAdapter.observation(device));
  const plugState = (status: Partial<Status>) => overlay(charger(status)).capabilityObj.evcharger_charging_state?.value;
  const waiting = { onoff: true, plug_status: true, charge_status: false };

  expect(plugState({ ...waiting, plug_status: false })).toBe('plugged_out');
  expect(plugState({ ...waiting, charge_status: true })).toBe('plugged_in_charging');
  expect(plugState({ ...waiting, onoff: false })).toBe('plugged_in_paused');
  // Connected and enabled, but the car takes nothing.
  expect(plugState(waiting)).toBe('plugged_in');
  // A missing reading leaves the state unread.
  expect(plugState({ onoff: true, plug_status: true })).toBeUndefined();
  expect(plugState({ onoff: true, charge_status: false })).toBeUndefined();

  const adapted = overlay(charger({ ...waiting, charge_power: 16 }));
  expect(adapted).toMatchObject({ kind: 'adapted', binaryTarget: { kind: 'capability', writeCapabilityId: 'onoff',
    observationCapabilityId: 'evcharger_charging' }, controlAdapter: { activationOrder: 'current_before_start' } });
  expect(adapted.capabilities).toEqual(expect.arrayContaining(['evcharger_charging', 'evcharger_charging_state']));
  expect(adapted.capabilityObj.evcharger_charging?.value).toBe(true);
  expect(adapted.capabilityObj.available_installation_current).toMatchObject({ value: 16, setable: false });
  for (const current of [5, 33, 10.5]) {
    expect(overlay(charger({ ...waiting, charge_power: current })).capabilityObj.available_installation_current)
      .toBeUndefined();
  }

  const adapter = getDeviceAdapter(charger(waiting));
  const control = adapted.kind === 'adapted' ? adapted.controlAdapter : undefined;
  expect(adapter.normalize(partialDouble({ controlAdapter: control, capabilities: [] }), 'onoff', false,
    charger({ ...waiting, onoff: false }))).toEqual([
    { capabilityId: 'onoff', value: false },
    { capabilityId: 'evcharger_charging', value: false },
    { capabilityId: 'evcharger_charging_state', value: 'plugged_in_paused' },
  ]);
  expect(adapter.normalize(partialDouble({ controlAdapter: control, capabilities: [] }), 'charge_power', 10, charger(waiting))).toEqual([
    { capabilityId: 'charge_power', value: 10 },
    { capabilityId: 'available_installation_current', value: 10 },
  ]);

  const binding = adapter.currentBindings(charger(waiting))[0]!;
  expect(binding).toMatchObject({ current: { kind: 'action_only' }, scope: { kind: 'charger' } });
  expect(resolveChargingCurrentAction(binding, new Set(['homey:app:se.cohen.keba:set_charge_power']), 10)?.args)
    .toEqual({ device: { id: 'keba' }, charge_power: 10 });

  // The P40 driver has no switch: it stays a plain device with no derived charging capability.
  const p40 = charger({ plug_status: true, charge_status: false }, 'keba-p40');
  expect(overlay(p40)).toMatchObject({ kind: 'standard' });
  expect(getDeviceAdapter(p40).currentBindings(p40)).toEqual([]);
});

test.each([
  'com.andresensoft.warp', 'com.glumpf.warp',
])('a WARP charger (%s) reads its switch from the charging state and its current from the shown limit', (appId) => {
  type Status = {
    evcharger_charging: boolean; evcharger_charging_state: string; warp_current_limit: number;
    warp_current_limit_pick: string; alarm_generic: boolean;
  };
  const charger = (status: Partial<Status>): HomeyDeviceLike => ({
    ...HOMEY_DEVICE_FIELDS, id: 'warp', name: 'WARP', class: 'evcharger',
    driverId: `homey:app:${appId}:wallbox`,
    capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power', 'warp_status',
      ...Object.keys(status).filter((id) => id.startsWith('warp_') || id === 'alarm_generic')],
    capabilitiesObj: Object.fromEntries(Object.entries(status)
      .map(([id, value]) => [id, { ...cap(value), setable: true }])),
  });
  const overlay = (device: HomeyDeviceLike) => getDeviceAdapter(device)
    .overlay(device, device.capabilities ?? [], standardDeviceAdapter.observation(device));
  const switchOf = (state: string) => overlay(charger({ evcharger_charging: false, evcharger_charging_state: state }))
    .capabilityObj.evcharger_charging?.value;

  // Released and waiting for the car: the app's switch reads off, the session runs.
  expect(switchOf('plugged_in')).toBe(true);
  expect(switchOf('plugged_in_charging')).toBe(true);
  expect(switchOf('plugged_in_paused')).toBe(false);
  expect(switchOf('plugged_out')).toBe(false);

  const waiting = { evcharger_charging: false, evcharger_charging_state: 'plugged_in' };
  // In error with a car connected, the app publishes `plugged_in` too, with its alarm on: not running.
  const errored = { ...waiting, alarm_generic: true };
  const switchWith = (status: Partial<Status>) => overlay(charger(status)).capabilityObj.evcharger_charging?.value;
  expect(switchWith(errored)).toBe(false);
  expect(switchWith({ ...waiting, alarm_generic: false })).toBe(true);
  expect(switchWith({ ...errored, evcharger_charging_state: 'plugged_in_charging' })).toBe(true);
  // An alarm newer than an unchanged state dates the switch, so it is not read as older than it is.
  const recovered = charger({ ...waiting, alarm_generic: false });
  const stateAt = '2026-01-10T10:00:00.000Z';
  const alarmAt = '2026-01-10T10:05:00.000Z';
  recovered.capabilitiesObj!.evcharger_charging_state = { value: 'plugged_in', lastUpdated: stateAt };
  recovered.capabilitiesObj!.alarm_generic = { value: false, lastUpdated: alarmAt };
  expect(overlay(recovered).capabilityObj.evcharger_charging).toMatchObject({ value: true, lastUpdated: alarmAt });
  recovered.capabilitiesObj!.alarm_generic = { value: false, lastUpdated: '2026-01-10T09:00:00.000Z' };
  expect(overlay(recovered).capabilityObj.evcharger_charging).toMatchObject({ value: true, lastUpdated: stateAt });
  const adapted = overlay(charger({ ...waiting, warp_current_limit: 16 }));
  expect(adapted).toMatchObject({ kind: 'adapted', binaryTarget: { kind: 'canonical' },
    controlAdapter: { activationOrder: 'current_before_start' } });
  expect(adapted.capabilityObj.available_installation_current).toMatchObject({ value: 16, setable: false });
  expect(overlay(charger({ ...waiting, warp_current_limit_pick: '10' })).capabilityObj.available_installation_current)
    .toMatchObject({ value: 10, setable: false });
  for (const limit of [5, 33, 10.5]) {
    expect(overlay(charger({ ...waiting, warp_current_limit: limit })).capabilityObj.available_installation_current)
      .toBeUndefined();
  }

  const adapter = getDeviceAdapter(charger(waiting));
  const control = adapted.kind === 'adapted' ? adapted.controlAdapter : undefined;
  const live = partialDouble<TransportDeviceSnapshot>({ controlAdapter: control });
  // The app's switch says "current flows now": its events are dropped.
  expect(adapter.normalize(live, 'evcharger_charging', false, charger(waiting))).toEqual([]);
  expect(adapter.normalize(live, 'evcharger_charging_state', 'plugged_in_paused', charger(waiting))).toEqual([
    { capabilityId: 'evcharger_charging_state', value: 'plugged_in_paused' },
    { capabilityId: 'evcharger_charging', value: false },
  ]);
  expect(adapter.normalize(live, 'evcharger_charging_state', 'plugged_in', charger(errored))).toEqual([
    { capabilityId: 'evcharger_charging_state', value: 'plugged_in' },
    { capabilityId: 'evcharger_charging', value: false },
  ]);
  // The alarm coming or going changes what an unchanged `plugged_in` means.
  expect(adapter.normalize(live, 'alarm_generic', true, charger(errored))).toEqual([
    { capabilityId: 'alarm_generic', value: true },
    { capabilityId: 'evcharger_charging', value: false },
  ]);
  expect(adapter.normalize(live, 'alarm_generic', false, charger({ ...waiting, alarm_generic: false }))).toEqual([
    { capabilityId: 'alarm_generic', value: false },
    { capabilityId: 'evcharger_charging', value: true },
  ]);
  expect(adapter.readRules(charger(waiting))).toEqual({ alarm_generic: 'boolean' });
  expect(adapter.normalize(live, 'warp_current_limit_pick', '12', charger(waiting))).toEqual([
    { capabilityId: 'warp_current_limit_pick', value: '12' },
    { capabilityId: 'available_installation_current', value: 12 },
  ]);

  const shown = charger({ ...waiting, warp_current_limit: 16 });
  const binding = adapter.currentBindings(shown)[0]!;
  expect(binding).toMatchObject({ current: { kind: 'action_only' }, scope: { kind: 'charger' } });
  expect(resolveChargingCurrentAction(binding, new Set([`homey:app:${appId}:wb_set_current`]), 10)?.args)
    .toEqual({ device: { id: 'warp' }, current: 10 });
  // A charger that shows no limit has no current reading, so no built-in current control.
  expect(adapter.currentBindings(charger(waiting))).toEqual([]);
});

test('an OCPP Bridge charger reads its switch from the charging state and limit, and its current from the limit', () => {
  const capabilities = [
    'onoff', 'measure_power', 'meter_power', 'measure_current', 'measure_voltage', 'charging_status', 'alarm_generic',
    'evcharger_charging', 'evcharger_charging_state', 'measure_current.phase1', 'measure_current.phase2',
    'measure_current.phase3', 'measure_current.offered', 'charging_limit', 'charging_activity',
  ];
  type Status = { evcharger_charging: boolean; evcharger_charging_state: string; charging_limit: number };
  const charger = (status: Partial<Status>, settings: Record<string, unknown> = {}): HomeyDeviceLike => ({
    ...HOMEY_DEVICE_FIELDS, id: 'bridge', name: 'Bridge', class: 'evcharger',
    driverId: 'homey:app:com.wisse.ocppbridge:charger', capabilities, settings,
    capabilitiesObj: Object.fromEntries(Object.entries(status)
      .map(([id, value]) => [id, { ...cap(value), setable: id === 'evcharger_charging' }])),
  });
  expect(getCapabilityAdapter(capabilities)).toBe(getDeviceAdapter(charger({})));
  const overlay = (device: HomeyDeviceLike) => getDeviceAdapter(device)
    .overlay(device, device.capabilities ?? [], standardDeviceAdapter.observation(device));
  const switchOf = (state: string, limit?: number) => overlay(charger({
    evcharger_charging: false, evcharger_charging_state: state,
    ...(limit === undefined ? {} : { charging_limit: limit }),
  })).capabilityObj.evcharger_charging?.value;

  // The app's switch reads true only while drawing: a session the car holds open runs.
  expect(switchOf('plugged_in_charging', 16)).toBe(true);
  expect(switchOf('plugged_in_paused', 16)).toBe(true);
  expect(switchOf('plugged_in_paused')).toBe(true);
  // A pause at a 0 A limit is held by the charger, so PELS's start resumes it.
  expect(switchOf('plugged_in_paused', 0)).toBe(false);
  expect(switchOf('plugged_in', 16)).toBe(false);
  expect(switchOf('plugged_out', 16)).toBe(false);

  // A limit newer than an unchanged paused state dates the switch.
  const paused = charger({ evcharger_charging: false, evcharger_charging_state: 'plugged_in_paused' });
  const stateAt = '2026-01-10T10:00:00.000Z';
  const limitAt = '2026-01-10T10:05:00.000Z';
  paused.capabilitiesObj!.evcharger_charging_state = { value: 'plugged_in_paused', lastUpdated: stateAt };
  paused.capabilitiesObj!.charging_limit = { value: 0, lastUpdated: limitAt };
  expect(overlay(paused).capabilityObj.evcharger_charging).toMatchObject({ value: false, lastUpdated: limitAt });

  const waiting = { evcharger_charging: false, evcharger_charging_state: 'plugged_in' };
  const adapted = overlay(charger({ ...waiting, charging_limit: 16 }));
  expect(adapted).toMatchObject({ kind: 'adapted', binaryTarget: { kind: 'canonical' },
    controlAdapter: { activationOrder: 'current_before_start' } });
  expect(adapted.capabilityObj.available_installation_current).toMatchObject({ value: 16, setable: false });
  for (const limit of [0, 5, 33, 10.5]) {
    expect(overlay(charger({ ...waiting, charging_limit: limit })).capabilityObj.available_installation_current)
      .toBeUndefined();
  }

  const adapter = getDeviceAdapter(charger(waiting));
  const control = adapted.kind === 'adapted' ? adapted.controlAdapter : undefined;
  const live = partialDouble<TransportDeviceSnapshot>({ controlAdapter: control });
  expect(adapter.normalize(live, 'evcharger_charging', true, charger(waiting))).toEqual([]);
  expect(adapter.normalize(live, 'evcharger_charging_state', 'plugged_in_paused',
    charger({ ...waiting, charging_limit: 0 }))).toEqual([
    { capabilityId: 'evcharger_charging_state', value: 'plugged_in_paused' },
    { capabilityId: 'evcharger_charging', value: false },
  ]);
  const pausedState = { ...waiting, evcharger_charging_state: 'plugged_in_paused' };
  expect(adapter.normalize(live, 'charging_limit', 10, charger(pausedState))).toEqual([
    { capabilityId: 'charging_limit', value: 10 },
    { capabilityId: 'available_installation_current', value: 10 },
    { capabilityId: 'evcharger_charging', value: true },
  ]);
  // Outside a paused session the limit says nothing about the switch.
  expect(adapter.normalize(live, 'charging_limit', 10, charger(waiting))).toEqual([
    { capabilityId: 'charging_limit', value: 10 },
    { capabilityId: 'available_installation_current', value: 10 },
  ]);
  expect(adapter.readRules(charger(waiting))).toEqual({ charging_limit: 'number' });

  const binding = adapter.currentBindings(charger(waiting))[0]!;
  expect(binding).toMatchObject({ current: { kind: 'action_only' }, scope: { kind: 'charger' } });
  expect(resolveChargingCurrentAction(binding,
    new Set(['homey:app:com.wisse.ocppbridge:set_charging_current_limit']), 10)?.args)
    .toEqual({ device: { id: 'bridge' }, amps: 10 });
  // The app's other limit cards are Flows that set the same current; its start and stop cards are not.
  expect(currentSettingCapabilities(binding)).toEqual(expect.arrayContaining([
    'set_charging_current_limit', 'pause_charging', 'resume_charging', 'protect_fuses', 'charge_from_solar',
  ]));
  expect(currentSettingCapabilities(binding)).not.toContain('stop_charging');
  // A freshly paired charger declares the limit with its empty read withheld.
  const fresh = { ...charger(waiting), capabilities: capabilities.filter((id) => id !== 'charging_limit'),
    withheldCapabilityIds: ['charging_limit'] };
  expect(adapter.currentBindings(fresh)).toHaveLength(1);
  // Its first live limit restores the entry, and the declaration only at the next whole-device read.
  const firstLimit = { ...fresh, withheldCapabilityIds: [], capabilitiesObj: {
    ...fresh.capabilitiesObj, charging_limit: cap(16) } };
  expect(adapter.currentBindings(firstLimit)).toHaveLength(1);
  const withoutLimit = { ...charger(waiting), capabilities: capabilities.filter((id) => id !== 'charging_limit') };
  expect(adapter.currentBindings(withoutLimit)).toEqual([]);

  expect(adapter.phaseReport(charger(waiting, { carPhases: '1' })))
    .toEqual({ kind: 'reported', preset: 'ev_charger_1_phase' });
  expect(adapter.phaseReport(charger(waiting, { carPhases: '3' }))).toEqual({ kind: 'not_reported' });
  // The app lowers a request above maxCurrent without an error: the preset stops there.
  const preset = { enabled: true, preset: 'ev_charger_3_phase' } as const;
  expect(adapter.configureTargetPower(charger(waiting, { maxCurrent: 16 }), preset)).toMatchObject({ max: 11_040 });
  expect(adapter.configureTargetPower(charger(waiting, { maxCurrent: 16 }), { ...preset, max: 6_900 }))
    .toMatchObject({ max: 6_900 });
  expect(adapter.configureTargetPower(charger(waiting, { maxCurrent: 4 }), preset)).toEqual(preset);
  expect(adapter.configureTargetPower(charger(waiting), preset)).toEqual(preset);
  expect(adapter.configureTargetPower(charger(waiting, { minCurrent: 9 }), preset))
    .toEqual({ ...preset, currentLimits: { minA: 9, maxA: 32 } });
  // A default minimum, and one above the maximum, set no floor.
  expect(adapter.configureTargetPower(charger(waiting, { minCurrent: 6 }), preset)).toEqual(preset);
  expect(adapter.configureTargetPower(charger(waiting, { minCurrent: 20, maxCurrent: 10 }), preset))
    .not.toHaveProperty('currentLimits');
});

test('a Smappee EV Wall reads its switch from the charging mode and writes it as normal or paused', () => {
  type Status = { charging_mode: string; cable_connected: boolean; charging: boolean };
  const charger = (status: Partial<Status>): HomeyDeviceLike => ({
    ...HOMEY_DEVICE_FIELDS, id: 'smappee', name: 'EV Wall', class: 'other',
    driverId: 'homey:app:com.smappee:ev-wall',
    capabilities: ['measure_power', 'measure_power.alwayson', 'cable_connected', 'charging', 'charging_mode'],
    capabilitiesObj: Object.fromEntries(Object.entries(status)
      .map(([id, value]) => [id, { ...cap(value), setable: id === 'charging_mode' }])),
  });
  const overlay = (device: HomeyDeviceLike) => getDeviceAdapter(device)
    .overlay(device, device.capabilities ?? [], standardDeviceAdapter.observation(device));
  const plugState = (status: Partial<Status>) => overlay(charger(status)).capabilityObj.evcharger_charging_state?.value;
  const connected = { charging_mode: 'normal', cable_connected: true, charging: false };

  expect(plugState({ ...connected, cable_connected: false })).toBe('plugged_out');
  expect(plugState({ cable_connected: false })).toBe('plugged_out');
  expect(plugState({ ...connected, charging: true })).toBe('plugged_in_charging');
  expect(plugState({ ...connected, charging_mode: 'paused' })).toBe('plugged_in_paused');
  expect(plugState(connected)).toBe('plugged_in');
  expect(plugState({ ...connected, charging_mode: 'smart' })).toBe('plugged_in');
  expect(plugState({ ...connected, charging_mode: 'eco' })).toBeUndefined();

  const adapted = overlay(charger(connected));
  expect(adapted).toMatchObject({ kind: 'adapted', binaryTarget: { kind: 'capability',
    writeCapabilityId: 'charging_mode', observationCapabilityId: 'evcharger_charging' } });
  expect(adapted.capabilityObj.evcharger_charging?.value).toBe(true);
  expect(overlay(charger({ ...connected, charging_mode: 'smart' })).capabilityObj.evcharger_charging?.value).toBe(true);
  expect(overlay(charger({ ...connected, charging_mode: 'paused' })).capabilityObj.evcharger_charging?.value)
    .toBe(false);

  const adapter = getDeviceAdapter(charger(connected));
  const switchSnapshot = partialDouble<TransportDeviceSnapshot>({
    id: 'smappee', binaryCapabilityId: 'evcharger_charging', binaryWriteCapabilityId: 'charging_mode',
  });
  expect(adapter.switchWrite(switchSnapshot, { capabilityId: 'evcharger_charging', value: false }))
    .toEqual({ kind: 'write', write: { capabilityId: 'charging_mode', value: 'paused' }, readBackAsWritten: false });
  expect(adapter.switchWrite(switchSnapshot, { capabilityId: 'evcharger_charging', value: true }))
    .toEqual({ kind: 'write', write: { capabilityId: 'charging_mode', value: 'normal' }, readBackAsWritten: false });
  const control = adapted.kind === 'adapted' ? adapted.controlAdapter : undefined;
  expect(adapter.normalize(partialDouble({ controlAdapter: control, capabilities: [] }), 'charging_mode', 'paused',
    charger({ ...connected, charging_mode: 'paused' }))).toEqual([
    { capabilityId: 'charging_mode', value: 'paused' },
    { capabilityId: 'evcharger_charging', value: false },
    { capabilityId: 'evcharger_charging_state', value: 'plugged_in_paused' },
  ]);
  expect(adapter.currentBindings(charger(connected))).toEqual([]);
});

test('a Futurehome limit is dated by the newest read only, and only on a step at that current', () => {
  const session = new FuturehomeChargerSession();
  const charger = (currentLimit: unknown): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS, id: 'futurehome', name: 'Futurehome',
    class: 'evcharger', driverId: 'homey:app:no.futurehome:ev_charger', settings: { currentLimit } });
  const steppedLoadProfile = { steps: [6, 10, 12, 16].map((amps) => (
    { id: `${amps}a`, planningPowerW: amps * 230, planningCurrentA: amps })) };
  const dateOf = (reportedStepId: string) => session.project(
    partialDouble<TransportDeviceSnapshot>({ id: 'futurehome', reportedStepId, steppedLoadProfile }),
  ).reportedStepObservedAtMs;
  const startMs = Date.now();
  session.observeDevice(charger(16), startMs);
  expect(dateOf('16a')).toBe(startMs);

  // A device update shows the new limit.
  vi.advanceTimersByTime(2000);
  session.observeDevice(charger(10), startMs + 2000);
  expect(dateOf('10a')).toBe(startMs + 2000);
  // A refresh fetched before that update still shows the old one: older
  // evidence, and its parsed 16 A step is not lent the 10 A date.
  vi.advanceTimersByTime(1000);
  session.observeDevice(charger(16), startMs + 1000);
  expect(dateOf('16a')).toBeUndefined();
  // A value the charger cannot hold is no reading.
  session.observeDevice(charger(40), startMs + 3000);
  session.observeDevice(charger(10), startMs + 3000);
  expect(dateOf('10a')).toBe(startMs + 2000);
  // A refresh the session never saw (the live feed was down) parsed 12 A: undated.
  expect(dateOf('12a')).toBeUndefined();
});

test('Victron retains newer mode evidence across a refresh and revokes authority across reconnect', () => {
  const home = partialDouble<HubHomeLocation>({});
  const sessions = new DeviceAdapterSessions(home);
  const mode = 'sensor_status.mode';
  const status = 'sensor_status';
  const runSetup = { method: 'built_in', confirmation: 'none' } as const;
  const charger: HomeyDeviceLike = {
    ...HOMEY_DEVICE_FIELDS, id: 'victron', name: 'Victron EV Charging Station', class: 'evcharger', available: true,
    driverId: 'homey:app:com.victronenergy:evcharger',
    capabilities: [mode, status],
    capabilitiesObj: { [mode]: cap('Manual'), [status]: cap('Waiting for start') },
  };
  const startedAt = Date.now();
  sessions.setTrustEpoch('connected:1');
  sessions.observeDevice(charger, startedAt);
  expect(() => sessions.assertAllowed(charger, () => runSetup, true)).not.toThrow();

  vi.advanceTimersByTime(1);
  sessions.observeCapability(charger.id, mode, 'Auto');
  sessions.observeDevice(charger, startedAt);
  expect(() => sessions.assertAllowed(charger, () => runSetup, true)).toThrow('requires Manual mode');

  vi.advanceTimersByTime(1);
  sessions.setTrustEpoch('disconnected:1');
  vi.advanceTimersByTime(1);
  sessions.setTrustEpoch('connected:2');
  sessions.observeCapability(charger.id, 'measure_power', 0);
  sessions.observeDevice(charger, startedAt);
  expect(() => sessions.assertAllowed(charger, () => runSetup, true)).toThrow('requires Manual mode');

  // An unchanged setting in a complete current read still authorizes control.
  sessions.observeDevice(charger, Date.now());
  expect(() => sessions.assertAllowed(charger, () => runSetup, true)).not.toThrow();
});

test('Victron uses current-first ordering only for the selected built-in route', () => {
  const home = partialDouble<HubHomeLocation>({});
  const sessions = new DeviceAdapterSessions(home);
  const charger: HomeyDeviceLike = {
    ...HOMEY_DEVICE_FIELDS, id: 'victron', name: 'Victron EV Charging Station', class: 'evcharger', available: true,
    driverId: 'homey:app:com.victronenergy:evcharger',
    capabilities: ['sensor_status.mode', 'sensor_status'],
    capabilitiesObj: { 'sensor_status.mode': cap('Manual'), sensor_status: cap('Waiting for start') },
  };
  const source = snapshot(charger);
  const controlAdapter = { activationEnabled: true } as const;
  sessions.setTrustEpoch('connected:1');
  sessions.observeDevice(charger, Date.now());
  const builtIn = sessions.project(
    { ...source, controlAdapter: { ...controlAdapter, currentControl: 'built_in' } },
    () => ({ method: 'built_in', confirmation: 'none' }),
  );
  expect(builtIn.controlAdapter?.activationOrder).toBe('current_before_start');
  expect(sessions.project({ ...source, controlAdapter }, () => setup).controlAdapter?.activationOrder).toBeUndefined();
});

test('Victron owns accepted current until a contrary reading or control session change', () => {
  const sessions = new DeviceAdapterSessions(partialDouble<HubHomeLocation>({}));
  const charger: HomeyDeviceLike = {
    ...HOMEY_DEVICE_FIELDS, id: 'victron', name: 'Victron EV Charging Station', class: 'evcharger', available: true,
    driverId: 'homey:app:com.victronenergy:evcharger',
    capabilities: ['sensor_status.mode', 'sensor_status'],
    capabilitiesObj: { 'sensor_status.mode': cap('Manual'), sensor_status: cap('Waiting for start') },
  };
  const project = () => sessions.project({
    ...snapshot(charger), controlAdapter: {
      activationEnabled: true, currentControl: 'built_in',
    },
  }, () => ({ method: 'built_in', confirmation: 'none' }));
  sessions.setTrustEpoch('connected:1');
  sessions.observeDevice(charger, Date.now());
  const epoch = project().controlAdapter?.currentActionEpoch;
  if (epoch === undefined) throw new Error('Expected current action authority');
  const receipt = { epoch, acknowledgedAtMs: Date.now(), planningPowerW: 1380 };
  const draw = (afterMs: number, measuredPowerKw: number) => ({
    measuredPowerKw, measuredPowerObservedAtMs: receipt.acknowledgedAtMs + afterMs,
  });
  expect(sessions.recordCurrentAction(charger.id, receipt)).toBe(true);
  expect(project().reportedStepId).toBeUndefined();
  expect(sessions.readCurrentAction(charger.id, { ...receipt }, draw(-1000, 7.2))).toBe(true);
  expect(sessions.readCurrentAction(charger.id, receipt, draw(CONTROL_COMMAND_CONFIRMATION_MS, 7.2))).toBe(true);
  expect(sessions.readCurrentAction(charger.id, receipt, draw(CONTROL_COMMAND_CONFIRMATION_MS + 1, 1.4))).toBe(true);
  expect(sessions.readCurrentAction(charger.id, receipt, draw(CONTROL_COMMAND_CONFIRMATION_MS + 1, 7.2))).toBe(false);
  expect(sessions.readCurrentAction(charger.id, receipt, undefined)).toBe(true);
  expect(sessions.reconcileCurrentAction(charger.id, { ...receipt }, draw(CONTROL_COMMAND_CONFIRMATION_MS + 1, 7.2)))
    .toBe(false);
  expect(sessions.readCurrentAction(charger.id, receipt, undefined)).toBe(false);

  const next = { ...receipt, acknowledgedAtMs: Date.now() + 1 };
  expect(sessions.recordCurrentAction(charger.id, next)).toBe(true);
  expect(sessions.reconcileCurrentAction(charger.id, receipt, draw(CONTROL_COMMAND_CONFIRMATION_MS + 1, 7.2)))
    .toBe(false);
  expect(sessions.readCurrentAction(charger.id, { ...next }, undefined)).toBe(true);
  sessions.observeCapability(charger.id, 'sensor_status', 'Charging');
  expect(sessions.readCurrentAction(charger.id, next, undefined)).toBe(true);
  sessions.observeCapability(charger.id, 'sensor_status', 'Disconnected');
  expect(sessions.readCurrentAction(charger.id, next, undefined)).toBe(false);
  expect(sessions.recordCurrentAction(charger.id, next)).toBe(false);

  sessions.observeCapability(charger.id, 'sensor_status', 'Waiting for start');
  const nextEpoch = project().controlAdapter?.currentActionEpoch;
  if (nextEpoch === undefined) throw new Error('Expected current action authority');
  const prepared = { ...receipt, epoch: nextEpoch };
  expect(sessions.recordCurrentAction(charger.id, prepared)).toBe(true);
  const { controlAdapter } = project();
  if (!controlAdapter) throw new Error('Expected adapter');
  sessions.project({ ...snapshot(charger), controlAdapter: { ...controlAdapter, currentControl: undefined } }, () => setup);
  expect(sessions.readCurrentAction(charger.id, prepared, undefined)).toBe(false);
  expect(sessions.recordCurrentAction(charger.id, prepared)).toBe(false);

  const reselectedEpoch = project().controlAdapter?.currentActionEpoch;
  if (reselectedEpoch === undefined) throw new Error('Expected current action authority');
  const reselected = { ...receipt, epoch: reselectedEpoch };
  expect(sessions.recordCurrentAction(charger.id, reselected)).toBe(true);
  sessions.setTrustEpoch('connected:2');
  expect(sessions.readCurrentAction(charger.id, reselected, undefined)).toBe(false);
  expect(sessions.recordCurrentAction(charger.id, reselected)).toBe(false);
});

test('Charge Amps bounds a saved 1-phase model to the accessible Aura outlets', () => {
  const aura: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS, id: 'aura', name: 'Aura', class: 'evcharger',
    driverId: 'homey:app:com.chargeamps.halo:aura', capabilities: ['target_power', 'evcharger_charging'],
    capabilitiesObj: { target_power: { ...cap(0), min: 0, max: 22_080, step: 230, excludeMax: 1_380, setable: true } } };
  const saved = { preset: 'ev_charger_1_phase', max: 11_040 } as const;
  const adapter = getDeviceAdapter(aura);
  expect(adapter.configureTargetPower(aura, saved)).toMatchObject({ max: 11_040, step: 230, excludeMax: 9_108 });
  expect(adapter.configureTargetPower({ ...aura, settings: { portAccess: 'port2' } }, saved))
    .toMatchObject({ max: 11_040, step: 230, excludeMax: 4_554 });
  expect(adapter.configureTargetPower({ ...aura, capabilitiesObj: {} }, saved)).toEqual({ enabled: false });
});

test('a late Garo mode write echo cannot take over a charger in scheduled mode', () => {
  const garo: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS, id: 'garo', name: 'Garo',
    driverId: 'homey:app:com.softblockrefinery.garo-charger-meter:glbdc',
    capabilities: ['mode', 'connector', 'current_limit'],
    capabilitiesObj: { mode: cap('ALWAYS_OFF'), connector: cap('CONNECTED'), current_limit: cap(6) } };
  const sessions = new DeviceAdapterSessions(partialDouble<HubHomeLocation>({}));
  sessions.setTrustEpoch('connected:1');
  sessions.observeDevice(garo, Date.now());
  const observed = { ...snapshot(garo), controlAdapter: { activationEnabled: true } };
  sessions.assertAllowed(garo, () => setup, true);
  sessions.observeCapability(garo.id, 'mode', 'SCHEMA');
  sessions.observeCapability(garo.id, 'mode', 'ALWAYS_ON', true);
  expect(sessions.project(observed, () => setup).controlAdapter?.unavailableStatus).toMatchObject({ kind: 'manual' });
  expect(() => sessions.assertAllowed(garo, () => setup, true)).toThrow('Garo charging control requires');
});

test('the Monta registry revokes start ownership on disconnect and cable release', () => {
  const monta: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS, id: 'monta', name: 'Monta', class: 'evcharger',
    driverId: 'homey:app:se.oxiecloud.monta:monta-ev-charger',
    capabilities: ['connected', 'charger_state', 'evcharger_charging', 'charging_state'],
    capabilitiesObj: { connected: cap(true), charger_state: cap('available'), evcharger_charging: cap(false) } };
  const sessions = new DeviceAdapterSessions(partialDouble<HubHomeLocation>({}));
  const observed = { ...snapshot(monta), controlAdapter: { activationEnabled: true } };
  sessions.setTrustEpoch('connected:1');
  sessions.observeDevice(monta, Date.now());
  const status = () => sessions.project(observed, () => setup).controlAdapter?.unavailableStatus;
  expect(status()).toBeUndefined();

  sessions.observeCapability(monta.id, 'charger_state', 'busy-charging');
  expect(status()?.kind).toBe('manual');
  expect(() => sessions.assertAllowed(monta, () => setup, true)).toThrow('Monta must be ready');
  sessions.observeCapability(monta.id, 'charger_state', 'available');
  expect(sessions.observeAcceptedWrite(monta.id, { capabilityId: 'evcharger_charging', value: true }, Date.now())).toBe(true);
  sessions.observeCapability(monta.id, 'charger_state', 'busy-charging');
  expect(status()).toBeUndefined();

  const delayedStart = Date.now();
  vi.advanceTimersByTime(1);
  sessions.observeCapability(monta.id, 'connected', false);
  sessions.observeCapability(monta.id, 'connected', true);
  expect(sessions.observeAcceptedWrite(monta.id, { capabilityId: 'evcharger_charging', value: true }, delayedStart))
    .toBe(false);
  expect(status()?.kind).toBe('manual');
  vi.advanceTimersByTime(1);
  sessions.observeCapability(monta.id, 'charger_state', 'available');
  sessions.observeAcceptedWrite(monta.id, { capabilityId: 'evcharger_charging', value: true }, Date.now());
  sessions.observeCapability(monta.id, 'charger_state', 'busy-charging');
  sessions.setTrustEpoch('disconnected:2');
  sessions.setTrustEpoch('connected:3');
  sessions.observeDevice({ ...monta, capabilitiesObj: { ...monta.capabilitiesObj, charger_state: cap('busy-charging') } },
    Date.now());
  expect(status()?.kind).toBe('manual');
});
