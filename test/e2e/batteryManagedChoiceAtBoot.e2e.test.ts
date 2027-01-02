// SDK-boundary e2e for whose choice a home battery's Managed is. A new install
// leaves every battery alone until its owner turns Managed on, also after a
// restart. An install from before the choice was explicit keeps the batteries
// it had: claimed or only watched, with nothing written to them on the way.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { drainUntil } from '../utils/asyncDrain';
import { buildSetpointBatteryDevice } from '../helpers/homeBatteryMock';
import {
  BATTERY_CONTROL_DEVICES,
  BATTERY_MANAGED_CHOICES_SETTLED,
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  OPERATING_MODE_SETTING,
  PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX,
} from '../../lib/utils/settingsKeys';

const CLAIMED = 'claimed-battery';
const WATCHED = 'watched-battery';
const DECLINED = 'declined-battery';
const ADDED = 'added-battery';

const watchOnlyBattery = async (id: string): Promise<MockDevice> => {
  const device = new MockDevice(id, id, ['measure_battery', 'measure_power'], 'battery');
  await device.setCapabilityValue('measure_battery', 60);
  await device.setCapabilityValue('measure_power', 0);
  return device;
};

const install = (...batteries: MockDevice[]): void => {
  setMockDrivers({ batteries: new MockDriver('batteries', batteries) });
};

const seedExistingHome = (): void => {
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
};

/** Boot, and wait until the device layer knows the home's batteries. */
const boot = async () => {
  const app = createApp({ withoutPowerMeasurement: true });
  await app.onInit();
  const known = (): boolean => app.readHomeBatteryDevices().status === 'resolved';
  for (let second = 0; second < 60 && !known(); second += 1) await vi.advanceTimersByTimeAsync(1_000);
  await drainUntil(known);
  return app;
};

const batteryWrites = (put: { mock: { calls: unknown[][] } }): unknown[] => put.mock.calls
  .map(([path]) => path)
  .filter((path) => typeof path === 'string' && /^manager\/devices\/device\/[a-z]+-battery\//u.test(path));

describe('a home battery\'s Managed choice at boot (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(Date.UTC(2026, 9, 5, 12, 0, 0));
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('leaves the battery of a new install alone, also after a restart, until its owner turns it on', async () => {
    install(buildSetpointBatteryDevice({ id: CLAIMED, claimValue: 'anti_feed' }));
    const put = vi.spyOn(mockHomeyInstance.api, 'put');

    const first = await boot();
    expect(first.resolveManagedState(CLAIMED)).toBe(false);
    await cleanupApps();

    // The first run stored its settings, so this boot is no longer a new install.
    expect(mockHomeyInstance.settings.getKeys().length).toBeGreaterThan(0);
    const second = await boot();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.resolveManagedState(CLAIMED)).toBe(false);
    expect(mockHomeyInstance.settings.get(BATTERY_CONTROL_DEVICES)).toBeNull();
    expect(batteryWrites(put)).toEqual([]);

    mockHomeyInstance.settings.set(BATTERY_CONTROL_DEVICES, { [CLAIMED]: true });
    await vi.advanceTimersByTimeAsync(5_000);
    await drainUntil(() => second.resolveManagedState(CLAIMED));
  });

  it('keeps the batteries an older install managed, and leaves one added later to its owner', async () => {
    seedExistingHome();
    const claimKey = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}${CLAIMED}`;
    const claim = {
      capabilityId: 'target_power_mode', previousValue: 'anti_feed', claimedAtMs: Date.now() - 3_600_000,
    };
    mockHomeyInstance.settings.set(claimKey, claim);
    mockHomeyInstance.settings.set(BATTERY_CONTROL_DEVICES, { [DECLINED]: false });
    const batteries = [
      buildSetpointBatteryDevice({ id: CLAIMED, claimValue: 'homey' }),
      await watchOnlyBattery(WATCHED), await watchOnlyBattery(DECLINED),
    ];
    install(...batteries);

    const app = await boot();
    const kept = { [CLAIMED]: true, [WATCHED]: true, [DECLINED]: false };
    expect(mockHomeyInstance.settings.get(BATTERY_CONTROL_DEVICES)).toEqual(kept);
    expect(mockHomeyInstance.settings.get(BATTERY_MANAGED_CHOICES_SETTLED)).toBe(true);
    // The first parse already carries the kept choice: no later refresh is needed.
    expect(Object.fromEntries((app.deviceManager?.getSnapshot() ?? []).map(({ id, managed }) => [id, managed])))
      .toEqual(kept);
    expect(mockHomeyInstance.settings.get(claimKey)).toEqual(claim);
    await cleanupApps();

    install(...batteries, await watchOnlyBattery(ADDED));
    const later = await boot();
    expect(later.resolveManagedState(ADDED)).toBe(false);
    expect(later.resolveManagedState(CLAIMED)).toBe(true);
    expect(mockHomeyInstance.settings.get(BATTERY_CONTROL_DEVICES)).toEqual(kept);
  });

  it('keeps an older install\'s battery when Homey first lists nothing but PELS Insights', async () => {
    seedExistingHome();
    const insights = new MockDevice('insights', 'PELS', ['measure_power'], 'sensor');
    insights.setDriverIdentity({ driverId: 'homey:app:com.barelysufficient.pels:pels_insights' });
    setMockDrivers({ pels_insights: new MockDriver('pels_insights', [insights]) });
    const app = await boot();
    expect(mockHomeyInstance.settings.get(BATTERY_MANAGED_CHOICES_SETTLED)).toBeNull();

    install(insights, await watchOnlyBattery(WATCHED));
    await app.refreshTargetDevicesSnapshot();
    expect(app.resolveManagedState(WATCHED)).toBe(true);
    expect(mockHomeyInstance.settings.get(BATTERY_MANAGED_CHOICES_SETTLED)).toBe(true);
  });
});
