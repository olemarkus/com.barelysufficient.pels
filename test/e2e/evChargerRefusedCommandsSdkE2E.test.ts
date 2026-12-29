/**
 * SDK-boundary e2e: a charger whose app answers PELS's commands with an error
 * must not keep the rest of the home running over the limit.
 *
 * The water heater is ranked above the charger. PELS asks the charger first,
 * waits one relief window for the draw to fall, and then limits the heater,
 * because the refused command frees nothing. Nothing inside PELS is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW, CAPACITY_PRIORITIES, CONTROLLABLE_DEVICES,
  DEVICE_TARGET_POWER_CONFIGS, MANAGED_DEVICES, NATIVE_EV_WIRING_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';
import { HomeyHttpStatusError } from '../../lib/utils/homeyHttpStatusError';
import { connectLiveFeed } from '../helpers/liveFeedSocketHarness';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';

const START_MS = Date.UTC(2026, 11, 28, 21, 2, 0);
const CURRENT = 'target_charger_current';
const HEATER_W = 1_900;
const BASE_LOAD_W = 550;

/** Runs five minutes from a 25 A charge and returns each command with its second. */
async function runHome(limitKw: number, refuses: (amps: number) => boolean): Promise<string[]> {
  vi.setSystemTime(START_MS - 10 * 60_000);
  const charger = new MockDevice('charger', 'Charger', [
    'onoff', 'measure_power', CURRENT, 'evcharger_charging', 'evcharger_charging_state',
  ], 'evcharger');
  charger.setDriverIdentity({ ownerUri: 'homey:app:no.easee', driverId: 'homey:app:no.easee:charger' });
  charger.setCapabilityMetadata(CURRENT, { units: 'A', min: 0, max: 40, step: 1, setable: true });
  await charger.setCapabilityValue('onoff', true);
  await charger.setCapabilityValue('evcharger_charging', true);
  await charger.setCapabilityValue('evcharger_charging_state', 'plugged_in_charging');
  await charger.setCapabilityValue(CURRENT, 25);
  await charger.setCapabilityValue('measure_power', 25 * 230);
  const heater = new MockDevice('heater', 'Water heater', ['onoff', 'measure_power'], 'heater');
  heater.setSettings({ load: HEATER_W });
  await heater.setCapabilityValue('onoff', true);
  await heater.setCapabilityValue('measure_power', HEATER_W);
  setMockDrivers({ devices: new MockDriver('devices', [charger, heater]) });
  vi.setSystemTime(START_MS);

  const commands: string[] = [];
  const originalPut = mockHomeyInstance.api.put.bind(mockHomeyInstance.api);
  vi.spyOn(mockHomeyInstance.api, 'put').mockImplementation(async (path, body) => {
    const [, id, capability] = /device\/([^/]+)\/capability\/([^/]+)$/u.exec(path) ?? [];
    const { value } = body as { value: number | boolean };
    if (id) commands.push(`${(Date.now() - START_MS) / 1000}s ${id} ${String(value)}`);
    if (id === 'charger' && refuses(Number(value))) {
      throw new HomeyHttpStatusError(500, '{"error":"Failed to set the charger current"}');
    }
    await originalPut(path, body);
    if (id === 'heater') await heater.setCapabilityValue('measure_power', value === true ? HEATER_W : 0);
    if (id === 'charger' && capability === CURRENT) await charger.setCapabilityValue('measure_power', Number(value) * 230);
  });
  const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
  const draw = (device: MockDevice) => Number(device.getActualCapabilityValue('measure_power'));
  vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => {
    if (path === 'manager/energy/live') {
      return { items: [{ type: 'cumulative', id: 'meter', values: { W: BASE_LOAD_W + draw(charger) + draw(heater) } }] };
    }
    if (path === 'manager/flow/flow/' || path === 'manager/flow/advancedflow/') return {};
    return originalGet(path);
  });

  const { settings } = mockHomeyInstance;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter');
  settings.set(CAPACITY_LIMIT_KW, limitKw);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_PRIORITIES, { Home: { heater: 1, charger: 2 } });
  settings.set(CONTROLLABLE_DEVICES, { charger: true, heater: true });
  settings.set(MANAGED_DEVICES, { charger: true, heater: true });
  settings.set(NATIVE_EV_WIRING_DEVICES, { charger: true });
  settings.set(DEVICE_TARGET_POWER_CONFIGS, { charger: { enabled: true, preset: 'ev_charger_1_phase', max: 25 * 230 } });
  connectLiveFeed();
  await createApp().onInit();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  return commands;
}

const heaterCommands = (commands: string[]) => commands.filter((command) => command.includes(' heater '));

describe('EV charger that refuses its commands (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval',
      'clearInterval', 'setImmediate', 'clearImmediate'] });
    vi.setSystemTime(START_MS);
    resetMockHomey();
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('lowers a charger that obeys and leaves the water heater on', async () => {
    expect(await runHome(4, () => false)).toEqual(['0s charger 6']);
  });

  it.each([4, 3])('limits the water heater after 30 s when every command is refused (%s kW)', async (limitKw) => {
    const commands = await runHome(limitKw, () => true);
    expect(heaterCommands(commands)).toEqual(['30s heater false']);
    // The charger is still asked while the home is over its limit.
    expect(commands.at(-1)).toMatch(/ charger /u);
  });

  it('limits the water heater after 30 s when only the stop is refused', async () => {
    const commands = await runHome(3, (amps) => amps === 0);
    expect(commands).toEqual(['0s charger 6', '0s charger 0', '30s heater false']);
  });
});
