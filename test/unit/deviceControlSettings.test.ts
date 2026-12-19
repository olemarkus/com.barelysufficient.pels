import { ignoredDeviceJournal } from '../helpers/deviceJournalStub';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { DeviceControlSettings } from '../../lib/device/deviceControlSettings';
import { captureLogger } from '../utils/loggerCapture';
import { buildTargetPowerReachabilityState } from '../../lib/device/targetPowerReachability';
import {
  CONTROLLABLE_DEVICES,
  DEVICE_BINARY_SWITCHES,
  DEVICE_DRIVER_OVERRIDES,
  DEVICE_POWER_SOURCES,
  EV_CAR_ASSOCIATIONS,
  LAST_RESORT_DEVICES,
  EV_CHARGING_SESSION_SMOOTHING,
  MANAGED_DEVICES,
  OVERSHOOT_BEHAVIORS,
  TEMPERATURE_BOOST_SETTINGS,
  DEVICE_TARGET_POWER_CONFIGS,
  DEVICE_TARGET_POWER_REACHABILITY,
  TEMPERATURE_CONTROL_DISABLED_DEVICES,
} from '../../lib/utils/settingsKeys';
import { TimerRegistry } from '../../lib/utils/timerRegistry';

/**
 * A settings double whose values the spec can change between reads, so the
 * last-good cases establish a held map with one read and then fail the next.
 * An unset key answers `null`, as the SDK does.
 */
const settingsDouble = (initial: Record<string, unknown> = {}, keys?: string[]) => {
  const values: Record<string, unknown> = { ...initial };
  const port = {
    throwOn: undefined as string | undefined,
    get: (key: string): unknown => {
      if (key === port.throwOn) throw new Error('settings unavailable');
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null;
    },
    getKeys: (): string[] => keys ?? Object.keys(values),
  };
  return { port, values };
};

const loaded = (port: ConstructorParameters<typeof DeviceControlSettings>[0]): DeviceControlSettings => {
  const settings = new DeviceControlSettings(port, ignoredDeviceJournal, new TimerRegistry());
  settings.reload();
  return settings;
};

const temperatureDevice = { deviceType: 'temperature' as const };

