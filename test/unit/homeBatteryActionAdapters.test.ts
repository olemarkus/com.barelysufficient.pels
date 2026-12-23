// The card mappings of the batteries PELS drives through their app's Flow
// actions: which cards each command and the hand-back run, their arguments,
// sign and units, as read from the vendor packages (each adapter's header).
import { describe, expect, it } from 'vitest';
import { getDeviceAdapter } from '../../lib/device/deviceAdapterRegistry';
import type { HomeBatteryActionBinding, HomeBatteryActions } from '../../lib/device/deviceAdapter';
import { deviceOfApp, deviceOfAppDriver } from '../../lib/device/homeBatteryBinding';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';

const device = (id: string, driverId: string, settings: Record<string, unknown> = {}): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS,
  id, name: id, class: driverId.endsWith(':plant') ? 'other' : 'battery', driverId, settings,
});

const actionBinding = (battery: HomeyDeviceLike): HomeBatteryActionBinding => {
  const binding = getDeviceAdapter(battery).homeBatteryBinding(battery);
  if (binding.kind !== 'app_actions') throw new Error(`${battery.driverId} has no app-action binding`);
  return binding;
};

const resolved = (battery: HomeyDeviceLike, devices: readonly HomeyDeviceLike[]): HomeBatteryActions => {
  const resolution = actionBinding(battery).resolve(battery, devices);
  if (resolution.kind !== 'resolved') throw new Error(`unavailable: ${resolution.reasonCode}`);
  return resolution.actions;
};

describe('device identity matching', () => {
  const matchesApp = deviceOfApp('example.storage');
  const matchesDriver = deviceOfAppDriver('example.storage', 'battery');

  it.each([
    ['', ' HOMEY:APP:EXAMPLE.STORAGE:BATTERY ', true, true],
    ['', 'example.storage:battery', true, true],
    [' HOMEY:APP:EXAMPLE.STORAGE ', ' BATTERY ', true, true],
    ['homey:app:example.storage', 'meter', true, false],
    ['homey:app:example.other', 'battery', false, false],
    ['', 'battery', false, false],
    ['', 'example.storage2:battery', false, false],
    ['', 'homey:app:example.storage:battery-pro', true, false],
  ])('matches owner %j and driver %j', (ownerUri, driverId, app, driver) => {
    const candidate = { ...device('storage', driverId), ownerUri };
    expect(matchesApp(candidate)).toBe(app);
    expect(matchesDriver(candidate)).toBe(driver);
  });

  it('keeps registry precedence when two adapters claim different identity fields', () => {
    const marstek = device('venus', 'homey:app:com.niewold.marstek:marstek-venus');
    const overlapping = { ...marstek, ownerUri: 'homey:app:nl.sessy' };
    const sessy = { ...device('sessy', 'battery'), ownerUri: overlapping.ownerUri };
    expect(getDeviceAdapter(marstek)).not.toBe(getDeviceAdapter(sessy));
    expect(getDeviceAdapter(overlapping)).toBe(getDeviceAdapter(sessy));
  });
});

