import type Homey from 'homey';
import { getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import { getLogger } from '../../lib/logging/logger';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const stamp = () => new Date(Date.now() - 1000).toISOString();

const sensiboAc = (overrides: Partial<HomeyDeviceLike> = {}): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: 'sensibo-ac',
  name: 'Heat pump',
  class: 'airconditioning',
  driverId: 'homey:app:com.sensibo:Sensibo',
  capabilities: ['se_onoff', 'target_temperature', 'thermostat_mode', 'measure_temperature', 'measure_power'],
  capabilitiesObj: {
    se_onoff: { id: 'se_onoff', value: true, setable: true, getable: true, lastUpdated: stamp() },
    target_temperature: { id: 'target_temperature', value: 21, setable: true, min: 10, max: 30, step: 1,
      lastUpdated: stamp() },
    thermostat_mode: { id: 'thermostat_mode', value: 'heat', setable: true, lastUpdated: stamp() },
    measure_temperature: { id: 'measure_temperature', value: 20, lastUpdated: stamp() },
    measure_power: { id: 'measure_power', value: 900, lastUpdated: stamp() },
  },
  available: true,
  ready: true,
  ...overrides,
});

test('reads a Sensibo AC switch as on/off and writes it back to se_onoff', async () => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  const device = sensiboAc();
  const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
  const triggerFlow = vi.fn();
  try {
    await initWithLiveFeed(transport);
    const [snapshot] = await seedTransportDevices(transport, [device]);
    expect(snapshot).toMatchObject({
      binaryControllable: true, binaryCapabilityId: 'onoff', binaryControl: { on: true },
    });

    await transport.requestBinaryControl(device.id, false, triggerFlow);
    expect(put).toHaveBeenCalledWith(
      'manager/devices/device/sensibo-ac/capability/se_onoff', pelsCapabilityWrite(false),
    );
    expect(put).not.toHaveBeenCalledWith('manager/devices/device/sensibo-ac/capability/onoff', expect.anything());
    expect(triggerFlow).not.toHaveBeenCalled();

    await emitCapability(device.id, 'se_onoff', false);
    expect(transport.getSnapshotByDeviceId(device.id)?.binaryControl).toEqual({ on: false });
    await emitCapability(device.id, 'se_onoff', true);
    expect(transport.getSnapshotByDeviceId(device.id)?.binaryControl).toEqual({ on: true });
  } finally {
    transport.destroy();
    put.mockRestore();
  }
});

test('leaves the Sensibo Pure purifier switch alone', () => {
  const purifier = sensiboAc({
    id: 'sensibo-pure', class: 'airpurifier', driverId: 'homey:app:com.sensibo:SensiboPure',
    capabilities: ['se_onoff', 'measure_power'],
  });
  const [view] = getDeviceAdapter(purifier).projectRead(purifier);
  expect(view?.capabilities).toEqual(['se_onoff', 'measure_power']);
  expect(view?.capabilitiesObj.onoff).toBeUndefined();
});

test('rejects only the switch when Homey reports an empty se_onoff', async () => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  const device = sensiboAc();
  const empty = { ...device, capabilitiesObj: { ...device.capabilitiesObj, se_onoff: null } } as unknown as HomeyDeviceLike;
  try {
    const [snapshot] = await seedTransportDevices(transport, [empty]);
    expect(snapshot).toMatchObject({ id: 'sensibo-ac', measuredPowerKw: 0.9 });
    expect(snapshot?.binaryControl).toBeUndefined();
  } finally {
    transport.destroy();
  }
});
