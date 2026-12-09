import Homey from 'homey';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { getLogger } from '../../lib/logging/logger';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { ownWriteTransactionId } from '../helpers/ownCapabilityWrites';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import type { TemperatureObservedProbe } from '../../packages/contracts/src/types';

const temperatureOf = (snapshot: unknown) => (snapshot as TemperatureObservedProbe | undefined)?.temperature;

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const STAMP = '2026-11-11T06:00:00.000Z';

const APP_URI = 'homey:app:com.nibe.myuplink';

// Nibe heatpumps reports the room setpoint and reading on `.room` sub-capabilities.
const nibe = (overrides: Partial<HomeyDeviceLike> = {}): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS,
  id: 'nibe', name: 'Heat pump', class: 'heatpump', driverId: `${APP_URI}:heatpump`,
  ownerUri: APP_URI,
  capabilities: ['target_temperature.room', 'measure_temperature.room', 'measure_temperature.outdoor', 'measure_power'],
  capabilitiesObj: {
    'target_temperature.room': { value: 21, setable: true, min: 5, max: 30, units: '°C', lastUpdated: STAMP },
    'measure_temperature.room': { value: 20.4, lastUpdated: STAMP },
    'measure_temperature.outdoor': { value: -3, lastUpdated: STAMP },
    measure_power: { value: 1800, lastUpdated: STAMP },
  },
  settings: {},
  available: true, ready: true,
  ...overrides,
});

const seed = async (device: HomeyDeviceLike) => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
  await initWithLiveFeed(transport);
  const [snapshot] = await seedTransportDevices(transport, [device]);
  return { transport, snapshot };
};

describe('Nibe Live Heating', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('offers a standard thermostat for enrollment and writes to its standard target', async () => {
    let managed = false;
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
      settings: { isManaged: () => managed },
    });
    await initWithLiveFeed(transport);
    const device: HomeyDeviceLike = {
      ...HOMEY_DEVICE_FIELDS,
      id: 'heating', name: 'Heating', class: 'thermostat',
      ownerUri: 'homey:app:com.nibe.local', driverId: 'homey:app:com.nibe.local:nibe_s',
      capabilities: ['target_temperature', 'measure_temperature'],
      capabilitiesObj: {
        target_temperature: { value: 21, setable: true, lastUpdated: STAMP },
        measure_temperature: { value: 20.4, lastUpdated: STAMP },
      },
      settings: {}, available: true, ready: true,
    };
    await seedTransportDevices(transport, [device]);
    expect(transport.getSnapshotByDeviceId('heating')).toBeUndefined();
    expect(transport.getUiPickerDevices()).toEqual([expect.objectContaining({ id: 'heating', deviceType: 'temperature' })]);
    managed = true;
    await seedTransportDevices(transport, [device]);
    const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
    await transport.requestTemperatureTarget('heating', 18);
    expect(put.mock.calls.map(([path]) => path)).toEqual(['manager/devices/device/heating/capability/target_temperature']);
  });
});

