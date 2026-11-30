import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp, getLatestTargetSnapshotForTests } from '../utils/appTestUtils';
import {
  CAPACITY_DRY_RUN, CONTROLLABLE_DEVICES, MANAGED_DEVICES,
} from '../../lib/utils/settingsKeys';
import type { StateOfChargeObservedProbe, TargetDeviceSnapshot } from '../../packages/contracts/src/types';

const CHARGER_ID = 'charger-1';
const BOOT_MS = Date.UTC(2026, 9, 1);

function readLevel() {
  const snapshot: (TargetDeviceSnapshot & StateOfChargeObservedProbe)[] = getLatestTargetSnapshotForTests();
  return snapshot.find((device) => device.id === CHARGER_ID)?.stateOfCharge?.level;
}

async function start() {
  const charger = new MockDevice(
    CHARGER_ID, 'EV charger', ['evcharger_charging', 'evcharger_charging_state', 'measure_power'], 'evcharger',
  );
  await charger.setCapabilityValue('evcharger_charging', true);
  await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
  await charger.setCapabilityValue('measure_power', 1000);
  setMockDrivers({ charger: new MockDriver('charger', [charger]) });
  const app = createApp();
  await app.onInit();
  return { charger, app };
}

const reportLimit = (percent: number) => mockHomeyInstance.flow._actionCardListeners
  .report_evcharger_car_charge_limit({ device: { id: CHARGER_ID }, charge_limit_percent: percent });

const reportLevel = (percent: number) => mockHomeyInstance.flow._actionCardListeners
  .report_evcharger_battery_level({ device: { id: CHARGER_ID }, battery_percent: percent });

describe('EV car charge limit Flow (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate'],
    });
    vi.setSystemTime(BOOT_MS);
    resetMockHomey();
    const { settings } = mockHomeyInstance;
    settings.set(CAPACITY_DRY_RUN, true);
    settings.set(MANAGED_DEVICES, { [CHARGER_ID]: true });
    settings.set(CONTROLLABLE_DEVICES, { [CHARGER_ID]: true });
  });

  afterEach(async () => {
    await cleanupApps();
    vi.useRealTimers();
  });

  it('applies a limit received before the battery level and updates it without refreshing the level timestamp', async () => {
    const { app, charger } = await start();
    await expect(reportLimit(80)).resolves.toBe(true);
    expect(readLevel()).toBeUndefined();

    vi.setSystemTime(BOOT_MS + 1000);
    await expect(reportLevel(44)).resolves.toBe(true);
    const level = { kind: 'known', percent: 44, observedAtMs: BOOT_MS + 1000, carId: null };
    expect(readLevel()).toEqual({ ...level, carChargeLimitPercent: 80 });

    vi.setSystemTime(BOOT_MS + 2000);
    await expect(reportLimit(100)).resolves.toBe(true);
    expect(readLevel()).toEqual({ ...level, carChargeLimitPercent: 100 });
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_paused');
    await app.refreshTargetDevicesSnapshot();
    expect(readLevel()).toEqual({ ...level, carChargeLimitPercent: 100 });
  });

  it('drops a pending limit on unplug before any battery level has arrived', async () => {
    const { charger, app } = await start();
    await expect(reportLimit(80)).resolves.toBe(true);

    vi.setSystemTime(BOOT_MS + 1000);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_out');
    await app.refreshTargetDevicesSnapshot();
    await expect(reportLimit(100)).rejects.toThrow('Connect a car before reporting its charge limit');

    vi.setSystemTime(BOOT_MS + 2000);
    await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    await app.refreshTargetDevicesSnapshot();
    await expect(reportLevel(58)).resolves.toBe(true);
    const level = { kind: 'known', percent: 58, observedAtMs: BOOT_MS + 2000, carId: null };
    expect(readLevel()).toEqual(level);
    await expect(reportLimit(80)).resolves.toBe(true);
    expect(readLevel()).toEqual({ ...level, carChargeLimitPercent: 80 });
  });
});
