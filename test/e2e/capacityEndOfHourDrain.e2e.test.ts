// SDK-boundary e2e for the END-OF-HOUR DRAIN with a heterogeneous fleet crossing
// the hour boundary.
//
// THE RULE THIS TEST ENFORCES: nothing internal is mocked. Power enters through the
// real Homey Energy poll (`manager/energy/live` — the SDK seam), drives the real
// capacity guard + planner + executor, and the only things asserted are what PELS
// writes back through the SDK (`api.put` capability commands). The clock is the
// other SDK input (faked `Date`), so the drain's `minutesRemaining` is real.
//
// WHAT IT EXERCISES: `computeDynamicSoftLimit`'s end-of-hour drain
// (lib/plan/planBudget.ts) — over the last ten minutes the allowed pace falls from
// what the house drew at :50 to the sustainable rate at :00, cutting most near the
// end, so an above-sustainable fleet is wound down *gradually and in priority
// order* before the boundary instead of cliff-shed at :50.
//
// FEEDBACK ENERGY MODEL: the `manager/energy/live` stub reports the *sum of each
// device's commanded draw* (off / setback → 0). So when PELS sheds a device the home
// total drops, and shedding self-limits once the total is back under the falling
// ceiling — the only honest way to observe a progressive, self-stopping wind-down.
//
// ISOLATING THE DRAIN FROM THE BUDGET: a fleet far above the sustainable rate would
// be shed by the *burst budget* (remaining kWh / remaining time), not the drain. The
// app starts at :50 of an otherwise-unused hour, so the burst rate stays well above
// the fleet draw throughout — the falling drain ceiling is the binding constraint.
//
// TIME IS STEPPED IN 10 s POLL INCREMENTS: a single large `advanceTimersByTimeAsync`
// jump drops the detached poll→plan→executor chains for the intermediate cycles, so
// the boundary shed never lands. Stepping one poll interval at a time (and flushing
// the detached chain after each) mirrors how the real app reacts to each sample.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockHomeyInstance, resetMockHomey, setMockDrivers, MockDevice, MockDriver } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CAPACITY_TARIFF,
  OPERATING_MODE_SETTING,
  OVERSHOOT_BEHAVIORS,
  PRICE_SCHEME,
  SWEDEN_TARIFF,
} from '../../lib/utils/settingsKeys';
import { drainUntil } from '../utils/asyncDrain';
import { CAPACITY_TARIFF_CATALOGUE_CACHE } from '../../packages/shared-domain/src/settings/settingsKeys';
import {
  goteborgTariffFixture, GOTEBORG_TEST_COMPANY_ORG_NO, GOTEBORG_TEST_TARIFF_NAME,
} from '../helpers/goteborgTariffFixture';
import { httpRequestStub } from '../helpers/httpRequestStub';

const cap = (deviceId: string, capability: string) =>
  `manager/devices/device/${deviceId}/capability/${capability}`;

const MIN_MS = 60 * 1000;
const POLL_MS = 10_000;
const ON_TARGET = 21;
const SETBACK_TARGET = 15; // overshoot_behavior set_temperature target
const DRAW_TARGET_THRESHOLD = 18; // commanded target >= this => the thermostat draws
const MEASURE_TEMP = 20; // below ON_TARGET so the thermostat is heating when on
const SUSTAINABLE_KW = 5; // limitKw - margin

type Kind = 'onoff' | 'thermostat';
type DeviceSpec = { id: string; name: string; kind: Kind; watts: number; priority: number };