describe('DeviceControlSettings power-limit setting history', () => {
  const eventName = 'device_power_limit_settings_changed';

  it('enables battery power limiting unless the owner explicitly disables it', () => {
    const { port } = settingsDouble({ controllable_devices: { disabled: false, enabled: true } });
    const settings = loaded(port);
    expect(settings.isBatteryPowerLimitEnabled('absent')).toBe(true);
    expect(settings.isBatteryPowerLimitEnabled('enabled')).toBe(true);
    expect(settings.isBatteryPowerLimitEnabled('disabled')).toBe(false);
  });

  it('records accepted changes to the toggle and temperature limits in both diagnostic streams', () => {
    const { port, values } = settingsDouble({
      [CONTROLLABLE_DEVICES]: { heater: true },
      [OVERSHOOT_BEHAVIORS]: { heater: { action: 'set_temperature', temperature: 22, coolingTemperature: 26 } },
    });
    const journal = { record: vi.fn() };
    const saved = captureLogger();
    onTestFinished(() => saved.restore());
    const settings = new DeviceControlSettings(port, journal, new TimerRegistry());

    settings.reload();
    settings.reload();
    expect(journal.record).not.toHaveBeenCalled();

    values[CONTROLLABLE_DEVICES] = { heater: false };
    settings.reload();
    values[OVERSHOOT_BEHAVIORS] = { heater: { action: 'set_temperature', temperature: 21, coolingTemperature: 27 } };
    settings.reload();
    expect(settings.isControllable('heater')).toBe(false);
    expect(settings.getConfiguredShedBehavior('heater')).toEqual({
      action: 'set_temperature', temperature: 21, coolingTemperature: 27,
    });

    const initial = { action: 'set_temperature', temperature: 22, coolingTemperature: 26 };
    const changed = { action: 'set_temperature', temperature: 21, coolingTemperature: 27 };
    const expectedChanges = [
      {
        component: 'devices', event: eventName, deviceId: 'heater',
        previous: { powerLimitControl: true, configuredShedBehavior: initial },
        current: { powerLimitControl: false, configuredShedBehavior: initial },
      },
      {
        component: 'devices', event: eventName, deviceId: 'heater',
        previous: { powerLimitControl: false, configuredShedBehavior: initial },
        current: { powerLimitControl: false, configuredShedBehavior: changed },
      },
    ];
    expect(journal.record.mock.calls).toEqual(expectedChanges.map((event) => [['heater'], event]));
    expect(saved.findEvents(eventName)).toMatchObject(expectedChanges);
  });

  it('treats a verified unset key as the baseline and ignores explicit defaults', () => {
    const { port, values } = settingsDouble();
    const journal = { record: vi.fn() };
    const settings = new DeviceControlSettings(port, journal, new TimerRegistry());
    settings.reload();

    values[CONTROLLABLE_DEVICES] = { heater: false };
    values[OVERSHOOT_BEHAVIORS] = { heater: { action: 'turn_off' } };
    settings.reload();
    expect(journal.record).not.toHaveBeenCalled();

    values[CONTROLLABLE_DEVICES] = { heater: true };
    values[OVERSHOOT_BEHAVIORS] = { heater: { action: 'set_step' } };
    settings.reload();
    values[CONTROLLABLE_DEVICES] = {};
    values[OVERSHOOT_BEHAVIORS] = {};
    settings.reload();
    expect(journal.record).toHaveBeenCalledTimes(2);
    expect(journal.record).toHaveBeenLastCalledWith(['heater'], expect.objectContaining({
      previous: { powerLimitControl: true, configuredShedBehavior: { action: 'set_step' } },
      current: { powerLimitControl: false, configuredShedBehavior: { action: 'turn_off' } },
    }));
  });

  it('keeps the last accepted maps across malformed or failed reloads and ignores the first successful baseline', () => {
    const { port, values } = settingsDouble({
      [CONTROLLABLE_DEVICES]: null,
      [OVERSHOOT_BEHAVIORS]: [],
    });
    const journal = { record: vi.fn() };
    const settings = new DeviceControlSettings(port, journal, new TimerRegistry());
    settings.reload();

    values[CONTROLLABLE_DEVICES] = { heater: true };
    values[OVERSHOOT_BEHAVIORS] = { heater: { action: 'set_step' } };
    settings.reload();
    expect(journal.record).not.toHaveBeenCalled();

    values[CONTROLLABLE_DEVICES] = { heater: 'false' };
    values[OVERSHOOT_BEHAVIORS] = null;
    settings.reload();
    expect(settings.isControllable('heater')).toBe(true);
    expect(settings.getConfiguredShedBehavior('heater')).toEqual({ action: 'set_step' });
    expect(journal.record).not.toHaveBeenCalled();

    values[CONTROLLABLE_DEVICES] = {};
    values[OVERSHOOT_BEHAVIORS] = {};
    port.throwOn = EV_CAR_ASSOCIATIONS;
    expect(() => settings.reload()).toThrow('settings unavailable');
    expect(settings.isControllable('heater')).toBe(true);
    expect(settings.getConfiguredShedBehavior('heater')).toEqual({ action: 'set_step' });
    expect(journal.record).not.toHaveBeenCalled();

    port.throwOn = undefined;
    settings.reload();
    expect(journal.record).toHaveBeenCalledTimes(1);
  });
});

