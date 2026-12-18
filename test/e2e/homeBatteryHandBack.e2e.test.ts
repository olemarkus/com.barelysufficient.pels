// SDK-boundary e2e for how PELS stops driving a home battery. Nothing internal is mocked: a
// claim record a previous run left enters as a persisted Homey setting, the
// battery enters through the real device API, the opt-out as the owner's
// settings write, and what is asserted is what PELS writes back through the
// SDK (`api.put`), the settings it leaves, and its structured logs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockHomeyInstance, resetMockHomey, setMockDrivers, MockDriver } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { drainUntil } from '../utils/asyncDrain';
import { partialDouble } from '../helpers/partialDouble';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';
import { HOMEY_FLOW_API_KEY } from '../../lib/device/transport/homeyActionAccess';
import { buildMarstekConnectorBatteryDevice, buildSetpointBatteryDevice } from '../helpers/homeBatteryMock';
import {
  BATTERY_CONTROL_DEVICES,
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  OPERATING_MODE_SETTING,
  PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX,
} from '../../lib/utils/settingsKeys';
import { stubHttpRequest } from '../helpers/httpRequestStub';
import type { HttpRequester, HttpResponse } from '../../lib/utils/httpRequest';

const BATTERY = 'home-battery';
const CLAIM_KEY = `${PER_DEVICE_BATTERY_CLAIM_KEY_PREFIX}${BATTERY}`;
/** Past the boot adoption deadline, s: a restored claim the plan never adopts is dropped then. */
const ADOPTION_DEADLINE_S = 11 * 60;

type LoggedEvent = { event?: string; deviceId?: string; reason?: string };

const batteryWrites = (put: { mock: { calls: unknown[][] } }): Array<[string, unknown]> => put.mock.calls
  .filter(([path]) => typeof path === 'string' && path.startsWith(`manager/devices/device/${BATTERY}/capability/`))
  .map(([path, body]) => [
    (path as string).slice(`manager/devices/device/${BATTERY}/capability/`.length),
    (body as { value?: unknown } | undefined)?.value,
  ]);

/** Advance the clock a second at a time until `predicate` holds; boot runs its bootstrap refresh on timers. */
const advanceUntil = async (predicate: () => boolean, seconds = 60): Promise<void> => {
  for (let second = 0; second < seconds && !predicate(); second += 1) {
    await vi.advanceTimersByTimeAsync(1_000);
  }
  await drainUntil(predicate);
};

const seedSettings = (): void => {
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  // What a run that crashed while holding the battery leaves behind.
  mockHomeyInstance.settings.set(CLAIM_KEY, {
    capabilityId: 'target_power_mode',
    previousValue: 'anti_feed',
    claimedAtMs: Date.now() - 3_600_000,
  });
};

const startApp = async (): Promise<{ put: ReturnType<typeof vi.spyOn>; events: LoggedEvent[] }> => {
  const put = vi.spyOn(mockHomeyInstance.api, 'put');
  const app = createApp({ withoutPowerMeasurement: true });
  const events: LoggedEvent[] = [];
  const log = app.log.bind(app);
  app.log = (...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== 'string') continue;
      try {
        const parsed = JSON.parse(arg) as LoggedEvent;
        if (parsed.event?.startsWith('battery_control_')) events.push(parsed);
      } catch { /* not a structured line */ }
    }
    return log(...args);
  };
  await app.onInit();
  return { put, events };
};