describe('Marstek Venus Connector binding', () => {
  const venus = device('venus', 'homey:app:com.niewold.marstek:marstek-venus');

  it.each([
    ['auto', { kind: 'own', mode: 'auto', observedAtMs: 1000 }],
    ['passive', { kind: 'homey', observedAtMs: 1000 }],
    ['bogus', { kind: 'unreported' }],
    [17, { kind: 'unreported' }],
  ])(
    'validates the reported mode %s',
    (value, mode) => {
      const binding = actionBinding(venus);
      const target = resolved(venus, [venus]).target;
      const values = { ...venus, capabilitiesObj: { battery_mode: { value, lastUpdated: 1000 } } };
      expect(binding.ownModeBalancesMeter).toBe(true);
      expect(getDeviceAdapter(venus).readRules(venus)).toEqual({ battery_mode: 'string' });
      expect(binding.readControlMode?.(target, [values])).toEqual(mode);
    },
  );

  it('commands passive mode with the app\'s sign, negative charging, for 15 minutes, a 0 W hold for an hour', () => {
    const binding = actionBinding(venus);
    expect(binding.appUri).toBe('homey:app:com.niewold.marstek');
    for (const setpointW of [1200, -800]) {
      expect(binding.commandLifetime(setpointW)).toEqual({ kind: 'expires', lifetimeMs: 900_000 });
    }
    expect(binding.commandLifetime(0)).toEqual({ kind: 'expires', lifetimeMs: 3_600_000 });
    const actions = resolved(venus, [venus]);
    expect(actions.range).toEqual({ minW: -2500, maxW: 2500, stepW: 1, excludeMinW: 0, excludeMaxW: 0 });
    expect(actions.command(1200)).toEqual([
      { deviceId: 'venus', actionId: 'marstek_passive_mode', args: { power: -1200, seconds: 900 } },
    ]);
    expect(actions.command(-800)).toEqual([
      { deviceId: 'venus', actionId: 'marstek_passive_mode', args: { power: 800, seconds: 900 } },
    ]);
    const [hold] = actions.command(0);
    expect(Object.is(hold?.args.power, 0)).toBe(true);
    expect(hold?.args.seconds).toBe(3600);
  });

  it('asks for few writes: 5 s between any two commands, 30 s before one that raises grid import', () => {
    expect(actionBinding(venus).commandPacing).toEqual({
      kind: 'paced', importRaisingIntervalMs: 30_000, minimumIntervalMs: 5_000,
    });
  });

  it('hands back to the battery\'s own Auto mode', () => {
    expect(actionBinding(venus).handBack(resolved(venus, [venus]).target, [venus])).toEqual([{ deviceId: 'venus', actionId: 'marstek_auto_mode', args: {} }]);
  });

  it('only watches the cloud and Bluetooth drivers, naming the local driver as the one PELS controls', () => {
    for (const driver of ['marstek-venus-cloud', 'marstek-venus-ble']) {
      const watched = device(driver, `homey:app:com.niewold.marstek:${driver}`);
      const adapter = getDeviceAdapter(watched);
      expect(adapter.homeBatteryBinding(watched)).toEqual({ kind: 'watch_only', reason: 'controlled_through_local_device' });
      expect(adapter.readRules(watched)).toEqual({});
      expect(adapter.projectRead(watched)[0]).toBe(watched);
    }
  });
});

describe('a battery whose driver Homey reports as a local id beside its app', () => {
  const split = (id: string, driverId: string, app: string): HomeyDeviceLike => ({
    ...device(id, driverId), ownerUri: `homey:app:${app}`,
  });

  it('selects the adapter as it does for a qualified driver id', () => {
    expect(actionBinding(split('zendure', 'zendure', 'com.tweakers.zendure')).appUri)
      .toBe('homey:app:com.tweakers.zendure');
    expect(actionBinding(split('venus', 'marstek-venus', 'com.niewold.marstek')).appUri)
      .toBe('homey:app:com.niewold.marstek');
    expect(actionBinding(split('luna', 'luna2000_modbus', 'com.huawei.fusionsolar')).appUri)
      .toBe('homey:app:com.huawei.fusionsolar');
  });

  it('finds the Sigenergy plant beside its battery', () => {
    const battery = split('sigen-battery', 'battery', 'com.sigenergy');
    const plant: HomeyDeviceLike = {
      ...split('sigen-plant', 'plant', 'com.sigenergy'),
      settings: { ratedChargingPower: '8 kW', ratedDischargingPower: '6.25 kW' },
    };
    expect(resolved(battery, [battery, plant]).command(2300)).toEqual([
      { deviceId: 'sigen-plant', actionId: 'force_charge_from_grid', args: { power: 2.3 } },
    ]);
  });

  it('rejects another app using the same local driver name', () => {
    const foreign = split('other', 'zendure', 'com.example.other');
    expect(getDeviceAdapter(foreign).homeBatteryBinding(foreign).kind).toBe('capability');
  });
});

