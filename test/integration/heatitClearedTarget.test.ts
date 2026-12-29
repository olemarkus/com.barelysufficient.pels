import type Homey from 'homey';
import { getLogger } from '../../lib/logging/logger';
import type { DeviceTransport } from '../../lib/device/deviceTransport';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { mockHomeyInstance } from '../mocks/homey';

// A Heatit thermostat reports no target while it is off, and the target again
// once it is on.

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const stamp = () => new Date(Date.now() - 1000).toISOString();
const ID = 'floor-thermostat';

type Switch = { id: string; on: unknown; off: unknown };
const ONOFF: Switch = { id: 'onoff', on: true, off: false };
const MODE: Switch = { id: 'thermofloor_mode', on: 'Heat', off: 'Off' };
const MODELS = [
  { driver: 'Z-TRM3', control: ONOFF },
  { driver: 'Z-TEMP2', control: ONOFF },
  { driver: 'TF_Thermostat', control: MODE },
];

const thermostat = (driver: string, control: Switch, on: boolean, target: number | null): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS,
  id: ID,
  name: 'Kitchen floor',
  class: 'thermostat',
  driverId: `homey:app:no.thermofloor:${driver}`,
  capabilities: ['measure_temperature', control.id, 'measure_power', 'target_temperature'],
  capabilitiesObj: {
    measure_temperature: { id: 'measure_temperature', value: 24.4, lastUpdated: stamp() },
    [control.id]: {
      id: control.id, value: (on ? control.on : control.off) as boolean, setable: true, getable: true,
      lastUpdated: stamp(),
    },
    measure_power: { id: 'measure_power', value: on ? 900 : 0, lastUpdated: stamp() },
    target_temperature: {
      id: 'target_temperature', value: target as number, setable: true, min: 5, max: 40, step: 0.5,
      lastUpdated: stamp(),
    },
  },
  available: true,
  ready: true,
});

const read = (transport: DeviceTransport) => {
  const snapshot = transport.getSnapshotByDeviceId(ID);
  return {
    deviceType: snapshot?.deviceType, target: snapshot?.temperature?.target.value, on: snapshot?.binaryControl?.on,
  };
};

const withTransport = async (run: (transport: DeviceTransport) => Promise<void>) => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  try {
    await initWithLiveFeed(transport);
    await run(transport);
  } finally {
    transport.destroy();
  }
};

test.each(MODELS)('a $driver switched off stays a temperature device at its last target', async ({ driver, control }) => {
  await withTransport(async (transport) => {
    await seedTransportDevices(transport, [thermostat(driver, control, true, 25)]);
    const off = { deviceType: 'temperature', target: 25, on: false };

    // The app clears the target just before it reports the switch.
    await emitCapability(ID, 'target_temperature', null);
    await emitCapability(ID, control.id, control.off);
    expect(read(transport)).toEqual(off);
    emitDeviceUpdate(thermostat(driver, control, false, null));
    expect(read(transport)).toEqual(off);
    await seedTransportDevices(transport, [thermostat(driver, control, false, null)]);
    expect(read(transport)).toEqual(off);

    // Back on, it reports the target it holds now.
    await emitCapability(ID, 'target_temperature', 23);
    await emitCapability(ID, control.id, control.on);
    expect(read(transport)).toEqual({ deviceType: 'temperature', target: 23, on: true });
  });
});

test('an off thermostat keeps its target when its app restarts and drops every reading for a moment', async () => {
  await withTransport(async (transport) => {
    await seedTransportDevices(transport, [thermostat('Z-TRM3', ONOFF, true, 25)]);
    emitDeviceUpdate(thermostat('Z-TRM3', ONOFF, false, null));
    emitDeviceUpdate({ ...thermostat('Z-TRM3', ONOFF, false, null), capabilitiesObj: {} });
    emitDeviceUpdate(thermostat('Z-TRM3', ONOFF, false, null));
    expect(read(transport)).toEqual({ deviceType: 'temperature', target: 25, on: false });
  });
});

test('a thermostat first read while off has no target until it reports one', async () => {
  await withTransport(async (transport) => {
    await seedTransportDevices(transport, [thermostat('Z-TRM3', ONOFF, false, null)]);
    expect(read(transport)).toEqual({ deviceType: 'onoff', target: undefined, on: false });
    emitDeviceUpdate(thermostat('Z-TRM3', ONOFF, true, 25));
    expect(read(transport)).toEqual({ deviceType: 'temperature', target: 25, on: true });
  });
});
