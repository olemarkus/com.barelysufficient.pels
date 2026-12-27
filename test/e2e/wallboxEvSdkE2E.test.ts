import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CONTROLLABLE_DEVICES, MANAGED_DEVICES,
  OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { HomeyHttpStatusError } from '../../lib/utils/homeyHttpStatusError';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';

const ID = 'wallbox-ev';
const capabilityPath = /^manager\/devices\/device\/wallbox-ev\/capability\/(.+)$/u;
const OTHER_LOAD_W = 1400;
const VOLTS = 230;
const MIN_CHARGING_A = 6;
const MAX_CHARGING_A = 32;
const POLL_MS = 120_000;
const POLL_AFTER_COMMAND_MS = 30_000;

type Write = { capability: string; value: unknown; atS: number };

/**
 * The Wallbox EV app (`nl.luukschakenraad.wallbox`), as its store text
 * describes it:
 * - `target_power` acts only while `target_power_mode` is `homey`, also a
 *   target written before the mode; in `device` the app leaves the charger
 *   alone.
 * - The charging current is the target rounded down to whole amps on the
 *   phases the car charges on, at least 6 A. The app counts one phase until a
 *   poll has shown the car charging, then derives them from power and current.
 * - Below 6 A it pauses charging, and it resumes only a pause of its own.
 * - In `homey`, a start without a target high enough for 6 A fails.
 * - It reads the charger every 120 s and about 30 s after a start or stop;
 *   the capabilities it publishes change only then.
 */
function simulateWallboxEv(charger: MockDevice, carPhases: 1 | 3) {
  const startedAt = Date.now();
  const writes: Write[] = [];
  let refusedStarts = 0;
  let ownPauses = 0;
  let mode: unknown = 'device';
  let targetW: number | null = null;
  let running = false;
  let ownPause = false;
  let knownPhases = 1;
  let currentA = 16;
  const ampsFor = (watts: number | null): number => (
    watts === null ? 0 : Math.min(MAX_CHARGING_A, Math.floor(watts / (VOLTS * knownPhases)))
  );
  const chargingW = (): number => (running ? currentA * VOLTS * carPhases : 0);
  const pollSoon = (): void => { setTimeout(poll, POLL_AFTER_COMMAND_MS); };
  const followTarget = (): void => {
    if (mode !== 'homey' || targetW === null) return;
    const amps = ampsFor(targetW);
    if (amps < MIN_CHARGING_A) {
      if (!running) return;
      running = false;
      ownPause = true;
      ownPauses += 1;
      pollSoon();
      return;
    }
    currentA = amps;
    if (ownPause) {
      running = true;
      ownPause = false;
      pollSoon();
    }
  };
  function poll(): void {
    if (running && currentA > 0) knownPhases = Math.round(chargingW() / (VOLTS * currentA));
    followTarget();
    const status = running ? 'charging' : 'paused';
    charger.setActualCapabilityValue('status', status);
    charger.setActualCapabilityValue('evcharger_charging', running);
    charger.setActualCapabilityValue('evcharger_charging_state', running ? 'plugged_in_charging' : 'plugged_in_paused');
    charger.setActualCapabilityValue('measure_current', running ? currentA : 0);
    charger.setActualCapabilityValue('measure_power', chargingW());
  }
  setInterval(poll, POLL_MS);
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    const capability = capabilityPath.exec(path)?.[1];
    const value: unknown = body && typeof body === 'object' && 'value' in body ? body.value : undefined;
    if (capability) writes.push({ capability, value, atS: (Date.now() - startedAt) / 1000 });
    if (capability === 'evcharger_charging' && value === true) {
      if (mode === 'homey' && ampsFor(targetW) < MIN_CHARGING_A) {
        refusedStarts += 1;
        throw new HomeyHttpStatusError(500, JSON.stringify({ error: 'target power too low' }));
      }
      running = true;
      ownPause = false;
      followTarget();
      pollSoon();
    } else if (capability === 'evcharger_charging' && value === false) {
      running = false;
      ownPause = false;
      pollSoon();
    } else if (capability === 'target_power_mode') {
      mode = value;
      followTarget();
    } else if (capability === 'target_power' && (typeof value === 'number' || value === null)) {
      targetW = value;
      followTarget();
    }
    await originalPut(path, body);
  });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') return {
      items: [{ type: 'cumulative', id: 'meter-main', values: { W: OTHER_LOAD_W + chargingW() } }],
    };
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    return originalGet(path);
  });
  return {
    writes,
    running: () => running,
    refusedStarts: () => refusedStarts,
    ownPauses: () => ownPauses,
    writesOf: (capability: string) => writes.filter((write) => write.capability === capability),
  };
}

