// SDK-boundary e2e for heatpump (thermostat-class) capacity control.
//
// Nothing internal is mocked. Power enters through the real Homey Energy poll
// (`api.get('manager/energy/live')` — the SDK seam), drives the real capacity guard +
// planner + executor, and the only thing asserted is what PELS writes back through the
// SDK (`api.put` device-capability commands). No plan/target snapshot reads, no
// capacity-pace override.
//
// Counterpart to test/integration/heatpumpDevices.integration.test.ts, which keeps the
// power-estimation classification cases (no externally observable effect).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { mockHomeyInstance, resetMockHomey, setMockDrivers, MockDevice, MockDriver } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { connectLiveFeed, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  TEMPERATURE_CONTROL_DISABLED_DEVICES,
} from '../../lib/utils/settingsKeys';
import { drainUntilCalledWith } from '../utils/asyncDrain';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const cap = (deviceId: string, capability: string) =>
  `manager/devices/device/${deviceId}/capability/${capability}`;

const buildHeatpumpDevice = async (targetTemperature: number, powerW: number, extraCapabilities: string[] = []) => {
  const device = new MockDevice(
    'heatpump-a',
    'Hallway Heatpump',
    ['onoff', 'target_temperature', 'measure_temperature', 'measure_power', 'meter_power', 'thermostat_mode', ...extraCapabilities],
    'heatpump',
  );
  await device.setCapabilityValue('onoff', true);
  await device.setCapabilityValue('measure_power', powerW);
  await device.setCapabilityValue('meter_power', 100);
  await device.setCapabilityValue('thermostat_mode', 'heat');
  await device.setCapabilityValue('target_temperature', targetTemperature);
  await device.setCapabilityValue('measure_temperature', 21);
  return device;
};

// Drive total home power through the real Homey Energy poll: stub the SDK wire path
// (`manager/energy/live`), not the transport helper, so the real query path runs.
const reportHomePower = (initialTotalW: number): ((totalW: number) => void) => {
  let totalW = initialTotalW;
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: totalW } }] };
    }
    return originalGet(path);
  });
  return (nextTotalW) => {
    totalW = nextTotalW;
  };
};

const enableCapacity = (limitKw: number) => {
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, limitKw);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set('controllable_devices', { 'heatpump-a': true });
  mockHomeyInstance.settings.set('managed_devices', { 'heatpump-a': true });
};