// Fleet draws 15.5 kW (3.1x sustainable). Priority: higher number => less important
// => shed first (sortCandidates orders by `pb - pa`). Wind-down target: shedding
// ev(5)+dryer(3)+waterheater(3)=11 kW leaves 4.5 kW <= 5 kW sustainable. Survivors
// (highest priority): panel(2)+living(1.5)+bedroom(1) = 4.5 kW.
const FLEET: DeviceSpec[] = [
  { id: 'ev', name: 'EV charger', kind: 'onoff', watts: 5000, priority: 6 },
  { id: 'dryer', name: 'Tumble dryer', kind: 'onoff', watts: 3000, priority: 5 },
  { id: 'waterheater', name: 'Water heater', kind: 'thermostat', watts: 3000, priority: 4 },
  { id: 'panel', name: 'Panel heater', kind: 'onoff', watts: 2000, priority: 3 },
  { id: 'living', name: 'Living room thermostat', kind: 'thermostat', watts: 1500, priority: 2 },
  { id: 'bedroom', name: 'Bedroom socket', kind: 'onoff', watts: 1000, priority: 1 },
];
const SHED_EXPECTED = ['ev', 'dryer', 'waterheater'];
const SURVIVORS_EXPECTED = ['panel', 'living', 'bedroom'];

const buildDevice = async (spec: DeviceSpec): Promise<MockDevice> => {
  if (spec.kind === 'onoff') {
    const device = new MockDevice(spec.id, spec.name, ['onoff', 'measure_power', 'meter_power'], 'socket');
    await device.setCapabilityValue('onoff', true);
    await device.setCapabilityValue('measure_power', spec.watts);
    await device.setCapabilityValue('meter_power', 100);
    return device;
  }
  const device = new MockDevice(
    spec.id,
    spec.name,
    ['onoff', 'target_temperature', 'measure_temperature', 'measure_power', 'meter_power', 'thermostat_mode'],
    'heater',
  );
  await device.setCapabilityValue('onoff', true);
  await device.setCapabilityValue('target_temperature', ON_TARGET);
  await device.setCapabilityValue('measure_temperature', MEASURE_TEMP);
  await device.setCapabilityValue('measure_power', spec.watts);
  await device.setCapabilityValue('meter_power', 100);
  await device.setCapabilityValue('thermostat_mode', 'heat');
  return device;
};

// Feedback energy model: read each device's *commanded* state and sum the draw it
// would pull. An on/off device draws when `onoff === true`; a thermostat draws when
// its commanded target is at or above the heating threshold.
const computeFleetPowerW = async (devices: Map<string, MockDevice>): Promise<number> => {
  let totalW = 0;
  for (const spec of FLEET) {
    const device = devices.get(spec.id)!;
    if (spec.kind === 'onoff') {
      if ((await device.getCapabilityValue('onoff')) === true) totalW += spec.watts;
    } else {
      const target = await device.getCapabilityValue('target_temperature');
      if (typeof target === 'number' && target >= DRAW_TARGET_THRESHOLD) totalW += spec.watts;
    }
  }
  return totalW;
};

// Stub the SDK wire path (`manager/energy/live`) so the real query path runs; the
// reported total is recomputed from live commanded device state on each poll.
const reportHomePower = (totalW: () => Promise<number>, country?: string) => {
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/system' && country) return { country };
    if (path === 'manager/energy/live') {
      return { items: [{ type: 'cumulative', id: 'meter-main', values: { W: await totalW() } }] };
    }
    return originalGet(path);
  });
};

// Flush the detached poll→plan→executor promise chain (mirrors drainUntil's engine)
// without advancing the wall clock.
const flushDetached = async (rounds = 12): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => { process.nextTick(resolve); });
  }
};