describe('DeviceControlSettings EV charging continuity', () => {
  it('defaults off and admits healthy opt-ins independently', () => {
    const settings = loaded(settingsDouble({
      [EV_CHARGING_SESSION_SMOOTHING]: { first: true, second: false, malformed: 'true' },
    }).port);
    expect(settings.getChargingContinuityPreference('first')).toBe(true);
    expect(settings.getChargingContinuityPreference('second')).toBe(false);
    expect(settings.getChargingContinuityPreference('malformed')).toBe(false);
    expect(settings.getChargingContinuityPreference('missing')).toBe(false);
  });

  it('retains accepted preferences on unavailable reads and clears proven absence', () => {
    const { port, values } = settingsDouble({ [EV_CHARGING_SESSION_SMOOTHING]: { charger: true } });
    const settings = loaded(port);
    values[EV_CHARGING_SESSION_SMOOTHING] = null;
    settings.reload();
    expect(settings.getChargingContinuityPreference('charger')).toBe(true);
    delete values[EV_CHARGING_SESSION_SMOOTHING];
    settings.reload();
    expect(settings.getChargingContinuityPreference('charger')).toBe(false);
  });
});

describe('DeviceControlSettings managed filter', () => {
  it('reports inactive for an empty managed map', () => {
    expect(loaded(settingsDouble({ [MANAGED_DEVICES]: {} }).port).isManagedFilterActive()).toBe(false);
  });

  it('reports inactive for an all-false managed map', () => {
    // Explicit opt-outs alone must not switch the runtime to the explicit-only
    // managed set; devices with no key remain implicitly managed.
    const settings = loaded(settingsDouble({ [MANAGED_DEVICES]: { 'vt-1': false, 'socket-1': false } }).port);
    expect(settings.isManagedFilterActive()).toBe(false);
  });

  it('reports active when at least one device is explicitly enabled', () => {
    expect(loaded(settingsDouble({ [MANAGED_DEVICES]: { ev1: true } }).port).isManagedFilterActive()).toBe(true);
    expect(loaded(settingsDouble({ [MANAGED_DEVICES]: { ev1: true, 'vt-1': false } }).port).isManagedFilterActive())
      .toBe(true);
  });

  it('updates the filter decision with each accepted managed generation', () => {
    const { port, values } = settingsDouble({ [MANAGED_DEVICES]: { heater: true } });
    const settings = loaded(port);

    values[MANAGED_DEVICES] = { heater: false, socket: false };
    settings.reload();
    expect(settings.isManagedFilterActive()).toBe(false);
    expect(settings.isManaged('heater')).toBe(false);

    values[MANAGED_DEVICES] = {};
    settings.reload();
    expect(settings.isManagedFilterActive()).toBe(false);

    values[MANAGED_DEVICES] = { socket: true };
    settings.reload();
    expect(settings.isManagedFilterActive()).toBe(true);
    expect(settings.isManaged('socket')).toBe(true);
  });

  it('retains the managed map and filter decision when the read is unavailable or malformed', () => {
    const { port, values } = settingsDouble({ [MANAGED_DEVICES]: { heater: true } });
    const settings = loaded(port);

    for (const value of [null, undefined, { heater: 'yes' }, []]) {
      values[MANAGED_DEVICES] = value;
      settings.reload();
      expect(settings.isManaged('heater')).toBe(true);
      expect(settings.isManagedFilterActive()).toBe(true);
    }
  });

  it('adopts neither the map nor its filter decision when a later settings read throws', () => {
    const { port, values } = settingsDouble({ [MANAGED_DEVICES]: { heater: true } });
    const settings = loaded(port);

    values[MANAGED_DEVICES] = { heater: false };
    port.throwOn = EV_CAR_ASSOCIATIONS;
    expect(() => settings.reload()).toThrow('settings unavailable');
    expect(settings.isManaged('heater')).toBe(true);
    expect(settings.isManagedFilterActive()).toBe(true);

    port.throwOn = undefined;
    settings.reload();
    expect(settings.isManaged('heater')).toBe(false);
    expect(settings.isManagedFilterActive()).toBe(false);
  });

  it('keeps an accepted generation independent of mutations to the settings input', () => {
    const managed = { heater: true };
    const { port } = settingsDouble({ [MANAGED_DEVICES]: managed });
    const settings = loaded(port);

    managed.heater = false;
    expect(settings.isManaged('heater')).toBe(true);
    expect(settings.isManagedFilterActive()).toBe(true);

    settings.reload();
    expect(settings.isManaged('heater')).toBe(false);
    expect(settings.isManagedFilterActive()).toBe(false);
  });
});