describe('Heatpump capacity control (SDK-boundary e2e)', () => {
  beforeEach(() => {
    // 'Date' and 'performance' MUST be faked: the plan-rebuild scheduler reads
    // the monotonic clock and the rest of the app reads Date. Either left real
    // runs on real time against the fake timers and strands the rebuild.
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(Date.UTC(2026, 0, 15, 12, 0, 0));
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['ordinary', 'custom power mode', 'malformed meter'] as const)(
    'keeps temperature capacity control with %s fields when home power exceeds the limit', async (shape) => {
    const device = await buildHeatpumpDevice(22, 2000, shape === 'custom power mode' ? ['target_power_mode'] : []);
    if (shape === 'custom power mode') {
      device.setDriverIdentity({ driverUri: 'homey:app:com.toshiba', driverId: 'ac' });
      await device.setCapabilityValue('target_power_mode', 'Power 100%');
    }
    if (shape === 'malformed meter') await device.setCapabilityValue('meter_power', 'invalid');
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    enableCapacity(1);
    mockHomeyInstance.settings.set('overshoot_behaviors', {
      'heatpump-a': { action: 'set_temperature', temperature: 15 },
    });
    reportHomePower(5000);

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntilCalledWith(putSpy, cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(15));

    expect(putSpy).toHaveBeenCalledWith(cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(15));
    const turnedOff = putSpy.mock.calls.some(
      ([path]) => typeof path === 'string' && path.endsWith('/capability/onoff'),
    );
    expect(turnedOff).toBe(false);
  });

  it.each([
    { source: 'a saved schedule', destination: 'Home' },
    { source: 'a Flow', destination: 'Comfort' },
  ])(
    'prepares a mode from $source and hands off with the mode tag', async ({ source, destination }) => {
    vi.setSystemTime(Date.UTC(2026, 0, 15, 9, 59));
    const device = await buildHeatpumpDevice(17, 500);
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    enableCapacity(10);
    mockHomeyInstance.settings.set('price_optimization_enabled', false);
    mockHomeyInstance.settings.set('operating_mode', 'Night');
    mockHomeyInstance.settings.set('temperature_control_modes', { 'heatpump-a': 'update_mode' });
    mockHomeyInstance.settings.set('mode_device_targets', {
      Night: { 'heatpump-a': 17 }, [destination]: { 'heatpump-a': 22 },
    });
    if (source === 'a saved schedule') {
      mockHomeyInstance.settings.set('schedule.morning', {
        id: 'morning', name: 'Morning', enabled: true, at: '13:00',
        repeat: { type: 'once', date: '2026-01-15' }, condition: { type: 'include', modes: ['Night'] },
        action: { type: 'mode', mode: destination, prepare: true },
      });
    }
    reportHomePower(500);
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    const targetPath = cap('heatpump-a', 'target_temperature');

    const app = createApp();
    await app.onInit();
    const { flow } = mockHomeyInstance;
    const isPreparing = flow._conditionCardListeners.is_preparing_operating_mode;
    const started = () => flow._triggerCardTriggers.mode_preparation_started ?? [];
    const finished = () => flow._triggerCardTriggers.mode_preparation_finished ?? [];
    if (source === 'a Flow') {
      const prepareMode = mockHomeyInstance.flow._actionCardListeners.prepare_operating_mode;
      await expect(prepareMode({ mode: { id: destination, name: destination }, ready_by: '13:00' }))
        .resolves.toBe(true);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(isPreparing({ mode: destination })).resolves.toBe(false);
    expect(started()).toEqual([]);
    expect(putSpy).not.toHaveBeenCalledWith(targetPath, pelsCapabilityWrite(22));
    const unscoped = await api.ui_devices({ homey: app.homey });
    expect(unscoped.schedules).not.toHaveProperty('data.preparationPlan');
    const ignoredQuery = await api.ui_devices({ homey: app.homey, query: { modePreparation: ['next'] } });
    expect(ignoredQuery).toEqual(unscoped);
    const preview = () => api.ui_devices({ homey: app.homey, query: { modePreparation: 'next' } });
    const initialPreview = await preview();
    expect(Object.keys(initialPreview)).toEqual(['schedules']);
    expect(initialPreview.schedules).toMatchObject({
      ok: true, data: { preparationPlan: {
        state: 'ready', currentMode: 'Night', destinationMode: destination,
        devices: [{ deviceId: 'heatpump-a', fromC: 17, targetC: 22, state: 'estimated' }],
      } },
    });

    await vi.advanceTimersByTimeAsync(90_000);
    await drainUntilCalledWith(putSpy, targetPath, pelsCapabilityWrite(22));
    expect(putSpy).toHaveBeenCalledWith(targetPath, pelsCapabilityWrite(22));
    await expect(isPreparing({ mode: { id: destination.toLowerCase() } })).resolves.toBe(true);
    await expect(isPreparing({ mode: 'Night' })).resolves.toBe(false);
    expect(started()).toEqual([{ tokens: { mode: destination }, state: {} }]);
    expect(finished()).toEqual([]);
    expect(mockHomeyInstance.settings.get('operating_mode')).toBe('Night');
    expect((await preview()).schedules).toMatchObject({
      ok: true, data: { preparationPlan: { devices: [{ deviceId: 'heatpump-a', state: 'preparing' }] } },
    });
    const reason = () => app.planService?.getLatestPlanSnapshotForUi()?.devices
      ?.find((candidate) => candidate.id === 'heatpump-a')?.status.reason?.text;
    expect(reason()).toBe(`Getting ready for ${destination} at 13:00`);
    expect(mockHomeyInstance.settings.get('mode_device_targets')).toEqual({
      Night: { 'heatpump-a': 17 }, [destination]: { 'heatpump-a': 22 },
    });
    putSpy.mockClear();

    vi.setSystemTime(Date.UTC(2026, 0, 15, 11, 59, 55));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mockHomeyInstance.settings.get('operating_mode')).toBe(destination);
    await expect(isPreparing({ mode: destination })).resolves.toBe(false);
    expect(started()).toHaveLength(1);
    expect(finished()).toEqual([{ tokens: { mode: destination }, state: {} }]);
    expect(reason()).not.toBe(`Getting ready for ${destination} at 13:00`);
    expect(putSpy).not.toHaveBeenCalledWith(targetPath, pelsCapabilityWrite(17));
    expect(app.readSchedules()).toMatchObject({
      ok: true, data: { entries: [{ lastResult: 'Mode changed. The device was below its target.' }] },
    });
  });

  it('limits a cooling unit by RAISING its target to the cooling limit, and resumes it back down', async () => {
    // Handing a cooling unit its heating limit (16) would make the compressor
    // work harder. While it reports that it is cooling, PELS raises it to the
    // cooling limit instead, and resuming is the move back DOWN to the mode
    // target — the move a heater-shaped reading would take for a deeper limit.
    const device = await buildHeatpumpDevice(22, 2000);
    await device.setCapabilityValue('thermostat_mode', 'cool');
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    enableCapacity(1);
    mockHomeyInstance.settings.set('operating_mode', 'Home');
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'heatpump-a': 22 } });
    mockHomeyInstance.settings.set('overshoot_behaviors', {
      'heatpump-a': { action: 'set_temperature', temperature: 16, coolingTemperature: 28 },
    });
    const setHomePower = reportHomePower(5000);
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntilCalledWith(putSpy, cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(28));

    expect(putSpy).not.toHaveBeenCalledWith(cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(16));
    expect(putSpy).not.toHaveBeenCalledWith(cap('heatpump-a', 'onoff'), pelsCapabilityWrite(false));
    putSpy.mockClear();

    // Past the 60 s limit cooldown before relieving, as the heater scenario
    // below is: the resume is now recorded as one, and a resume this
    // soon after a limit is limited again, for a heater and a cooling unit alike.
    await vi.advanceTimersByTimeAsync(70_000);
    setHomePower(100);
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
    await vi.advanceTimersByTimeAsync(90_000);

    expect(putSpy).toHaveBeenCalledWith(cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(22));
    await expect(device.getCapabilityValue('target_temperature')).resolves.toBe(22);
  });

  it.each(['native', 'overridden', 'override away'] as const)(
    'limits and resumes Nibe Live Heating with a %s Main identity', async (identity) => {
      const heating = new MockDevice('heatpump-a', 'Nibe Heating', [
        'target_temperature', 'measure_temperature', 'measure_power',
      ], 'thermostat');
      const main = new MockDevice('nibe-main', 'Nibe Main', ['onoff', 'measure_power'], 'heatpump');
      const sensor = new MockDevice('room-sensor', 'Room sensor', ['measure_temperature'], 'sensor');
      const driver = { ownerUri: 'homey:app:com.nibe.local', driverId: 'nibe_s' };
      heating.setDriverIdentity(driver);
      main.setDriverIdentity(identity === 'overridden'
        ? { ownerUri: 'homey:app:com.example.pump', driverId: 'pump' } : driver);
      main.setCapabilityMetadata('onoff', { setable: true });
      await main.setCapabilityValue('onoff', true);
      await main.setCapabilityValue('measure_power', 30);
      await sensor.setCapabilityValue('measure_temperature', 24);
      await heating.setCapabilityValue('target_temperature', 22);
      await heating.setCapabilityValue('measure_power', 2000);
      setMockDrivers({ driverA: new MockDriver('driverA', [heating, main, sensor]) });
      enableCapacity(1);
      mockHomeyInstance.settings.set('managed_devices', { 'heatpump-a': true, 'nibe-main': true });
      mockHomeyInstance.settings.set('controllable_devices', { 'heatpump-a': true, 'nibe-main': true });
      mockHomeyInstance.settings.set('device_temperature_sources', { 'nibe-main': 'room-sensor' });
      if (identity !== 'native') {
        mockHomeyInstance.settings.set('device_driver_overrides', {
          'nibe-main': identity === 'overridden'
            ? 'homey:app:com.nibe.local:nibe_s' : 'homey:app:no.adax.smart-heater.homey-app:heater-wt',
        });
      }
      mockHomeyInstance.settings.set('flow_reported_device_capabilities', {
        'nibe-main': { onoff: { value: true, source: 'flow', reportedAt: Date.now() } },
      });
      mockHomeyInstance.settings.set('operating_mode', 'Home');
      mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'heatpump-a': 22 } });
      mockHomeyInstance.settings.set('overshoot_behaviors', {
        'heatpump-a': { action: 'set_temperature', temperature: 16 },
      });
      const setHomePower = reportHomePower(5000);
      const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
      const targetPath = cap('heatpump-a', 'target_temperature');

      const app = createApp();
      await app.onInit();
      await vi.advanceTimersByTimeAsync(10_000);
      await drainUntilCalledWith(putSpy, targetPath, pelsCapabilityWrite(16));
      const { devices } = await api.ui_devices({ homey: app.homey });
      expect(devices.find((device) => device.id === 'heatpump-a')).toMatchObject({ deviceType: 'temperature' });
      expect(devices.find((device) => device.id === 'nibe-main')).toBeUndefined();

      await vi.advanceTimersByTimeAsync(70_000);
      setHomePower(100);
      mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
      await vi.advanceTimersByTimeAsync(90_000);

      expect(putSpy).toHaveBeenCalledWith(targetPath, pelsCapabilityWrite(22));
      expect(putSpy.mock.calls.filter(([path]) => path.startsWith('manager/devices/device/nibe-main/'))).toEqual([]);
      expect(mockHomeyInstance.settings.get('device_temperature_sources')).toEqual({ 'nibe-main': 'room-sensor' });
    },
  );

  it('holds a cooling unit whose limit would add demand where it is when the meter goes silent', async () => {
    // The owner's cooling limit (20) sits BELOW the unit's cooling target (24):
    // writing it would make the compressor work harder. With the meter silent
    // past the shed timeout, PELS sheds everything it controls — the plug turns
    // off — but the cooling unit is held at 24, never moved to its limit.
    const device = await buildHeatpumpDevice(24, 2000);
    await device.setCapabilityValue('thermostat_mode', 'cool');
    const plug = new MockDevice('plug-a', 'Plug', ['onoff', 'measure_power'], 'socket');
    await plug.setCapabilityValue('onoff', true);
    await plug.setCapabilityValue('measure_power', 500);
    setMockDrivers({ driverA: new MockDriver('driverA', [device, plug]) });
    enableCapacity(10);
    mockHomeyInstance.settings.set('controllable_devices', { 'heatpump-a': true, 'plug-a': true });
    mockHomeyInstance.settings.set('managed_devices', { 'heatpump-a': true, 'plug-a': true });
    mockHomeyInstance.settings.set('operating_mode', 'Home');
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'heatpump-a': 24 } });
    mockHomeyInstance.settings.set('overshoot_behaviors', {
      'heatpump-a': { action: 'set_temperature', temperature: 16, coolingTemperature: 20 },
    });
    let meterReports = true;
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
      if (path === 'manager/energy/live') {
        return { items: meterReports ? [{ type: 'cumulative', id: 'meter-main', values: { W: 2500 } }] : [] };
      }
      return originalGet(path);
    });
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(putSpy).not.toHaveBeenCalledWith(cap('plug-a', 'onoff'), pelsCapabilityWrite(false));

    meterReports = false;
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    await drainUntilCalledWith(putSpy, cap('plug-a', 'onoff'), pelsCapabilityWrite(false));

    expect(putSpy).not.toHaveBeenCalledWith(cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(20));
    await expect(device.getCapabilityValue('target_temperature')).resolves.toBe(24);
  });

  it('applies the mode setpoint by writing target_temperature on the configured operating mode', async () => {
    const device = await buildHeatpumpDevice(22, 0);
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set('controllable_devices', { 'heatpump-a': true });
    mockHomeyInstance.settings.set('managed_devices', { 'heatpump-a': true });
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'heatpump-a': 20 } });

    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();
    await drainUntilCalledWith(putSpy, cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(20));

    expect(putSpy).toHaveBeenCalledWith(cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(20));
  });

  it('uses only on/off capacity control when temperature control is disabled', async () => {
    const device = await buildHeatpumpDevice(22, 2000);
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    enableCapacity(1);
    mockHomeyInstance.settings.set(TEMPERATURE_CONTROL_DISABLED_DEVICES, { 'heatpump-a': true });
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'heatpump-a': 20 } });
    mockHomeyInstance.settings.set('overshoot_behaviors', {
      'heatpump-a': { action: 'set_temperature', temperature: 15 },
    });
    reportHomePower(5000);
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntilCalledWith(putSpy, cap('heatpump-a', 'onoff'), pelsCapabilityWrite(false));

    const targetWrites = putSpy.mock.calls.filter(
      ([path]) => typeof path === 'string' && path.includes('/capability/target_temperature'),
    );
    expect(targetWrites).toEqual([]);
    await expect(device.getCapabilityValue('target_temperature')).resolves.toBe(22);
  });

  it('revokes temperature writes immediately when disabled while the app is running', async () => {
    const device = await buildHeatpumpDevice(22, 2000);
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    enableCapacity(1);
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'heatpump-a': 20 } });
    mockHomeyInstance.settings.set('overshoot_behaviors', {
      'heatpump-a': { action: 'set_temperature', temperature: 15 },
    });
    const setHomePower = reportHomePower(0);
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();
    await drainUntilCalledWith(putSpy, cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(20));
    putSpy.mockClear();

    mockHomeyInstance.settings.set(TEMPERATURE_CONTROL_DISABLED_DEVICES, { 'heatpump-a': true });
    setHomePower(5000);
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntilCalledWith(putSpy, cap('heatpump-a', 'onoff'), pelsCapabilityWrite(false));

    expect(putSpy.mock.calls.some(
      ([path]) => typeof path === 'string' && path.includes('/capability/target_temperature'),
    )).toBe(false);
    await expect(device.getCapabilityValue('target_temperature')).resolves.toBe(20);
  });

  it('keeps limiting by setpoint under manual saving, and does not save a nudge made while limited', async () => {
    // "Save as current mode target" switches off the offsets, not the limit. So
    // under pressure PELS lowers the heater to its limited temperature rather
    // than turning it off — and a temperature the owner sets by hand WHILE it is
    // limited is a reaction to the limit, not a preference: it is not saved, and
    // the executor brings the heater back onto its limit as ordinary drift.
    const device = await buildHeatpumpDevice(24, 2000);
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    enableCapacity(1);
    mockHomeyInstance.settings.set('operating_mode', 'Home');
    mockHomeyInstance.settings.set('temperature_control_modes', { 'heatpump-a': 'update_mode' });
    mockHomeyInstance.settings.set('mode_device_targets', { Home: { 'heatpump-a': 24 } });
    mockHomeyInstance.settings.set('overshoot_behaviors', {
      'heatpump-a': { action: 'set_temperature', temperature: 16 },
    });
    const setHomePower = reportHomePower(5000);
    const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
    connectLiveFeed();
    const app = createApp();
    await app.onInit();
    await vi.advanceTimersByTimeAsync(10_000);
    await drainUntilCalledWith(putSpy, cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(16));
    expect(putSpy).not.toHaveBeenCalledWith(cap('heatpump-a', 'onoff'), pelsCapabilityWrite(false));
    putSpy.mockClear();

    // The owner nudges the limited heater up. The change arrives the way it does
    // in production: as a `device.update` on the live feed, carrying the new
    // target. Not saved; written back on the next cycle the limit cooldown
    // allows (60 s between limit operations). Homey dates every value in the
    // update; the nudge happens now.
    await device.setCapabilityValue('target_temperature', 20);
    const lastUpdated = new Date().toISOString();
    emitDeviceUpdate({ ...HOMEY_DEVICE_FIELDS,
      id: 'heatpump-a', name: 'Hallway Heatpump', class: 'heatpump',
      capabilities: ['onoff', 'target_temperature', 'measure_temperature', 'measure_power', 'meter_power', 'thermostat_mode'],
      capabilitiesObj: {
        onoff: { id: 'onoff', value: true, lastUpdated },
        measure_power: { id: 'measure_power', value: 2000, lastUpdated },
        measure_temperature: { id: 'measure_temperature', value: 21, lastUpdated },
        target_temperature: { id: 'target_temperature', value: 20, lastUpdated, units: '°C' },
        meter_power: { id: 'meter_power', value: 100, lastUpdated },
        thermostat_mode: { id: 'thermostat_mode', value: 'heat', lastUpdated },
      },
    });
    await vi.advanceTimersByTimeAsync(70_000);
    await drainUntilCalledWith(putSpy, cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(16));
    expect(mockHomeyInstance.settings.get('mode_device_targets')).toEqual({ Home: { 'heatpump-a': 24 } });
    putSpy.mockClear();

    setHomePower(100);
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
    await vi.advanceTimersByTimeAsync(90_000);

    expect(putSpy).toHaveBeenCalledWith(cap('heatpump-a', 'target_temperature'), pelsCapabilityWrite(24));
    await expect(device.getCapabilityValue('target_temperature')).resolves.toBe(24);
    expect(mockHomeyInstance.settings.get('mode_device_targets')).toEqual({ Home: { 'heatpump-a': 24 } });
  });
});
