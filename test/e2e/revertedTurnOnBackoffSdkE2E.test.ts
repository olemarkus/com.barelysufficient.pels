// SDK-boundary e2e for a turn-on the device undoes at once: PELS turns a
// managed on/off device on, the device reports on, then reports off again well
// under a second later. That turn-on did not take, so PELS waits out the
// failed-start back-off (`lib/plan/admission/binaryCommandReachability.ts`:
// 15, then 30 minutes) before it tries again, instead of turning the device on
// after every restore cooldown.
//
// Nothing internal is mocked. Whole-home power enters through the Homey Energy
// poll, the device's on and off reach PELS on the live feed, and the assertions
// read what PELS writes back through the SDK (`api.put` of `onoff`) and the
// plan the settings UI reads.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';

const DEVICE = 'panel-heater';
const ONOFF_PATH = `manager/devices/device/${DEVICE}/capability/onoff`;
const MINUTE_MS = 60_000;
/** How long after PELS's turn-on the device reports off again. */
const REVERT_AFTER_MS = 400;

const buildHeater = async (): Promise<MockDevice> => {
  const device = new MockDevice(DEVICE, 'Panel heater', ['onoff', 'measure_power', 'meter_power'], 'heater');
  device.setSettings({ load: 1000 });
  await device.setCapabilityValue('onoff', false);
  await device.setCapabilityValue('measure_power', 0);
  await device.setCapabilityValue('meter_power', 100);
  // Homey reports the write back on the live feed, as it does for a real device.
  device.configureCapabilityBehavior('onoff', { onApiWrite: { emitCapabilityEvent: true } });
  return device;
};

/** A house with ample room, so the restore lane wants the off device on. */
const configureHome = (): void => {
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/energy/live'
      ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 500 } }] }
      : originalGet(path)
  ));
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  mockHomeyInstance.settings.set('controllable_devices', { [DEVICE]: true });
  mockHomeyInstance.settings.set('managed_devices', { [DEVICE]: true });
};

/** Every PELS turn-on is undone by the device {@link REVERT_AFTER_MS} later. */
const revertEveryTurnOn = (device: MockDevice): { turnOnTimes: () => number[] } => {
  const turnOnTimes: number[] = [];
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path: string, body?: unknown) => {
    const result = await originalPut(path, body);
    if (path === ONOFF_PATH && (body as { value?: unknown } | undefined)?.value === true) {
      turnOnTimes.push(Date.now());
      setTimeout(() => device.setActualCapabilityValue('onoff', false), REVERT_AFTER_MS);
    }
    return result;
  });
  return { turnOnTimes: () => [...turnOnTimes] };
};

const cardReason = async (): Promise<string | undefined> => {
  const { plan } = await api.ui_plan({ homey: mockHomeyInstance as never });
  return plan?.devices?.find((entry) => entry.id === DEVICE)?.status.reason?.text;
};

describe('A turn-on the device undoes at once (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(Date.UTC(2026, 0, 15, 12, 0, 0));
    resetMockHomey();
    connectLiveFeed();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('waits out the failed-start back-off, longer after each undone turn-on', async () => {
    const device = await buildHeater();
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureHome();
    const { turnOnTimes } = revertEveryTurnOn(device);
    await createApp().onInit();

    for (let i = 0; i < 60 && turnOnTimes().length === 0; i += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(turnOnTimes()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    expect(device.getActualCapabilityValue('onoff')).toBe(false);
    expect(await cardReason())
      .toBe('Off for now (device did not respond). PELS tries again within an hour.');

    // Before the fix PELS turned it on again after each restore cooldown,
    // about every 5 minutes. Now it waits 15 minutes after the first undone start.
    const [first] = turnOnTimes();
    await vi.advanceTimersByTimeAsync((first ?? 0) + 15 * MINUTE_MS - 5_000 - Date.now());
    expect(turnOnTimes()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2 * MINUTE_MS);
    expect(turnOnTimes()).toHaveLength(2);

    // The retry is undone too, so the next one waits 30 minutes.
    const second = turnOnTimes()[1] ?? 0;
    await vi.advanceTimersByTimeAsync(second + 30 * MINUTE_MS - 5_000 - Date.now());
    expect(turnOnTimes()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2 * MINUTE_MS);
    expect(turnOnTimes()).toHaveLength(3);
  });
});
