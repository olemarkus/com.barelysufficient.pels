import Homey from 'homey';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { getLogger } from '../../lib/logging/logger';
import { createTestDeviceTransport, initWithLiveFeed, seedTransportDevices } from '../helpers/deviceTransportHarness';
import { emitCapability, emitDeviceUpdate, settleLiveFeed } from '../helpers/liveFeedSocketHarness';
import { mockHomeyInstance } from '../mocks/homey';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { createVirtualThermostatStore, type VirtualThermostatStore } from '../../lib/device/virtualThermostatStore';
import { ExternalTemperatureSensors } from '../../lib/device/transport/externalTemperatureSensors';
import type { HomeyDeviceLike, Logger } from '../../lib/utils/types';
import { HomeyHttpStatusError } from '../../lib/utils/homeyHttpStatusError';
import { HomeyRequestTimeoutError } from '../../lib/utils/errorUtils';

const logger: Logger = { log: vi.fn(), error: vi.fn(), structuredLog: getLogger('devices') };
const STAMP = '2026-11-29T06:00:00.000Z';
const RELAY_ONOFF = 'manager/devices/device/relay/capability/onoff';

// A panel heater behind a relay module that Homey lists as a light.
const relay = (overrides: Partial<HomeyDeviceLike> = {}): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS,
  id: 'relay', name: 'Kitchen heater', class: 'light', virtualClass: null,
  capabilities: ['onoff', 'dim', 'measure_power', 'meter_power'],
  capabilitiesObj: {
    onoff: { value: false, setable: true, getable: true, lastUpdated: STAMP },
    dim: { value: 1, setable: true, lastUpdated: STAMP },
    measure_power: { value: 0, lastUpdated: STAMP },
    meter_power: { value: 120, lastUpdated: STAMP },
  },
  available: true, ready: true,
  ...overrides,
});

const sensor = (temperature: number, overrides: Partial<HomeyDeviceLike> = {}): HomeyDeviceLike => ({
  ...HOMEY_DEVICE_FIELDS,
  id: 'sensor', name: 'Kitchen sensor', class: 'sensor', virtualClass: null,
  capabilities: ['measure_temperature', 'measure_humidity'],
  capabilitiesObj: {
    measure_temperature: { value: temperature, lastUpdated: STAMP },
    measure_humidity: { value: 40, lastUpdated: STAMP },
  },
  available: true, ready: true,
  ...overrides,
});

let put: MockInstance;
const relayWrites = (): unknown[] => put.mock.calls
  .filter(([path]) => path === RELAY_ONOFF).map(([, body]) => (body as { value: unknown }).value);

const start = async (devices: HomeyDeviceLike[], store?: VirtualThermostatStore) => {
  const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
    settings: { deviceTemperatureSources: { relay: 'sensor' } },
  }, undefined, store ? { virtualThermostatStore: store } : undefined);
  await initWithLiveFeed(transport);
  await seedTransportDevices(transport, devices);
  await settleLiveFeed();
  return transport;
};

const on = { value: true, setable: true, getable: true, lastUpdated: STAMP };
const heating = (overrides: Partial<HomeyDeviceLike> = {}) => relay({
  capabilitiesObj: { ...relay().capabilitiesObj, onoff: on }, ...overrides,
});

