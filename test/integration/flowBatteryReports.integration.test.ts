import { createApp, cleanupApps, getTransportSnapshotForTests } from '../utils/appTestUtils';
import { mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import type { EvObservedProbe, MeasuredPowerObservedProbe, TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import { EV_CAR_ASSOCIATIONS } from '../../lib/utils/settingsKeys';
import { connectLiveFeed, emitCapability } from '../helpers/liveFeedSocketHarness';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const START_MS = Date.parse('2026-03-20T12:00:00.000Z');
const MINUTE_MS = 60_000;

const flushPromises = () => new Promise((resolve) => process.nextTick(resolve));

const chargerPayload = (chargingState: string, nativeBatteryPercent?: number) => {
  const lastUpdated = new Date().toISOString();
  const values: Record<string, unknown> = {
    evcharger_charging: false,
    evcharger_charging_state: chargingState,
    measure_power: 0,
    ...(nativeBatteryPercent === undefined ? {} : { measure_battery: nativeBatteryPercent }),
  };
  return {
    ...HOMEY_DEVICE_FIELDS,
    id: 'ev-1',
    name: 'Garage Charger',
    class: 'evcharger',
    virtualClass: null,
    capabilities: Object.keys(values),
    capabilitiesObj: Object.fromEntries(
      Object.entries(values).map(([id, value]) => [id, { id, value, lastUpdated }]),
    ),
    settings: {},
  };
};

const getCharger = (): (TargetDeviceSnapshot & EvObservedProbe & MeasuredPowerObservedProbe) | undefined => (
  getTransportSnapshotForTests()?.find((device) => device.id === 'ev-1')
);

const reportBatteryLevel = async (percent: number): Promise<void> => {
  await mockHomeyInstance.flow._actionCardListeners.report_evcharger_battery_level({
    device: 'ev-1', battery_percent: percent,
  });
  await flushPromises();
};

/** The app reads the charger from Homey; `read` serves its next whole-device reads. */
const startWithCharger = async (chargingState: string, nativeBatteryPercent?: number) => {
  const get = vi.spyOn(mockHomeyInstance.api, 'get');
  const read = (payload: ReturnType<typeof chargerPayload>) => { get.mockResolvedValue({ 'ev-1': payload }); };
  read(chargerPayload(chargingState, nativeBatteryPercent));
  mockHomeyInstance.settings.set('managed_devices', { 'ev-1': true });
  const app = createApp();
  await app.onInit();
  await app.refreshTargetDevicesSnapshot();
  return { app, get, read };
};

const advance = (ms: number): void => { vi.setSystemTime(Date.now() + ms); };

describe('car battery level reported by a Flow', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(START_MS);
    setMockDrivers({});
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reaches the observer without a device read', async () => {
    const { app, get } = await startWithCharger('plugged_in');
    const prior = getCharger();
    expect(prior).toBeDefined();
    get.mockClear();

    await reportBatteryLevel(42);
    await reportBatteryLevel(43);

    expect(get.mock.calls.filter(([path]) => String(path).startsWith('manager/devices/device'))).toEqual([]);
    expect(app.observer.getObservedStateOfCharge('ev-1')).toMatchObject({
      kind: 'observed', value: { level: { kind: 'known', percent: 43 } },
    });
    expect(getCharger()).toMatchObject({
      measuredPowerObservedAtMs: prior?.measuredPowerObservedAtMs,
      evChargingStateObservedAtMs: prior?.evChargingStateObservedAtMs,
    });
  });

  it('keeps what the charger reported live since the last device read, also when the report repeats', async () => {
    connectLiveFeed();
    await startWithCharger('plugged_in');
    advance(MINUTE_MS);
    await emitCapability('ev-1', 'evcharger_charging', true);
    await emitCapability('ev-1', 'evcharger_charging_state', 'plugged_in_charging');
    await emitCapability('ev-1', 'measure_power', 7200);
    const live = {
      binaryControl: { on: true },
      evChargingState: 'plugged_in_charging',
      evChargingStateObservedAtMs: Date.now(),
      measuredPowerKw: 7.2,
      measuredPowerObservedAtMs: Date.now(),
    };
    expect(getCharger()).toMatchObject(live);

    for (const percent of [42, 42]) {
      advance(MINUTE_MS);
      await reportBatteryLevel(percent);
      expect(getCharger()).toMatchObject({ ...live, stateOfCharge: { report: { percent, observedAtMs: Date.now() } } });
    }
  });

  it('makes the level known again when the next session starts at the same percentage', async () => {
    const { app, read } = await startWithCharger('plugged_in');
    await reportBatteryLevel(42);

    for (const chargingState of ['plugged_out', 'plugged_in']) {
      advance(MINUTE_MS);
      read(chargerPayload(chargingState));
      await app.refreshTargetDevicesSnapshot();
      expect(app.observer.getObservedStateOfCharge('ev-1')).toMatchObject({
        kind: 'observed', value: { level: { kind: 'unavailable' } },
      });
    }

    advance(MINUTE_MS);
    const reportedAt = Date.now();
    await reportBatteryLevel(42);
    expect(app.observer.getObservedStateOfCharge('ev-1')).toMatchObject({
      kind: 'observed', value: { level: { kind: 'known', percent: 42, observedAtMs: reportedAt } },
    });
  });

  it('leaves a battery level the charger publishes itself alone, also when the report repeats', async () => {
    const { app } = await startWithCharger('plugged_in', 62);
    const prior = app.observer.getObservedStateOfCharge('ev-1');
    expect(prior).toMatchObject({ kind: 'observed', value: { level: { kind: 'known', percent: 62 } } });

    for (const percent of [43, 43]) {
      advance(MINUTE_MS);
      await reportBatteryLevel(percent);
      expect(app.observer.getObservedStateOfCharge('ev-1')).toEqual(prior);
    }
  });

  it('is not used while a car is ticked for the charger', async () => {
    mockHomeyInstance.settings.set(EV_CAR_ASSOCIATIONS, { 'ev-1': { carIds: ['car-1'] } });
    const { app } = await startWithCharger('plugged_in');

    await reportBatteryLevel(43);
    await reportBatteryLevel(43);

    expect(getCharger()).toBeDefined();
    expect(app.observer.getObservedStateOfCharge('ev-1')).not.toMatchObject({ kind: 'observed' });
  });

  it('is kept across a restart', async () => {
    await startWithCharger('plugged_in');
    await reportBatteryLevel(42);
    const payload = chargerPayload('plugged_in');
    await cleanupApps();

    vi.spyOn(mockHomeyInstance.api, 'get').mockResolvedValue({ 'ev-1': payload });
    const restarted = createApp();
    await restarted.onInit();
    await restarted.refreshTargetDevicesSnapshot();

    expect(getCharger()).toMatchObject({ stateOfCharge: { report: { percent: 42, observedAtMs: START_MS } } });
  });
});
