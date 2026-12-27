/**
 * SDK-boundary e2e: a temperature Smart task on a thermostat set to "Save as
 * current mode target". The task is created through the settings route with the
 * policy already in force, so the shared creation gate admits the device; the
 * write fence then admits the task's setpoint. An outside setpoint change while
 * the task holds the device is not saved as the mode target, the same skip mode
 * preparation uses, and the next reading brings the device back to the task's
 * target as ordinary drift. The fence admits exactly the setpoint the thermostat
 * owner writes for the claim, also when the task's target is off the device's
 * step and Power-limit control is off, where the owner rounds toward less demand.
 * In an unbooked interval the standing mode can still run, and the thermostat
 * can save a new mode target. With Power-limit control off the task retains
 * its release posture and keeps outside changes out of the mode.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api';
import { seedHourlyFlowPricesForTests } from '../helpers/smartTaskPriceSourceFixture';
import { MockDevice, MockDriver, mockHomeyInstance, resetMockHomey, setMockDrivers } from '../mocks/homey';
import { cleanupApps, createApp, seedStoredPowerTrackerForTests } from '../utils/appTestUtils';
import { drainPending } from '../utils/asyncDrain';
import { connectLiveFeed, emitDeviceUpdate } from '../helpers/liveFeedSocketHarness';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CONTROLLABLE_DEVICES,
  DEBUG_LOGGING_TOPICS,
  MANAGED_DEVICES,
  OPERATING_MODE_SETTING,
  OVERSHOOT_BEHAVIORS,
} from '../../lib/utils/settingsKeys';
import { pelsCapabilityWrite } from '../helpers/ownCapabilityWrites';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = Date.UTC(2026, 10, 14);
const NOW_MS = DAY_MS + 13 * HOUR_MS + 50 * 60 * 1000;
const THERMOSTAT_ID = 'living-room-thermostat';
const CAPABILITIES = ['onoff', 'measure_power', 'measure_temperature', 'target_temperature'];
const MODE_TARGET_C = 10;
const OUTSIDE_TARGET_C = 18;
const TARGET_PATH = `manager/devices/device/${THERMOSTAT_ID}/capability/target_temperature`;

type StructuredRecord = Record<string, unknown> & { event?: string };

const seedSettings = (controllable: boolean): void => {
  const settings = mockHomeyInstance.settings;
  settings.set('power_source', 'homey_energy');
  settings.set('homey_energy_meter_device_id', 'meter-main');
  settings.set(OPERATING_MODE_SETTING, 'Home');
  settings.set(CAPACITY_LIMIT_KW, 10);
  settings.set(CAPACITY_MARGIN_KW, 0);
  settings.set(CAPACITY_DRY_RUN, false);
  settings.set('daily_budget_enabled', false);
  settings.set('price_optimization_enabled', true);
  settings.set(MANAGED_DEVICES, { [THERMOSTAT_ID]: true });
  settings.set(CONTROLLABLE_DEVICES, { [THERMOSTAT_ID]: controllable });
  settings.set('mode_device_targets', { Home: { [THERMOSTAT_ID]: MODE_TARGET_C } });
  settings.set('temperature_control_modes', { [THERMOSTAT_ID]: 'update_mode' });
  seedHourlyFlowPricesForTests(DAY_MS, Array.from({ length: 24 }, () => 70));
};

/**
 * A realtime `device.update` reporting a setpoint someone chose on the thermostat:
 * the device's own capabilities and current values, with only the target changed.
 */
const reportOutsideSetpoint = (device: MockDevice, targetC: number): void => {
  const payload = device.toHomeyApiDevice();
  const capabilitiesObj = payload.capabilitiesObj as Record<string, Record<string, unknown>>;
  emitDeviceUpdate({
    ...payload,
    capabilitiesObj: {
      ...capabilitiesObj,
      target_temperature: { ...capabilitiesObj.target_temperature, value: targetC, lastUpdated: new Date().toISOString() },
    },
  });
};

/** The app's log, recording each structured record it writes. */
const recordingLog = (log: (...args: unknown[]) => void) => {
  const records: StructuredRecord[] = [];
  return {
    records,
    log: (...args: unknown[]) => {
      for (const arg of args) {
        if (typeof arg !== 'string') continue;
        try {
          const parsed = JSON.parse(arg) as StructuredRecord;
          if (parsed.event) records.push(parsed);
        } catch { /* not a structured line */ }
      }
      log(...args);
    },
  };
};

async function tick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(60_000);
  await drainPending();
}