describe('Sigenergy binding', () => {
  const battery = device('sigen-battery', 'homey:app:com.sigenergy:battery');
  const plant = device('sigen-plant', 'homey:app:com.sigenergy:plant', {
    ratedChargingPower: '8 kW', ratedDischargingPower: '6.25 kW',
  });

  it('runs every card on the plant, ranged by its rated powers on the cards\' 0.1 kW grid', () => {
    const actions = resolved(battery, [battery, plant]);
    for (const setpointW of [2300, -1500, 0]) {
      expect(actionBinding(battery).commandLifetime(setpointW)).toEqual({ kind: 'persistent' });
    }
    expect(actions.range).toEqual({ minW: -6200, maxW: 8000, stepW: 100, excludeMinW: 0, excludeMaxW: 0 });
  });

  it('charges with the app\'s force-charge card, in kW', () => {
    expect(resolved(battery, [battery, plant]).command(2300)).toEqual([
      { deviceId: 'sigen-plant', actionId: 'force_charge_from_grid', args: { power: 2.3 } },
    ]);
  });

  it('discharges by capping discharge in kW, then discharging battery first', () => {
    expect(resolved(battery, [battery, plant]).command(-1500)).toEqual([
      { deviceId: 'sigen-plant', actionId: 'set_ess_max_discharge_power', args: { power: 1.5 } },
      { deviceId: 'sigen-plant', actionId: 'set_remote_ems_control_mode', args: { mode: '6' } },
    ]);
  });

  it('holds at 0 W in Standby, and hands back with remote EMS off before clearing both limits', () => {
    const actions = resolved(battery, [battery, plant]);
    expect(actions.command(0)).toEqual([
      { deviceId: 'sigen-plant', actionId: 'set_remote_ems_control_mode', args: { mode: '1' } },
    ]);
    expect(actionBinding(battery).handBack(resolved(battery, [battery, plant]).target, [battery, plant])).toEqual([
      { deviceId: 'sigen-plant', actionId: 'set_remote_ems', args: { state: 'off' } },
      { deviceId: 'sigen-plant', actionId: 'remove_ess_charge_limit', args: {} },
      { deviceId: 'sigen-plant', actionId: 'remove_ess_discharge_limit', args: {} },
    ]);
  });

  it.each([
    { name: 'no plant', devices: [battery], reasonCode: 'plant_not_found' },
    { name: 'two plants', devices: [battery, plant, { ...plant, id: 'plant-2' }], reasonCode: 'plant_ambiguous' },
    { name: 'a second battery on the plant', devices: [battery, plant, { ...battery, id: 'b2' }], reasonCode: 'shared_plant' },
    {
      name: 'a plant whose rated power is not known yet',
      devices: [battery, { ...plant, settings: { ratedChargingPower: '', ratedDischargingPower: '6 kW' } }],
      reasonCode: 'plant_rated_power_unknown',
    },
  ])('is unavailable with $name', ({ devices, reasonCode }) => {
    expect(actionBinding(battery).resolve(battery, devices)).toEqual({ kind: 'unavailable', reasonCode });
  });

  it.each([
    { value: 'Remote EMS', mode: { kind: 'homey' } },
    { value: 'AI mode', mode: { kind: 'own', mode: 'AI mode' } },
    { value: 'Max self consumption', mode: { kind: 'own', mode: 'Max self consumption' } },
    { value: '', mode: { kind: 'unreported' } },
    { value: null, mode: { kind: 'unreported' } },
  ])('reads the plant\'s EMS mode $value as $mode.kind', ({ value, mode }) => {
    const reporting = { ...plant, capabilitiesObj: { ems_work_mode: { id: 'ems_work_mode', value } } };
    const { target } = resolved(battery, [battery, reporting]);
    expect(actionBinding(battery).readControlMode?.(target, [battery, reporting])).toEqual(mode);
  });

  it('reads a plant without an EMS mode capability as unreported', () => {
    const { target } = resolved(battery, [battery, plant]);
    expect(actionBinding(battery).readControlMode?.(target, [battery, plant])).toEqual({ kind: 'unreported' });
  });
});