describe('NIBE myUplink room setpoint', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('reads the room setpoint and room reading as the pump\'s temperature', async () => {
    const { snapshot } = await seed(nibe());
    expect(temperatureOf(snapshot)?.currentTemperature).toBe(20.4);
    expect(snapshot?.targets).toEqual([expect.objectContaining({ id: 'target_temperature', value: 21, min: 5, max: 30 })]);
  });

  it('reads the legacy S-series zone setpoint the same way', async () => {
    const { snapshot } = await seed(nibe({ driverId: `${APP_URI}:s-series` }));
    expect(snapshot?.targets).toEqual([expect.objectContaining({ id: 'target_temperature', value: 21 })]);
  });

  it.each([
    ['f730', nibe({ driverId: `${APP_URI}:f730` })],
    ['s735', { ...nibe({ ownerUri: '', driverId: 's735' }), driverUri: APP_URI }],
  ])('routes model driver %s through its room pair', async (_driverId, device) => {
    const { transport, snapshot } = await seed(device);
    expect(temperatureOf(snapshot)?.currentTemperature).toBe(20.4);
    const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
    await transport.requestTemperatureTarget('nibe', 18.5);
    expect(put.mock.calls[0]?.[0]).toBe('manager/devices/device/nibe/capability/target_temperature.room');
    expect(temperatureOf(transport.getSnapshotByDeviceId('nibe'))?.target.value).toBe(21);
    await emitCapability('nibe', 'target_temperature.room', 18.5);
    expect(temperatureOf(transport.getSnapshotByDeviceId('nibe'))?.target.value).toBe(18.5);
  });

  it('keeps a native standard pair on the declared setpoint capability', async () => {
    const { transport } = await seed(nibe({
      driverId: `${APP_URI}:s1155`,
      capabilities: ['target_temperature', 'measure_temperature'],
      capabilitiesObj: {
        target_temperature: { value: 21, setable: true, min: 5, max: 30, units: '°C', lastUpdated: STAMP },
        measure_temperature: { value: 20.4, lastUpdated: STAMP },
      },
    }));
    const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
    await transport.requestTemperatureTarget('nibe', 18);
    expect(put.mock.calls[0]?.[0]).toBe('manager/devices/device/nibe/capability/target_temperature');
  });

  it('does not infer a room mapping from an unknown driver in the app', async () => {
    const { snapshot } = await seed(nibe({ driverId: `${APP_URI}:unknown` }));
    expect(temperatureOf(snapshot)).toBeUndefined();
  });

  it('does not admit a read-only room setpoint', async () => {
    const device = nibe({ driverId: `${APP_URI}:f730` });
    const { snapshot } = await seed({
      ...device,
      capabilitiesObj: {
        ...device.capabilitiesObj,
        'target_temperature.room': { ...device.capabilitiesObj['target_temperature.room'], setable: false },
      },
    });
    expect(temperatureOf(snapshot)).toBeUndefined();
  });

  it('withholds a malformed room reading and recovers through a later valid read', async () => {
    const device = nibe({ driverId: `${APP_URI}:f730` });
    const { transport, snapshot } = await seed({
      ...device,
      capabilitiesObj: {
        ...device.capabilitiesObj,
        'measure_temperature.room': { value: null, lastUpdated: STAMP },
      },
    });
    expect(temperatureOf(snapshot)).toBeUndefined();
    await expect(transport.requestTemperatureTarget('nibe', 18)).rejects.toThrow('No temperature target binding');
    await seedTransportDevices(transport, [device]);
    expect(temperatureOf(transport.getSnapshotByDeviceId('nibe'))?.currentTemperature).toBe(20.4);
  });

  it.each([
    ['measure_temperature.room', 20.9, { currentTemperature: 20.9 }],
    ['target_temperature.room', 21.5, { target: expect.objectContaining({ value: 21.5 }) }],
  ])('routes a valid live %s report after withholding the reading', async (capability, value, observed) => {
    const device = nibe({ driverId: `${APP_URI}:f730` });
    const { transport } = await seed(device);
    emitDeviceUpdate({
      ...device,
      capabilitiesObj: {
        ...device.capabilitiesObj,
        [capability]: { ...device.capabilitiesObj[capability], value: null, lastUpdated: new Date().toISOString() },
      },
    });
    expect(temperatureOf(transport.getSnapshotByDeviceId('nibe'))).toBeUndefined();
    await emitCapability('nibe', capability, value);
    expect(temperatureOf(transport.getSnapshotByDeviceId('nibe'))).toEqual(expect.objectContaining(observed));
    const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
    await transport.requestTemperatureTarget('nibe', 18);
    expect(put.mock.calls[0]?.[0]).toBe('manager/devices/device/nibe/capability/target_temperature.room');
  });

  it('leaves a pump without a room reading as Homey reports it', async () => {
    const device = nibe();
    const { snapshot } = await seed(nibe({
      capabilities: device.capabilities.filter((id) => id !== 'measure_temperature.room'),
    }));
    expect(snapshot?.targets ?? []).toEqual([]);
  });

  it('follows live room setpoint and room reading reports', async () => {
    const { transport } = await seed(nibe());
    await emitCapability('nibe', 'target_temperature.room', 19.5);
    await emitCapability('nibe', 'measure_temperature.room', 20.9);
    const snapshot = transport.getSnapshotByDeviceId('nibe');
    expect(snapshot?.targets).toEqual([expect.objectContaining({ id: 'target_temperature', value: 19.5 })]);
    expect(temperatureOf(snapshot)?.currentTemperature).toBe(20.9);
  });

  it('writes the setpoint to the room capability, and recognises Homey\'s echo of it as PELS\'s own', async () => {
    const { transport } = await seed(nibe());
    const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
    await transport.requestTemperatureTarget('nibe', 18);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]?.[0]).toBe('manager/devices/device/nibe/capability/target_temperature.room');
    const echoTransactionId = ownWriteTransactionId(put as unknown as Mock, 'nibe', 'target_temperature.room');
    await emitCapability('nibe', 'target_temperature.room', 18, echoTransactionId);
    // The pump's own later report is an observation like any thermostat's.
    await emitCapability('nibe', 'target_temperature.room', 18.5);
    expect(transport.getSnapshotByDeviceId('nibe')?.targets)
      .toEqual([expect.objectContaining({ id: 'target_temperature', value: 18.5 })]);
  });

  it('reads and writes a pump that declares its own plain pair beside the room pair as declared', async () => {
    const device = nibe();
    const { transport, snapshot } = await seed(nibe({
      capabilities: [...device.capabilities, 'target_temperature', 'measure_temperature'],
      capabilitiesObj: {
        ...device.capabilitiesObj,
        target_temperature: { value: 22, setable: true, min: 5, max: 30, units: '°C', lastUpdated: STAMP },
        measure_temperature: { value: 21.1, lastUpdated: STAMP },
      },
    }));
    expect(snapshot?.targets).toEqual([expect.objectContaining({ id: 'target_temperature', value: 22 })]);
    const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
    await transport.requestTemperatureTarget('nibe', 18);
    expect(put.mock.calls[0]?.[0]).toBe('manager/devices/device/nibe/capability/target_temperature');
    // A room-setpoint report stays the room capability's; the declared setpoint keeps its own value.
    await emitCapability('nibe', 'target_temperature.room', 25);
    expect(transport.getSnapshotByDeviceId('nibe')?.targets)
      .toEqual([expect.objectContaining({ id: 'target_temperature', value: 22 })]);
  });

  it('keeps the reported room setpoint until the pump reports a newer value', async () => {
    const { transport } = await seed(nibe());
    vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
    await transport.requestTemperatureTarget('nibe', 18);
    await seedTransportDevices(transport, [nibe()]);
    expect(transport.getSnapshotByDeviceId('nibe')?.targets)
      .toEqual([expect.objectContaining({ id: 'target_temperature', value: 21 })]);
    const later = new Date(Date.now() + 60_000).toISOString();
    await seedTransportDevices(transport, [nibe({ capabilitiesObj: {
      ...nibe().capabilitiesObj,
      'target_temperature.room': { value: 19, setable: true, min: 5, max: 30, units: '°C', lastUpdated: later },
    } })]);
    expect(transport.getSnapshotByDeviceId('nibe')?.targets)
      .toEqual([expect.objectContaining({ id: 'target_temperature', value: 19 })]);
  });
});

