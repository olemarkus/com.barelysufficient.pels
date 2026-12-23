// SDK-boundary e2e for a turn-on that does not stick: PELS turns a managed
// on/off device on, the device reports on, then reports off again. An OFF
// within 30 s of the ON is the device rejecting it; it never starts "Leave off
// until turned on again". PELS waits out the failed-start back-off
// (`lib/plan/admission/binaryCommandReachability.ts`: 5, 10, then every 15
// minutes) before it tries again, instead of turning the device on after every
// restore cooldown. A later OFF starts the hold on a device that has it on;
// without it, PELS turns the device on again on the same back-off.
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
  RESPECT_EXTERNAL_OFF_DEVICES,
} from '../../lib/utils/settingsKeys';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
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
const configureHome = (leaveOffWhenTurnedOff = false): void => {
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
  if (leaveOffWhenTurnedOff) mockHomeyInstance.settings.set(RESPECT_EXTERNAL_OFF_DEVICES, { [DEVICE]: true });
};

/**
 * Records every PELS turn-on. `revertAfterMs` picks, per turn-on (counted from
 * 0), how long after it the device reports off; `undefined` keeps it on.
 */
const watchTurnOns = (
  device: MockDevice, revertAfterMs: (index: number) => number | undefined,
): { turnOnTimes: () => number[] } => {
  const turnOnTimes: number[] = [];
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path: string, body?: unknown) => {
    const result = await originalPut(path, body);
    if (path === ONOFF_PATH && (body as { value?: unknown } | undefined)?.value === true) {
      const delayMs = revertAfterMs(turnOnTimes.length);
      turnOnTimes.push(Date.now());
      if (delayMs !== undefined) setTimeout(() => device.setActualCapabilityValue('onoff', false), delayMs);
    }
    return result;
  });
  return { turnOnTimes: () => [...turnOnTimes] };
};

/** Every PELS turn-on is undone by the device {@link REVERT_AFTER_MS} later. */
const revertEveryTurnOn = (device: MockDevice) => watchTurnOns(device, () => REVERT_AFTER_MS);

const RETRY_LINE = 'Off for now (device switched itself off). PELS tries again within 15 minutes.';

/** Run until PELS sends its first turn-on. */
const untilFirstTurnOn = async (turnOnTimes: () => number[]): Promise<void> => {
  for (let i = 0; i < 60 && turnOnTimes().length === 0; i += 1) {
    await vi.advanceTimersByTimeAsync(10_000);
  }
  expect(turnOnTimes()).toHaveLength(1);
};

