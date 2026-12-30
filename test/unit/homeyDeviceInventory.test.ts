import { inventoryRead } from '../helpers/inventoryRead';
import { describe, expect, it } from 'vitest';
import { readHomeyDeviceList } from '../../lib/device/homeyDeviceInventory';
import { describeHomeyDeviceForSupport, readHomeyDeviceInventory } from '../../lib/diagnostics/homeyDeviceSupportSection';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

describe('Homey device inventory', () => {
  it('names each zone from the zone tree and leaves an unknown zone unnamed', async () => {
    const devices: HomeyDeviceLike[] = [
      { ...HOMEY_DEVICE_FIELDS, id: 'relay', name: 'Relay', class: 'light', zone: 'z2', capabilities: ['onoff', 'meter_power'] },
      { ...HOMEY_DEVICE_FIELDS, id: 'sensor', name: 'Sensor', zone: 'gone', capabilities: ['measure_temperature'] },
    ];
    const transport = { readDeviceInventory: inventoryRead(devices), getZoneTree: () => (
      { z2: { id: 'z2', name: 'Basement', parent: null } }
    ) };
    expect(await readHomeyDeviceList(transport)).toEqual([
      { id: 'relay', name: 'Relay', class: 'light', zoneName: 'Basement', hasTemperature: false, hasPower: true },
      { id: 'sensor', name: 'Sensor', class: 'other', zoneName: null, hasTemperature: true, hasPower: false },
    ]);
    expect((await readHomeyDeviceList({ ...transport, getZoneTree: () => null })).map((entry) => entry.zoneName)).toEqual([null, null]);
  });

  it('reads the devices and the zone tree from the transport together', async () => {
    const transport = {
      readDeviceInventory: inventoryRead([{ ...HOMEY_DEVICE_FIELDS, id: 'relay', name: 'Relay', zone: 'z2' }]),
      getZoneTree: () => ({ z2: { id: 'z2', name: 'Basement', parent: null } }),
    };
    await expect(readHomeyDeviceList(transport)).resolves.toEqual([
      { id: 'relay', name: 'Relay', class: 'other', zoneName: 'Basement', hasTemperature: false, hasPower: false },
    ]);
    await expect(readHomeyDeviceList({ ...transport, getZoneTree: () => null })).resolves
      .toMatchObject([{ id: 'relay', zoneName: null }]);
  });

  it('bounds what a vendor payload can put into a support request', () => {
    const section = describeHomeyDeviceForSupport({ ...HOMEY_DEVICE_FIELDS,
      id: 'odd', name: 'Odd device', capabilities: ['status', 'measure_power'],
      capabilitiesObj: {
        status: { value: 'x'.repeat(500) },
        measure_power: { value: Number.NaN, units: 'W' },
      },
      energyObj: { approximation: { usageOn: 3000, nested: { deeper: { deepest: { tooDeep: 1 } } } } },
    });
    const capabilities = section.values.capabilities as Record<string, { value: unknown }>;
    expect(capabilities.status.value).toBe(`${'x'.repeat(200)}…`);
    expect(capabilities.measure_power).toEqual({ value: null, units: 'W' });
    expect(section.values.energy).toEqual({ approximation: { usageOn: 3000, nested: { deeper: null } } });
  });

  it('counts a car its app publishes under another class as a car', async () => {
    const mercedes = { ...HOMEY_DEVICE_FIELDS,
      class: 'other', driverId: 'homey:app:com.mercedes.mbapi:mercedes-vehicle', ownerUri: 'homey:app:com.mercedes.mbapi',
    };
    const devices: HomeyDeviceLike[] = [
      { ...mercedes, id: 'electric', name: 'Electric', capabilities: ['measure_battery', 'onoff_connector', 'onoff_charging'] },
      { ...mercedes, id: 'diesel', name: 'Diesel', capabilities: ['measure_fuel'] },
      { ...HOMEY_DEVICE_FIELDS, id: 'standard', name: 'Standard', class: 'car' },
    ];
    const inventory = await readHomeyDeviceInventory(inventoryRead(devices), { kind: 'app', homeId: 'main' });
    if (inventory.state !== 'available') throw new Error('expected a readable inventory');
    expect([...inventory.identities].map(([id, { isCar }]) => [id, isCar])).toEqual([
      ['electric', true], ['diesel', false], ['standard', true],
    ]);
  });

  it('reports what a car\'s app says about its cable, charging and battery level, and no location', async () => {
    const readAtMs = Date.UTC(2026, 0, 5, 12);
    const devices: HomeyDeviceLike[] = [{ ...HOMEY_DEVICE_FIELDS,
      id: 'electric', name: 'Electric', class: 'other',
      driverId: 'homey:app:com.mercedes.mbapi:mercedes-vehicle', ownerUri: 'homey:app:com.mercedes.mbapi',
      capabilities: ['measure_battery', 'onoff_connector', 'onoff_charging', 'text_charging_status', 'measure_latitude', 'odometer'],
      capabilitiesObj: {
        measure_battery: { value: 64, lastUpdated: new Date(readAtMs).toISOString() },
        onoff_connector: { value: null },
        onoff_charging: { value: false, lastUpdated: new Date(readAtMs).toISOString() },
        text_charging_status: { value: 'Unplugged', lastUpdated: new Date(readAtMs).toISOString() },
        measure_latitude: { value: 1 },
        odometer: { value: 1000 },
      },
    }, { ...HOMEY_DEVICE_FIELDS, id: 'plug', name: 'Plug', class: 'socket', capabilities: ['measure_battery'] }];
    const inventory = await readHomeyDeviceInventory(inventoryRead(devices), { kind: 'app', homeId: 'main' });
    if (inventory.state !== 'available') throw new Error('expected a readable inventory');
    expect(inventory.roster[0]).toMatchObject({ id: 'electric' });
    expect(inventory.roster[0]?.carReadings).toEqual({
      measure_battery: { value: 64, lastUpdatedMs: readAtMs },
      onoff_connector: { value: null },
      onoff_charging: { value: false, lastUpdatedMs: readAtMs },
      text_charging_status: { value: 'Unplugged', lastUpdatedMs: readAtMs },
    });
    expect(inventory.roster[1]).not.toHaveProperty('carReadings');
  });
});