describe('DeviceControlSettings temperature-command policy', () => {
  it('loads the temperature-control disabled device map', () => {
    const { port } = settingsDouble({ [TEMPERATURE_CONTROL_DISABLED_DEVICES]: { thermostat: true, heater: false } });
    const settings = loaded(port);

    expect(settings.temperatureControlPolicyState).toBe('resolved');
    expect(settings.isTemperatureControlDisabled('thermostat', temperatureDevice)).toBe(true);
    expect(settings.isTemperatureControlDisabled('heater', temperatureDevice)).toBe(false);
  });

  it('resolves a genuinely absent fresh-install setting as an empty policy', () => {
    // `null` is what the SDK answers for a key that was never written.
    const { port } = settingsDouble({}, ['some_other_setting']);
    const settings = loaded(port);

    expect(settings.temperatureControlPolicyState).toBe('resolved');
    expect(settings.isTemperatureControlDisabled('thermostat', temperatureDevice)).toBe(false);
  });

  it('fails closed when the key is present but its value is unavailable', () => {
    const { port } = settingsDouble({}, [TEMPERATURE_CONTROL_DISABLED_DEVICES]);
    const settings = loaded(port);

    expect(settings.temperatureControlPolicyState).toBe('unavailable');
    expect(settings.isTemperatureControlDisabled('thermostat', temperatureDevice)).toBe(true);
  });

  it('resolves a fresh install whose store holds no keys', () => {
    const { port } = settingsDouble({}, []);
    const settings = loaded(port);

    expect(settings.temperatureControlPolicyState).toBe('resolved');
    expect(settings.isTemperatureControlDisabled('thermostat', temperatureDevice)).toBe(false);
  });

  it('recovers an unavailable cold-boot policy after a later valid read', () => {
    const { port, values } = settingsDouble({ [TEMPERATURE_CONTROL_DISABLED_DEVICES]: { thermostat: 'invalid' } });
    const settings = loaded(port);
    expect(settings.temperatureControlPolicyState).toBe('unavailable');

    values[TEMPERATURE_CONTROL_DISABLED_DEVICES] = { thermostat: true };
    settings.reload();

    expect(settings.temperatureControlPolicyState).toBe('resolved');
    expect(settings.isTemperatureControlDisabled('thermostat', temperatureDevice)).toBe(true);
  });

  it('retries an unavailable policy at command-authority read time', () => {
    const { port, values } = settingsDouble({ [TEMPERATURE_CONTROL_DISABLED_DEVICES]: { thermostat: 'invalid' } });
    const settings = loaded(port);

    expect(settings.isTemperatureControlDisabled('thermostat', temperatureDevice)).toBe(true);
    expect(settings.temperatureControlPolicyState).toBe('unavailable');

    values[TEMPERATURE_CONTROL_DISABLED_DEVICES] = {};
    expect(settings.isTemperatureControlDisabled('thermostat', temperatureDevice)).toBe(false);
    expect(settings.temperatureControlPolicyState).toBe('resolved');
  });

  it('keeps the last-good temperature-control map when persisted data is invalid', () => {
    const { port, values } = settingsDouble({ [TEMPERATURE_CONTROL_DISABLED_DEVICES]: { thermostat: true } });
    const settings = loaded(port);

    values[TEMPERATURE_CONTROL_DISABLED_DEVICES] = { thermostat: 'yes' };
    settings.reload();

    expect(settings.temperatureControlPolicyState).toBe('resolved');
    expect(settings.isTemperatureControlDisabled('thermostat', temperatureDevice)).toBe(true);
  });

  it('keeps the last-good temperature-control map when the settings read throws', () => {
    const { port } = settingsDouble({ [TEMPERATURE_CONTROL_DISABLED_DEVICES]: { thermostat: true } });
    const settings = loaded(port);

    port.throwOn = TEMPERATURE_CONTROL_DISABLED_DEVICES;
    settings.reload();

    expect(settings.temperatureControlPolicyState).toBe('resolved');
    expect(settings.isTemperatureControlDisabled('thermostat', temperatureDevice)).toBe(true);
  });
});