/** A new charger: paused with the car plugged in, in mode `device`, with no target set yet. */
async function buildPausedWallboxEv(): Promise<MockDevice> {
  const device = new MockDevice(ID, 'Wallbox EV', [
    'locked', 'evcharger_charging_state', 'evcharger_charging', 'measure_power', 'measure_current',
    'max_charging_current', 'meter_power.charged', 'meter_power.total', 'target_power', 'target_power_mode',
    'status', 'status_code', 'car_connected', 'eco_smart', 'last_updated', 'alarm_connectivity',
  ], 'evcharger');
  device.setDriverIdentity({
    ownerUri: 'homey:app:nl.luukschakenraad.wallbox', driverId: 'homey:app:nl.luukschakenraad.wallbox:wallbox',
  });
  device.setCapabilityMetadata('target_power', {
    units: 'W', min: 0, max: 22_080, step: 230, excludeMin: 0, excludeMax: 1380, setable: true,
  });
  device.setCapabilityMetadata('target_power_mode', { setable: true, values: [{ id: 'homey' }, { id: 'device' }] });
  device.setCapabilityMetadata('evcharger_charging', { setable: true });
  await device.setCapabilityValue('locked', false);
  await device.setCapabilityValue('status', 'paused');
  await device.setCapabilityValue('evcharger_charging', false);
  await device.setCapabilityValue('evcharger_charging_state', 'plugged_in_paused');
  await device.setCapabilityValue('car_connected', true);
  await device.setCapabilityValue('eco_smart', false);
  await device.setCapabilityValue('alarm_connectivity', false);
  await device.setCapabilityValue('measure_current', 0);
  await device.setCapabilityValue('max_charging_current', MAX_CHARGING_A);
  await device.setCapabilityValue('measure_power', 0);
  await device.setCapabilityValue('meter_power.charged', 0);
  await device.setCapabilityValue('meter_power.total', 1200);
  await device.setCapabilityValue('target_power', null);
  await device.setCapabilityValue('target_power_mode', 'device');
  setMockDrivers({ chargers: new MockDriver('chargers', [device]) });
  return device;
}

function configureRuntime(): void {
  mockHomeyInstance.settings.set('power_source', 'homey_energy');
  mockHomeyInstance.settings.set('homey_energy_meter_device_id', 'meter-main');
  mockHomeyInstance.settings.set(CAPACITY_LIMIT_KW, 10);
  mockHomeyInstance.settings.set(CAPACITY_MARGIN_KW, 0);
  mockHomeyInstance.settings.set(CAPACITY_DRY_RUN, false);
  mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Home');
  mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { [ID]: true });
  mockHomeyInstance.settings.set(MANAGED_DEVICES, { [ID]: true });
}

describe('Wallbox EV (nl.luukschakenraad.wallbox) at the SDK boundary', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: [
      'Date', 'performance', 'setTimeout', 'setInterval', 'setImmediate',
      'clearTimeout', 'clearInterval', 'clearImmediate',
    ] });
    vi.setSystemTime(Date.UTC(2026, 10, 6, 8, 2));
    resetMockHomey();
    setMockDrivers({});
    connectLiveFeed();
  });
  afterEach(async () => {
    await cleanupApps();
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('writes a power target before starting a new charger that has none', async () => {
    const charger = await buildPausedWallboxEv();
    const simulation = simulateWallboxEv(charger, 1);
    configureRuntime();
    await createApp().onInit();
    await vi.advanceTimersByTimeAsync(1_800_000);

    const { writes } = simulation;
    const modeClaim = writes.findIndex((write) => write.capability === 'target_power_mode' && write.value === 'homey');
    const firstTarget = writes.findIndex((write) => write.capability === 'target_power');
    const start = writes.findIndex((write) => write.capability === 'evcharger_charging' && write.value === true);
    expect(modeClaim).toBeGreaterThanOrEqual(0);
    expect(firstTarget).toBeGreaterThan(modeClaim);
    expect(start).toBeGreaterThan(firstTarget);
    for (const { value } of simulation.writesOf('target_power')) {
      expect(typeof value).toBe('number');
      expect(Number(value) % VOLTS).toBe(0);
      expect(Number(value)).toBeGreaterThanOrEqual(MIN_CHARGING_A * VOLTS);
    }
    expect(simulation.writesOf('evcharger_charging').map(({ value }) => value)).toEqual([true]);
    expect(simulation.refusedStarts()).toBe(0);
    expect(simulation.ownPauses()).toBe(0);
    expect(simulation.running()).toBe(true);
    expect(charger.getActualCapabilityValue('status')).toBe('charging');
  });
});