describe('NIBE standard Homey temperature control', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ['com.myuplink', 'generic', 'heater'],
    ['com.nibe.local', 'nibe_s', 'thermostat'],
  ])('uses the room thermostat on %s:%s without a power reading', async (appId, driverId, deviceClass) => {
    const ownerUri = `homey:app:${appId}`;
    const { transport, snapshot } = await seed(nibe({
      ownerUri, driverId: `${ownerUri}:${driverId}`, class: deviceClass,
      capabilities: ['target_temperature', 'measure_temperature'],
      capabilitiesObj: {
        target_temperature: { value: 21, setable: true, lastUpdated: STAMP },
        measure_temperature: { value: 20.4, lastUpdated: STAMP },
      },
    }));

    expect(temperatureOf(snapshot)?.currentTemperature).toBe(20.4);
    const put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
    await transport.requestTemperatureTarget('nibe', 19);
    expect(put.mock.calls[0]?.[0]).toBe('manager/devices/device/nibe/capability/target_temperature');
  });

  it('does not admit the dedicated myUplink NIBE device as a room thermostat', async () => {
    const { snapshot } = await seed(nibe({
      ownerUri: 'homey:app:com.myuplink', driverId: 'homey:app:com.myuplink:nibe', class: 'heater',
      capabilities: ['measure_temperature', 'onoff.hwBoost1', 'onoff.ventBoost1'],
      capabilitiesObj: {
        measure_temperature: { value: -3, lastUpdated: STAMP },
        'onoff.hwBoost1': { value: false, setable: true, lastUpdated: STAMP },
        'onoff.ventBoost1': { value: false, setable: true, lastUpdated: STAMP },
      },
    }));

    expect(snapshot).toBeUndefined();
  });

  it.each([
    ['com.example.pump', 'heatpump'],
    ['com.nibe.local', 'thermostat'],
  ])('keeps a writable switch on %s:nibe_s with class %s outside Nibe Live Main', async (appId, deviceClass) => {
    const ownerUri = `homey:app:${appId}`;
    const { snapshot } = await seed(nibe({
      ownerUri, driverId: `${ownerUri}:nibe_s`, class: deviceClass, virtualClass: 'heatpump',
      capabilities: ['onoff', 'measure_power'],
      capabilitiesObj: {
        onoff: { value: true, setable: true, lastUpdated: STAMP },
        measure_power: { value: 1100, lastUpdated: STAMP },
      },
    }));

    expect(snapshot).toMatchObject({ binaryControllable: true });
  });
});