describe('DeviceControlSettings device overrides and target power configs', () => {
  it('loads normalized device driver overrides from settings', () => {
    const { port } = settingsDouble({
      [DEVICE_DRIVER_OVERRIDES]: {
        ' 0528ae3e-1289-49db-8fb4-624c32592745 ': ' homey:app:com.zaptec:go2 ',
        empty: '   ',
        '   ': 'homey:app:com.zaptec:go',
      },
    });
    const settings = loaded(port);

    expect(settings.getDeviceDriverIdOverride('0528ae3e-1289-49db-8fb4-624c32592745'))
      .toBe('homey:app:com.zaptec:go2');
    expect(settings.getDeviceDriverIdOverride('empty')).toBeUndefined();
  });

  it('keeps current device driver overrides when settings payload is invalid', () => {
    const { port, values } = settingsDouble({ [DEVICE_DRIVER_OVERRIDES]: { device: 'homey:app:com.zaptec:go2' } });
    const settings = loaded(port);

    values[DEVICE_DRIVER_OVERRIDES] = { device: 123 };
    settings.reload();

    expect(settings.getDeviceDriverIdOverride('device')).toBe('homey:app:com.zaptec:go2');
  });

  it('loads normalized target power configs from settings', () => {
    const { port } = settingsDouble({
      [DEVICE_TARGET_POWER_CONFIGS]: {
        ' device-a ': JSON.stringify({
          preset: 'ev_charger_1_phase',
          min: 0,
          max: 7360,
          step: 460,
          excludeMin: 1,
          excludeMax: 1380,
        }),
      },
    });

    expect(loaded(port).deviceTargetPowerConfigs).toEqual({
      'device-a': {
        preset: 'ev_charger_1_phase',
        min: 0,
        max: 7360,
        step: 460,
        excludeMin: 1,
        excludeMax: 1380,
      },
    });
  });

  it('keeps valid target power configs when stale entries are present', () => {
    const { port, values } = settingsDouble({
      [DEVICE_TARGET_POWER_CONFIGS]: { old: { enabled: true, preset: 'ev_charger_1_phase' } },
    });
    const settings = loaded(port);

    values[DEVICE_TARGET_POWER_CONFIGS] = {
      charger: { enabled: true, preset: 'ev_charger_3_phase' },
      stale: null,
    };
    settings.reload();

    expect(settings.deviceTargetPowerConfigs).toEqual({
      charger: { enabled: true, preset: 'ev_charger_3_phase' },
    });
  });

  it('joins compatible runtime-owned reachability into user-authored configs', () => {
    const config = {
      enabled: true,
      preset: 'ev_charger_1_phase' as const,
      min: 0,
      max: 7_360,
      step: 460,
      excludeMin: 1,
      excludeMax: 1_380,
    };
    const reachability = buildTargetPowerReachabilityState({
      config,
      maxReachedPowerW: 5_750,
      probeFailureCount: 1,
      nextProbeAtMs: 900_000,
    });
    const { port } = settingsDouble({
      [DEVICE_TARGET_POWER_CONFIGS]: { charger: config },
      [DEVICE_TARGET_POWER_REACHABILITY]: { charger: reachability },
    });

    expect(loaded(port).getDeviceTargetPowerConfig('charger')?.reachability).toStrictEqual(reachability);
  });

  it('keeps newer in-memory reachability ahead of a stale valid persisted map', () => {
    const config = {
      enabled: true,
      preset: 'ev_charger_1_phase' as const,
      max: 7_360,
    };
    const stale = buildTargetPowerReachabilityState({
      config,
      maxReachedPowerW: 5_520,
    });
    const current = buildTargetPowerReachabilityState({
      config,
      maxReachedPowerW: 5_750,
      probeFailureCount: 1,
      nextProbeAtMs: 900_000,
    });
    const { port } = settingsDouble({
      [DEVICE_TARGET_POWER_CONFIGS]: { charger: config },
      [DEVICE_TARGET_POWER_REACHABILITY]: { charger: stale },
    });
    const settings = loaded(port);
    settings.updateTargetPowerReachability('charger', current!);
    settings.reload();

    expect(settings.getDeviceTargetPowerConfig('charger')?.reachability).toStrictEqual(current);
  });

  it('rejects a reachability map with any malformed sibling', () => {
    const config = {
      enabled: true,
      preset: 'ev_charger_1_phase' as const,
      max: 7_360,
    };
    const reachability = buildTargetPowerReachabilityState({
      config,
      maxReachedPowerW: 5_750,
    });
    const { port } = settingsDouble({
      [DEVICE_TARGET_POWER_CONFIGS]: { charger: config },
      [DEVICE_TARGET_POWER_REACHABILITY]: { charger: reachability, sibling: { maxReachedPowerW: 'bad' } },
    });

    expect(loaded(port).getDeviceTargetPowerConfig('charger')).toEqual(config);
  });

  it('keeps current target power configs when persisted payload is malformed JSON', () => {
    const { port, values } = settingsDouble({
      [DEVICE_TARGET_POWER_CONFIGS]: { charger: { enabled: true, preset: 'ev_charger_1_phase' } },
    });
    const settings = loaded(port);

    values[DEVICE_TARGET_POWER_CONFIGS] = '{"charger":{"enabled":true,"preset":"ev_charger_3_phase"';
    settings.reload();

    expect(settings.deviceTargetPowerConfigs).toEqual({
      charger: { enabled: true, preset: 'ev_charger_1_phase' },
    });
  });
});

