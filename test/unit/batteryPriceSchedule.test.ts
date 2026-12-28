import { assertDeviceWriteCurrent, withDeviceWriteFence } from '../../lib/utils/deviceWriteFence';
import { BatteryPriceDispatch } from '../../lib/executor/batteryPriceDispatch';
import type { ExecutorDeviceReadDeps } from '../../lib/executor/executorDeviceRead';
import { batteryScheduleAuthority, mayControlScheduledBattery } from '../../lib/battery/continuousBatteryPlanSettings';
import type { BatteryControlOwner, BatteryLeverRead } from '../../lib/ports/batteryControlOwner';
import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type { ContinuousBatteryHorizonSources } from '../../lib/battery/continuousBatteryHorizon';
import type { ContinuousBatteryPlanConfig } from '../../packages/contracts/src/continuousBatteryPlan';
import type { PriceTimelineRead } from '../../packages/contracts/src/priceTimeline';
import { planPriceOnlyBattery } from '../../lib/battery/priceOnlyBatterySchedule';
import { partialDouble } from '../helpers/partialDouble';
import { describe, expect, it } from 'vitest';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import type { HomeBatteryActionBinding } from '../../lib/device/deviceAdapter';
import { getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import { PriceTradeLedger } from '../../lib/battery/priceTradeLedger';
import { boundedBatteryLeaseMs } from '../../lib/ports/batteryCommandLease';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { parseContinuousBatteryPlanConfig, DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';

const now = Date.UTC(2026, 11, 6, 1);
const auth = { cycle: 'buy-one', sellAtMs: now + 3_600_000, sellEndsAtMs: now + 7_200_000,
  buyUnitCost: 1, efficiency: 0.81 };
const store = () => {
  const values = new Map<string, unknown>();
  return { get: (k: string) => values.get(k), set: (k: string, v: unknown) => { values.set(k,v); },
    getKeys: () => [...values.keys()], unset: (k: string) => { values.delete(k); } };
};

function scheduleFixture() {
  const lease = { quantumMs: 1000, maximumMs: 300_000 };
  const control: BatteryLeverRead = {
    kind: 'setpoint', range: { minW: -2500, maxW: 2500, stepW: 1, excludeMinW: 0, excludeMaxW: 0 },
    deliveryCeilingW: 2500, chargeCeiling: { everyLevelW: 2500, taper: [], planningTaper: [] },
    claimHeld: false, handBackDeferred: false, claimEngaged: false, keepAliveFor: () => ({ kind: 'none' }),
    forcedLeases: { charge: lease, discharge: lease }, pacing: { kind: 'unpaced' }, response: { kind: 'delivers_setpoint' }, ownModeBalancesMeter: false,
    gridCharge: { kind: 'any' }, ownModeGridCharge: { kind: 'observed' }, admissible: true,
    sent: { kind: 'none' }, verdict: 'responding',
  };
  const config: ContinuousBatteryPlanConfig = {
    ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, priceUnit: 'SEK',
    priceOnly: { chargeTarget: { percent: 45, readyBy: { kind: 'daily', localTime: '03:00' } } },
  };
  const devices = [partialDouble<DeviceSurfaces>({
    id: 'a', available: true, managed: true,
    batteryPower: { signedW: 0, observedAtMs: now }, batteryLevel: { percent: 40, observedAtMs: now },
  })];
  const owner = partialDouble<BatteryControlOwner>({
    readControl: () => control, readControlCapability: () => 'drivable', priceTrade: new PriceTradeLedger(store()),
  });
  const prices: PriceTimelineRead = {
    state: 'ready', priceUnit: 'SEK', hasExportPrice: true, lines: { average: 2, expensiveFrom: 3, cheapAtOrBelow: 1 },
    periods: [3, 1, 5, 4].map((price, i) => ({ startsAt: new Date(now + i * 900_000).toISOString(),
      durationMinutes: 15, importPrice: price, exportPrice: price, level: 'normal' })),
  };
  const sources = partialDouble<ContinuousBatteryHorizonSources>({
    priceOnly: { generation: () => 2, timeZone: () => 'Europe/Stockholm' },
    getDevices: () => devices,
    getControl: () => owner,
    getPriceTimeline: () => prices,
  });
  const planAt = (at: number) => planPriceOnlyBattery(sources, 'a', config, at);
  return { config, devices, owner, prices, sources, planAt };
}

describe('battery-side price scheduling', () => {
  it('withholds both scheduled battery authorities when the home mode cannot be read', () => {
    const settings = store();
    settings.set('continuous_battery_plan', { a: scheduleFixture().config });
    const meteredPermission = vi.fn(() => true);
    expect(mayControlScheduledBattery(settings, undefined, 'a', meteredPermission)).toBe(false);
    expect(meteredPermission).not.toHaveBeenCalled();
  });

  it('books the cheapest native quarter before the local deadline and holds during a more expensive one', () => {
    const input = scheduleFixture();
    expect(input.planAt(now)?.state).toBe('holding');
    const charging = input.planAt(now + 900_000);
    expect(charging).toMatchObject({ state: 'charging_for_target', command: { setpointW: 2500 } });
    expect(charging?.command?.validUntilMs).toBeLessThan(now + 1_800_000);
  });

  it('ignores a device-only reading when checking for a battery opposing a scheduled charge', () => {
    const input = scheduleFixture();
    input.devices.push(partialDouble<DeviceSurfaces>({
      id: 'peer', deviceClass: 'battery', batteryPower: { signedW: -400, observedAtMs: now + 900_000 },
    }));
    input.owner.readControlCapability = () => 'observe_only';
    expect(input.planAt(now + 900_000)?.state).toBe('holding');
    input.owner.readControlCapability = () => 'device_only';
    expect(input.planAt(now + 900_000)?.state).toBe('charging_for_target');
  });

  it('requires feed-in quotes and purchased energy to discharge, even when the battery is already charged', () => {
    const input = scheduleFixture();
    input.config.priceOnly = { trade: { maximumOutputKW: 0.8 } };
    expect(input.planAt(now + 1_800_000)?.state).toBe('holding');
    const buy = input.planAt(now + 900_000);
    expect(buy).toMatchObject({ state: 'charging_for_trade', command: { setpointW: 2500 } });
    const periods = input.prices.periods.map(({ exportPrice: _unused, ...period }) => period);
    input.sources.getPriceTimeline = () => ({ ...input.prices, periods });
    expect(input.planAt(now)?.state).toBe('waiting_for_prices');
  });

  it('keeps a site export permission separate from a battery-only AC output permission', () => {
    const old = { ...DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, exportPolicy: { kind: 'price_export', netExportCeilingKW: 4 } };
    expect(parseContinuousBatteryPlanConfig(old)?.priceOnly).toBeUndefined();
    expect(parseContinuousBatteryPlanConfig({ ...old, priceOnly: { trade: { netExportCeilingKW: 4 } } })).toBeNull();
  });

  it('persists conservative bought energy and a sale reservation across a restart, including an unanswered command', () => {
    const settings = store();
    const ledger = new PriceTradeLedger(settings);
    const power = { signedW: 2000, observedAtMs: now };
    const level = { percent: 40, observedAtMs: now };
    ledger.noteBuy('battery', auth, now + 300_000, power, level, now);
    const seen = { percent: 41, observedAtMs: now + 180_000 };
    ledger.observe('battery', { signedW: 2000, observedAtMs: now + 1000 }, seen, 10, now + 180_000);
    ledger.observe('battery', power, seen, 10, now + 181_000);
    const bought = ledger.read('battery');
    expect(bought && bought !== 'unavailable' && bought.remainingWh).toBeCloseTo(80.55);
    const resumed = new PriceTradeLedger(settings);
    const start = auth.sellAtMs;
    expect(resumed.reserveSale('battery', auth, 1000, start + 180_000, start)).toBe(true);
    expect(new PriceTradeLedger(settings).reserveSale('battery', auth, 1000,
      start + 360_000, start + 180_000)).toBe(false);
    const remaining = resumed.read('battery');
    expect(remaining && remaining !== 'unavailable' && remaining.remainingWh).toBeCloseTo(30.55);
  });

  it('keeps pre-existing inventory protected when a bought lot is consumed before its sale', () => {
    const ledger = new PriceTradeLedger(store());
    const power = { signedW: 2000, observedAtMs: now };
    ledger.noteBuy('a', auth, now + 300_000, power, { percent: 40, observedAtMs: now }, now);
    ledger.observe('a', { signedW: 2000, observedAtMs: now + 1000 },
      { percent: 41, observedAtMs: now + 180_000 }, 10, now + 180_000);
    ledger.observe('a', { signedW: -300, observedAtMs: now + 400_000 },
      { percent: 40, observedAtMs: now + 400_000 }, 10, now + 400_000);
    ledger.observe('a', { signedW: 2000, observedAtMs: now + 1_000_000 },
      { percent: 55, observedAtMs: now + 1_000_000 }, 10, now + 1_000_000);
    expect(ledger.read('a')).toMatchObject({ remainingWh: 0, protectedLevel: 40 });
  });

  it('checks the saved per-battery authority at dispatch and leaves an independent later hand-back free', async () => {
    const settings = store();
    const { config, devices } = scheduleFixture();
    settings.set('continuous_battery_plan', { a: config });
    const owner = partialDouble<BatteryControlOwner>({ priceTrade: new PriceTradeLedger(settings) });
    const dispatch = new BatteryPriceDispatch(owner, partialDouble<ExecutorDeviceReadDeps>({
      getObservedState: () => devices[0],
    }));
    const decision = { kind: 'setpoint' as const, setpointW: 0, stepW: 1, scheduleAuthority: batteryScheduleAuthority(config) };
    const send = async () => { await Promise.resolve(); assertDeviceWriteCurrent(); };
    await expect(withDeviceWriteFence(() => false, () => dispatch.run('a', decision, send))).resolves.toBeUndefined();
    const queued = dispatch.run('a', decision, send);
    settings.set('continuous_battery_plan', { a: { ...config, priceOnly: undefined } });
    await expect(queued).rejects.toThrow('changed before dispatch');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(assertDeviceWriteCurrent).not.toThrow();
  });

  it('refuses a renewed forced run until the device reports moving in the requested direction', () => {
    const { owner, devices } = scheduleFixture();
    const lever = owner.readControl('a');
    if (lever.kind !== 'setpoint') throw new Error('missing fixture lever');
    let signedW = -100;
    const dispatch = new BatteryPriceDispatch(owner, partialDouble<ExecutorDeviceReadDeps>({
      getObservedState: () => ({ ...devices[0], batteryPower: { signedW, observedAtMs: now + 1000 } }),
    }));
    const decision = { kind: 'setpoint' as const, setpointW: 1000, stepW: 1, validUntilMs: now + 60_000,
      bound: { levelObservedAtMs: now, levelPercent: 40, signedW: 1000, powerObservedAtMs: now, availableWh: 100 } };
    const prior = { setpointW: 1000, issuedAtMs: now };
    expect(dispatch.reserve('a', decision, lever, prior, now + 2000)).toBeUndefined();
    signedW = 1000;
    expect(dispatch.reserve('a', decision, lever, prior, now + 2000)?.validUntilMs).toBe(now + 60_000);
  });

  it('bounds gross purchases through repeated cold starts with no reliable credit for the earlier charge', () => {
    const settings = store();
    const lot = 'one-quarter-sale';
    const max = 100;
    const watts = 1200;
    const first = new PriceTradeLedger(settings);
    expect(first.purchases.reserve('a', lot, max, watts, now + 180_000, now)).toBe(true);
    const second = new PriceTradeLedger(settings);
    const resumed = now + 180_000;
    expect(second.read('a')).toBeUndefined();
    expect(second.purchases.availableWh('a', lot, max, watts, resumed)).toBe(40);
    expect(second.purchases.reserve('a', lot, max, watts, resumed + 120_000, resumed)).toBe(true);
    const third = new PriceTradeLedger(settings);
    expect(third.purchases.availableWh('a', lot, max, watts, resumed + 120_000)).toBe(0);
    expect(third.purchases.reserve('a', lot, max, watts, resumed + 150_000, resumed + 120_000)).toBe(false);
    expect(third.read('a')).toBeUndefined();
  });

  it('caps renewals against the same observed charge level even after restarting', () => {
    const settings = store();
    const bound = { levelObservedAtMs: now, levelPercent: 40, signedW: 1000, powerObservedAtMs: now, availableWh: 50 };
    expect(new PriceTradeLedger(settings).reserveDeviceEnergy('a', bound, 1000, now + 180_000, now)).toBe(now + 180_000);
    expect(new PriceTradeLedger(settings).reserveDeviceEnergy('a', bound, 1000, now + 240_000, now + 60_000)).toBe(now + 180_000);
  });

  it.each([
    ['homey:app:com.niewold.marstek:marstek-venus', {}, 59_999, 'seconds', 59],
    ['homey:app:com.huawei.fusionsolar:luna2000_modbus', { max_charge_power: 5000, max_discharge_power: 5000 }, 179_999, 'duration', 2],
  ] as const)('rounds both hardware countdowns down within the allowed interval on %s', (driverId, settings, ms, arg, expected) => {
    const battery: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS, id: 'battery', name: 'Battery', class: 'battery', driverId, settings };
    const binding = getDeviceAdapter(battery).homeBatteryBinding(battery) as HomeBatteryActionBinding;
    const resolved = binding.resolve(battery, [battery]);
    if (resolved.kind !== 'resolved') throw new Error('missing test binding');
    for (const w of [1200, -800]) {
      const { actions } = resolved;
      const range = (w > 0 ? actions.forcedLeases?.charge : actions.forcedLeases?.discharge)!;
      const duration = boundedBatteryLeaseMs(range, ms);
      expect(actions.command(w, duration)[0].args[arg]).toBe(expected);
    }
  });
});
