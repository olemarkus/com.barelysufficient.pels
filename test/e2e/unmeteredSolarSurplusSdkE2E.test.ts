// A home without a whole-home meter, solar panels that report production to
// Homey, and a pool pump on a plain relay with "Energy used when on" set. PELS
// estimates the surplus from the production, the power kept for the house and
// what its own devices use, and runs the pump on it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';

const PUMP_ID = 'pump';

let productionW = 0;
let pump: MockDevice;

const runMinutes = async (minutes: number): Promise<void> => {
  for (let elapsed = 0; elapsed < minutes; elapsed += 1) {
    await vi.advanceTimersByTimeAsync(60_000);
    await drainPending();
  }
};
const isPumpOn = () => pump.getActualCapabilityValue('onoff') === true;

const startHome = async (extra: Record<string, unknown> = {}): Promise<void> => {
  pump = new MockDevice(PUMP_ID, 'Pool pump', ['onoff'], 'socket');
  pump.removeCapability('measure_power');
  pump.setSettings({ energy_value_on: 1000, energy_value_off: 0 });
  await pump.setCapabilityValue('onoff', false);
  const panels = new MockDevice('panels', 'Solar panels', ['measure_power'], 'solarpanel');
  setMockDrivers({ devices: new MockDriver('devices', [pump, panels]) });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
    path === 'manager/energy/live' ? { items: [], totalGenerated: { W: productionW } } : originalGet(path)
  ));
  const settings: Record<string, unknown> = {
    main_power_control_mode: { mode: 'price_only', generation: 1 },
    capacity_dry_run: false,
    managed_devices: { [PUMP_ID]: true },
    price_optimization_settings: {
      [PUMP_ID]: { enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: 0 },
    },
    ...extra,
  };
  for (const [key, value] of Object.entries(settings)) mockHomeyInstance.settings.set(key, value);
  await createApp().onInit();
  await runMinutes(1);
};

describe('solar surplus without a whole-home meter (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(Date.UTC(2026, 5, 1, 9));
    resetMockHomey();
    productionW = 0;
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    ['no meter chosen', {}],
    ['Homey Energy as the source and no meter chosen', { power_source: 'homey_energy' }],
    ['a saved meter that no longer reports', { power_source: 'homey_energy', homey_energy_meter_device_id: 'old-meter' }],
  ])('runs the pump while production covers it and the house (%s)', async (_name, power) => {
    await startHome(power);
    // 1,000 W for the pump and 500 W for the house leave no margin yet.
    productionW = 1600;
    await runMinutes(8);
    expect(isPumpOn()).toBe(false);

    productionW = 2000;
    await runMinutes(8);
    expect(isPumpOn()).toBe(true);

    // The pump's own 1,000 W must not read as lost surplus.
    await runMinutes(15);
    expect(isPumpOn()).toBe(true);

    productionW = 300;
    await runMinutes(8);
    expect(isPumpOn()).toBe(false);
  });

  it('starts planning when a home without a chosen meter switches to prices only', async () => {
    await startHome({ power_source: 'homey_energy', main_power_control_mode: { mode: 'metered', generation: 1 } });
    productionW = 2000;
    await runMinutes(8);
    expect(isPumpOn()).toBe(false);

    mockHomeyInstance.settings.set('main_power_control_mode', { mode: 'price_only', generation: 2 });
    await runMinutes(8);
    expect(isPumpOn()).toBe(true);
  });

  it('switches the pump off after sunset when the inverter still reports production', async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 24, 13, 20));
    mockHomeyInstance.location._latitude = 59.91;
    mockHomeyInstance.location._longitude = 10.75;
    await startHome();
    productionW = 3000;
    await runMinutes(10);
    expect(isPumpOn()).toBe(true);

    // The sun sets at about 14:14 UTC; the figure stays at 3,000 W.
    await runMinutes(65);
    expect(isPumpOn()).toBe(false);
  });

  it('switches the pump off when the panels are removed from Homey', async () => {
    await startHome();
    productionW = 2500;
    await runMinutes(8);
    expect(isPumpOn()).toBe(true);

    setMockDrivers({ devices: new MockDriver('devices', [pump]) });
    await runMinutes(90);
    expect(isPumpOn()).toBe(false);
  });

  it('keeps the power the owner set aside for the house', async () => {
    await startHome({ solar_house_reserve_w: 1500 });
    productionW = 2000;
    await runMinutes(10);
    expect(isPumpOn()).toBe(false);

    productionW = 3000;
    await runMinutes(8);
    expect(isPumpOn()).toBe(true);
  });

  it('switches the pump off when production can no longer be read', async () => {
    await startHome();
    productionW = 2500;
    await runMinutes(8);
    expect(isPumpOn()).toBe(true);

    vi.spyOn(mockHomeyInstance.api, 'get').mockRejectedValue(new Error('unreachable'));
    await runMinutes(10);
    expect(isPumpOn()).toBe(false);
  });
});