describe('DeviceControlSettings reload generations', () => {
  it('keeps the whole previous generation when a later read throws', () => {
    const { port, values } = settingsDouble({
      [MANAGED_DEVICES]: { heater: true },
      [DEVICE_DRIVER_OVERRIDES]: { heater: 'homey:app:com.example:old' },
    });
    const settings = loaded(port);

    values[MANAGED_DEVICES] = { heater: false, socket: true };
    port.throwOn = DEVICE_DRIVER_OVERRIDES;
    expect(() => settings.reload()).toThrow('settings unavailable');

    // The managed map was read before the throw, and is still not adopted.
    expect(settings.managedDevices).toEqual({ heater: true });
    expect(settings.getDeviceDriverIdOverride('heater')).toBe('homey:app:com.example:old');

    port.throwOn = undefined;
    settings.reload();
    expect(settings.managedDevices).toEqual({ heater: false, socket: true });
  });

  it('keeps the boost settings and car associations across a read that is not a map', () => {
    const { port, values } = settingsDouble({
      [TEMPERATURE_BOOST_SETTINGS]: { heater: { enabled: true, boostBelowC: 18 } },
      [EV_CAR_ASSOCIATIONS]: { charger: { carIds: ['car-1'], assumedCarId: 'car-1' } },
    });
    const settings = loaded(port);

    delete values[TEMPERATURE_BOOST_SETTINGS];
    delete values[EV_CAR_ASSOCIATIONS];
    settings.reload();

    expect(settings.getTemperatureBoostConfig('heater')).toMatchObject({ boostBelowC: 18 });
    expect(settings.getEvCarAssociationCarIds('charger')).toEqual(['car-1']);
    expect(settings.getEvCarAssumedCarId('charger')).toBe('car-1');
  });
});