describe('an on/off load on an external temperature sensor', () => {
  beforeEach(() => {
    put = vi.spyOn(mockHomeyInstance.api, 'put').mockResolvedValue(undefined);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('reads as a thermostat with the sensor\'s temperature, the relay\'s power and its on/off', async () => {
    const transport = await start([heating(), sensor(19)]);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({
      deviceClass: 'thermostat', deviceType: 'temperature', available: true, binaryControl: { on: true },
      temperature: { currentTemperature: 19, target: { value: 21 } }, measuredPowerSource: 'measure_power',
      capabilities: ['measure_power', 'meter_power', 'onoff', 'target_temperature', 'measure_temperature'],
    });
    expect(relayWrites()).toEqual([]);
  });

  it('keeps a socket relay\'s own class', async () => {
    const transport = await start([heating({ class: 'socket' }), sensor(19)]);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({
      deviceClass: 'socket', deviceType: 'temperature', binaryControl: { on: true },
      temperature: { currentTemperature: 19, target: { value: 21 } },
    });
  });

  it('starts off when the relay is off, and leaves the relay off', async () => {
    const transport = await start([relay(), sensor(19)]);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: false } });
    expect(relayWrites()).toEqual([]);
  });

  it('switches the relay off at the target and on again below the band', async () => {
    const transport = await start([heating(), sensor(19)]);
    await emitCapability('sensor', 'measure_temperature', 20.8);
    expect(relayWrites()).toEqual([]);
    await emitCapability('sensor', 'measure_temperature', 21);
    expect(relayWrites()).toEqual([false]);
    await emitCapability('sensor', 'measure_temperature', 20.6);
    expect(relayWrites()).toEqual([false]);
    await emitCapability('sensor', 'measure_temperature', 20.4);
    expect(relayWrites()).toEqual([false, true]);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({
      binaryControl: { on: true }, temperature: { currentTemperature: 20.4 },
    });
  });

  it('takes PELS\'s setpoint and switch, writing only the relay', async () => {
    const transport = await start([heating(), sensor(22)]);
    expect(relayWrites()).toEqual([false]);
    await transport.setCapability('relay', 'target_temperature', 23);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ temperature: { target: { value: 23 } } });
    expect(relayWrites()).toEqual([false, true]);
    await transport.setCapability('relay', 'onoff', false);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: false } });
    expect(relayWrites()).toEqual([false, true, false]);
    expect(put.mock.calls.some(([path]) => String(path).endsWith('/target_temperature'))).toBe(false);
  });

  it('takes a water heater setpoint on a tank probe', async () => {
    const transport = await start([heating({ class: 'socket' }), sensor(52)]);
    await transport.setCapability('relay', 'target_temperature', 75);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({
      binaryControl: { on: true }, temperature: { currentTemperature: 52, target: { value: 75 } },
    });
    await emitCapability('sensor', 'measure_temperature', 75);
    expect(relayWrites().at(-1)).toBe(false);
  });

  it('fails a stop the relay refuses and stays on, as a real thermostat answers', async () => {
    const transport = await start([heating(), sensor(19)]);
    const refusal = new HomeyHttpStatusError(400, 'Switching off is disabled in the device settings');
    put.mockImplementation(async (path: string) => { if (path === RELAY_ONOFF) throw refusal; });
    await expect(transport.setCapability('relay', 'onoff', false)).rejects.toBe(refusal);
    expect(relayWrites()).toEqual([false]);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: true } });
    // The loop does not retry a stop the caller was told failed: the thermostat is still on.
    await emitCapability('sensor', 'measure_temperature', 19.5);
    expect(relayWrites()).toEqual([false]);
  });

  it('fails a setback the relay refuses and keeps the previous target', async () => {
    const transport = await start([heating(), sensor(20)]);
    put.mockImplementation(async (path: string) => {
      if (path === RELAY_ONOFF) throw new HomeyHttpStatusError(500, 'Relay unreachable');
    });
    await expect(transport.setCapability('relay', 'target_temperature', 18)).rejects.toThrow('Relay unreachable');
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({
      binaryControl: { on: true }, temperature: { target: { value: 21 } },
    });
  });

  it('answers a write that needs no relay switch without writing the relay', async () => {
    const transport = await start([heating(), sensor(19)]);
    put.mockRejectedValue(new HomeyHttpStatusError(500, 'Relay unreachable'));
    await transport.setCapability('relay', 'target_temperature', 22);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ temperature: { target: { value: 22 } } });
    expect(relayWrites()).toEqual([]);
  });

  it('answers a stop with the refusal of the loop\'s own switch off that was already on its way', async () => {
    let refuse: ((error: Error) => void) | undefined;
    const transport = await start([heating(), sensor(19)]);
    put.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { refuse = reject; }));
    await emitCapability('sensor', 'measure_temperature', 21.5);
    expect(relayWrites()).toEqual([false]);
    const stop = transport.setCapability('relay', 'onoff', false);
    refuse?.(new HomeyHttpStatusError(400, 'Switching off is disabled'));
    await expect(stop).rejects.toThrow('Switching off is disabled');
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: true } });
    // The loop's own switch keeps its own retry a minute later; the write sends nothing more now.
    expect(relayWrites()).toEqual([false]);
  });

  it('applies a stop whose relay switch went unanswered once that switch echoes', async () => {
    const transport = await start([heating(), sensor(19)]);
    put.mockImplementationOnce(async () => { throw new HomeyRequestTimeoutError('PUT', 'onoff'); });
    await expect(transport.setCapability('relay', 'onoff', false)).rejects.toThrow('timed out');
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: true } });
    const [, body] = put.mock.calls.find(([path]) => path === RELAY_ONOFF) ?? [];
    // The switch landed after all: its echo is the owner's own, and the stop takes effect with it.
    await emitCapability('relay', 'onoff', false, (body as { transactionId: string }).transactionId);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: false } });
    expect(relayWrites()).toEqual([false]);
  });

  it('keeps the thermostat as it was when an unanswered relay switch never lands', async () => {
    const transport = await start([heating(), sensor(19)]);
    put.mockImplementationOnce(async () => { throw new HomeyRequestTimeoutError('PUT', 'onoff'); });
    await expect(transport.setCapability('relay', 'onoff', false)).rejects.toThrow('timed out');
    await emitCapability('sensor', 'measure_temperature', 19.2);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: true } });
    expect(relayWrites()).toEqual([false]);
  });

  it('keeps a switch from elsewhere that came while a new target waited for the relay', async () => {
    let answer: (() => void) | undefined;
    const transport = await start([heating(), sensor(22)]);
    expect(relayWrites()).toEqual([false]);
    put.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }));
    const raise = transport.setCapability('relay', 'target_temperature', 23);
    await emitCapability('relay', 'onoff', false, 'wall-switch');
    answer?.();
    await raise;
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({
      binaryControl: { on: false }, temperature: { target: { value: 23 } },
    });
    expect(relayWrites()).toEqual([false, true, false]);
  });

  it('follows readings that came while a refused setback waited for the relay', async () => {
    let refuse: ((error: Error) => void) | undefined;
    const transport = await start([heating(), sensor(20)]);
    put.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { refuse = reject; }));
    const setback = transport.setCapability('relay', 'target_temperature', 18);
    await emitCapability('sensor', 'measure_temperature', 22);
    expect(relayWrites()).toEqual([false]);
    refuse?.(new HomeyHttpStatusError(500, 'Relay unreachable'));
    await expect(setback).rejects.toThrow('Relay unreachable');
    // The thermostat keeps 21 °C, and the room is past it: the loop switches off on its own.
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ temperature: { target: { value: 21 } } });
    expect(relayWrites()).toEqual([false, false]);
  });

  it('turns the thermostat off and on with the relay when it is switched elsewhere', async () => {
    const transport = await start([heating(), sensor(19)]);
    await emitCapability('relay', 'onoff', false);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: false } });
    await emitCapability('relay', 'onoff', true);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: true } });
    expect(relayWrites()).toEqual([]);
  });

  it('does not read its own relay switch as a switch from elsewhere', async () => {
    const transport = await start([heating(), sensor(19)]);
    await emitCapability('sensor', 'measure_temperature', 21.5);
    const [, body] = put.mock.calls.find(([path]) => path === RELAY_ONOFF) ?? [];
    await emitCapability('relay', 'onoff', false, (body as { transactionId: string }).transactionId);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: true } });
  });

  it('does not read the relay\'s own report of the loop\'s switch as a switch from elsewhere', async () => {
    const transport = await start([heating(), sensor(19)]);
    await emitCapability('sensor', 'measure_temperature', 21.5);
    expect(relayWrites()).toEqual([false]);
    await emitCapability('relay', 'onoff', false, 'device-report');
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: true } });
    await emitCapability('sensor', 'measure_temperature', 20);
    expect(relayWrites()).toEqual([false, true]);
  });

  it('takes the echoes of two overlapping relay switches as its own', async () => {
    let answer: (() => void) | undefined;
    put.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }));
    const transport = await start([heating(), sensor(19)]);
    await emitCapability('sensor', 'measure_temperature', 21.5);
    await transport.setCapability('relay', 'target_temperature', 23);
    expect(relayWrites()).toEqual([false, true]);
    const ids = put.mock.calls.filter(([path]) => path === RELAY_ONOFF)
      .map(([, body]) => (body as { transactionId: string }).transactionId);
    await emitCapability('relay', 'onoff', false, ids[0]);
    await emitCapability('relay', 'onoff', true, ids[1]);
    answer?.();
    await settleLiveFeed();
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: true } });
    expect(relayWrites()).toEqual([false, true]);
  });

  it('follows a switch elsewhere that only a full read shows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-29T10:00:00Z'));
    try {
      const transport = await start([heating(), sensor(19)]);
      await seedTransportDevices(transport, [relay(), sensor(19)]);
      expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ binaryControl: { on: false } });
      expect(relayWrites()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forgets the thermostat when its sensor is removed', async () => {
    const store = createVirtualThermostatStore(openUserdataDatabase(IN_MEMORY_DATABASE));
    const sources: Record<string, string> = { relay: 'sensor' };
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {
      settings: { deviceTemperatureSources: sources },
    }, undefined, { virtualThermostatStore: store });
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [heating(), sensor(19)]);
    await transport.setCapability('relay', 'target_temperature', 18);
    delete sources.relay;
    await seedTransportDevices(transport, [heating(), sensor(19)]);
    // A light without a sensor is not one PELS lists, as before the sensor was chosen.
    expect(transport.getSnapshotByDeviceId('relay')).toBeUndefined();
    expect(store.load().has('relay')).toBe(false);
  });

  it('turns the relay off and the thermostat unavailable while the sensor is unavailable', async () => {
    const transport = await start([heating(), sensor(19)]);
    emitDeviceUpdate(sensor(19, { available: false }));
    await settleLiveFeed();
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ available: false });
    expect(relayWrites()).toEqual([false]);
  });

  it('keeps its setpoint across a restart', async () => {
    const store = createVirtualThermostatStore(openUserdataDatabase(IN_MEMORY_DATABASE));
    const first = await start([heating(), sensor(19)], store);
    await first.setCapability('relay', 'target_temperature', 18);
    const second = await start([heating(), sensor(19)], store);
    expect(second.getSnapshotByDeviceId('relay')).toMatchObject({ temperature: { target: { value: 18 } } });
  });

  it('leaves a device without a sensor as Homey lists it', async () => {
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [relay({ class: 'socket' }), sensor(19)]);
    expect(transport.getSnapshotByDeviceId('relay')).toMatchObject({ deviceType: 'onoff' });
    expect(relayWrites()).toEqual([]);
  });

  it('offers the room sensors to an on/off device without a setpoint, and shows the chosen one', async () => {
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [relay(), relay({ id: 'second-relay' }), sensor(19)]);
    const setup = transport.readDevicePowerSetup();
    expect(setup?.devices.filter(({ temperatureSource }) => temperatureSource)
      .map(({ id, temperatureSource }) => ({ id, temperatureSource }))).toEqual([
      { id: 'relay', temperatureSource: { sourceId: null, usedAsSensor: false } },
      { id: 'second-relay', temperatureSource: { sourceId: null, usedAsSensor: false } },
    ]);
    expect(setup?.temperatureSensorsByHome).toEqual({ main: [{
      id: 'sensor', name: 'Kitchen sensor', available: true, temperatureC: 19,
      temperatureChangedAtMs: Date.parse(STAMP),
    }] });
    const bound = (await start([heating(), sensor(19)])).readDevicePowerSetup()?.devices
      .find(({ id }) => id === 'relay');
    expect(bound).toMatchObject({ temperatureSource: { sourceId: 'sensor' } });
  });

  it('groups room sensors by their resolved home and omits unassigned sensors', async () => {
    const homes: Record<string, string> = { relay: 'main', sensor: 'main', annex: 'annex' };
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger, {}, undefined, {
      externalPower: {
        settings: { devicePowerSources: {}, managedDevices: {}, isMeteringSocketReserved: () => false,
          isMainFusePhaseMeter: () => false },
        resolveHome: (id) => homes[id],
      },
    });
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [
      relay(), sensor(19), sensor(20, { id: 'annex' }), sensor(21, { id: 'unassigned' }),
    ]);
    const catalogs = transport.readDevicePowerSetup()?.temperatureSensorsByHome;
    expect(catalogs).toMatchObject({ main: [{ id: 'sensor' }], annex: [{ id: 'annex' }] });
    expect(Object.keys(catalogs ?? {}).sort()).toEqual(['annex', 'main']);
  });

  it('does not offer a sensor without a finite temperature reading', async () => {
    const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
    await initWithLiveFeed(transport);
    await seedTransportDevices(transport, [relay(), sensor(NaN)]);
    const setup = transport.readDevicePowerSetup();
    expect(setup?.devices.find(({ id }) => id === 'relay')?.temperatureSource).toEqual({ sourceId: null, usedAsSensor: false });
    expect(setup?.temperatureSensorsByHome).toEqual({});
  });

  it.each([undefined, 'invalid', new Date(8.64e15).toISOString()])(
    'offers a room sensor without displaying an unusable timestamp (%s)', async (lastUpdated) => {
      const transport = createTestDeviceTransport(mockHomeyInstance as unknown as Homey.App, logger);
      await initWithLiveFeed(transport);
      await seedTransportDevices(transport, [relay(), sensor(19, {
        capabilitiesObj: { measure_temperature: { value: 19, lastUpdated } },
      })]);
      expect(transport.readDevicePowerSetup()?.temperatureSensorsByHome.main).toEqual([
        { id: 'sensor', name: 'Kitchen sensor', available: true, temperatureC: 19 },
      ]);
    },
  );
});