describe('Zendure local binding', () => {
  const zendure = device('zendure', 'homey:app:com.tweakers.zendure:zendure');
  const modelRange = (modelName: unknown) => {
    const battery = device('zendure', 'homey:app:com.tweakers.zendure:zendure', { model_name: modelName });
    return resolved(battery, [battery]).range;
  };

  it('commands set-power with the app\'s sign, positive discharging', () => {
    const binding = actionBinding(zendure);
    expect(binding.appUri).toBe('homey:app:com.tweakers.zendure');
    const actions = resolved(zendure, [zendure]);
    expect(actions.range).toEqual({ minW: -800, maxW: 800, stepW: 1, excludeMinW: 0, excludeMaxW: 0 });
    expect(actions.command(800)).toEqual([{ deviceId: 'zendure', actionId: 'set-power', args: { power: -800 } }]);
    expect(actions.command(-800)).toEqual([{ deviceId: 'zendure', actionId: 'set-power', args: { power: 800 } }]);
    const [hold] = actions.command(0);
    expect(Object.is(hold?.args.power, 0)).toBe(true);
  });

  it('lets a charge expire, which the app\'s idle poll drops, and holds a discharge and the 0 W hold', () => {
    const binding = actionBinding(zendure);
    expect(binding.commandLifetime(800)).toEqual({ kind: 'expires', lifetimeMs: 90_000 });
    expect(binding.commandLifetime(1)).toEqual({ kind: 'expires', lifetimeMs: 90_000 });
    // The hold writes smartMode 0, a flash write: never repeated on a timer.
    expect(binding.commandLifetime(0)).toEqual({ kind: 'persistent' });
    expect(binding.commandLifetime(-800)).toEqual({ kind: 'persistent' });
  });

  it('hands back with the app\'s idle, set-power 0, its only control', () => {
    expect(actionBinding(zendure).handBack(resolved(zendure, [zendure]).target, [zendure])).toEqual([
      { deviceId: 'zendure', actionId: 'set-power', args: { power: 0 } },
    ]);
  });

  it('ranges by the model the app names, charging past 800 W where the model does', () => {
    expect(modelRange('SolarFlow 800 Pro')).toEqual({ minW: -800, maxW: 2000, stepW: 1, excludeMinW: 0, excludeMaxW: 0 });
    expect(modelRange('SolarFlow 800 Plus')).toMatchObject({ minW: -800, maxW: 1000 });
    expect(modelRange('SolarFlow 2400 AC+')).toMatchObject({ minW: -2400, maxW: 2400 });
    expect(modelRange('SolarFlow 4000 Mix Pro')).toMatchObject({ minW: -4000, maxW: 4000 });
  });

  it('keeps 800 W both ways for an empty, unknown or malformed model', () => {
    for (const modelName of ['', 'Hyper 2000', 42, undefined]) {
      expect(modelRange(modelName)).toMatchObject({ minW: -800, maxW: 800 });
    }
  });

  it('leaves the Zendure cloud app, which reports no battery power, on Homey\'s standard binding', () => {
    const cloud = device('hyper', 'homey:app:com.zendure.flow:hyper-2000');
    expect(getDeviceAdapter(cloud).homeBatteryBinding(cloud).kind).toBe('capability');
  });
});