describe('car-association diagnostics', () => {
  it('distinguishes an absent setting from an unreadable saved value and retains the held choice', () => {
    const saved = { garage: { carIds: ['hatchback'], assumedCarId: 'hatchback' } };
    const { port, values } = settingsDouble({ [EV_CAR_ASSOCIATIONS]: saved });
    const settings = loaded(port);

    port.throwOn = EV_CAR_ASSOCIATIONS;
    expect(settings.readEvCarAssociationDiagnostics()).toEqual({ held: saved, saved: { state: 'unreadable' } });

    port.throwOn = undefined;
    values[EV_CAR_ASSOCIATIONS] = null;
    expect(settings.readEvCarAssociationDiagnostics()).toEqual({ held: saved, saved: { state: 'unreadable' } });

    delete values[EV_CAR_ASSOCIATIONS];
    expect(settings.readEvCarAssociationDiagnostics()).toEqual({ held: saved, saved: { state: 'absent' } });

    vi.spyOn(port, 'getKeys').mockImplementation(() => { throw new Error('Keys unavailable'); });
    expect(settings.readEvCarAssociationDiagnostics()).toEqual({ held: saved, saved: { state: 'unreadable' } });
  });

  it('shows rejected saved settings without adopting them at capture', () => {
    const { port, values } = settingsDouble();
    const settings = loaded(port);
    values[EV_CAR_ASSOCIATIONS] = {
      garage: { carIds: ['hatchback', 'wagon'], assumedCarId: 'hatchback' },
      driveway: { carIds: false },
    };

    expect(settings.readEvCarAssociationDiagnostics()).toEqual({
      held: {},
      saved: {
        state: 'read',
        associations: { garage: { carIds: ['hatchback', 'wagon'] } },
        rejected: [
          { chargerId: 'garage', reason: 'standing_car_not_sole_selection', assumedCarId: 'hatchback' },
          { chargerId: 'driveway', reason: 'malformed_selection' },
        ],
      },
    });
    expect(settings.getEvCarAssociationCarIds('garage')).toEqual([]);
  });
});

describe('device setup for devices Homey no longer lists', () => {
  it('releases the socket of a deleted device and keeps choices of listed devices', () => {
    const { port, values } = settingsDouble({
      [MANAGED_DEVICES]: { socket: true, kept: true },
      [DEVICE_POWER_SOURCES]: { gone: 'socket', kept: 'missing-socket' },
      [LAST_RESORT_DEVICES]: { gone: 4000, kept: 2000 },
      [DEVICE_BINARY_SWITCHES]: { gone: 'onoff.heating' },
    });
    const writes: string[] = [];
    const writable = { ...port, set: (key: string, value: unknown) => { writes.push(key); values[key] = value; } };
    const settings = loaded(writable);
    expect(settings.isManaged('socket')).toBe(false);

    settings.pruneSetupForMissingDevices(new Set(['socket', 'kept']));
    settings.reload();

    expect(values[DEVICE_POWER_SOURCES]).toEqual({ kept: 'missing-socket' });
    expect(values[LAST_RESORT_DEVICES]).toEqual({ kept: 2000 });
    expect(values[DEVICE_BINARY_SWITCHES]).toEqual({});
    expect(settings.isManaged('socket')).toBe(true);

    writes.length = 0;
    settings.pruneSetupForMissingDevices(new Set(['socket', 'kept']));
    expect(writes).toEqual([]);
  });
});

describe('last-resort binding revision', () => {
  it('keeps the binding when only the maximum changes and advances it when control is added or removed', () => {
    const { port, values } = settingsDouble({ [MANAGED_DEVICES]: { relay: true }, [LAST_RESORT_DEVICES]: { relay: 4000 } });
    const settings = loaded(port);
    const initial = settings.getBinarySwitchRevision('relay');

    values[LAST_RESORT_DEVICES] = { relay: 3000 };
    settings.reload();
    expect(settings.getBinarySwitchRevision('relay')).toBe(initial);
    expect(settings.lastResortDevices).toEqual({ relay: 3000 });

    values[LAST_RESORT_DEVICES] = {};
    settings.reload();
    expect(settings.getBinarySwitchRevision('relay')).toBeGreaterThan(initial);
  });
});
