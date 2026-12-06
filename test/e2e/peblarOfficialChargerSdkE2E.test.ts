import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, DEVICE_TARGET_POWER_CONFIGS,
  MANAGED_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';

const ID = 'peblar';
const pathFor = (capability: string) => `manager/devices/device/${ID}/capability/${capability}`;
const HARDWARE_MAX_A = 16;
const WATTS_PER_AMP = 3 * 230;

/**
 * The official Peblar app (`com.peblar` 1.0.7, `home` driver), as the app behaves:
 * - `evcharger_limit_current` (6 A to the charger's maximum) sets the stored
 *   charge limit, and the poll reads it back.
 * - `evcharger_charging = false` sets the live limit to 0; `true` restores the
 *   last live limit. The poll publishes the switch as on while that live limit
 *   is 6 A or more.
 * The charger charges at the lower of the two limits.
 */
function simulatePeblar(charger: MockDevice, initialStoredA: number) {
  let backgroundW = 1000;
  let storedA = initialStoredA;
  let liveA = HARDWARE_MAX_A;
  let lastLiveA = HARDWARE_MAX_A;
  const writes: Array<{ capability: string; value: unknown }> = [];
  const rejected: number[] = [];
  const chargingW = (): number => (liveA >= 6 ? Math.min(liveA, storedA) * WATTS_PER_AMP : 0);
  const poll = (): void => {
    charger.setActualCapabilityValue('evcharger_charging', liveA >= 6);
    charger.setActualCapabilityValue('evcharger_charging_state', liveA >= 6 ? 'plugged_in_charging' : 'plugged_in_paused');
    charger.setActualCapabilityValue('evcharger_limit_current', storedA);
    charger.setActualCapabilityValue('measure_power', chargingW());
  };
  setInterval(poll, 10_000);
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    await originalPut(path, body);
    const value: unknown = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (path === pathFor('evcharger_charging') && typeof value === 'boolean') {
      writes.push({ capability: 'evcharger_charging', value });
      if (liveA >= 6) lastLiveA = liveA;
      liveA = value ? lastLiveA : 0;
    }
    if (path === pathFor('evcharger_limit_current') && typeof value === 'number') {
      if (!Number.isInteger(value) || value < 6 || value > HARDWARE_MAX_A) {
        rejected.push(value);
        throw new Error('out of range');
      }
      writes.push({ capability: 'evcharger_limit_current', value });
      storedA = value;
    }
  });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') return {
      items: [{ type: 'cumulative', id: 'meter-main', values: { W: backgroundW + chargingW() } }],
    };
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    return originalGet(path);
  });
  return {
    writes,
    rejected: () => rejected,
    storedA: () => storedA,
    paused: () => liveA < 6,
    setBackground: (watts: number) => { backgroundW = watts; },
  };
}

async function buildPeblar(storedA: number): Promise<MockDevice> {
  const device = new MockDevice(ID, 'Peblar', [
    'evcharger_charging', 'evcharger_charging_state', 'evcharger_limit_current', 'evcharger_limit_current_source',
    'measure_power', 'meter_power',
  ], 'evcharger');
  device.setDriverIdentity({ ownerUri: 'homey:app:com.peblar', driverId: 'homey:app:com.peblar:home' });
  device.setCapabilityMetadata('evcharger_limit_current', { setable: true, min: 6, max: HARDWARE_MAX_A, units: 'A' });
  await device.setCapabilityValue('evcharger_charging', true);
  await device.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
  await device.setCapabilityValue('evcharger_limit_current', storedA);
  await device.setCapabilityValue('evcharger_limit_current_source', 'charging_cable');
  await device.setCapabilityValue('measure_power', storedA * WATTS_PER_AMP);
  setMockDrivers({ chargers: new MockDriver('chargers', [device]) });
  return device;
}

function configureRuntime(limitW: number, overshoot: 'set_step' | 'turn_off' = 'set_step'): void {
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, limitW / 1000);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [ID]: true });
  mockHomeyInstance.settings.set(MANAGED_DEVICES, { [ID]: true });
  mockHomeyInstance.settings.set('overshoot_behaviors', { [ID]: { action: overshoot } });
  mockHomeyInstance.settings.set(DEVICE_TARGET_POWER_CONFIGS, { [ID]: { enabled: true, preset: 'ev_charger_3_phase' } });
  mockHomeyInstance.settings.set('charging_current_control', { [ID]: { method: 'built_in', confirmation: 'none' } });
}

describe('Official Peblar app (com.peblar) at the SDK boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [
      'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate',
      'clearTimeout', 'clearInterval', 'clearImmediate',
    ] });
    vi.setSystemTime(Date.UTC(2026, 11, 6, 8, 2));
    resetMockHomey();
    setMockDrivers({});
    connectLiveFeed();
  });
  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('lowers the charging current through evcharger_limit_current instead of pausing', async () => {
    const charger = await buildPeblar(HARDWARE_MAX_A);
    const simulation = simulatePeblar(charger, HARDWARE_MAX_A);
    configureRuntime(1000 + 9 * WATTS_PER_AMP);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(600_000);
    const currents = simulation.writes.filter(({ capability }) => capability === 'evcharger_limit_current')
      .map(({ value }) => value as number);
    expect(currents.length).toBeGreaterThan(0);
    for (const amps of currents) {
      expect(Number.isInteger(amps)).toBe(true);
      expect(amps).toBeGreaterThanOrEqual(6);
      expect(amps).toBeLessThanOrEqual(HARDWARE_MAX_A);
    }
    expect(simulation.storedA()).toBeLessThanOrEqual(9);
    expect(simulation.paused()).toBe(false);
  });

  it('raises the current no higher than the maximum the app declares', async () => {
    const charger = await buildPeblar(6);
    const simulation = simulatePeblar(charger, 6);
    configureRuntime(1000 + 30 * WATTS_PER_AMP);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(2_400_000);
    expect(simulation.storedA()).toBe(HARDWARE_MAX_A);
    expect(simulation.rejected()).toEqual([]);
  });

  it('pauses when 6 A does not fit, and sets the current before it resumes', async () => {
    const charger = await buildPeblar(HARDWARE_MAX_A);
    const simulation = simulatePeblar(charger, HARDWARE_MAX_A);
    configureRuntime(1000 + 9 * WATTS_PER_AMP, 'turn_off');
    simulation.setBackground(1000 + 11 * WATTS_PER_AMP);
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(95_000);
    expect(simulation.paused()).toBe(true);
    simulation.setBackground(1000);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(simulation.paused()).toBe(false);
    const resumeIndex = simulation.writes.findIndex(({ capability, value }) => (
      capability === 'evcharger_charging' && value === true));
    const lastCurrentBefore = simulation.writes.slice(0, resumeIndex)
      .filter(({ capability }) => capability === 'evcharger_limit_current').at(-1);
    expect(lastCurrentBefore?.value).toBeLessThanOrEqual(9);
  });
});
