// SDK-boundary e2e for how PELS stops driving a home battery. Nothing internal is mocked: a
// claim record a previous run left enters as a persisted Homey setting, the
// battery enters through the real device API, the opt-out as the owner's
// settings write, and what is asserted is what PELS writes back through the
// SDK (`api.put`), the settings it leaves, and its structured logs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockHomeyInstance, resetMockHomey, setMockDrivers, MockDriver, MockDevice } from '../mocks/homey';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { partialDouble } from '../helpers/partialDouble';
import { HOMEY_FLOW_API_KEY } from '../../lib/device/transport/homeyActionAccess';
import { buildMarstekConnectorBatteryDevice } from '../helpers/homeBatteryMock';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';


import { CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import { stubHttpRequest } from '../helpers/httpRequestStub';
import type { HttpRequester, HttpResponse } from '../../lib/utils/httpRequest';

describe('home battery release sequence', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(Date.UTC(2026, 11, 10, 12, 0, 0));
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('balances an ordinary load with three Auto batteries, absorbs returning solar and stops discharge for EV charging', async () => {
    const ids = ['first', 'second', 'third'];
    const batteries = ids.map(id => {
      const battery = buildMarstekConnectorBatteryDevice({ id });
      battery.setActualCapabilityValue('measure_battery', 87);
      return battery;
    });
    const charger = new MockDevice('ev', 'EV', ['measure_power', 'evcharger_charging', 'evcharger_charging_state'], 'evcharger');
    charger.setActualCapabilityValue('measure_power', 0);
    charger.setActualCapabilityValue('evcharger_charging', false);
    charger.setActualCapabilityValue('evcharger_charging_state', 'plugged_in_awaiting_start');
    setMockDrivers({ home: new MockDriver('home', [...batteries, charger]) });
    mockHomeyInstance.settings.set('power_source', 'homey_energy');
    mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
    mockHomeyInstance.settings.set('capacity_enabled', false);
    mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
    mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
    mockHomeyInstance.settings.set('price_scheme', 'flow');
    mockHomeyInstance.settings.set(HOMEY_FLOW_API_KEY, 'test-flow-key');
    mockHomeyInstance.settings.set('managed_devices', { ev: true });
    mockHomeyInstance.settings.set('controllable_devices', Object.fromEntries(ids.map(id => [id, true])));
    mockHomeyInstance.settings.set(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, Object.fromEntries(ids.map(id => [id, {
      enabled: true, usableCapacityKWh: 5.12, minimumReservePercent: 12,
      roundTripEfficiency: 0.9, wearCostPerKWh: 0, priceUnit: 'price units',
      exportPolicy: { kind: 'household_only' }, holdDischargeDuringEvCharging: true,
    }])));
    let houseW = 450;
    let solarW = 0;
    const targets = new Map<string, number>();
    const actualModes = new Map(ids.map(id => [id, 'passive']));
    const modeCard = 'homey:app:com.niewold.marstek:marstek_auto_mode';
    const passiveCard = 'homey:app:com.niewold.marstek:marstek_passive_mode';
    const readModeCard = 'homey:app:com.niewold.marstek:marstek_get_mode';
    const reads: string[] = [];
    const commands: Array<{ id: string; mode: 'auto' | 'passive'; targetW: number }> = [];
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    let gridW = houseW;
    const measure = () => {
      const demandW = houseW + Number(charger.getActualCapabilityValue('measure_power')) - solarW;
      let total = 0;
      for (const battery of batteries) {
        const power = actualModes.get(battery.idValue) === 'auto'
          ? -demandW / batteries.length : targets.get(battery.idValue) ?? 0;
        battery.setActualCapabilityValue('measure_power', power, { emitDeviceUpdate: false });
        total += power;
      }
      gridW = demandW + total;
      return gridW;
    };
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
      if (path === 'manager/flow/flowcardaction') return [modeCard, passiveCard, readModeCard].map(id => ({ id }));
      if (path === 'manager/energy/live') return {
        items: [{ type: 'cumulative', id: 'meter-main', values: { W: measure() } }],
        totalGenerated: { W: solarW },
      };
      return originalGet(path);
    });
    stubHttpRequest(vi.fn<HttpRequester>(async (url, options) => {
      const path = decodeURIComponent(String(url));
      if (options?.method === 'POST' && path.includes('/flowcardaction/')) {
        const args = (JSON.parse(String(options.body)) as { args: { device: { id: string }; power?: number } }).args;
        const id = args.device.id;
        const battery = batteries.find(device => device.idValue === id);
        if (!battery) throw new Error('Unexpected battery action');
        if (path.includes(readModeCard)) {
          reads.push(id);
          // The action refreshes the Homey report; a control write alone does not.
          setTimeout(() => battery.setActualCapabilityValue('battery_mode', actualModes.get(id)), 10);
        } else {
          const mode = path.includes(modeCard) ? 'auto' : 'passive';
          const targetW = mode === 'passive' ? -(args.power ?? 0) : 0;
          commands.push({ id, mode, targetW });
          targets.set(id, targetW);
          actualModes.set(id, mode);
        }
      }
      return partialDouble<HttpResponse>({
        ok: true,
        headers: partialDouble<HttpResponse['headers']>({ get: () => 'mock-homey-id' }),
        json: async () => options?.method === 'POST' ? { error: null } : { intersectedScopes: ['homey.flow'] },
      });
    }));
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(150_000);
    expect(batteries.map(b => b.getActualCapabilityValue('battery_mode'))).toEqual(['auto', 'auto', 'auto']);
    expect(gridW).toBe(0);
    const count = commands.length;
    expect(reads.slice().sort()).toEqual(ids.slice().sort());
    expect(commands.map(c => c.id).sort()).toEqual(ids.slice().sort());
    const readCount = reads.length;
    houseW = 1500;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(gridW).toBe(0);
    expect(commands).toHaveLength(count);
    expect(reads).toHaveLength(readCount);
    houseW = 450;
    solarW = 2075;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(gridW).toBeLessThanOrEqual(100);
    expect(gridW).toBeGreaterThanOrEqual(-200);
    solarW = 0;
    charger.setActualCapabilityValue('evcharger_charging', true);
    charger.setActualCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
    charger.setActualCapabilityValue('measure_power', 1500);
    await vi.advanceTimersByTimeAsync(160_000);
    expect(commands.filter(c => c.mode === 'passive' && c.targetW === 0).map(c => c.id).sort()).toEqual(ids.slice().sort());
    expect(batteries.map(b => b.getActualCapabilityValue('battery_mode'))).toEqual(['passive', 'passive', 'passive']);
    expect(gridW).toBe(1950);
  });
});
