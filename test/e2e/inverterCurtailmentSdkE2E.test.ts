import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';
import { INVERTER_CURTAILMENT_DEVICES } from '../../packages/shared-domain/src/settings/inverterCurtailment';
import { INVERTER_CLAIM_PREFIX } from '../../lib/executor/inverterClaimStore';
import { HOMEY_FLOW_API_KEY, HomeyActionAccess } from '../../lib/device/transport/homeyActionAccess';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';

const NOW = Date.UTC(2026, 5, 19, 12);
const HUAWEI = 'homey:app:com.huawei.fusionsolar';
const START_CARD = `${HUAWEI}:sun2000_enable_zero_export`;
const STOP_CARD = `${HUAWEI}:sun2000_disable_zero_export`;
const CAP_PATH = 'manager/devices/device/pv/capability/target_power';

describe('native inverter curtailment through the Homey SDK', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout',
      'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate'] });
    vi.setSystemTime(NOW);
    resetMockHomey();
  });
  afterEach(async () => { await cleanupApps(); vi.restoreAllMocks(); vi.useRealTimers(); });

  function createSolar(mode: 'direct' | 'switchable' = 'direct'): MockDevice {
    const solar = new MockDevice('pv', 'Roof inverter', ['measure_power', 'meter_power', 'target_power',
      ...(mode === 'switchable' ? ['target_power_mode'] : [])], 'solarpanel');
    solar.setCapabilityMetadata('target_power', { min: 0, max: 6000, step: 1, setable: true });
    return solar;
  }

  async function boot(exportPrice: number, enabled = true, simulation = false, tank?: MockDevice, solar = createSolar()) {
    await solar.setCapabilityValue('measure_power', 5000);
    await solar.setCapabilityValue('meter_power', 42);
    if (solar.getCapabilities().includes('target_power') && await solar.getCapabilityValue('target_power') === undefined) await solar.setCapabilityValue('target_power', 6000);
    setMockDrivers({ solar: new MockDriver('solar', tank ? [solar, tank] : [solar]) });
    const settings = mockHomeyInstance.settings;
    settings.set('power_source', 'homey_energy');
    settings.set('homey_energy_meter_device_id', 'meter-main');
    settings.set('capacity_limit_kw', 10);
    settings.set('capacity_dry_run', simulation);
    settings.set('price_scheme', 'homey');
    settings.set('export_price_enabled', true);
    settings.set('export_price_source', 'manual');
    settings.set('export_spot_factor', 0);
    settings.set('export_fixed', exportPrice);
    settings.set(INVERTER_CURTAILMENT_DEVICES, { pv: enabled });
    if (tank) {
      settings.set('operating_mode', 'Home');
      settings.set('managed_devices', { tank: true });
      settings.set('controllable_devices', { tank: true });
      settings.set('mode_device_targets', { Home: { tank: 20 } });
      settings.set('price_optimization_settings', { tank: {
        enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: 2,
      } });
    }
    mockHomeyInstance.api._dynamicElectricityPrices = async () => ({
      interval: 15, priceUnit: 'EUR', pricesPerInterval: Array.from({ length: 96 }, (_, i) => ({
        periodStart: new Date(Date.UTC(2026, 5, 19) + i * 900_000).toISOString(),
        periodEnd: new Date(Date.UTC(2026, 5, 19) + (i + 1) * 900_000).toISOString(),
        value: -0.1,
      })),
    });
    let gridW = -3000;
    let meterReporting = true;
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
      if (path === 'manager/energy/live') return {
        items: [...(meterReporting ? [{ type: 'cumulative', id: 'meter-main', values: { W: gridW } }] : []),
          { type: 'solarpanel', id: 'pv', values: { W: 5000 } }],
      };
      if (path === 'manager/flow/flowcardaction') return [START_CARD, STOP_CARD].map((id) => ({ id }));
      return originalGet(path);
    });
    const puts = vi.spyOn(mockHomeyInstance.api, 'put');
    const app = createApp();
    await app.onInit();
    for (let i = 0; i < 12; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    return {
      puts, solar, app,
      grid: (watts: number) => { gridW = watts; },
      silenceMeter: () => { meterReporting = false; },
    };
  }

  it('caps only excess output and returns the original limit when the export price turns positive', async () => {
    const h = await boot(-0.05);
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(2050));
    expect(mockHomeyInstance.settings.get(`${INVERTER_CLAIM_PREFIX}pv`))
      .toMatchObject({ previousLimitW: 6000, previousMode: { kind: 'direct' } });
    // The inverter separately reports its physical output. A target write did
    // not manufacture this reading or alter the meter's reported power.
    await h.solar.setCapabilityValue('measure_power', 2050);
    h.grid(-50);
    mockHomeyInstance.settings.set('export_fixed', 0.08);
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(6000));
  });

  it('leaves production alone for positive export value even when import prices are negative', async () => {
    const h = await boot(0.08);
    expect(h.puts.mock.calls.filter(([path]) => path === CAP_PATH)).toEqual([]);
  });

  it('requires explicit opt-in and respects Simulation mode', async () => {
    const h = await boot(-0.05, false);
    expect(h.puts.mock.calls.filter(([path]) => path === CAP_PATH)).toEqual([]);
    mockHomeyInstance.settings.set('capacity_dry_run', true);
    mockHomeyInstance.settings.set(INVERTER_CURTAILMENT_DEVICES, { pv: true });
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(h.puts.mock.calls.filter(([path]) => path === CAP_PATH)).toEqual([]);
  });

  it('lets an existing solar-surplus load settle and receive its boost before curtailing the remainder', async () => {
    const tank = new MockDevice('tank', 'Water tank', [
      'onoff', 'measure_power', 'meter_power', 'measure_temperature', 'target_temperature', 'thermostat_mode',
    ], 'heater');
    for (const [capability, value] of [
      ['onoff', true], ['measure_power', 2000], ['meter_power', 100],
      ['measure_temperature', 19], ['target_temperature', 20], ['thermostat_mode', 'heat'],
    ] as const) await tank.setCapabilityValue(capability, value);
    const h = await boot(-0.05, true, false, tank);
    const boostIndex = h.puts.mock.calls.findIndex(([path, body]) => (
      path === 'manager/devices/device/tank/capability/target_temperature'
      && typeof body === 'object' && body !== null && 'value' in body && body.value === 22
    ));
    const curtailIndex = h.puts.mock.calls.findIndex(([path]) => path === CAP_PATH);
    expect(boostIndex).toBeGreaterThanOrEqual(0);
    expect(curtailIndex).toBeGreaterThan(boostIndex);
  });

  it('hands a held inverter back after a restart before limiting it again', async () => {
    const h = await boot(-0.05);
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(2050));
    await h.solar.setCapabilityValue('measure_power', 2050);
    await h.app.onUninit();
    h.puts.mockClear();
    const restarted = createApp();
    await restarted.onInit();
    for (let i = 0; i < 12; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    const caps = h.puts.mock.calls.filter(([path]) => path === CAP_PATH).map(([, body]) => body);
    // The restarted executor recovers the saved claim and returns the prior
    // limit before it admits any new curtailment.
    expect(caps[0]).toEqual(pelsCapabilityWrite(6000));
  });

  it('hands a held inverter back when the meter stops reporting', async () => {
    const h = await boot(-0.05);
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(2050));
    h.puts.mockClear();
    h.silenceMeter();
    // Past the 12-minute silence, the power owner's fail-closed pass releases it.
    for (let i = 0; i < 80; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(6000));
    expect(h.puts.mock.calls.filter(([path]) => path === CAP_PATH)).toEqual([[CAP_PATH, pelsCapabilityWrite(6000)]]);
  });

  it('hands an already limited inverter back when Simulation mode is enabled', async () => {
    const h = await boot(-0.05);
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(2050));
    mockHomeyInstance.settings.set('capacity_dry_run', true);
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(6000));
  });
  it('hands an unavailable inverter back instead of dropping its held claim from the plan', async () => {
    const h = await boot(-0.05);
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(2050));
    h.puts.mockClear();
    h.solar.setAvailable(false);
    await h.app.refreshTargetDevicesSnapshot();
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(6000));
  });

  it('hands an inverter back to its own mode without writing its dormant zero cap', async () => {
    const solar = createSolar('switchable');
    await solar.setCapabilityValue('target_power', 0);
    await solar.setCapabilityValue('target_power_mode', 'device');
    solar.setCapabilityMetadata('target_power_mode', { setable: true, values: [{ id: 'device' }, { id: 'homey' }] });
    const realPut = mockHomeyInstance.api.put;
    const h = await boot(-0.05, true, false, undefined, solar);
    const modePath = 'manager/devices/device/pv/capability/target_power_mode';
    expect(h.puts).toHaveBeenCalledWith(modePath, pelsCapabilityWrite('homey'));
    h.puts.mockClear();
    let failModeWrites = true;
    h.puts.mockImplementation(async (path: string, body?: unknown) => {
      if (path === modePath && failModeWrites) throw new Error('inverter app rejected the mode');
      return realPut(path, body);
    });
    mockHomeyInstance.settings.set('export_fixed', 0.08);
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(h.puts.mock.calls.some(([path]) => path === modePath)).toBe(true);
    expect(h.puts.mock.calls.filter(([path]) => path === CAP_PATH)).toEqual([]);
    failModeWrites = false;
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(h.puts).toHaveBeenCalledWith(modePath, pelsCapabilityWrite('device'));
    expect(h.puts.mock.calls.filter(([path]) => path === CAP_PATH)).toEqual([]);
    // The inverter's own mode report alone confirms the hand-back.
    expect(mockHomeyInstance.settings.get(`${INVERTER_CLAIM_PREFIX}pv`)).toBeFalsy();
    h.puts.mockClear();
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(h.puts.mock.calls.filter(([path]) => path === modePath || path === CAP_PATH)).toEqual([]);
  });

  it.each([
    ['larger range', 6000], ['smaller range', 6000], ['mode options', 6000],
    ['larger range', 0], ['smaller range', 0], ['mode options', 0],
  ] as const)('restores production after native %s changes with dormant cap %i', async (change, dormantW) => {
    const solar = createSolar('switchable');
    await solar.setCapabilityValue('target_power', dormantW);
    await solar.setCapabilityValue('target_power_mode', 'device');
    solar.setCapabilityMetadata('target_power_mode', { setable: true, values: [{ id: 'device' }, { id: 'homey' }] });
    const h = await boot(-0.05, true, false, undefined, solar);
    const modePath = 'manager/devices/device/pv/capability/target_power_mode';
    expect(h.puts).toHaveBeenCalledWith(modePath, pelsCapabilityWrite('homey'));
    h.puts.mockClear();
    if (change !== 'mode options') solar.setCapabilityMetadata('target_power', {
      min: 0, max: change === 'smaller range' ? 5000 : 7000, step: 1, setable: true,
    });
    else solar.setCapabilityMetadata('target_power_mode', { setable: true, values: [{ id: 'device' }, { id: 'homey' }, { id: 'eco' }] });
    await h.app.refreshTargetDevicesSnapshot();
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(10_000);
    await drainPending();
    expect(h.puts).toHaveBeenCalledWith(CAP_PATH, pelsCapabilityWrite(change === 'smaller range' ? 5000 : 6000));
    expect(h.puts.mock.calls.filter(([path]) => path === modePath)).toEqual([]);
  });

  describe('an inverter whose own app holds zero export', () => {
    async function bootZeroExport(exportPrice = -0.05) {
      const solar = new MockDevice('pv', 'Roof inverter', ['measure_power', 'meter_power', 'activepower_controlmode'], 'solarpanel');
      solar.setDriverIdentity({ driverId: `${HUAWEI}:sun2000_modbus` });
      await solar.setCapabilityValue('activepower_controlmode', '0');
      mockHomeyInstance.settings.set(HOMEY_FLOW_API_KEY, 'saved-key');
      const run = vi.spyOn(HomeyActionAccess.prototype, 'runAction').mockResolvedValue(undefined);
      const h = await boot(exportPrice, true, false, undefined, solar);
      return {
        ...h,
        cards: () => run.mock.calls.map(([, action]) => action.cardId),
        claim: () => mockHomeyInstance.settings.get(`${INVERTER_CLAIM_PREFIX}pv`),
        minutes: async (count: number) => {
          for (let i = 0; i < count * 6; i += 1) await vi.advanceTimersByTimeAsync(10_000);
          await drainPending();
        },
      };
    }

    it('starts it once, ignores the meter, and stops it when the export price turns positive', async () => {
      const h = await bootZeroExport();
      expect(h.cards()).toEqual([START_CARD]);
      expect(h.claim()).toMatchObject({ kind: 'zero_export', phase: 'engaging' });
      await h.solar.setCapabilityValue('activepower_controlmode', '6');
      for (const watts of [0, 2500, -400, 0]) {
        h.grid(watts);
        await h.minutes(2);
      }
      expect(h.claim()).toMatchObject({ phase: 'engaged' });
      expect(h.cards()).toEqual([START_CARD]);
      mockHomeyInstance.settings.set('export_fixed', 0.08);
      await h.minutes(1);
      expect(h.cards()).toEqual([START_CARD, STOP_CARD]);
      expect(h.claim()).toMatchObject({ phase: 'releasing' });
      await h.solar.setCapabilityValue('activepower_controlmode', '0');
      // The device poll reads the report within 5 minutes.
      await h.minutes(6);
      expect(h.claim()).toBeFalsy();
      expect(h.cards()).toEqual([START_CARD, STOP_CARD]);
    });

    it('stops it once for a silent meter and leaves it off for the rest of the costly stretch', async () => {
      const h = await bootZeroExport();
      await h.solar.setCapabilityValue('activepower_controlmode', '6');
      await h.minutes(1);
      h.silenceMeter();
      await h.minutes(13);
      expect(h.cards()).toEqual([START_CARD, STOP_CARD]);
      await h.solar.setCapabilityValue('activepower_controlmode', '0');
      // The device poll reads the report within 5 minutes.
      await h.minutes(6);
      expect(h.claim()).toBeFalsy();
      expect(h.cards()).toEqual([START_CARD, STOP_CARD]);
    });

    it('keeps holding it across a restart without another command', async () => {
      const h = await bootZeroExport();
      await h.solar.setCapabilityValue('activepower_controlmode', '6');
      await h.minutes(1);
      await h.app.onUninit();
      h.grid(0);
      await createApp().onInit();
      await h.minutes(3);
      expect(h.claim()).toMatchObject({ phase: 'engaged' });
      expect(h.cards()).toEqual([START_CARD]);
    });

    it('drops the claim and turns itself off when the owner picks another limit', async () => {
      const h = await bootZeroExport();
      await h.solar.setCapabilityValue('activepower_controlmode', '6');
      await h.minutes(1);
      await h.solar.setCapabilityValue('activepower_controlmode', '7');
      await h.minutes(2);
      expect(h.claim()).toBeFalsy();
      expect(mockHomeyInstance.settings.get(INVERTER_CURTAILMENT_DEVICES)).toEqual({ pv: false });
      expect(h.cards()).toEqual([START_CARD]);
    });
  });
});