describe('home battery stop (SDK-boundary e2e)', () => {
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
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([true, false])('leaves short loads to Marstek Auto (live feed: %s)', async (liveFeed) => {
    if (liveFeed) connectLiveFeed();
    const battery = buildMarstekConnectorBatteryDevice({ id: BATTERY });
    setMockDrivers({ batteries: new MockDriver('batteries', [battery]) });
    seedSettings();
    mockHomeyInstance.settings.unset(CLAIM_KEY);
    mockHomeyInstance.settings.set(HOMEY_FLOW_API_KEY, 'test-flow-key');
    mockHomeyInstance.settings.set('controllable_devices', { [BATTERY]: true });

    const appUri = 'homey:app:com.niewold.marstek';
    const autoCard = `${appUri}:marstek_auto_mode`;
    const passiveCard = `${appUri}:marstek_passive_mode`;
    let houseW = 500;
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
      if (path === 'manager/flow/flowcardaction') return [autoCard, passiveCard].map((id) => ({ id }));
      if (path === 'manager/energy/live') {
        const batteryW = battery.getActualCapabilityValue('battery_mode') === 'auto' ? -houseW : 0;
        battery.setActualCapabilityValue('measure_power', batteryW, { emitDeviceUpdate: false });
        return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: houseW + batteryW } }] };
      }
      return originalGet(path);
    });

    const commands: string[] = [];
    stubHttpRequest(vi.fn<HttpRequester>(async (url, options) => {
      const path = decodeURIComponent(String(url));
      if (options?.method === 'POST' && path.includes('/flowcardaction/')) {
        const card = path.includes(autoCard) ? autoCard : passiveCard;
        commands.push(card);
        if (card === autoCard) {
          setTimeout(() => battery.setActualCapabilityValue('battery_mode', 'auto'), 10);
        }
      }
      return partialDouble<HttpResponse>({
        ok: true,
        headers: partialDouble<HttpResponse['headers']>({ get: () => 'mock-homey-id' }),
        json: async () => options?.method === 'POST' ? { error: null } : { intersectedScopes: ['homey.flow'] },
      });
    }));

    const app = createApp();
    await app.onInit();
    await advanceUntil(() => commands.includes(autoCard), 90);
    houseW = 2400;
    await vi.advanceTimersByTimeAsync(10_000);
    houseW = 500;
    await vi.advanceTimersByTimeAsync(180_000);

    expect(commands).toEqual([autoCard]);
    expect(battery.getActualCapabilityValue('battery_mode')).toBe('auto');
    expect(mockHomeyInstance.settings.get(CLAIM_KEY)).toMatchObject({ handBack: 'app_actions' });
  });

  it('holds a claim left by a crashed run for adoption, and stops driving it without a write once the meter stays silent past the deadline', async () => {
    const battery = buildSetpointBatteryDevice({ id: BATTERY, claimValue: 'homey', targetPowerW: -2000 });
    setMockDrivers({ batteries: new MockDriver('batteries', [battery]) });
    seedSettings();

    const { put, events } = await startApp();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(mockHomeyInstance.settings.get(CLAIM_KEY)).not.toBeNull();

    await advanceUntil(() => mockHomeyInstance.settings.get(CLAIM_KEY) === null, ADOPTION_DEADLINE_S);

    expect(batteryWrites(put)).toEqual([]);
    expect(battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect(events.find((event) => event.event === 'battery_control_stopped'))
      .toMatchObject({ deviceId: BATTERY, reason: 'boot_recovery' });
  });

  it('stops driving a claimed battery the owner opts out of control, without a write', async () => {
    const battery = buildSetpointBatteryDevice({ id: BATTERY, claimValue: 'homey', targetPowerW: -2000 });
    setMockDrivers({ batteries: new MockDriver('batteries', [battery]) });
    seedSettings();

    const { put, events } = await startApp();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockHomeyInstance.settings.get(CLAIM_KEY)).not.toBeNull();
    const before = batteryWrites(put).length;

    mockHomeyInstance.settings.set(BATTERY_CONTROL_DEVICES, { [BATTERY]: false });
    await drainUntil(() => mockHomeyInstance.settings.get(CLAIM_KEY) === null);

    expect(batteryWrites(put).slice(before)).toEqual([]);
    expect(battery.getActualCapabilityValue('target_power_mode')).toBe('homey');
    expect(events.find((event) => event.event === 'battery_control_stopped'))
      .toMatchObject({ deviceId: BATTERY, reason: 'opted_out' });
  });
});