/** The next turn-on comes `waitMinutes` after `fromMs`, and not before. */
const expectNextTurnOnAfter = async (
  turnOnTimes: () => number[], fromMs: number, waitMinutes: number,
): Promise<void> => {
  const count = turnOnTimes().length;
  await vi.advanceTimersByTimeAsync(fromMs + waitMinutes * MINUTE_MS - 5_000 - Date.now());
  expect(turnOnTimes()).toHaveLength(count);
  await vi.advanceTimersByTimeAsync(2 * MINUTE_MS);
  expect(turnOnTimes()).toHaveLength(count + 1);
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

  it('tries again after 5, 10, then every 15 minutes', async () => {
    const device = await buildHeater();
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureHome();
    const { turnOnTimes } = revertEveryTurnOn(device);
    await createApp().onInit();

    await untilFirstTurnOn(turnOnTimes);
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    expect(device.getActualCapabilityValue('onoff')).toBe(false);
    expect(await cardReason()).toBe(RETRY_LINE);

    // Before the fix PELS turned it on again after each restore cooldown,
    // about every 5 minutes. Now each undone start waits longer, up to 15 minutes.
    for (const waitMinutes of [5, 10, 15, 15]) {
      await expectNextTurnOnAfter(turnOnTimes, turnOnTimes().at(-1) ?? 0, waitMinutes);
    }
  });

  // Field cases: a thermostat that reported off 0.1 s after the on, and a smart
  // plug at 4.7 s and 9.3 s.
  it.each([
    [100, false], [4_700, false], [9_300, false],
    [100, true], [4_700, true], [9_300, true],
  ])('an OFF %i ms after the ON is retried after 5, then 10 minutes (leave off: %s)', async (
    revertAfterMs, leaveOffWhenTurnedOff,
  ) => {
    const device = await buildHeater();
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureHome(leaveOffWhenTurnedOff);
    // The first ON and the retry are both undone; the third is kept.
    const { turnOnTimes } = watchTurnOns(device, (index) => (index < 2 ? revertAfterMs : undefined));
    await createApp().onInit();

    await untilFirstTurnOn(turnOnTimes);
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    expect(device.getActualCapabilityValue('onoff')).toBe(false);
    // Never the hold: the device rejected the ON, nobody turned it off.
    expect(await cardReason()).toBe(RETRY_LINE);

    await expectNextTurnOnAfter(turnOnTimes, turnOnTimes()[0] ?? 0, 5);
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    expect(await cardReason()).toBe(RETRY_LINE);
    await expectNextTurnOnAfter(turnOnTimes, turnOnTimes()[1] ?? 0, 10);
    expect(device.getActualCapabilityValue('onoff')).toBe(true);
  });

  it('starts the hold for an OFF 12 minutes after the ON, and sends nothing (leave off on)', async () => {
    const device = await buildHeater();
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureHome(true);
    const { turnOnTimes } = watchTurnOns(device, (index) => (index === 0 ? 12 * MINUTE_MS : undefined));
    await createApp().onInit();

    await untilFirstTurnOn(turnOnTimes);
    await vi.advanceTimersByTimeAsync(13 * MINUTE_MS);
    expect(device.getActualCapabilityValue('onoff')).toBe(false);
    expect(await cardReason()).toBe('Turned off elsewhere — turn it on to resume');

    await vi.advanceTimersByTimeAsync(60 * MINUTE_MS);
    expect(turnOnTimes()).toHaveLength(1);
    expect(device.getActualCapabilityValue('onoff')).toBe(false);
  });

  it('turns the device on again 5 minutes after an OFF 12 minutes after the ON, not at once (leave off off)', async () => {
    const device = await buildHeater();
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureHome(false);
    const { turnOnTimes } = watchTurnOns(device, (index) => (index === 0 ? 12 * MINUTE_MS : undefined));
    await createApp().onInit();

    await untilFirstTurnOn(turnOnTimes);
    const offAtMs = (turnOnTimes()[0] ?? 0) + 12 * MINUTE_MS;
    await vi.advanceTimersByTimeAsync(offAtMs + 30_000 - Date.now());
    expect(device.getActualCapabilityValue('onoff')).toBe(false);
    expect(await cardReason()).toBe(RETRY_LINE);
    await expectNextTurnOnAfter(turnOnTimes, offAtMs, 5);
    expect(device.getActualCapabilityValue('onoff')).toBe(true);
  });

  it.each([
    { offAfterMs: 29_000, held: false }, { offAfterMs: 31_000, held: true },
  ])('an OFF $offAfterMs ms after the ON starts the hold: $held (leave off on)', async ({ offAfterMs, held }) => {
    const device = await buildHeater();
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureHome(true);
    const { turnOnTimes } = watchTurnOns(device, (index) => (index === 0 ? offAfterMs : undefined));
    await createApp().onInit();

    await untilFirstTurnOn(turnOnTimes);
    await vi.advanceTimersByTimeAsync(45 * MINUTE_MS);
    expect(turnOnTimes()).toHaveLength(held ? 1 : 2);
    expect(device.getActualCapabilityValue('onoff')).toBe(!held);
  });

  it('leaves the device off when a person turns it off after a retry that worked (leave off on)', async () => {
    const device = await buildHeater();
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureHome(true);
    // The device rejects the first ON; a person turns it off two minutes after the retry.
    const { turnOnTimes } = watchTurnOns(device, (index) => [4_700, 2 * MINUTE_MS][index]);
    await createApp().onInit();

    await untilFirstTurnOn(turnOnTimes);
    await expectNextTurnOnAfter(turnOnTimes, (turnOnTimes()[0] ?? 0) + 4_700, 5);
    // Inside the 10-minute back-off this second OFF also counts toward.
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    expect(await cardReason()).toBe('Turned off elsewhere — turn it on to resume');
    await vi.advanceTimersByTimeAsync(55 * MINUTE_MS);
    expect(turnOnTimes()).toHaveLength(2);
    expect(await cardReason()).toBe('Turned off elsewhere — turn it on to resume');
  });

  // A smart task owns its device in the hours it books, also over "Leave off
  // until turned on again". Its turn-ons wait on the same back-off.
  it.each([true, false])('a booked smart-task hour turns the device on again after 5, then 10 minutes (leave off: %s)', async (
    leaveOffWhenTurnedOff,
  ) => {
    const startMs = Date.UTC(2026, 6, 25, 12, 0, 0);
    vi.setSystemTime(startMs);
    const device = await buildHeater();
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });
    configureHome(leaveOffWhenTurnedOff);
    seedHourlyFlowPricesForTests(Date.UTC(2026, 6, 25), Array.from({ length: 24 }, () => 70));
    mockHomeyInstance.settings.set(`deferred_objective.${DEVICE}`, {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 4, deadlineAtMs: startMs + 240 * MINUTE_MS,
    });
    const { turnOnTimes } = watchTurnOns(device, (index) => (index < 2 ? 12 * MINUTE_MS : undefined));
    await createApp().onInit();

    await untilFirstTurnOn(turnOnTimes);
    await expectNextTurnOnAfter(turnOnTimes, (turnOnTimes()[0] ?? 0) + 12 * MINUTE_MS, 5);
    await expectNextTurnOnAfter(turnOnTimes, (turnOnTimes()[1] ?? 0) + 12 * MINUTE_MS, 10);
    expect(device.getActualCapabilityValue('onoff')).toBe(true);
  });
});
