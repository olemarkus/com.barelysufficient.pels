import { describe, expect, it } from 'vitest';
import { readDevicePowerSources } from '../../packages/shared-domain/src/settings/devicePowerSources';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { ExternalDevicePower, withExternalPowerCapability } from '../../lib/device/transport/externalDevicePower';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { TransportSnapshotStore } from '../../lib/device/transport/transportSnapshotStore';
import { getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import { withholdInvalidModelCapabilities } from '../../lib/device/transport/deviceReadContract';
import { hasOrdinaryLoadSwitch } from '../../lib/device/transport/binarySwitchBinding';

const target = {
  ...HOMEY_DEVICE_FIELDS,
  id: 'heater', name: 'Heater', class: 'heater', available: true, zone: 'main',
  capabilities: ['onoff'],
  capabilitiesObj: { onoff: { value: true, lastUpdated: 1000, setable: true } },
} satisfies HomeyDeviceLike;

function socket(watts: number, on = true): HomeyDeviceLike {
  return {
    ...HOMEY_DEVICE_FIELDS,
    id: 'socket', name: 'Metering socket', class: 'socket', zone: 'main', available: true,
    capabilities: ['measure_power', 'onoff'],
    capabilitiesObj: {
      measure_power: { value: watts, lastUpdated: 2000 },
      onoff: { value: on, lastUpdated: 1000, setable: true },
    },
  };
}

function setup() {
  const inventory = new TransportSnapshotStore();
  const settings = {
    devicePowerSources: { heater: 'socket' },
    managedDevices: {} as Record<string, boolean>,
    isMainFusePhaseMeter: () => false,
  };
  const external = new ExternalDevicePower(settings, inventory, (_id, zone) => zone ?? undefined);
  return { inventory, external, settings };
}

describe('external device power', () => {
  it('rejects duplicate, self and chained assignments', () => {
    expect(readDevicePowerSources({ heater: 'socket', other: 'socket' })).toBeUndefined();
    expect(readDevicePowerSources({ heater: 'heater' })).toBeUndefined();
    expect(readDevicePowerSources({ heater: 'socket', socket: 'other' })).toBeUndefined();
    expect(readDevicePowerSources({ heater: 'socket', socket: null })).toBeUndefined();
  });

  it('uses socket watts with the original date, including a real zero', () => {
    const { inventory, external } = setup();
    const zero = socket(0);
    zero.capabilitiesObj.onoff = { value: true, lastUpdated: 3000, setable: true };
    inventory.replaceLatestRawDevices([target, zero], [target, zero]);
    expect(external.read(target)).toEqual({
      kind: 'external',
      socket: { kind: 'eligible', id: 'socket', name: 'Metering socket' },
      capability: { value: 0, lastUpdated: 2000 },
    });
    expect(withExternalPowerCapability(target, external.read(target))).toMatchObject({
      capabilities: ['onoff', 'measure_power'],
      capabilitiesObj: { measure_power: { value: 0, lastUpdated: 2000 } },
    });
    expect(external.allowsWrite('heater')).toBe(true);
    expect(external.allowsWrite('socket')).toBe(false);
  });

  it('names the control values Homey does not have yet, only for device classes PELS controls', () => {
    const { inventory, external } = setup();
    const read = (id: string, deviceClass: string, values: Record<string, unknown>, available = true) => (
      withholdInvalidModelCapabilities({
        ...HOMEY_DEVICE_FIELDS, id, name: id, class: deviceClass, zone: 'main', available,
        capabilities: Object.keys(values),
        capabilitiesObj: Object.fromEntries(Object.entries(values).map(([capability, value]) => (
          [capability, { value, setable: true, lastUpdated: value === null ? null : 1000 }]
        ))),
      } as HomeyDeviceLike).device
    );
    const devices = [
      read('switch', 'socket', { onoff: null }),
      read('switched', 'socket', { onoff: false }),
      read('thermostat', 'thermostat', { target_temperature: null, measure_temperature: 20 }, false),
      read('charger', 'evcharger', { evcharger_charging: null, onoff: true }),
      read('light', 'light', { onoff: null }),
      // Meters the heater, so it is no load of its own.
      read('socket', 'socket', { onoff: null }),
    ];
    inventory.replaceLatestRawDevices(devices, []);
    expect(external.readSetup().waitingForValue).toEqual([
      { id: 'switch', name: 'switch', homeId: 'main', deviceClass: 'socket', available: true, missing: ['on_off'] },
      { id: 'thermostat', name: 'thermostat', homeId: 'main', deviceClass: 'thermostat', available: false, missing: ['target_temperature'] },
      { id: 'charger', name: 'charger', homeId: 'main', deviceClass: 'evcharger', available: true, missing: ['charging'] },
    ]);
  });

  it('does not offer last-resort control for an unmanaged socket with a real zero reading', () => {
    const { inventory, external } = setup();
    const source = socket(0);
    inventory.replaceLatestRawDevices([target, source], [target]);
    expect(external.readSetup().devices).toContainEqual(expect.objectContaining({
      id: 'socket', defaultBinarySwitchAvailable: true, lastResortAvailable: false,
    }));
  });

  it('offers last-resort control to an unmetered thermostat, as to any unmetered switch', () => {
    const { inventory, external, settings } = setup();
    settings.devicePowerSources = {} as typeof settings.devicePowerSources;
    const thermostat: HomeyDeviceLike = {
      ...target, id: 'thermostat', class: 'thermostat',
      capabilities: ['onoff', 'target_temperature', 'measure_temperature'],
      capabilitiesObj: {
        onoff: { value: true, lastUpdated: 1000, setable: true },
        target_temperature: { value: 21, lastUpdated: 1000, setable: true },
        measure_temperature: { value: 20, lastUpdated: 1000 },
      },
    };
    inventory.replaceLatestRawDevices([thermostat], [thermostat]);
    expect(external.readSetup().devices).toContainEqual(expect.objectContaining({
      id: 'thermostat', lastResortAvailable: true,
    }));
  });

  it('offers last-resort control to an integration switch, never to a charger an integration reads', () => {
    const { inventory, external, settings } = setup();
    settings.devicePowerSources = {} as typeof settings.devicePowerSources;
    const stamp = 1000;
    const tfThermostat: HomeyDeviceLike = {
      ...target, id: 'tf-thermostat', class: 'thermostat', driverId: 'homey:app:no.thermofloor:TF_Thermostat',
      capabilities: ['measure_temperature', 'thermofloor_onoff', 'thermofloor_mode', 'target_temperature'],
      capabilitiesObj: {
        measure_temperature: { value: 21, lastUpdated: stamp },
        thermofloor_onoff: { value: true, lastUpdated: stamp, setable: false },
        thermofloor_mode: { value: 'Heat', lastUpdated: stamp, setable: true },
        target_temperature: { value: 22, lastUpdated: stamp, setable: true },
      },
    };
    // A Smappee EV Wall files under Homey's `other` class; its integration reads it as a charger.
    const evWall: HomeyDeviceLike = {
      ...target, id: 'ev-wall', class: 'other', driverId: 'homey:app:com.smappee:ev-wall',
      capabilities: ['onoff', 'charging_mode', 'cable_connected', 'charging'],
      capabilitiesObj: {
        onoff: { value: true, lastUpdated: stamp, setable: true },
        charging_mode: { value: 'normal', lastUpdated: stamp, setable: true },
        cable_connected: { value: true, lastUpdated: stamp },
        charging: { value: false, lastUpdated: stamp },
      },
    };
    // Accepted views are stored as the integration projects them.
    const views = [tfThermostat, evWall].flatMap((device) => getDeviceAdapter(device).projectRead(device));
    inventory.replaceLatestRawDevices(views, views);
    const setupEntry = external.readSetup().devices.find(({ id }) => id === 'tf-thermostat');
    expect(setupEntry).toMatchObject({ lastResortAvailable: true, binarySwitches: [] });
    expect(external.isLastResortAvailable('tf-thermostat')).toBe(true);
    expect(external.isLastResortAvailable('ev-wall')).toBe(false);
    expect(hasOrdinaryLoadSwitch(evWall)).toBe(false);
    expect(hasOrdinaryLoadSwitch(tfThermostat)).toBe(true);
  });

  it('uses the same Homey Energy reading as the picker for relays outside the runtime roster', () => {
    const { inventory, external } = setup();
    const devices = [
      { ...target, id: 'homey-energy-zero', energyObj: { W: 0 } },
      // Homey cannot clear "Energy used when on/off" once set: 0/0 is how an
      // owner says the relay has no known draw, so Homey's 0 W is no reading.
      {
        ...target, id: 'homey-energy-settings-zero', energyObj: { W: 0 },
        settings: { energy_value_on: 0, energy_value_off: 0 },
      },
      {
        ...target, id: 'homey-energy-settings-draw', energyObj: { W: 2000 },
        settings: { energy_value_on: 2000, energy_value_off: 0 },
      },
      { ...target, id: 'unmetered' },
      { ...target, energyObj: { W: 0 } },
    ];
    inventory.replaceLatestRawDevices(devices, []);
    expect(Object.fromEntries(external.readSetup().devices.map(({ id, lastResortAvailable }) => (
      [id, lastResortAvailable]
    )))).toEqual({
      'homey-energy-zero': false,
      'homey-energy-settings-zero': true,
      'homey-energy-settings-draw': false,
      unmetered: true,
      heater: true, // An external meter is assigned, so Homey's reading is ignored.
    });
    // A device card asks the same question of the same devices.
    for (const { id, lastResortAvailable } of external.readSetup().devices) {
      expect(external.isLastResortAvailable(id)).toBe(lastResortAvailable);
    }
    expect(external.isLastResortAvailable('not-listed')).toBe(false);
  });

  it('reports the own reading of a device for setup, and none for a device without one', () => {
    const { inventory, external } = setup();
    const source = socket(1234.4);
    inventory.replaceLatestRawDevices([target, source], [target]);
    const entries = external.readSetup().devices;
    expect(entries.find(({ id }) => id === 'socket')?.ownPowerW).toBe(1234);
    expect(entries.find(({ id }) => id === 'heater')).not.toHaveProperty('ownPowerW');
  });

  it.each([
    { watts: 500, offAtMs: 3000 },
    { watts: 0, offAtMs: 3000 },
    { watts: 0, offAtMs: 2000 },
  ])('uses $watts W independently of an off report at $offAtMs', ({ watts, offAtMs }) => {
    const { inventory, external } = setup();
    const source = socket(watts, false);
    source.capabilitiesObj.onoff = { value: false, lastUpdated: offAtMs, setable: true };
    inventory.replaceLatestRawDevices([target, source], [target, source]);
    expect(external.read(target)).toMatchObject({ capability: { value: watts, lastUpdated: 2000 } });
  });

  it('withdraws the power capability if the socket becomes unavailable, moves or is removed', () => {
    const { inventory, external } = setup();
    for (const [source, socketName] of [
      [{ ...socket(500), available: false }, 'Metering socket'],
      [{ ...socket(500), zone: 'garage' }, undefined],
      [undefined, undefined],
    ] as const) {
      const devices = source ? [target, source] : [target];
      inventory.replaceLatestRawDevices(devices, devices);
      expect(external.read(target)).toEqual({ kind: 'external', socket: socketName === undefined ? { kind: 'unavailable', id: 'socket' } : { kind: 'eligible', id: 'socket', name: socketName }, capability: undefined });
      expect(withExternalPowerCapability(target, external.read(target))).toEqual(target);
      expect(external.allowsWrite('heater')).toBe(true);
      expect(external.allowsWrite('socket')).toBe(false);
    }
  });

  it('never attributes watts from a socket whose management setting conflicts', () => {
    const { inventory, external, settings } = setup();
    const source = socket(1800);
    settings.managedDevices = { socket: true };
    inventory.replaceLatestRawDevices([target, source], [target, source]);
    expect(external.read(target)).toEqual({
      kind: 'external', socket: { kind: 'unavailable', id: 'socket' }, capability: undefined,
    });
    expect(external.allowsWrite('socket')).toBe(false);
  });

  it('describes socket eligibility and readings once for the entire setup roster', () => {
    const { inventory, settings } = setup();
    const homeMeter = { ...socket(400), id: 'household' };
    const phaseMeter = { ...socket(500), id: 'phase' };
    const garage = { ...socket(600), id: 'garage-meter', zone: 'garage' };
    const heldOut = { ...target, id: 'held' };
    const ordinary = socket(0);
    settings.isMainFusePhaseMeter = (id?: string) => id === 'phase';
    settings.managedDevices = { household: true, phase: true, 'garage-meter': true };
    const external = new ExternalDevicePower(settings, inventory, (id, zone) => (
      id === 'held' || id === 'household' ? undefined : zone ?? undefined
    ));
    const devices = [target, homeMeter, phaseMeter, garage, ordinary, heldOut];
    inventory.replaceLatestRawDevices(devices, [target]);
    const { devices: entries, meteringSockets } = external.readSetup();
    expect(Object.fromEntries(entries.map(({ id, homeId }) => [id, homeId]))).toMatchObject({
      heater: 'main', household: null, phase: null, 'garage-meter': 'garage', held: null,
    });
    expect(entries.find(({ id }) => id === 'heater')).toMatchObject({ acceptsMeteringSocket: true });
    expect(entries.find(({ id }) => id === 'held')).toMatchObject({ acceptsMeteringSocket: false });
    expect(entries.every((entry) => !Object.hasOwn(entry, 'sources'))).toBe(true);
    expect(meteringSockets).toMatchObject([
      { id: 'household', homeId: null, state: 'unavailable' },
      { id: 'phase', homeId: null, state: 'unavailable' },
      { id: 'garage-meter', homeId: 'garage', state: 'managed' },
      { id: 'socket', homeId: 'main', usedBy: 'heater', state: 'selectable', measuredPowerW: 0 },
    ]);
    settings.managedDevices.socket = true;
    const managed = external.readSetup().meteringSockets.find(({ id }) => id === 'socket');
    expect(managed).toMatchObject({ state: 'managed' });
    expect(managed).not.toHaveProperty('measuredPowerW');
  });

  it('keeps the first owner when duplicate saved assignments reach the setup owner', () => {
    const { inventory, external, settings } = setup();
    Object.assign(settings.devicePowerSources, { other: 'socket' });
    const devices = [target, { ...target, id: 'other' }, socket(600)];
    inventory.replaceLatestRawDevices(devices, devices);

    expect(external.readSetup()).toMatchObject({
      devices: [
        { id: 'heater', sourceId: 'socket' },
        { id: 'other', sourceId: 'socket' },
        { id: 'socket', usedBy: 'heater' },
      ],
      meteringSockets: [{ id: 'socket', usedBy: 'heater' }],
    });
  });
});
