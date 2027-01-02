import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { PER_DEVICE_EXTERNAL_OFF_HOLD_KEY_PREFIX, RESPECT_EXTERNAL_OFF_DEVICES } from '../../lib/utils/settingsKeys';
import { connectLiveFeed, emitDeviceUpdate, settleLiveFeed } from '../helpers/liveFeedSocketHarness';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers, setMockGeolocation } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainUntilCalledWith } from '../utils/asyncDrain';

const BATTERY = 'battery';
const CHARGING_WRITE = 'manager/devices/device/battery/capability/charging_on';
const holdKey = `${PER_DEVICE_EXTERNAL_OFF_HOLD_KEY_PREFIX}${BATTERY}`;

class MockVehicleDevice extends MockDevice {
  override toHomeyApiDevice(): Record<string, unknown> {
    return { ...super.toHomeyApiDevice(), data: { id: 'vehicle' } };
  }
}

function vehicleDevice(role: string, values: Record<string, unknown>): MockDevice {
  const device = new MockVehicleDevice(role, role, Object.keys(values), 'sensor');
  device.setDriverIdentity({ driverId: `homey:app:com.tesla.car:${role}` });
  for (const [capabilityId, value] of Object.entries(values)) device.setActualCapabilityValue(capabilityId, value);
  return device;
}

async function startApp() {
  const battery = vehicleDevice(BATTERY, {
    charging_on: true, charging_state: 'Charging', charging_port_cable: 'IEC', measure_charge_power: 4,
    measure_charge_current: 16, measure_charge_current_max: 16, measure_soc_level: 55,
  });
  const location = vehicleDevice('location', { measure_location_latitude: 60, measure_location_longitude: 10 });
  const car = vehicleDevice('car', { car_state: 'online', car_shift_state: 'P', measure_car_drive_speed: 0 });
  setMockDrivers({ tesla: new MockDriver('tesla', [battery, location, car]) });
  setMockGeolocation(60, 10);
  const settings = mockHomeyInstance.settings;
  settings.set('charging_current_control', { [BATTERY]: { method: 'flow', confirmation: 'vehicle' } });
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set('capacity_limit_kw', 10);
  settings.set('capacity_margin_kw', 0);
  settings.set('capacity_dry_run', false);
  settings.set('operating_mode', 'Home');
  settings.set('controllable_devices', { [BATTERY]: true });
  settings.set('managed_devices', { [BATTERY]: true });
  settings.set(RESPECT_EXTERNAL_OFF_DEVICES, { [BATTERY]: true });

  let homePowerW = 4000;
  const get = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path) => (
    path === 'manager/energy/live'
      ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: homePowerW } }] }
      : get(path)
  ));
  const put = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
  connectLiveFeed();
  const app = createApp();
  await app.onInit();
  await vi.advanceTimersByTimeAsync(30_000);
  await settleLiveFeed();
  const readBattery = async () => {
    const { plan } = await api.ui_plan({ homey: app.homey });
    return plan?.devices?.find((device) => device.id === BATTERY);
  };
  expect(await readBattery()).toMatchObject({ controllable: true, available: true });
  return {
    battery, car, put, putSpy, readBattery,
    setHomePower: (watts: number) => { homePowerW = watts; },
  };
}

function reportStop(battery: MockDevice, state: string) {
  battery.setActualCapabilityValue('charging_state', state, { emitCapabilityEvent: true });
  battery.setActualCapabilityValue('charging_on', false, { emitCapabilityEvent: true });
  battery.setActualCapabilityValue('measure_charge_power', 0, { emitCapabilityEvent: true });
}