describe('End-of-hour drain across the hour boundary (SDK-boundary e2e)', () => {
  let putSpy: ReturnType<typeof vi.spyOn>;

  const isOnoffShed = (id: string, call: unknown[]): boolean =>
    call[0] === cap(id, 'onoff') && (call[1] as { value?: unknown } | undefined)?.value === false;
  const isSetbackShed = (id: string, call: unknown[]): boolean => {
    const value = (call[1] as { value?: unknown } | undefined)?.value;
    return call[0] === cap(id, 'target_temperature') && typeof value === 'number' && value <= SETBACK_TARGET;
  };
  const isShedCall = (spec: DeviceSpec, call: unknown[]): boolean =>
    spec.kind === 'onoff' ? isOnoffShed(spec.id, call) : isSetbackShed(spec.id, call);
  const isRestoreCall = (spec: DeviceSpec, call: unknown[]): boolean => {
    const value = (call[1] as { value?: unknown } | undefined)?.value;
    return spec.kind === 'onoff'
      ? call[0] === cap(spec.id, 'onoff') && value === true
      : call[0] === cap(spec.id, 'target_temperature') && typeof value === 'number' && value > SETBACK_TARGET;
  };
  const specOf = (id: string): DeviceSpec => FLEET.find((s) => s.id === id)!;
  const wasShed = (id: string): boolean =>
    putSpy.mock.calls.some((call: unknown[]) => isShedCall(specOf(id), call));
  const firstShedIndex = (id: string): number =>
    putSpy.mock.calls.findIndex((call: unknown[]) => isShedCall(specOf(id), call));

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('winds a heterogeneous fleet down to the sustainable rate in priority order — not in one cliff', async () => {
    const hourStartMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    let nowMs = hourStartMs + 50 * MIN_MS; // :50 — 10 minutes left, empty bucket
    vi.setSystemTime(nowMs);

    const devices = new Map<string, MockDevice>();
    for (const spec of FLEET) devices.set(spec.id, await buildDevice(spec));
    setMockDrivers({ driverA: new MockDriver('driverA', Array.from(devices.values())) });

    const flags = Object.fromEntries(FLEET.map((s) => [s.id, true]));
    const priorities = Object.fromEntries(FLEET.map((s) => [s.id, s.priority]));
    const behaviors = Object.fromEntries(FLEET.map((s) => [
      s.id,
      s.kind === 'thermostat'
        ? { action: 'set_temperature', temperature: SETBACK_TARGET }
        : { action: 'turn_off' },
    ]));
    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, SUSTAINABLE_KW);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set('controllable_devices', flags);
    mockHomeyInstance.settings.set('managed_devices', flags);
    mockHomeyInstance.settings.set('capacity_priorities', { Home: priorities });
    mockHomeyInstance.settings.set(OVERSHOOT_BEHAVIORS, behaviors);

    reportHomePower(() => computeFleetPowerW(devices));
    putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();

    const stepTo = async (targetMs: number): Promise<void> => {
      while (nowMs < targetMs) {
        const delta = Math.min(POLL_MS, targetMs - nowMs);
        await vi.advanceTimersByTimeAsync(delta);
        nowMs += delta;
        await flushDetached();
      }
    };

    // One poll at :50. The drain opens at the 15.5 kW the fleet draws and burst
    // (~30 kW, empty bucket) is above it, so nothing is shed — even though the fleet
    // is 3x the sustainable rate. The OLD cliff would have clamped to sustainable here.
    await stepTo(hourStartMs + 50 * MIN_MS + POLL_MS);
    await flushDetached(20);
    expect(FLEET.some((s) => wasShed(s.id))).toBe(false);

    // Wind-down: step toward the boundary one poll at a time. As the drain ceiling
    // falls below the live total, the lowest-priority devices are shed first; each shed
    // drops the reported total so the planner stops once back under the ceiling. The
    // intermediate negative assertions are load-bearing: they prove the wind-down is
    // PROGRESSIVE — a regression that batch-sheds all candidates the moment the drain
    // first binds would fail here, not slip through the final all-shed checks.
    await stepTo(hourStartMs + 56 * MIN_MS);
    await drainUntil(() => wasShed('ev'));
    expect(wasShed('dryer')).toBe(false);
    expect(wasShed('waterheater')).toBe(false);

    await stepTo(hourStartMs + 58 * MIN_MS);
    await drainUntil(() => wasShed('dryer'));
    expect(wasShed('waterheater')).toBe(false);

    await stepTo(hourStartMs + 60 * MIN_MS - POLL_MS); // :59:50, last in-hour poll
    await drainUntil(() => wasShed('waterheater'));

    // The three lowest-priority devices were shed, across both shed actions
    // (turn_off + set_temperature). The three highest-priority devices were not.
    for (const id of SHED_EXPECTED) expect(wasShed(id)).toBe(true);
    for (const id of SURVIVORS_EXPECTED) expect(wasShed(id)).toBe(false);

    // Strictly priority-ordered (lowest priority shed first) — progressive, not a
    // single simultaneous batch.
    expect(firstShedIndex('ev')).toBeLessThan(firstShedIndex('dryer'));
    expect(firstShedIndex('dryer')).toBeLessThan(firstShedIndex('waterheater'));

    // Just before the boundary the fleet is already at / under the sustainable rate.
    // Flush once more so the last shed's capability write has landed before the read.
    await flushDetached();
    expect((await computeFleetPowerW(devices)) / 1000).toBeLessThanOrEqual(SUSTAINABLE_KW + 0.001);

    // Cross the actual boundary: fire the HH:00 poll and roll into the next hourly
    // bucket. Observed purely through the SDK boundary (device capability state + the
    // feedback energy total — no internal planner reads): the surviving load carries
    // under the sustainable rate, and the shed devices stay shed.
    const writeCountBeforeBoundary = putSpy.mock.calls.length;
    await stepTo(hourStartMs + 60 * MIN_MS + POLL_MS); // :00:10 in the next hour
    await flushDetached();
    expect((await computeFleetPowerW(devices)) / 1000).toBeLessThanOrEqual(SUSTAINABLE_KW + 0.001);
    for (const id of SURVIVORS_EXPECTED) expect(wasShed(id)).toBe(false);

    // Keep polling past the 60 s limit cooldown opened by the :59:50 shed. The new
    // hour's ~0.5 kW of available power fits none of the shed devices, so no restore
    // write should land even after the global restore gate can reopen.
    await stepTo(hourStartMs + 61 * MIN_MS + POLL_MS); // :01:10 in the next hour
    await flushDetached();
    expect((await computeFleetPowerW(devices)) / 1000).toBeLessThanOrEqual(SUSTAINABLE_KW + 0.001);

    // Checking the WRITES (not just the end state) catches a restore-then-re-limit
    // flap, which would leave the same shed end state but violate the "nothing is
    // restored" boundary invariant.
    const boundaryWrites = putSpy.mock.calls.slice(writeCountBeforeBoundary);
    for (const id of SHED_EXPECTED) {
      const restored = boundaryWrites.some((call: unknown[]) => isRestoreCall(specOf(id), call));
      expect(restored).toBe(false);
    }

    // And the end state confirms they remain shed.
    for (const id of SHED_EXPECTED) {
      const device = devices.get(id)!;
      if (specOf(id).kind === 'onoff') {
        expect(await device.getCapabilityValue('onoff')).toBe(false);
      } else {
        expect(await device.getCapabilityValue('target_temperature')).toBeLessThanOrEqual(SETBACK_TARGET);
      }
    }
  });

  it.each([false, true])('drains a single 8 kW device before the next hour (selected tariff: %s)', async (tariff) => {
    // Göteborg: 06:49 local, the current 9 kW off-peak target becomes 3 kW at 07:00.
    const hourStartMs = Date.UTC(2026, 0, 15, tariff ? 5 : 9, 0, 0);
    let nowMs = hourStartMs + 49 * MIN_MS;
    vi.setSystemTime(nowMs);

    // One 8 kW on/off device. Burst stays high (empty bucket), so
    // nothing limits it before the drain window. The drain opens at its 8 kW and
    // falls from there; an on/off device cannot run at part power, so it is limited
    // as soon as the drain passes below it (owner, 2026-10-25), and the next hour
    // starts at its ordinary or lower tariff target.
    const device = new MockDevice('solo', 'Workshop heater', ['onoff', 'measure_power', 'meter_power'], 'socket');
    await device.setCapabilityValue('onoff', true);
    await device.setCapabilityValue('measure_power', 8000);
    await device.setCapabilityValue('meter_power', 100);
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });

    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, tariff ? 9 : SUSTAINABLE_KW);
    if (tariff) {
      const catalogue = goteborgTariffFixture();
      mockHomeyInstance.settings.set(PRICE_SCHEME, 'sweden');
      mockHomeyInstance.settings.set(SWEDEN_TARIFF, {
        companyOrgNo: GOTEBORG_TEST_COMPANY_ORG_NO, tariffName: GOTEBORG_TEST_TARIFF_NAME,
      });
      mockHomeyInstance.settings.set(CAPACITY_TARIFF, { kind: 'peakHours', peakLimitKw: 3 });
      mockHomeyInstance.settings.set(CAPACITY_TARIFF_CATALOGUE_CACHE, {
        companyOrgNo: GOTEBORG_TEST_COMPANY_ORG_NO, tariffName: GOTEBORG_TEST_TARIFF_NAME,
        catalogue,
      });
      const directory = [{
        companyName: 'Göteborg Energi Nät AB', companyOrgNo: GOTEBORG_TEST_COMPANY_ORG_NO,
        apiUrl: 'https://tariff.example.com/v0',
        meteringPointIdFrom: '735999144000000000', meteringPointIdTo: '735999144999999999',
      }];
      const answerOthers = httpRequestStub.getMockImplementation();
      httpRequestStub.mockImplementation((input, init) => {
        if (String(input) === 'https://eltariff.se/tariffcatalogue/all') {
          // eslint-disable-next-line n/no-unsupported-features/node-builtins -- The test runner provides the Fetch Response stream.
          return Promise.resolve(new Response(JSON.stringify(directory)));
        }
        if (String(input) === 'https://tariff.example.com/v0/tariffs/') {
          // eslint-disable-next-line n/no-unsupported-features/node-builtins -- The test runner provides the Fetch Response stream.
          return Promise.resolve(new Response(JSON.stringify(catalogue)));
        }
        return answerOthers!(input, init);
      });
    }
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set('controllable_devices', { solo: true });
    mockHomeyInstance.settings.set('managed_devices', { solo: true });
    mockHomeyInstance.settings.set('capacity_priorities', { Home: { solo: 1 } });
    mockHomeyInstance.settings.set(OVERSHOOT_BEHAVIORS, { solo: { action: 'turn_off' } });

    reportHomePower(async () => ((await device.getCapabilityValue('onoff')) === true ? 8000 : 0), tariff ? 'SE' : undefined);
    putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();

    const stepTo = async (targetMs: number): Promise<void> => {
      while (nowMs < targetMs) {
        const delta = Math.min(POLL_MS, targetMs - nowMs);
        await vi.advanceTimersByTimeAsync(delta);
        nowMs += delta;
        await flushDetached();
      }
    };
    const soloShed = (): boolean => putSpy.mock.calls.some((call: unknown[]) => isOnoffShed('solo', call));

    // :49:50 — before the drain window the leftover allowance governs: running.
    await stepTo(hourStartMs + 49 * MIN_MS + 50 * 1000);
    await flushDetached(20);
    expect(soloShed()).toBe(false);

    // Inside the window the drain falls below the device's 8 kW and it is limited.
    await stepTo(hourStartMs + 51 * MIN_MS);
    await drainUntil(() => soloShed());
    expect(soloShed()).toBe(true);

    // The next hour starts at its target, and the device is not turned back on just
    // to be limited again: the next hour's 5 or 3 kW does not fit 8 kW.
    await stepTo(hourStartMs + 60 * MIN_MS + POLL_MS);
    await flushDetached(20);
    expect(await device.getCapabilityValue('onoff')).toBe(false);
  });

  it('replans on the next Flow report as the end-of-hour drain falls', async () => {
    const hourStartMs = Date.UTC(2026, 0, 15, 10, 0, 0);
    let nowMs = hourStartMs + 49 * MIN_MS + 50 * 1000;
    vi.setSystemTime(nowMs);

    const device = new MockDevice('solo', 'Workshop heater', ['onoff', 'measure_power', 'meter_power'], 'socket');
    await device.setCapabilityValue('onoff', true);
    await device.setCapabilityValue('measure_power', 8000);
    await device.setCapabilityValue('meter_power', 100);
    setMockDrivers({ driverA: new MockDriver('driverA', [device]) });

    mockHomeyInstance.settings.set('power_source', 'flow');
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, SUSTAINABLE_KW);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set('controllable_devices', { solo: true });
    mockHomeyInstance.settings.set('managed_devices', { solo: true });
    mockHomeyInstance.settings.set('capacity_priorities', { Home: { solo: 1 } });
    mockHomeyInstance.settings.set(OVERSHOOT_BEHAVIORS, { solo: { action: 'turn_off' } });

    const getSpy = vi.spyOn(mockHomeyInstance.api, 'get');
    putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();

    const stepTo = async (targetMs: number): Promise<void> => {
      while (nowMs < targetMs) {
        const delta = Math.min(POLL_MS, targetMs - nowMs);
        await vi.advanceTimersByTimeAsync(delta);
        nowMs += delta;
        await flushDetached();
      }
    };
    const soloShed = (): boolean => putSpy.mock.calls.some((call: unknown[]) => isOnoffShed('solo', call));
    const reportPowerUsage = mockHomeyInstance.flow._actionCardListeners.report_power_usage;

    await reportPowerUsage({ power: 8000 });
    await flushDetached(20);
    expect(soloShed()).toBe(false);

    // :50 — the first report inside the window opens the drain at its 8 kW.
    await stepTo(hourStartMs + 50 * MIN_MS);
    await reportPowerUsage({ power: 8000 });
    await flushDetached(20);
    expect(soloShed()).toBe(false);

    // :51 — the drain has fallen below 8 kW by more than the shedding deadband:
    // the Flow's next report replans and sheds.
    await stepTo(hourStartMs + 51 * MIN_MS);
    await reportPowerUsage({ power: 8000 });
    await drainUntil(() => soloShed());
    expect(soloShed()).toBe(true);
    expect(getSpy.mock.calls.some((call: unknown[]) => call[0] === 'manager/energy/live')).toBe(false);
  });
  it('does not turn a heater back on in the drain only to limit it before :00 (restore lab, 12:00)', async () => {
    // The restore lab on SHS1 (2026-10-25, PELS 3.23.3): a 4.8 kWh hour, four
    // 1.5 kW heaters and a household load. In an under-used hour two limited
    // heaters were turned back on at -9.7 and -4.7 minutes, limited again at -1.0
    // and -0.0, and back on at +0.1. Here the household load drops just after :50,
    // leaving the leftover allowance free: nothing may come on in the drain that
    // the next hour's 4.8 kW cannot hold.
    const hourStartMs = Date.UTC(2026, 0, 15, 11, 0, 0);
    let nowMs = hourStartMs + 44 * MIN_MS;
    vi.setSystemTime(nowMs);

    const heaters = ['h1', 'h2', 'h3', 'h4'];
    const devices = new Map<string, MockDevice>();
    for (const id of heaters) {
      const device = new MockDevice(id, `Heater ${id}`, ['onoff', 'measure_power', 'meter_power'], 'socket');
      await device.setCapabilityValue('onoff', true);
      await device.setCapabilityValue('measure_power', 1500);
      await device.setCapabilityValue('meter_power', 100);
      devices.set(id, device);
    }
    setMockDrivers({ driverA: new MockDriver('driverA', [...devices.values()]) });

    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 5);
    mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0.2);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set('controllable_devices', Object.fromEntries(heaters.map((id) => [id, true])));
    mockHomeyInstance.settings.set('managed_devices', Object.fromEntries(heaters.map((id) => [id, true])));
    // h4 is the least important, so it is limited first and resumed last.
    mockHomeyInstance.settings.set('capacity_priorities', { Home: { h1: 1, h2: 2, h3: 3, h4: 4 } });
    mockHomeyInstance.settings.set(
      OVERSHOOT_BEHAVIORS, Object.fromEntries(heaters.map((id) => [id, { action: 'turn_off' }])),
    );

    let householdW = 14000;
    const heatersOnW = async (): Promise<number> => {
      let totalW = 0;
      for (const device of devices.values()) {
        if ((await device.getCapabilityValue('onoff')) === true) totalW += 1500;
      }
      return totalW;
    };
    reportHomePower(async () => householdW + await heatersOnW());
    putSpy = vi.spyOn(mockHomeyInstance.api, 'put');

    const app = createApp();
    await app.onInit();

    const stepTo = async (targetMs: number): Promise<void> => {
      while (nowMs < targetMs) {
        const delta = Math.min(POLL_MS, targetMs - nowMs);
        await vi.advanceTimersByTimeAsync(delta);
        nowMs += delta;
        await flushDetached();
      }
    };
    const turnedOnSince = (callIndex: number, id: string): boolean => putSpy.mock.calls.slice(callIndex)
      .some((call: unknown[]) => call[0] === cap(id, 'onoff') && (call[1] as { value?: unknown })?.value === true);

    // A heavy household load: PELS limits the two least important heaters.
    await stepTo(hourStartMs + 46 * MIN_MS);
    await drainUntil(() => putSpy.mock.calls.some((call: unknown[]) => isOnoffShed('h3', call)));
    expect(putSpy.mock.calls.some((call: unknown[]) => isOnoffShed('h4', call))).toBe(true);

    // Just after :50 the household load drops to 1 kW: the house draws 4 kW with
    // most of the hour's allowance left.
    await stepTo(hourStartMs + 50 * MIN_MS);
    householdW = 1000;
    const drainStartCall = putSpy.mock.calls.length;

    // The drain opened at the house's heavy :50 draw, so at :52 its pace still
    // has room for a heater: only the next hour's 4.8 kW keeps them off.
    await stepTo(hourStartMs + 52 * MIN_MS);
    expect(app.planService.computePhysicalPowerLimit()).toBeGreaterThan(5.5 + 1.5);
    // Their cards say why, rather than a kW gap the Overview's room contradicts.
    const plan = app.planService.getLatestPlanSnapshot();
    for (const id of ['h3', 'h4']) {
      expect(plan?.devices.find((device: { id: string }) => device.id === id)?.reason)
        .toEqual({ code: 'end_of_hour_drain' });
    }

    await stepTo(hourStartMs + 60 * MIN_MS - POLL_MS); // :59:50, last in-hour poll
    await flushDetached(20);
    expect(turnedOnSince(drainStartCall, 'h3')).toBe(false);
    expect(turnedOnSince(drainStartCall, 'h4')).toBe(false);
    expect((householdW + await heatersOnW()) / 1000).toBeLessThanOrEqual(4.8);

    // The next hour starts at its target, and nothing was limited at its boundary.
    await stepTo(hourStartMs + 60 * MIN_MS + POLL_MS);
    await flushDetached(20);
    expect((householdW + await heatersOnW()) / 1000).toBeLessThanOrEqual(4.8);
    expect(putSpy.mock.calls.slice(drainStartCall).some((call: unknown[]) => (
      heaters.some((id) => isOnoffShed(id, call))
    ))).toBe(false);
  });
});