describe('Huawei LUNA2000 Modbus binding', () => {
  const luna = device('luna', 'homey:app:com.huawei.fusionsolar:luna2000_modbus', {
    max_charge_power: 5000, max_discharge_power: 4550,
  });

  it('ranges by the battery\'s max powers on the cards\' 100 W grid, each run lasting 10 minutes', () => {
    const binding = actionBinding(luna);
    expect(binding.appUri).toBe('homey:app:com.huawei.fusionsolar');
    for (const setpointW of [2300, -1500, 0]) {
      expect(binding.commandLifetime(setpointW)).toEqual({ kind: 'expires', lifetimeMs: 600_000 });
    }
    expect(resolved(luna, [luna]).range).toEqual({ minW: -4500, maxW: 5000, stepW: 100, excludeMinW: 0, excludeMaxW: 0 });
  });

  it('charges, discharges and holds 0 W with forced runs in unsigned W for 10 minutes', () => {
    const actions = resolved(luna, [luna]);
    expect(actions.command(2300)).toEqual([
      { deviceId: 'luna', actionId: 'luna2000_start_force_charge_duration', args: { power: 2300, duration: 10 } },
    ]);
    expect(actions.command(-1500)).toEqual([
      { deviceId: 'luna', actionId: 'luna2000_start_force_discharge_duration', args: { power: 1500, duration: 10 } },
    ]);
    expect(actions.command(0)).toEqual([
      { deviceId: 'luna', actionId: 'luna2000_start_force_charge_duration', args: { power: 0, duration: 10 } },
    ]);
  });

  it('hands back by stopping the forced run', () => {
    expect(actionBinding(luna).handBack(resolved(luna, [luna]).target, [luna])).toEqual([
      { deviceId: 'luna', actionId: 'luna2000_stop_force_charge_discharge', args: {} },
    ]);
  });

  it.each([
    { name: 'no max powers read yet', settings: {} },
    { name: 'charging blocked at 0 W', settings: { max_charge_power: 0, max_discharge_power: 5000 } },
    { name: 'a max power below one step', settings: { max_charge_power: 5000, max_discharge_power: 50 } },
  ])('is unavailable with $name', ({ settings }) => {
    const battery = { ...luna, settings };
    expect(actionBinding(battery).resolve(battery, [battery])).toEqual({ kind: 'unavailable', reasonCode: 'max_power_unknown' });
  });

  it.each(['luna2000_emma_modbus', 'luna2000_openapi_fusionsolar'])('leaves the %s driver on Homey\'s standard binding', (driver) => {
    const other = device('other', `homey:app:com.huawei.fusionsolar:${driver}`);
    expect(getDeviceAdapter(other).homeBatteryBinding(other).kind).toBe('capability');
  });
});