describe('Tesla charging at the Homey boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(Date.UTC(2026, 6, 25, 12));
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    setMockGeolocation(59.91, 10.75);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['state first', 'off first', 'repeated off', 'off then device update', 'whole-device update'] as const)(
    'keeps an outside stop off until the car charges again (%s)', async (order) => {
      const { battery, putSpy, readBattery, setHomePower } = await startApp();
      if (order === 'state first') {
        reportStop(battery, 'Stopped');
      } else if (order !== 'whole-device update') {
        battery.setActualCapabilityValue('charging_on', false, { emitCapabilityEvent: true });
        expect(mockHomeyInstance.settings.getKeys()).not.toContain(holdKey);
        await vi.advanceTimersByTimeAsync(100);
        if (order === 'repeated off') {
          battery.setActualCapabilityValue('charging_on', false, { emitCapabilityEvent: true });
          await vi.advanceTimersByTimeAsync(100);
        }
        const emitCapabilityEvent = order !== 'off then device update';
        battery.setActualCapabilityValue('charging_state', 'Stopped', { emitCapabilityEvent });
        battery.setActualCapabilityValue('measure_charge_power', 0, { emitCapabilityEvent });
        if (!emitCapabilityEvent) emitDeviceUpdate(battery.toHomeyApiDevice());
      } else {
        battery.setActualCapabilityValue('charging_on', false);
        battery.setActualCapabilityValue('charging_state', 'Stopped');
        battery.setActualCapabilityValue('measure_charge_power', 0);
        emitDeviceUpdate(battery.toHomeyApiDevice());
      }
      setHomePower(500);
      expect(mockHomeyInstance.settings.get(holdKey)).toBe(true);

      await vi.advanceTimersByTimeAsync(600_000);
      expect(putSpy.mock.calls.filter(([path]) => path === CHARGING_WRITE)).toEqual([]);
      expect((await readBattery())?.status).toMatchObject({
        kind: 'off', reason: { text: 'Turned off elsewhere — turn it on to resume' },
      });

      battery.setActualCapabilityValue('charging_state', 'Charging', { emitCapabilityEvent: true });
      battery.setActualCapabilityValue('charging_on', true, { emitCapabilityEvent: true });
      expect(mockHomeyInstance.settings.getKeys()).not.toContain(holdKey);
    },
  );

  it.each(['Complete', 'Disconnected', 'NoPower', 'Starting', 'Calibrating', 'Unknown'])(
    'starts no outside-off hold when the Tesla reports %s', async (state) => {
      const { battery } = await startApp();
      reportStop(battery, state);
      expect(mockHomeyInstance.settings.getKeys()).not.toContain(holdKey);
    },
  );

  it.each([
    ['Complete', 'The car finished charging'],
    ['Disconnected', 'The car is unplugged'],
  ])('keeps the reason visible after the plan rebuilds for %s', async (state, reason) => {
    const { battery, readBattery, setHomePower } = await startApp();
    reportStop(battery, state);
    setHomePower(500);
    await vi.advanceTimersByTimeAsync(90_000);

    expect(await readBattery()).toMatchObject({
      available: false,
      controllable: false,
      status: { kind: 'idle', reason: { text: reason } },
    });
  });

  it('does not use a Stopped report from before the latest charging ON', async () => {
    const { battery } = await startApp();
    battery.setActualCapabilityValue('charging_state', 'Stopped', { emitCapabilityEvent: true });
    await vi.advanceTimersByTimeAsync(100);
    battery.setActualCapabilityValue('charging_on', false, { emitCapabilityEvent: true });
    expect(mockHomeyInstance.settings.get(holdKey)).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    battery.setActualCapabilityValue('charging_on', true, { emitCapabilityEvent: true });
    await vi.advanceTimersByTimeAsync(100);
    battery.setActualCapabilityValue('charging_on', false, { emitCapabilityEvent: true });
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(holdKey);
  });

  it('withholds rejected whole-device stop evidence and accepts the next valid report', async () => {
    const { battery } = await startApp();
    battery.setActualCapabilityValue('charging_state', 'Stopped', { emitCapabilityEvent: true });
    await vi.advanceTimersByTimeAsync(100);
    // Only the whole-device read below carries these two values.
    battery.setActualCapabilityValue('charging_state', null, { emitCapabilityEvent: false });
    battery.setActualCapabilityValue('charging_on', false, { emitCapabilityEvent: false });
    emitDeviceUpdate(battery.toHomeyApiDevice());
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(holdKey);

    await vi.advanceTimersByTimeAsync(100);
    battery.setActualCapabilityValue('charging_on', true, { emitCapabilityEvent: true });
    battery.setActualCapabilityValue('charging_state', 'Charging', { emitCapabilityEvent: true });
    await vi.advanceTimersByTimeAsync(100);
    reportStop(battery, 'Stopped');
    expect(mockHomeyInstance.settings.get(holdKey)).toBe(true);

    await vi.advanceTimersByTimeAsync(100);
    battery.setActualCapabilityValue('charging_state', null, { emitCapabilityEvent: false });
    emitDeviceUpdate(battery.toHomeyApiDevice());
    expect(mockHomeyInstance.settings.get(holdKey)).toBe(true);
  });

  it('starts no outside-off hold when PELS stops charging', async () => {
    const { battery, put, putSpy, setHomePower } = await startApp();
    putSpy.mockImplementation(async (path, body) => {
      if (path === CHARGING_WRITE && body && typeof body === 'object' && 'value' in body && body.value === false) {
        battery.setActualCapabilityValue('charging_state', 'Stopped', { emitCapabilityEvent: true });
      }
      return put(path, body);
    });
    setHomePower(13_000);
    await vi.advanceTimersByTimeAsync(90_000);
    await drainUntilCalledWith(putSpy, CHARGING_WRITE, pelsCapabilityWrite(false));
    expect(battery.getActualCapabilityValue('charging_on')).toBe(false);
    expect(mockHomeyInstance.settings.getKeys()).not.toContain(holdKey);
  });

  // Field report (3.54.x): a start PELS deferred never came, because the
  // paused car fell asleep and PELS refused to command an asleep car. The
  // Tesla app wakes the car to send a command, so the start must go out.
  it('starts a car that fell asleep while PELS held it off', async () => {
    const { battery, car, put, putSpy, readBattery, setHomePower } = await startApp();
    putSpy.mockImplementation(async (path, body) => {
      if (path === CHARGING_WRITE && body && typeof body === 'object' && 'value' in body && body.value === false) {
        battery.setActualCapabilityValue('charging_state', 'Stopped', { emitCapabilityEvent: true });
        battery.setActualCapabilityValue('measure_charge_power', 0, { emitCapabilityEvent: true });
      }
      return put(path, body);
    });
    setHomePower(13_000);
    await vi.advanceTimersByTimeAsync(90_000);
    await drainUntilCalledWith(putSpy, CHARGING_WRITE, pelsCapabilityWrite(false));

    car.setActualCapabilityValue('car_state', 'asleep', { emitCapabilityEvent: true });
    setHomePower(500);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(await readBattery()).toMatchObject({ available: true, controllable: true });
    await drainUntilCalledWith(putSpy, CHARGING_WRITE, pelsCapabilityWrite(true));
  });

  it('sends nothing to a car that is offline', async () => {
    const { battery, car, putSpy, readBattery, setHomePower } = await startApp();
    reportStop(battery, 'Stopped');
    car.setActualCapabilityValue('car_state', 'offline', { emitCapabilityEvent: true });
    putSpy.mockClear();
    setHomePower(500);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(putSpy.mock.calls.filter(([path]) => path === CHARGING_WRITE)).toEqual([]);
    expect((await readBattery())?.status).toMatchObject({ kind: 'idle', reason: { text: 'The car is offline' } });
  });
});
