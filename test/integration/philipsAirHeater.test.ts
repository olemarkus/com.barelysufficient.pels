import type Homey from 'homey';
import { getLogger } from '../../lib/logging/logger';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };

const lastUpdated = () => new Date(Date.now() - 1000).toISOString();

const heater = (): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: 'philips-heater',
  name: 'Fan heater',
  class: 'fan',
  driverId: 'homey:app:com.athom.philipsair:deviceHeaterCoap',
  capabilities: ['onoff', 'measure_temperature', 'heater_mode', 'target_temperature', 'measure_power'],
  capabilitiesObj: {
    onoff: { value: true, setable: true, lastUpdated: lastUpdated() },
    measure_temperature: { value: 18, lastUpdated: lastUpdated() },
    heater_mode: { value: 'AUTO', setable: true, lastUpdated: lastUpdated() },
    target_temperature: { value: 19, setable: true, min: 1, max: 37, step: 1, units: '°C', lastUpdated: lastUpdated() },
    measure_power: { value: 1900, lastUpdated: lastUpdated() },
  },
  available: true,
  ready: true,
});

test('lists a Philips Air fan heater as a heater and switches it with onoff', async () => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  const device = heater();
  const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
  try {
    await initWithLiveFeed(transport);
    const [snapshot] = await seedTransportDevices(transport, [device]);
    expect(snapshot).toMatchObject({
      id: 'philips-heater', deviceClass: 'heater', deviceType: 'temperature',
      binaryControllable: true, binaryCapabilityId: 'onoff', binaryControl: { on: true }, measuredPowerKw: 1.9,
    });
    expect(device.class).toBe('fan');

    await transport.requestBinaryControl(device.id, false, vi.fn());
    expect(put).toHaveBeenCalledWith('manager/devices/device/philips-heater/capability/onoff', pelsCapabilityWrite(false));
    await emitCapability(device.id, 'onoff', false);
    expect(transport.getSnapshotByDeviceId(device.id)?.binaryControl).toEqual({ on: false });
  } finally {
    transport.destroy();
    put.mockRestore();
  }
});

test('keeps Philips Air purifiers and other fans out', async () => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  const devices: HomeyDeviceLike[] = [
    { ...heater(), id: 'philips-purifier', driverId: 'homey:app:com.athom.philipsair:deviceCoap' },
    { ...heater(), id: 'other-fan', driverId: 'homey:app:other.vendor:fan' },
  ];
  try {
    expect(await seedTransportDevices(transport, devices)).toEqual([]);
    expect(transport.getUiPickerDevices()).toEqual([]);
  } finally {
    transport.destroy();
  }
});