describe('SolaX Modbus binding', () => {
  const battery = device('solax-battery', 'homey:app:com.msd.inverter.solax:solax_modbus_battery');
  const inverter = {
    ...device('solax-g4', 'homey:app:com.msd.inverter.solax:solax_modbus_g4'), class: 'solarpanel',
    capabilities: ['measure_power', 'measure_battery', 'status_inverter_run_mode', 'status_inverter_ram_mode'],
  };
  /** A device the app added together with the inverter, on the inverter's own driver. */
  const companion = (id: string, deviceClass: string, capabilities: string[]) => ({
    ...inverter, id, name: id, class: deviceClass, capabilities,
  });
  const companionBattery = companion('g4-battery', 'battery', ['measure_power', 'measure_battery']);
  const feedIn = companion('g4-feed-in', 'sensor', ['measure_power']);
  const load = companion('g4-load', 'sensor', ['measure_power']);

  it('drives a battery added together with its inverter through that inverter, not a companion', () => {
    const devices = [companionBattery, feedIn, load, inverter];
    const actions = resolved(companionBattery, devices);
    expect(actions.target.deviceId).toBe('solax-g4');
    expect(actions.command(1000)[0]).toMatchObject({
      deviceId: 'solax-g4', actionId: 'set_remote_control_power_ram_g4',
    });
    expect(actionBinding(companionBattery).handBack(actions.target, devices)).toEqual([
      { deviceId: 'solax-g4', actionId: 'disable_remote_control_ram_g4', args: {} },
    ]);
  });

  it('finds the inverter of a separately paired battery beside a feed-in companion', () => {
    expect(resolved(battery, [battery, feedIn, inverter]).target.deviceId).toBe('solax-g4');
  });

  it('counts a companion battery beside a separately paired one', () => {
    expect(actionBinding(battery).resolve(battery, [battery, companionBattery, inverter]))
      .toEqual({ kind: 'unavailable', reasonCode: 'battery_ambiguous' });
  });

  it('leaves the inverter and its meters out of battery control', () => {
    for (const other of [inverter, feedIn, load]) {
      expect(getDeviceAdapter(other).homeBatteryBinding(other).kind).toBe('capability');
    }
  });

  it('runs Push Power on the inverter the battery follows, for the 300 s timeout it declares', () => {
    const binding = actionBinding(battery);
    expect(binding.appUri).toBe('homey:app:com.msd.inverter.solax');
    for (const setpointW of [3000, -2500, 0]) {
      expect(binding.commandLifetime(setpointW)).toEqual({ kind: 'expires', lifetimeMs: 300_000 });
    }
    const actions = resolved(battery, [battery, inverter]);
    expect(actions.target).toEqual({ appUri: 'homey:app:com.msd.inverter.solax', deviceId: 'solax-g4' });
    expect(actions.range).toEqual({ minW: -30_000, maxW: 30_000, stepW: 1, excludeMinW: 0, excludeMaxW: 0 });
  });

  it('commands with the card\'s sign, positive charging, and holds at 0 W in Push Power', () => {
    const actions = resolved(battery, [battery, inverter]);
    expect(actions.command(3000)).toEqual([{
      deviceId: 'solax-g4', actionId: 'set_remote_control_power_ram_g4', args: { mode: '4', power: 3000, timeout: 300 },
    }]);
    expect(actions.command(-2500)).toEqual([{
      deviceId: 'solax-g4', actionId: 'set_remote_control_power_ram_g4', args: { mode: '4', power: -2500, timeout: 300 },
    }]);
    const [hold] = actions.command(0);
    expect(Object.is(hold?.args.power, 0)).toBe(true);
  });

  it.each([
    ['solax_modbus_g4_pro', 'g4_pro'],
    ['solax_modbus_x1_vast', 'x1_vast'],
    ['solax_modbus_x3_ies', 'x3_ies'],
    ['solax_modbus_x3_ultra', 'ultra'],
  ])('uses the %s inverter\'s own cards', (driverId, suffix) => {
    const other = { ...inverter, driverId: `homey:app:com.msd.inverter.solax:${driverId}` };
    const actions = resolved(battery, [battery, other]);
    expect(actions.command(1000)[0]?.actionId).toBe(`set_remote_control_power_ram_${suffix}`);
    expect(actionBinding(battery).handBack(actions.target, [battery, other])).toEqual([
      { deviceId: 'solax-g4', actionId: `disable_remote_control_ram_${suffix}`, args: {} },
    ]);
  });

  it('hands back by disabling remote control, returning the inverter to its own work mode', () => {
    expect(actionBinding(battery).handBack(resolved(battery, [battery, inverter]).target, [battery, inverter])).toEqual([
      { deviceId: 'solax-g4', actionId: 'disable_remote_control_ram_g4', args: {} },
    ]);
  });

  it('names no listed card for a hand-back whose inverter left the inventory, so the claim stays owed', () => {
    const target = { appUri: 'homey:app:com.msd.inverter.solax', deviceId: 'solax-g4' };
    expect(actionBinding(battery).handBack(target, [battery])).toEqual([
      { deviceId: 'solax-g4', actionId: 'disable_remote_control_ram', args: {} },
    ]);
  });

  it.each([
    { name: 'no inverter', devices: [battery], reasonCode: 'inverter_not_found' },
    { name: 'two inverters', devices: [battery, inverter, { ...inverter, id: 'g4-2' }], reasonCode: 'inverter_ambiguous' },
    { name: 'a second battery', devices: [battery, inverter, { ...battery, id: 'b2' }], reasonCode: 'battery_ambiguous' },
    {
      name: 'a G3 inverter, which has no remote control',
      devices: [battery, { ...inverter, driverId: 'homey:app:com.msd.inverter.solax:solax_modbus_g3' }],
      reasonCode: 'inverter_without_remote_control',
    },
  ])('is unavailable with $name', ({ devices, reasonCode }) => {
    expect(actionBinding(battery).resolve(battery, devices)).toEqual({ kind: 'unavailable', reasonCode });
  });
});

