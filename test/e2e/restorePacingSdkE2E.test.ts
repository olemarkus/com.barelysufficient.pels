import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  MANAGED_DEVICES,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending, drainUntilCalledWith } from '../utils/asyncDrain';
import { connectLiveFeed, emitCapability } from '../helpers/liveFeedSocketHarness';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';

async function buildHeater(id: string, load = 3200): Promise<MockDevice> {
  const device = new MockDevice(id, id, ['onoff', 'measure_power'], 'heater');
  device.setSettings({ load });
  await device.setCapabilityValue('onoff', false);
  await device.setCapabilityValue('measure_power', 0);
  return device;
}

async function startPacing(limitKw: number, initialHomePowerW: number) {
  let homePowerW = initialHomePowerW;
  const enabled = { first: true, second: true };
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, limitKw);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, enabled);
  mockHomeyInstance.settings.set(MANAGED_DEVICES, enabled);
  mockHomeyInstance.settings.set('capacity_priorities', { Home: { first: 1, second: 2 } });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: homePowerW } }] };
    }
    return originalGet(path);
  });
  const putSpy = vi.spyOn(mockHomeyInstance.api, 'put');
  const firstPath = 'manager/devices/device/first/capability/onoff';
  const secondPath = 'manager/devices/device/second/capability/onoff';
  const app = createApp();
  await app.onInit();
  await drainUntilCalledWith(putSpy, firstPath, pelsCapabilityWrite(true));
  return { putSpy, secondPath, setHomePower: (watts: number) => { homePowerW = watts; } };
}

describe('restore pacing at the SDK boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate',
        'clearTimeout', 'clearInterval', 'clearImmediate',
      ],
    });
    vi.setSystemTime(Date.UTC(2026, 9, 14, 5, 10));
    resetMockHomey();
    setMockDrivers({});
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('holds the next device past the recorded 250-second startup tail, even with fresh low meter readings', async () => {
    const first = await buildHeater('first');
    const second = await buildHeater('second');
    setMockDrivers({ driverA: new MockDriver('driverA', [first, second]) });
    const { putSpy, secondPath } = await startPacing(5.1, 900);
    expect(putSpy).not.toHaveBeenCalledWith(secondPath, pelsCapabilityWrite(true));

    // Confirmation of ON is immediate; drawing power is deliberately delayed.
    // Both devices fit individually, but not in one same-cycle restore batch.
    await vi.advanceTimersByTimeAsync(61_000);
    expect(putSpy).not.toHaveBeenCalledWith(secondPath, pelsCapabilityWrite(true));
    await vi.advanceTimersByTimeAsync(189_000);
    expect(putSpy).not.toHaveBeenCalledWith(secondPath, pelsCapabilityWrite(true));

    // A device that never draws must not hold the queue forever either.
    await vi.advanceTimersByTimeAsync(60_000);
    await drainUntilCalledWith(putSpy, secondPath, pelsCapabilityWrite(true));
  });

  it.each(['poll', 'realtime'])('restores early after %s device draw and a later home reading', async (source) => {
    if (source === 'realtime') connectLiveFeed();
    const first = await buildHeater('first', 1500);
    const second = await buildHeater('second', 1500);
    setMockDrivers({ driverA: new MockDriver('driverA', [first, second]) });
    const { putSpy, secondPath, setHomePower } = await startPacing(4, 500);
    expect(putSpy).not.toHaveBeenCalledWith(secondPath, pelsCapabilityWrite(true));

    // The first command has confirmed; the next meter poll has not arrived.
    await vi.advanceTimersByTimeAsync(1000);
    await first.setCapabilityValue('measure_power', 1500);
    if (source === 'realtime') await emitCapability('first', 'measure_power', 1500);
    await drainPending();
    expect(putSpy).not.toHaveBeenCalledWith(secondPath, pelsCapabilityWrite(true));

    // The first changed home value after the draw arrived may have been measured before it.
    setHomePower(1950);
    await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(putSpy).not.toHaveBeenCalledWith(secondPath, pelsCapabilityWrite(true));

    // The meter's next value was measured after that one reached PELS, so it includes the
    // first heater, and it still leaves room.
    setHomePower(2000);
    await vi.advanceTimersByTimeAsync(90_000);
    await drainUntilCalledWith(putSpy, secondPath, pelsCapabilityWrite(true));
  });

  it('restores early after a heater starts on its low stage, below half its expected draw', async () => {
    // A heater with its own low stage: 1 kW expected, 0.2 kW once it starts.
    const first = await buildHeater('first', 1000);
    const second = await buildHeater('second', 1500);
    setMockDrivers({ driverA: new MockDriver('driverA', [first, second]) });
    const { putSpy, secondPath, setHomePower } = await startPacing(5, 500);

    await vi.advanceTimersByTimeAsync(1000);
    await first.setCapabilityValue('measure_power', 200);
    await drainPending();
    setHomePower(700);
    await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(putSpy).not.toHaveBeenCalledWith(secondPath, pelsCapabilityWrite(true));

    // Well inside the five-minute window: the second fits beside the 0.8 kW the first may still add.
    setHomePower(710);
    await vi.advanceTimersByTimeAsync(90_000);
    await drainUntilCalledWith(putSpy, secondPath, pelsCapabilityWrite(true));
  });

  it('counts power arriving during the write before the binary ON confirmation', async () => {
    connectLiveFeed();
    const first = await buildHeater('first', 1500);
    const second = await buildHeater('second', 1500);
    setMockDrivers({ driverA: new MockDriver('driverA', [first, second]) });
    const write = first.setCapabilityValue.bind(first);
    vi.spyOn(first, 'setCapabilityValue').mockImplementation(async (capabilityId, value, transactionId) => {
      if (capabilityId === 'onoff' && value === true) {
        vi.setSystemTime(Date.now() + 1);
        await write('measure_power', 1500);
        await emitCapability('first', 'measure_power', 1500);
        vi.setSystemTime(Date.now() + 20);
        await write(capabilityId, value, transactionId);
        await emitCapability('first', capabilityId, value);
        return;
      }
      await write(capabilityId, value, transactionId);
    });
    const { putSpy, secondPath, setHomePower } = await startPacing(4, 500);
    await drainPending();
    expect(putSpy).not.toHaveBeenCalledWith(secondPath, pelsCapabilityWrite(true));

    // A power observation alone cannot release another load. The meter must
    // replace its value twice after that draw reached PELS, with room left.
    setHomePower(1950);
    await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(putSpy).not.toHaveBeenCalledWith(secondPath, pelsCapabilityWrite(true));
    setHomePower(2000);
    await vi.advanceTimersByTimeAsync(90_000);
    await drainUntilCalledWith(putSpy, secondPath, pelsCapabilityWrite(true));
  });
});