describe('a virtual thermostat write whose relay switch got no answer', () => {
  it('confirms the write with its own transaction id when the switch lands late, never as a switch from elsewhere', async () => {
    const relayAnswers: Array<() => Promise<void>> = [
      async () => { throw new HomeyRequestTimeoutError('PUT', 'onoff'); },
    ];
    const sentIds: string[] = [];
    const owner = new ExternalTemperatureSensors(
      {
        deviceTemperatureSources: { relay: 'sensor' }, getDeviceDriverIdOverride: () => undefined,
        isRoomSensorInUse: (id) => id === 'sensor',
      },
      createVirtualThermostatStore(openUserdataDatabase(IN_MEMORY_DATABASE)),
      async (_deviceId, _on, transactionId) => { sentIds.push(transactionId); await (relayAnswers.shift() ?? (async () => {}))(); },
      undefined,
      getLogger('devices'),
    );
    const forwarded: Array<{ capabilityId: string; value: unknown; transactionId: string | undefined }> = [];
    owner.connect(() => {}, (_deviceId, capabilityId, value, transactionId) => {
      forwarded.push({ capabilityId, value, transactionId });
    });
    owner.readDevices([heating(), sensor(19)]);

    await expect(owner.write('relay', 'onoff', false, 'pels-stop')).rejects.toThrow('timed out');
    expect(forwarded).toEqual([]);

    owner.handleCapabilityUpdate('relay', 'onoff', false, sentIds[0]);
    expect(forwarded).toEqual([{ capabilityId: 'onoff', value: false, transactionId: 'pels-stop' }]);
  });
});