describe('Fronius GEN24 binding (Fronius Control app)', () => {
  const gen24 = (maxBatteryKw: unknown) => device(
    'gen24', 'homey:app:se.andreas.fronius-modbus-control:gen24', { maxBatteryKw },
  );

  it('runs every card on the battery itself, ranged by the app\'s max power on a 300 W grid', () => {
    const battery = gen24(5.12);
    const binding = actionBinding(battery);
    expect(binding.appUri).toBe('homey:app:se.andreas.fronius-modbus-control');
    const actions = resolved(battery, [battery]);
    expect(actions.target).toEqual({ appUri: 'homey:app:se.andreas.fronius-modbus-control', deviceId: 'gen24' });
    expect(actions.range).toEqual({ minW: -5100, maxW: 5100, stepW: 300, excludeMinW: 0, excludeMaxW: 0 });
  });

  it('charges and discharges in unsigned W, and holds at 0 W by pausing discharge', () => {
    const battery = gen24(5);
    const actions = resolved(battery, [battery]);
    expect(actions.command(1200)).toEqual([{ deviceId: 'gen24', actionId: 'set_charge_kw', args: { power: 1200 } }]);
    expect(actions.command(-900)).toEqual([
      { deviceId: 'gen24', actionId: 'force_discharge_kw', args: { power: 900 } },
    ]);
    expect(actions.command(0)).toEqual([{ deviceId: 'gen24', actionId: 'pause_battery', args: {} }]);
  });

  it('holds each command until the next, and paces the ones that raise grid import by five minutes', () => {
    const binding = actionBinding(gen24(5));
    for (const setpointW of [1200, -900, 0]) expect(binding.commandLifetime(setpointW)).toEqual({ kind: 'persistent' });
    expect(binding.commandPacing).toEqual({ kind: 'paced', importRaisingIntervalMs: 300_000, minimumIntervalMs: 0 });
  });

  it('hands back by resetting the battery control', () => {
    const battery = gen24(5);
    expect(actionBinding(battery).handBack(resolved(battery, [battery]).target, [battery]))
      .toEqual([{ deviceId: 'gen24', actionId: 'reset_control', args: {} }]);
  });

  it('only watches a battery whose max power the app does not know', () => {
    for (const unknown of [0, undefined, 0.2, 'big']) {
      const battery = gen24(unknown);
      expect(actionBinding(battery).resolve(battery, [battery]))
        .toEqual({ kind: 'unavailable', reasonCode: 'battery_max_power_unknown' });
    }
  });

  it('leaves the other card-driven batteries but the Marstek unpaced', () => {
    for (const driverId of [
      'homey:app:com.sigenergy:battery',
      'homey:app:com.tweakers.zendure:zendure', 'homey:app:com.msd.inverter.solax:solax_modbus_battery',
    ]) {
      expect(actionBinding(device('other', driverId)).commandPacing).toEqual({ kind: 'unpaced' });
    }
  });
});
