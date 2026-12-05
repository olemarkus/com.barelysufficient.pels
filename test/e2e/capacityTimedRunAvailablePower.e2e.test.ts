// SDK-boundary e2e: a capacity timed run and a smart task that runs its relay
// on available power.
//
// An energy task whose heater stops taking energy (its thermostat cut out
// behind the relay) serves the relay on available power: the relay stays on
// only while its full draw, which the meter has not seen, fits the room left.
// Restore starts such a relay after every ordinary candidate, and only on room
// for its draw with the restore buffer. A timed run must not start it on less:
// the run ends at the next build because the relay draws nothing, and the
// relay is then switched off again as soon as the house moves a little.
//
// Nothing internal is mocked. Power enters through the Homey Energy poll, the
// task, the planner and the executor are the real ones, and only what PELS
// writes back through the SDK is observed.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import api from '../../api';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { captureLogger } from '../utils/loggerCapture';
import {
  CAPACITY_DRY_RUN, CAPACITY_LIMIT_KW, CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES, DAILY_BUDGET_ENABLED,
  MANAGED_DEVICES, OPERATING_MODE_SETTING,
} from '../../lib/utils/settingsKeys';

const DEVICE_ID = 'relay-water-heater';
const MIN_MS = 60_000;
const POLL_MS = 10_000;
const HOUR_MS = 3_600_000;
const HOUR_START_MS = Date.UTC(2026, 0, 1, 17);
const DEADLINE_MS = HOUR_START_MS + 4 * HOUR_MS;
const HEATER_W = 2_000;

const flushDetached = async (rounds = 12): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await vi.advanceTimersByTimeAsync(0);
    await new Promise<void>((resolve) => { process.nextTick(resolve); });
  }
};

describe('capacity timed run and a relay on available power (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    // Boot in the previous hour so the measured hour is sampled from :00.
    vi.setSystemTime(HOUR_START_MS - 2 * MIN_MS);
    resetMockHomey();
    setMockDrivers({});
  });
  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('leaves the relay to restore, so it is not started and switched off again', async () => {
    const heater = new MockDevice(DEVICE_ID, 'Relay water heater', ['onoff', 'measure_power'], 'socket');
    heater.setSettings({ load: HEATER_W });
    await heater.setCapabilityValue('onoff', true);
    await heater.setCapabilityValue('measure_power', HEATER_W);
    setMockDrivers({ relays: new MockDriver('relays', [heater]) });
    const settings = mockHomeyInstance.settings;
    settings.set('power_source', 'homey_energy');
    settings.set('homey_energy_meter_device_id', 'meter-main');
    settings.set(CAPACITY_LIMIT_KW, 5);
    settings.set(CAPACITY_MARGIN_KW, 0.3);
    settings.set(CAPACITY_DRY_RUN, false);
    settings.set(DAILY_BUDGET_ENABLED, false);
    settings.set(OPERATING_MODE_SETTING, 'Home');
    settings.set(MANAGED_DEVICES, { [DEVICE_ID]: true });
    settings.set(CONTROLLABLE_DEVICES, { [DEVICE_ID]: true });
    settings.set('capacity_priorities', { Home: { [DEVICE_ID]: 1 } });
    settings.set('price_optimization_enabled', true);
    seedHourlyFlowPricesForTests(Date.UTC(2026, 0, 1), Array.from({ length: 24 }, () => 10));
    settings.set(`deferred_objective.${DEVICE_ID}`, {
      enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 6, deadlineAtMs: DEADLINE_MS,
    });

    // The heater draws while its relay is on and its thermostat calls for heat.
    let backgroundW = 500;
    let thermostatCalls = true;
    const isOn = async (): Promise<boolean> => (await heater.getCapabilityValue('onoff')) === true;
    const heaterW = async (): Promise<number> => (thermostatCalls && await isOn() ? HEATER_W : 0);
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
      path === 'manager/energy/live'
        ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: backgroundW + await heaterW() } }] }
        : originalGet(path)
    ));

    const app = createApp();
    await app.onInit();
    const log = captureLogger('info', []);
    onTestFinished(log.restore);
    const switches: { minute: number; on: boolean }[] = [];
    let previousOn = await isOn();
    const pollUntil = async (minute: number, onPoll: () => void = () => undefined): Promise<void> => {
      while (Date.now() < HOUR_START_MS + minute * MIN_MS) {
        await vi.advanceTimersByTimeAsync(POLL_MS);
        await flushDetached();
        const on = await isOn();
        const draw = await heaterW();
        if (draw !== await heater.getCapabilityValue('measure_power')) {
          await heater.setCapabilityValue('measure_power', draw);
          await api.ui_refresh_devices({ homey: mockHomeyInstance as never });
        }
        if (on !== previousOn) switches.push({ minute: (Date.now() - HOUR_START_MS) / MIN_MS, on });
        previousOn = on;
        onPoll();
      }
    };

    // The heater heats for three minutes, then its thermostat cuts out behind
    // the relay. The task confirms it takes no energy and runs it on available
    // power; the relay stays on with the house far under its limit.
    await pollUntil(3);
    thermostatCalls = false;
    await pollUntil(20);
    const { deferredObjectiveActivePlans } = await api.ui_bootstrap({ homey: mockHomeyInstance as never });
    expect(deferredObjectiveActivePlans?.plansByDeviceId[DEVICE_ID]?.diagnosticReasonCode)
      .toBe('objective_not_accepting_energy');
    expect(await isOn()).toBe(true);
    expect(switches).toEqual([]);

    // The house rises until the relay's 2 kW no longer fits, so it is switched
    // off. As the hour's unused energy lifts the pace, there is room for it
    // again. Right after PELS turns it back on, the house moves by 0.2 kW.
    backgroundW = 4_800;
    let moved = false;
    // Up to the end-of-hour drain at :50, which winds the house down anyway.
    await pollUntil(49.5, () => {
      if (!moved && switches.some(({ on }) => on)) {
        moved = true;
        backgroundW += 200;
      }
    });

    // Off once for the rise, on once when restore has room for its draw with
    // the restore buffer, and kept on through the 0.2 kW move. A timed run
    // started it at :25.5 and it was cut 30 s later, then started again.
    expect(switches.map(({ on }) => on)).toEqual([false, true]);
    expect(log.findEvents('capacity_timed_run_started')).toEqual([]);
  });
});
