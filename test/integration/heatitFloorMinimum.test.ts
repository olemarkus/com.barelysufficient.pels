import type Homey from 'homey';
import { getLogger } from '../../lib/logging/logger';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { createTestDeviceTransport, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { mockHomeyInstance } from '../mocks/homey';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const stamp = () => new Date(Date.now() - 1000).toISOString();

const thermostat = (settings: Record<string, unknown>, driver = 'Z-TRM3'): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS,
  id: 'floor-thermostat',
  name: 'Living room floor',
  class: 'thermostat',
  driverId: `homey:app:no.thermofloor:${driver}`,
  settings,
  capabilities: ['measure_temperature', 'measure_power', 'target_temperature'],
  capabilitiesObj: {
    measure_temperature: { id: 'measure_temperature', value: 23, lastUpdated: stamp() },
    measure_power: { id: 'measure_power', value: 0, lastUpdated: stamp() },
    target_temperature: { id: 'target_temperature', value: 21.5, setable: true, min: 5, max: 40, step: 0.5,
      lastUpdated: stamp() },
  },
  available: true,
  ready: true,
});

const writtenFor = async (device: HomeyDeviceLike, value: number) => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
  try {
    const [snapshot] = await seedTransportDevices(transport, [device]);
    await transport.requestTemperatureTarget(device.id, value);
    return { min: snapshot?.targets[0]?.min, calls: [...put.mock.calls] };
  } finally {
    transport.destroy();
    put.mockRestore();
  }
};

const PATH = 'manager/devices/device/floor-thermostat/capability/target_temperature';

test('writes no target below the floor minimum a Z-TRM3 on its floor sensor returns to', async () => {
  const { min, calls } = await writtenFor(
    thermostat({ Sensor_mode: '0', Floor_minimum_temperature_limit_FLo: 215 }), 17,
  );
  expect(min).toBe(21.5);
  expect(calls).toContainEqual([PATH, pelsCapabilityWrite(21.5)]);
});

test.each([
  ['regulates on its air sensor', thermostat({ Sensor_mode: '1', Floor_minimum_temperature_limit_FLo: 215 })],
  ['reports an unreadable minimum', thermostat({ Sensor_mode: '0', Floor_minimum_temperature_limit_FLo: 'x' })],
  ['has the minimum at the advertised one', thermostat({ Sensor_mode: '0', Floor_minimum_temperature_limit_FLo: 50 })],
])('keeps the advertised range when the thermostat %s', async (_case, device) => {
  const { min, calls } = await writtenFor(device, 17);
  expect(min).toBe(5);
  expect(calls).toContainEqual([PATH, pelsCapabilityWrite(17)]);
});
