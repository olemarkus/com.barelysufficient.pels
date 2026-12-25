/**
 * The Namron Z-Wave thermostat 16A holds no setpoint below 0.5 °C, while Homey
 * advertises 0 to 40 °C and the thermostat uses 0 for off. A target it reports
 * below 0.5 °C is not a reading: whether it arrives as a live capability report
 * or in a whole-device read, the last accepted target stays, nothing is saved
 * as a mode target, and a later valid report is read as usual. Driven through
 * the app on the mock Homey SDK, with frames on the live feed's socket.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockHomeyInstance, resetMockHomey, setMockDrivers, MockDevice, MockDriver } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { connectLiveFeed, emitCapability, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import { drainPending } from '../utils/asyncDrain';

const deviceId = 'floor-1';
const NAMRON = { ownerUri: 'homey:app:net.filllip-namron', driverId: 'homey:app:net.filllip-namron:4512757' };
const OTHER = { ownerUri: 'homey:app:com.example.thermostat', driverId: 'homey:app:com.example.thermostat:floor' };
const capabilities = ['onoff', 'measure_power', 'measure_temperature', 'target_temperature'];

type Identity = typeof NAMRON;
let logs: LoggerCapture | undefined;
const modeUpdates = () => logs?.findEvents('observed_temperature_mode_updated') ?? [];

// A whole-device read as Homey sends it on `device.update`: every value dated now.
const deviceUpdate = (identity: Identity, target: number) => {
  const lastUpdated = new Date().toISOString();
  return { ...HOMEY_DEVICE_FIELDS, ...identity,
    id: deviceId, name: 'Hall floor', class: 'thermostat', capabilities,
    capabilitiesObj: {
      onoff: { id: 'onoff', value: true, lastUpdated },
      measure_power: { id: 'measure_power', value: 0, lastUpdated },
      measure_temperature: { id: 'measure_temperature', value: 21, lastUpdated },
      target_temperature: {
        id: 'target_temperature', value: target, units: '°C', min: 0, max: 40, step: 0.5, lastUpdated,
      },
    },
  };
};

async function start(identity: Identity, target: number) {
  const device = new MockDevice(deviceId, 'Hall floor', capabilities, 'thermostat');
  device.setDriverIdentity(identity);
  await device.setCapabilityValue('onoff', true);
  await device.setCapabilityValue('measure_power', 0);
  await device.setCapabilityValue('measure_temperature', 21);
  await device.setCapabilityValue('target_temperature', target);
  setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
  for (const [key, value] of Object.entries({
    power_source: 'flow', capacity_limit_kw: 10, capacity_margin_kw: 0, capacity_dry_run: false,
    operating_mode: 'Home',
    controllable_devices: { [deviceId]: true }, managed_devices: { [deviceId]: true },
    mode_device_targets: { Home: { [deviceId]: 22 } },
    temperature_control_modes: { [deviceId]: 'update_mode' },
  })) mockHomeyInstance.settings.set(key, value);
  connectLiveFeed();
  const app = createApp({ preserveStartupRestoreStabilization: true });
  await app.onInit();
  await vi.advanceTimersByTimeAsync(30_000);
  // The app installs its own root logger at start; capture what it logs from here.
  logs = captureLogger();
  return { app, device };
}

type App = Awaited<ReturnType<typeof start>>['app'];

const snapshotTarget = (app: App) => {
  const temperature = app.deviceManager!.getSnapshotByDeviceId(deviceId)?.temperature;
  return temperature?.target.value;
};
const homeTarget = () => (
  (mockHomeyInstance.settings.get('mode_device_targets') as Record<string, Record<string, number>>).Home?.[deviceId]
);

describe('a Namron thermostat reporting a 0 °C target', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'] });
    vi.setSystemTime(Date.UTC(2026, 2, 10, 12));
    resetMockHomey();
    logs = undefined;
  });
  afterEach(async () => { logs?.restore(); await cleanupApps(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('keeps the accepted target and the mode target on a live 0 °C report, and reads the next one as usual', async () => {
    const { app, device } = await start(NAMRON, 22);
    expect(snapshotTarget(app)).toBe(22);
    expect(app.deviceManager!.getSnapshotByDeviceId(deviceId)?.targets[0]?.min).toBe(0.5);

    await device.setCapabilityValue('target_temperature', 0);
    await emitCapability(deviceId, 'target_temperature', 0);
    await drainPending();
    expect(snapshotTarget(app)).toBe(22);
    expect(homeTarget()).toBe(22);
    expect(modeUpdates()).toEqual([]);

    await device.setCapabilityValue('target_temperature', 21);
    await emitCapability(deviceId, 'target_temperature', 21);
    await drainPending();
    expect(snapshotTarget(app)).toBe(21);
    expect(homeTarget()).toBe(21);
    expect(modeUpdates()).toEqual([expect.objectContaining({ deviceId, temperature: 21 })]);
  });

  it('withholds a 0 °C target in a whole-device read and saves nothing', async () => {
    const { app } = await start(NAMRON, 22);
    emitDeviceUpdate(deviceUpdate(NAMRON, 0));
    await drainPending();
    const snapshot = app.deviceManager!.getSnapshotByDeviceId(deviceId);
    expect(snapshot?.binaryCapabilityId).toBe('onoff');
    expect(snapshot?.temperature).toBeUndefined();
    expect(homeTarget()).toBe(22);

    emitDeviceUpdate(deviceUpdate(NAMRON, 21));
    await drainPending();
    expect(snapshotTarget(app)).toBe(21);
    expect(homeTarget()).toBe(22);
    expect(modeUpdates()).toEqual([]);
  });

  it('keeps a thermostat that starts on 0 °C, withholds its target until a valid report and adopts nothing', async () => {
    const { app, device } = await start(NAMRON, 0);
    const snapshot = app.deviceManager!.getSnapshotByDeviceId(deviceId);
    expect(snapshot).toBeDefined();
    expect(snapshot?.binaryCapabilityId).toBe('onoff');
    expect(snapshot?.temperature).toBeUndefined();

    await device.setCapabilityValue('target_temperature', 21);
    await emitCapability(deviceId, 'target_temperature', 21);
    await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(snapshotTarget(app)).toBe(21);
    expect(homeTarget()).toBe(22);
    expect(modeUpdates()).toEqual([]);
  });

  it('still saves a 0 °C target another thermostat reports', async () => {
    const { app } = await start(OTHER, 22);
    await emitCapability(deviceId, 'target_temperature', 0);
    await drainPending();
    expect(snapshotTarget(app)).toBe(0);
    expect(homeTarget()).toBe(0);
    expect(modeUpdates()).toEqual([
      expect.objectContaining({ deviceId, temperature: 0 }),
    ]);
  });
});
