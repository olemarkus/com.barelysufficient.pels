import type Homey from 'homey';
import { getLogger } from '../../lib/logging/logger';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const stamp = () => new Date(Date.now() - 1000).toISOString();

const tfThermostat = (mode: unknown = 'Heat'): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id: 'tf-thermostat',
  name: 'Bathroom floor',
  class: 'thermostat',
  driverId: 'homey:app:no.thermofloor:TF_Thermostat',
  capabilities: ['measure_temperature', 'thermofloor_onoff', 'thermofloor_mode', 'target_temperature'],
  capabilitiesObj: {
    measure_temperature: { id: 'measure_temperature', value: 21.5, lastUpdated: stamp() },
    thermofloor_onoff: { id: 'thermofloor_onoff', value: true, setable: false, getable: true, lastUpdated: stamp() },
    thermofloor_mode: { id: 'thermofloor_mode', value: mode, setable: true, getable: true, lastUpdated: stamp() },
    target_temperature: { id: 'target_temperature', value: 22.5, setable: true, min: 5, max: 40, step: 0.5,
      lastUpdated: stamp() },
  },
  available: true,
  ready: true,
});

test('reads a Heatit TF thermostat mode as on/off and switches it through the mode', async () => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  const device = tfThermostat('Energy Save Heat');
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
      'manager/devices/device/tf-thermostat/capability/thermofloor_mode', pelsCapabilityWrite('Off'),
    );
    expect(put).not.toHaveBeenCalledWith('manager/devices/device/tf-thermostat/capability/onoff', expect.anything());
    expect(triggerFlow).not.toHaveBeenCalled();

    await emitCapability(device.id, 'thermofloor_mode', 'Off');
    expect(transport.getSnapshotByDeviceId(device.id)?.binaryControl).toEqual({ on: false });

    put.mockClear();
    await transport.requestBinaryControl(device.id, true, triggerFlow);
    expect(put).toHaveBeenCalledWith(
      'manager/devices/device/tf-thermostat/capability/thermofloor_mode', pelsCapabilityWrite('Heat'),
    );
    await emitCapability(device.id, 'thermofloor_mode', 'Heat');
    expect(transport.getSnapshotByDeviceId(device.id)?.binaryControl).toEqual({ on: true });
    // The relay's heating state is no switch: idle leaves the thermostat on.
    await emitCapability(device.id, 'thermofloor_onoff', false);
    expect(transport.getSnapshotByDeviceId(device.id)?.binaryControl).toEqual({ on: true });
  } finally {
    transport.destroy();
    put.mockRestore();
  }
});

test('rejects only the switch when the thermostat reports a mode PELS does not know', async () => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  try {
    const [snapshot] = await seedTransportDevices(transport, [tfThermostat('Holiday')]);
    expect(snapshot?.targets).toEqual([expect.objectContaining({ id: 'target_temperature', value: 22.5 })]);
    expect(snapshot?.binaryControl).toBeUndefined();
  } finally {
    transport.destroy();
  }
});