describe('a temperature Smart task under Save as current mode target (SDK-boundary e2e)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate', 'performance'],
    });
    vi.setSystemTime(NOW_MS);
    resetMockHomey();
    setMockDrivers({});
    vi.spyOn(mockHomeyInstance.clock, 'getTimezone').mockReturnValue('UTC');
  });

  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    { label: 'on its step', step: 0.5, controllable: true, taskTargetC: 21, writtenC: 21 },
    { label: 'off its step with Power-limit control off', step: 1, controllable: false, taskTargetC: 20.5, writtenC: 20 },
  ])('writes the task setpoint ($label) and keeps an outside change out of the mode target while it holds', async ({
    step, controllable, taskTargetC, writtenC,
  }) => {
    seedSettings(controllable);
    const { settings } = mockHomeyInstance;
    const thermostat = new MockDevice(THERMOSTAT_ID, 'Thermostat living room', CAPABILITIES, 'thermostat');
    thermostat.setCapabilityMetadata('target_temperature', { min: 4, max: 40, step });
    await thermostat.setCapabilityValue('onoff', true);
    await thermostat.setCapabilityValue('measure_power', 0);
    await thermostat.setCapabilityValue('measure_temperature', 13.3);
    await thermostat.setCapabilityValue('target_temperature', MODE_TARGET_C);
    setMockDrivers({ thermostats: new MockDriver('thermostats', [thermostat]) });
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
      path === 'manager/energy/live'
        ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 500 } }] }
        : originalGet(path)
    ));
    const writes = vi.spyOn(mockHomeyInstance.api, 'put');
    connectLiveFeed();
    const app = createApp();
    const { records, log } = recordingLog(app.log.bind(app));
    app.log = log;
    await app.onInit();
    await tick();

    const homey = mockHomeyInstance as never;
    expect(await api.ui_smart_task_create({
      homey, body: {
        deviceId: THERMOSTAT_ID, kind: 'temperature', target: taskTargetC,
        readyByLocalTime: '17:00', deadlineAtMs: DAY_MS + 17 * HOUR_MS,
      },
    })).toEqual({ ok: true });
    for (let minute = 0; minute < 3; minute += 1) await tick();
    expect(writes).toHaveBeenCalledWith(TARGET_PATH, pelsCapabilityWrite(writtenC));

    writes.mockClear();
    reportOutsideSetpoint(thermostat, OUTSIDE_TARGET_C);
    await drainPending();
    expect(records).toContainEqual(expect.objectContaining({
      event: 'observed_temperature_mode_update_skipped_while_task_holds_target',
      deviceId: THERMOSTAT_ID, temperature: OUTSIDE_TARGET_C, policy: 'update_mode',
    }));
    expect(records).not.toContainEqual(expect.objectContaining({ event: 'observed_temperature_mode_updated' }));
    expect(settings.get('mode_device_targets')).toEqual({ Home: { [THERMOSTAT_ID]: MODE_TARGET_C } });

    for (let minute = 0; minute < 2; minute += 1) await tick();
    expect(writes).toHaveBeenCalledWith(TARGET_PATH, pelsCapabilityWrite(writtenC));
    expect(settings.get('mode_device_targets')).toEqual({ Home: { [THERMOSTAT_ID]: MODE_TARGET_C } });
  });

  // Heating by 3°C takes 0.75 kWh, which fits entirely in the cheap hour at 01:00.
  const waitingTask = async (capabilities: string[], controllable: boolean) => {
    const setback = capabilities.includes('onoff') ? undefined : 15;
    const nowMs = DAY_MS + 45 * 60_000;
    vi.setSystemTime(nowMs);
    seedSettings(controllable);
    const { settings } = mockHomeyInstance;
    settings.set('mode_device_targets', { Home: { [THERMOSTAT_ID]: 20 } });
    settings.set(DEBUG_LOGGING_TOPICS, ['deferred_objectives']);
    if (setback !== undefined) {
      settings.set(OVERSHOOT_BEHAVIORS, { [THERMOSTAT_ID]: { action: 'set_temperature', temperature: setback } });
    }
    seedHourlyFlowPricesForTests(DAY_MS, Array.from({ length: 24 }, (_, hour) => (hour === 1 ? 10 : 100)));
    seedStoredPowerTrackerForTests({
      objectiveProfiles: {
        [THERMOSTAT_ID]: {
          updatedAtMs: nowMs,
          lastSample: { observedAtMs: nowMs, value: 19 },
          kwhPerUnit: {
            sampleCount: 8, mean: 0.25, m2: 0, min: 0.25, max: 0.25, confidence: 'high', lastUpdatedMs: nowMs,
          },
          acceptedSamples: 8,
          rejectedSamples: 0,
        },
      },
    });
    const thermostat = new MockDevice(THERMOSTAT_ID, 'Thermostat living room', capabilities, 'thermostat');
    thermostat.setCapabilityMetadata('target_temperature', { min: 4, max: 40, step: 0.5 });
    if (capabilities.includes('onoff')) await thermostat.setCapabilityValue('onoff', true);
    await thermostat.setCapabilityValue('measure_power', 0);
    await thermostat.setCapabilityValue('measure_temperature', 19);
    await thermostat.setCapabilityValue('target_temperature', 20);
    setMockDrivers({ thermostats: new MockDriver('thermostats', [thermostat]) });
    const originalGet = mockHomeyInstance.api.get.bind(mockHomeyInstance.api);
    vi.spyOn(mockHomeyInstance.api, 'get').mockImplementation(async (path: string) => (
      path === 'manager/energy/live'
        ? { items: [{ type: 'cumulative', id: 'meter-main', values: { W: 500 } }] }
        : originalGet(path)
    ));
    const writes = vi.spyOn(mockHomeyInstance.api, 'put');
    connectLiveFeed();
    const app = createApp();
    const { records, log } = recordingLog(app.log.bind(app));
    app.log = log;
    await app.onInit();
    expect(await api.ui_smart_task_create({
      homey: app.homey, body: {
        deviceId: THERMOSTAT_ID, kind: 'temperature', target: 22,
        readyByLocalTime: '04:00', deadlineAtMs: DAY_MS + 4 * HOUR_MS,
      },
    })).toEqual({ ok: true });
    for (let minute = 0; minute < 3; minute += 1) await tick();
    expect(records.filter(({ event }) => event === 'deferred_objective_horizon_planned').at(-1)).toMatchObject({
      deviceId: THERMOSTAT_ID, currentHourClaim: 'released',
    });
    return { thermostat, settings, writes, records, setback };
  };

  const thermostats = [
    { label: 'a setback temperature', capabilities: ['measure_power', 'measure_temperature', 'target_temperature'] },
    { label: 'switch-off', capabilities: CAPABILITIES },
  ];

  it.each(thermostats)('uses the mode before the booking and the task during it ($label)', async ({
    capabilities,
  }) => {
    const { thermostat, settings, writes } = await waitingTask(capabilities, true);
    const switchPath = `manager/devices/device/${THERMOSTAT_ID}/capability/onoff`;
    expect(writes).not.toHaveBeenCalledWith(switchPath, pelsCapabilityWrite(false));
    await expect(thermostat.getCapabilityValue('target_temperature')).resolves.toBe(20);

    reportOutsideSetpoint(thermostat, OUTSIDE_TARGET_C);
    await drainPending();
    expect(settings.get('mode_device_targets')).toEqual({ Home: { [THERMOSTAT_ID]: OUTSIDE_TARGET_C } });

    settings.set('mode_device_targets', { Home: { [THERMOSTAT_ID]: 20.5 } });
    await vi.advanceTimersByTimeAsync(DAY_MS + HOUR_MS - 60_000 - Date.now());
    await drainPending();
    expect(writes).toHaveBeenCalledWith(TARGET_PATH, pelsCapabilityWrite(20.5));
    expect(writes).not.toHaveBeenCalledWith(TARGET_PATH, pelsCapabilityWrite(22));

    await tick();
    await tick();
    expect(writes).toHaveBeenCalledWith(TARGET_PATH, pelsCapabilityWrite(22));
    expect(writes).not.toHaveBeenCalledWith(switchPath, pelsCapabilityWrite(false));
    expect(settings.get('mode_device_targets')).toEqual({ Home: { [THERMOSTAT_ID]: 20.5 } });
  });

  it.each(thermostats)('with Power-limit control off, ignores outside changes during release ($label)', async ({
    capabilities,
  }) => {
    const { thermostat, settings, writes, records, setback } = await waitingTask(capabilities, false);
    const releaseWrite = setback === undefined
      ? [`manager/devices/device/${THERMOSTAT_ID}/capability/onoff`, pelsCapabilityWrite(false)]
      : [TARGET_PATH, pelsCapabilityWrite(setback)];
    expect(writes).toHaveBeenCalledWith(...releaseWrite);

    if (setback === undefined) await expect(thermostat.getCapabilityValue('onoff')).resolves.toBe(false);
    writes.mockClear();
    reportOutsideSetpoint(thermostat, OUTSIDE_TARGET_C);
    await drainPending();
    expect(records).toContainEqual(expect.objectContaining({
      event: 'observed_temperature_mode_update_skipped_while_task_holds_target',
      deviceId: THERMOSTAT_ID, temperature: OUTSIDE_TARGET_C, policy: 'update_mode',
    }));
    expect(records).not.toContainEqual(expect.objectContaining({ event: 'observed_temperature_mode_updated' }));
    for (let minute = 0; minute < 2; minute += 1) await tick();
    if (setback === undefined) {
      // The device stays off, and PELS writes no setpoint to it while it is off.
      await expect(thermostat.getCapabilityValue('onoff')).resolves.toBe(false);
      expect(writes).not.toHaveBeenCalledWith(TARGET_PATH, expect.anything());
    } else {
      expect(writes).toHaveBeenCalledWith(TARGET_PATH, pelsCapabilityWrite(setback));
    }
    expect(settings.get('mode_device_targets')).toEqual({ Home: { [THERMOSTAT_ID]: 20 } });
  });
});
