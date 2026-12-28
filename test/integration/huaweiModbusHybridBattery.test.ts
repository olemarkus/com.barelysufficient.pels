import type Homey from 'homey';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getLogger } from '../../lib/logging/logger';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { homeyDevice } from '../helpers/homeyDevicePayload';
import { emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const APP = 'homey:app:solaredge.modbus';
const CHARGE = 'measure_power.batt_charge';
const DISCHARGE = 'measure_power.batt_discharge';
const STAMP = '2026-11-12T06:00:00.000Z';

const sample = (value: number | null, lastUpdated: string) => ({ value, lastUpdated });

const solarTile = (id: string, driver: string, values: Record<string, number | ReturnType<typeof sample>>) => (
  homeyDevice(
    { id, name: id, class: 'solarpanel', ownerUri: APP, driverId: `${APP}:${driver}` },
    { measure_power: 1850, measure_battery: 64, ...values },
    STAMP,
  )
);

const emma = () => solarTile('emma', 'huaweiwithemma', { [CHARGE]: 720 });
const inverter = () => solarTile('inverter', 'huaweiwithbatt', { [CHARGE]: 0, [DISCHARGE]: 450 });

const seed = async (...devices: HomeyDeviceLike[]) => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, devices);
  return transport;
};

describe('Huawei hybrid battery observations', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps the original solar tiles and exposes independent battery views for both drivers', async () => {
    const transport = await seed(emma(), inverter());

    expect(transport.getSnapshotByDeviceId('emma')).toMatchObject({ deviceClass: 'solarpanel' });
    expect(transport.getSnapshotByDeviceId('inverter')).toMatchObject({ deviceClass: 'solarpanel' });
    expect(transport.getSnapshotByDeviceId('emma~battery')).toMatchObject({
      deviceClass: 'battery',
      batteryLevel: { percent: 64 },
      batteryPower: { signedW: 720 },
      homeBattery: { controlSurface: { kind: 'observe_only', reason: 'device_only' } },
    });
    expect(transport.getSnapshotByDeviceId('inverter~battery')).toMatchObject({
      deviceClass: 'battery',
      batteryLevel: { percent: 64 },
      batteryPower: { signedW: -450 },
      homeBattery: { controlSurface: { kind: 'observe_only', reason: 'device_only' } },
    });
    expect(transport.hasBatteryDevices()).toBe(false);
    expect(transport.getSnapshotByDeviceId('emma~battery')?.measuredPowerKw).toBeUndefined();
    expect(transport.getSnapshotByDeviceId('inverter~battery')?.measuredPowerKw).toBeUndefined();
  });

  it('refuses battery writes through either of the monitoring views', async () => {
    const transport = await seed(emma(), inverter());
    const put = vi.spyOn(mockHomeyInstance.api, 'put');

    for (const deviceId of ['emma~battery', 'inverter~battery']) {
      await expect(transport.requestStoragePower({
        kind: 'storage_power', deviceId, setpointW: 500, control: { kind: 'capability' },
      })).rejects.toThrow('observe-only');
    }
    expect(put).not.toHaveBeenCalled();
  });

  it('updates EMMA signed power and charge level from live reports', async () => {
    const transport = await seed(emma());
    await emitCapability('emma', CHARGE, -520);
    await emitCapability('emma', 'measure_battery', 67);

    expect(transport.getSnapshotByDeviceId('emma~battery')).toMatchObject({
      batteryPower: { signedW: -520 }, batteryLevel: { percent: 67 },
    });
    expect(transport.getSnapshotByDeviceId('emma')?.batteryPower).toBeUndefined();
  });

  it('withholds split power while a whole-device update has a malformed component', async () => {
    const transport = await seed(inverter());
    const stamp = new Date().toISOString();
    emitDeviceUpdate(solarTile('inverter', 'huaweiwithbatt', {
      [CHARGE]: sample(750, stamp),
      [DISCHARGE]: sample(null, stamp),
      measure_battery: sample(69, stamp),
    }));

    expect(transport.getSnapshotByDeviceId('inverter~battery')?.batteryPower).toBeUndefined();
    expect(transport.getSnapshotByDeviceId('inverter~battery')?.batteryLevel?.percent).toBe(69);
    emitDeviceUpdate(solarTile('inverter', 'huaweiwithbatt', {
      [CHARGE]: sample(750, stamp), [DISCHARGE]: sample(0, stamp),
    }));
    expect(transport.getSnapshotByDeviceId('inverter~battery')?.batteryPower?.signedW).toBe(750);
  });

  it('uses the active split channel immediately and requires a complete reading to confirm idle', async () => {
    const transport = await seed(inverter());
    const power = () => transport.getSnapshotByDeviceId('inverter~battery')?.batteryPower?.signedW;

    await emitCapability('inverter', DISCHARGE, 0);
    expect(power()).toBe(-450);
    await emitCapability('inverter', CHARGE, 370);
    expect(power()).toBe(370);
    expect(transport.getSnapshotByDeviceId('inverter~battery')?.measuredPowerKw).toBeUndefined();
    await emitCapability('inverter', DISCHARGE, 420);
    await emitCapability('inverter', CHARGE, 0);
    expect(power()).toBe(-420);
    await emitCapability('inverter', 'measure_battery', 65);
    expect(transport.getSnapshotByDeviceId('inverter~battery')?.batteryLevel?.percent).toBe(65);

    const stamp = new Date(Date.now() + 1).toISOString();
    emitDeviceUpdate(solarTile('inverter', 'huaweiwithbatt', {
      [CHARGE]: sample(0, stamp), [DISCHARGE]: sample(0, stamp),
    }));
    expect(power()).toBe(0);
  });
});
