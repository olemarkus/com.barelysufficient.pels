import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { DeviceSetupSearch } from '../src/ui/views/DeviceSetupCandidates.tsx';
import type { SettingsUiDeviceListItem } from '../src/ui/deviceUtils.ts';
import type { CapacityScalarSettings } from '../../contracts/src/capacitySettings.ts';

let setupIntent: string | null = null;

const load = async () => {
  vi.resetModules();
  setupIntent = null;
  vi.doMock('../src/ui/setupIntent.ts', async (importOriginal) => ({
    ...await importOriginal<typeof import('../src/ui/setupIntent.ts')>(),
    readSetupIntent: () => setupIntent,
  }));
  vi.doMock('../src/ui/homeScope.ts', () => ({
    readHomeMembership: () => ({ state: 'resolved', membershipByDeviceId: {} }),
    subscribeToHomeScope: () => undefined,
  }));
  const { state } = await import('../src/ui/state.ts');
  state.devicesLoaded = true;
  state.initialLoadComplete = true;
  const { createGuidedSetupActions, readAddableDeviceIds, readGuidedDeviceChoices, readSetupDeviceChoices } =
    await import('../src/ui/setupDevices.ts');
  return { state, createGuidedSetupActions, readAddableDeviceIds, readGuidedDeviceChoices, readSetupDeviceChoices };
};

const running: CapacityScalarSettings = {
  capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' },
  limitKw: 10, marginKw: 0.2, dryRun: true, periodMinutes: 60, followMonthPeak: false,
};

const device = (id: string, name: string, extra: Partial<SettingsUiDeviceListItem> = {}): SettingsUiDeviceListItem => ({
  id, name, available: true, targets: [], deviceClass: 'heater', deviceType: 'onoff', powerCapable: true,
  capabilities: [], controllable: true, budgetExempt: false,
  managed: false, isEvCharger: false, isBatteryOrSolar: false, expectedPowerKw: 1, expectedPowerSource: 'default',
  binaryControllable: true, batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
  ...extra,
});

describe('Setup device choices', () => {
  it('offers Managed for an unconfigured plug and names its Homey Energy setup', async () => {
    const { readSetupDeviceChoices } = await load();
    const choices = readSetupDeviceChoices([
      device('plug', 'Utility plug', { deviceClass: 'socket', powerCapable: false, capabilities: ['onoff'] }),
    ]);
    if (choices.state !== 'ready') throw new Error('Choices unavailable');
    expect(choices.devices).toHaveLength(1);
    expect(choices.devices[0]).toMatchObject({ id: 'plug', canManage: true, busy: false });
    expect(choices.devices[0].hint).toContain('Advanced settings in Homey');
    expect(choices.devices[0].hint).not.toContain('temperature');
  });

  it('describes active and dormant last-resort devices without recommending Homey Energy', async () => {
    const { readSetupDeviceChoices } = await load();
    const { acceptDevicePowerSetup } = await import('../src/ui/devicePowerSetup.ts');
    const configuration = {
      name: 'Relay', homeId: 'main', configured: true, sourceId: null, sourceReady: false, usedBy: null, acceptsMeteringSocket: true,
      lastResortMaximumW: 4500, lastResortAvailable: true, defaultBinarySwitchAvailable: true,
    };
    acceptDevicePowerSetup({ waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: {}, devices: [
      { ...configuration, id: 'active' },
      { ...configuration, id: 'dormant', binarySwitchId: 'onoff.unavailable' },
    ] });
    const relay = { powerCapable: false, capabilities: ['onoff'] };
    const choices = readSetupDeviceChoices([device('active', 'Active relay', relay), device('dormant', 'Dormant relay', relay)]);
    if (choices.state !== 'ready') throw new Error('Choices unavailable');
    expect(choices.devices.map(({ hint }) => hint)).toEqual([
      'Last resort: PELS turns it off only when limiting other devices isn’t enough or the household meter stops '
        + 'reporting, and turns it back on when there is room.',
      'Check Power-limit control under Power.',
    ]);
    expect(choices.devices.every(({ canManage, busy }) => canManage && !busy)).toBe(true);
  });

  it('lists a device without a value in Homey with its reason, and never offers to set it up', async () => {
    const { readAddableDeviceIds, readGuidedDeviceChoices, readSetupDeviceChoices } = await load();
    const { acceptDevicePowerSetup } = await import('../src/ui/devicePowerSetup.ts');
    const { readWaitingDeviceIds, readWaitingDeviceRows } = await import('../src/ui/setupDevices.ts');
    const waiting = { homeId: 'main', deviceClass: 'socket', available: true };
    acceptDevicePowerSetup({
      meteringSockets: [], temperatureSensorsByHome: {},
      devices: [{
        id: 'thermostat', name: 'Virtual thermostat', homeId: 'main', configured: true, sourceId: null,
        sourceReady: true, usedBy: null, acceptsMeteringSocket: true,
      }],
      waitingForValue: [
        { ...waiting, id: 'thermostat', name: 'Virtual thermostat', missing: ['on_off', 'target_temperature'] },
        { ...waiting, id: 'switch', name: 'Virtual car', missing: ['on_off'] },
        { ...waiting, id: 'offline', name: 'Offline plug', available: false, missing: ['on_off'] },
        { ...waiting, id: 'other-home', name: 'Cabin plug', homeId: 'cabin', missing: ['on_off'] },
        // Usable through its other control, so it is on Devices.
        { ...waiting, id: 'listed', name: 'Listed', missing: ['target_temperature'] },
      ],
    });
    const devices = [device('listed', 'Listed')];
    expect(readGuidedDeviceChoices(devices, false)).toEqual([]);
    expect(readAddableDeviceIds(devices).size).toBe(0);
    expect(readWaitingDeviceIds(devices).has('listed')).toBe(false);
    expect(readWaitingDeviceRows(devices).map(({ id }) => id)).toContain('other-home');
    const choices = readSetupDeviceChoices(devices);
    if (choices.state !== 'ready') throw new Error('Choices unavailable');
    const locked = choices.devices.filter(({ hasDevicePage }) => !hasDevicePage);
    expect(locked.every(({ canManage }) => !canManage)).toBe(true);
    expect(locked.map(({ id, name, hint }) => ({ id, name, reason: hint }))).toEqual([
      { id: 'offline', name: 'Offline plug', reason: 'Homey has no usable on/off state for this device. '
        + 'Homey reports it as unavailable, so check it in Homey first.' },
      { id: 'switch', name: 'Virtual car', reason: 'Homey has no usable on/off state for this device. '
        + 'Turn it on or off once in Homey. Then select Refresh devices.' },
      { id: 'thermostat', name: 'Virtual thermostat', reason: 'Homey has no usable on/off state and target temperature '
        + 'for this device. Turn it on or off once in Homey. Set its target temperature once in Homey. '
        + 'Then select Refresh devices.' },
    ]);
  });

  it('says why a device it cannot manage is locked', async () => {
    const { state, readSetupDeviceChoices } = await load();
    const { acceptDevicePowerSetup } = await import('../src/ui/devicePowerSetup.ts');
    const entry = { homeId: 'main', configured: true, sourceId: null, sourceReady: false, usedBy: null,
      acceptsMeteringSocket: true };
    acceptDevicePowerSetup({ waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: {}, devices: [
      { ...entry, id: 'heat-pump', name: 'Heat pump', sourceId: 'socket' },
      { ...entry, id: 'socket', name: 'Garage socket', usedBy: 'heat-pump' },
    ] });
    state.batteryControl = { status: 'unreadable' };
    const choices = readSetupDeviceChoices([
      device('battery', 'Home battery', { deviceClass: 'battery', batteryControl: 'drivable' }),
      device('socket', 'Garage socket', { deviceClass: 'socket' }),
    ]);
    if (choices.state !== 'ready') throw new Error('Choices unavailable');
    expect(choices.devices.map(({ id, canManage, hint }) => ({ id, canManage, hint }))).toEqual([
      { id: 'socket', canManage: false, hint: 'Used to measure Heat pump.' },
      { id: 'battery', canManage: false, hint: 'Battery settings could not be read.' },
    ]);
  });

  it('keeps the same order when a newly managed device moves first in the API payload', async () => {
    const { state, readSetupDeviceChoices } = await load();
    const alpha = device('a', 'Alpha');
    const mill = device('m', 'Mill');
    const before = readSetupDeviceChoices([alpha, mill]);
    state.managedMap = { m: true };
    const after = readSetupDeviceChoices([mill, alpha]);
    expect(before.state).toBe('ready');
    expect(after.state).toBe('ready');
    if (before.state !== 'ready' || after.state !== 'ready') throw new Error('Choices unavailable');
    expect(before.devices.map(({ id }) => id)).toEqual(['a', 'm']);
    expect(after.devices.map(({ id }) => id)).toEqual(['a', 'm']);
    expect(after.devices[1]?.managed).toBe(true);
  });

  it('lists devices with a temperature target first for the heating goal and keeps every device', async () => {
    const { readSetupDeviceChoices } = await load();
    const devices = [
      device('plug', 'Alpha plug', { deviceClass: 'socket' }),
      device('floor', 'Bathroom floor', { deviceType: 'temperature' }),
      device('panel', 'Living room panel', { deviceType: 'temperature' }),
    ];
    const order = (): string[] => {
      const choices = readSetupDeviceChoices(devices);
      if (choices.state !== 'ready') throw new Error('Choices unavailable');
      return choices.devices.map(({ id }) => id);
    };
    expect(order()).toEqual(['plug', 'floor', 'panel']);
    setupIntent = 'heating';
    expect(order()).toEqual(['floor', 'panel', 'plug']);
    setupIntent = 'solar';
    expect(order()).toEqual(['plug', 'floor', 'panel']);
  });

  it('says what PELS does for a charger when no limit is in force', async () => {
    const { state, readSetupDeviceChoices } = await load();
    const { publishSetupHardCapRead, publishSetupMainFuse } = await import('../src/ui/setupPathFacts.ts');
    const charger = device('ev', 'Car charger', { deviceClass: 'evcharger', isEvCharger: true });
    const hint = (): string | null | undefined => {
      const choices = readSetupDeviceChoices([charger]);
      if (choices.state !== 'ready') throw new Error('Choices unavailable');
      return choices.devices[0]?.hint;
    };
    // Until the limits are read the limit line stands.
    expect(hint()).toBe('PELS may lower or pause this device.');
    publishSetupHardCapRead(true, { ...running, capacityEnabled: false });
    // Until Main fuse is read too, it may still be a limit in force.
    expect(hint()).toBe('PELS may lower or pause this device.');
    publishSetupMainFuse({ kind: 'off' });
    expect(hint()).toBe('PELS can charge it by a set time.');
    state.hasExhibitedExport = true;
    expect(hint()).toBe('PELS can charge it on solar surplus or by a set time.');
    // Main fuse alone is a limit PELS holds.
    publishSetupMainFuse({ kind: 'on', supply: 'three_phase_neutral', amps: 20 });
    expect(hint()).toBe('PELS may lower or pause this device.');
  });

  it('keeps the limit line for a charger while a limit is in force', async () => {
    const { readSetupDeviceChoices } = await load();
    const { publishSetupHardCapRead } = await import('../src/ui/setupPathFacts.ts');
    publishSetupHardCapRead(true, running);
    const choices = readSetupDeviceChoices([device('ev', 'Car charger', { deviceClass: 'evcharger', isEvCharger: true })]);
    if (choices.state !== 'ready') throw new Error('Choices unavailable');
    expect(choices.devices[0]?.hint).toBe('PELS may lower or pause this device.');
  });

  it('shows class, zone and zero observed power, without inventing absent readings', async () => {
    const { readSetupDeviceChoices } = await load();
    const choices = readSetupDeviceChoices([
      device('a', 'Alpha', { zoneName: 'Living room', measuredPowerKw: 0 }),
      // Before the zone tree holds the zone, the row names no zone rather than its id.
      device('b', 'Beta', { expectedPowerKw: 2 }),
    ]);
    if (choices.state !== 'ready') throw new Error('Choices unavailable');
    expect(choices.devices.map(({ detail }) => detail)).toEqual(['Heater · Living room · 0 kW', 'Heater']);
  });
});

describe('Guided relay management confirmation', () => {
  afterEach(() => vi.useRealTimers());

  const startRelay = async () => {
    const { createGuidedSetupActions, state } = await load();
    const relay = device('relay', 'Relay', { deviceClass: 'socket', powerCapable: false, capabilities: ['onoff'] });
    state.latestDevices = [relay];
    const { beginManagedControlIntent } = await import('../src/ui/managedControlIntent.ts');
    const write = vi.fn(async () => {
      beginManagedControlIntent('relay');
      state.managedMap.relay = true;
    });
    const refresh = vi.fn(async () => {
      state.latestDevices = [];
      return true;
    });
    const readback = vi.fn<Parameters<typeof createGuidedSetupActions>[2]>().mockResolvedValue('pending');
    vi.useFakeTimers();
    const actions = createGuidedSetupActions(write, refresh, readback);
    return { state, relay, write, refresh, readback, actions, beginManagedControlIntent };
  };

  it('confirms a saved relay once it appears managed, without another write or discovery', async () => {
    const { write, refresh, readback, actions } = await startRelay();
    readback.mockResolvedValueOnce('pending').mockResolvedValueOnce('confirmed');

    const result = actions.manage('relay', true);
    await vi.runAllTimersAsync();

    await expect(result).resolves.toBe(true);
    expect(write).toHaveBeenCalledExactlyOnceWith('relay', true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(readback).toHaveBeenCalledTimes(2);
  });

  it('returns immediately when the managed setting write failed', async () => {
    const { write, refresh, readback, actions } = await startRelay();
    write.mockResolvedValueOnce(undefined);

    await expect(actions.manage('relay', true)).resolves.toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(readback).not.toHaveBeenCalled();
  });

  it('stops waiting if a later Managed intent supersedes the add', async () => {
    const { readback, actions, beginManagedControlIntent } = await startRelay();
    const result = actions.manage('relay', true);
    await vi.advanceTimersByTimeAsync(250);
    expect(readback).toHaveBeenCalledTimes(1);

    beginManagedControlIntent('relay');
    await vi.runAllTimersAsync();

    await expect(result).resolves.toBe(false);
    expect(readback).toHaveBeenCalledTimes(1);
  });

  it('skips polling if the refresh already confirms management', async () => {
    const { state, relay, refresh, readback, actions } = await startRelay();
    refresh.mockImplementationOnce(async () => {
      state.latestDevices = [{ ...relay, managed: true }];
      return true;
    });

    await expect(actions.manage('relay', true)).resolves.toBe(true);
    expect(readback).not.toHaveBeenCalled();
  });

  it('keeps the add retryable if the confirmation endpoint is unavailable', async () => {
    const { readback, actions } = await startRelay();
    readback.mockResolvedValueOnce('unavailable');
    const result = actions.manage('relay', true);
    await vi.advanceTimersByTimeAsync(250);

    await expect(result).resolves.toBe(false);
    expect(readback).toHaveBeenCalledTimes(1);
  });

  it('keeps the add retryable if a readback never responds', async () => {
    const { readback, actions } = await startRelay();
    readback.mockImplementation(() => new Promise(() => {}));
    const result = actions.manage('relay', true);
    await vi.advanceTimersByTimeAsync(8_000);

    await expect(result).resolves.toBe(false);
    expect(readback).toHaveBeenCalledTimes(1);
    expect(readback.mock.calls[0]?.[1]()).toBe(false);
  });
});

it('shows each appliance that needs setup and keeps ready devices and other homes in their own paths', async () => {
  const { readGuidedDeviceChoices } = await load();
  const { acceptDevicePowerSetup } = await import('../src/ui/devicePowerSetup.ts');
  const entry = { name: 'Setup device', homeId: 'main', configured: false, sourceId: null, sourceReady: false,
    usedBy: null, acceptsMeteringSocket: true };
  acceptDevicePowerSetup({ waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: {}, devices: [
    { ...entry, id: 'hidden', binarySwitches: [{ id: 'onoff.heater', name: 'Heater' }] },
    { ...entry, id: 'light', name: 'Hall light' },
    { ...entry, id: 'listed', sourceId: 'meter' },
    { ...entry, id: 'relay', lastResortAvailable: true },
    { ...entry, id: 'ready' },
    { ...entry, id: 'other-home', homeId: 'garage' },
    { ...entry, id: 'meter', usedBy: 'listed' },
    { ...entry, id: 'household-meter', homeId: null },
  ] });
  const roster = [
    device('listed', 'Listed'), device('ready', 'Ready'),
    device('relay', 'Unmetered relay', { powerCapable: false, capabilities: ['onoff'] }),
  ];
  const main = readGuidedDeviceChoices(roster, true);
  expect(main.filter(({ suggested }) => suggested).map(({ id }) => id)).toEqual(['hidden', 'listed', 'relay']);
  expect(main.find(({ id }) => id === 'light')?.suggested).toBe(false);
  expect(readGuidedDeviceChoices(roster, false).map(({ id }) => id))
    .toEqual(['light', 'hidden', 'listed', 'other-home', 'relay']);
});

it('finds a device to set up by name, and clears the search once it is on the list', () => {
  const root = document.createElement('div');
  const onOpen = vi.fn();
  const light = { id: 'light', name: 'Hall light', suggested: false };
  const relay = { id: 'relay', name: 'Water heater relay', suggested: false };
  const paint = (devices: typeof light[]) => act(() => render(h(DeviceSetupSearch, { devices, onOpen }), root));
  paint([light, relay]);

  const search = root.querySelector<HTMLElement & { value: string; label?: string }>('md-filled-text-field')!;
  const type = (value: string) => act(() => { search.value = value; search.dispatchEvent(new Event('input')); });
  expect(search.label ?? search.getAttribute('label')).toBe('Find another device');
  expect(root.querySelector('md-text-button')).toBeNull();
  type('garage');
  expect(root.textContent).toContain('No other device matches that name.');

  type('water');
  act(() => root.querySelector<HTMLElement>('md-text-button')!.click());
  expect(onOpen).toHaveBeenCalledWith('relay');
  // A refresh while setup is open keeps the search; leaving the choices ends it.
  paint([light, relay]);
  expect(root.textContent).toContain('Water heater relay');
  paint([light]);
  expect(root.textContent).not.toContain('No other device matches that name.');
  type('hall');
  expect(root.textContent).toContain('Hall light');
  act(() => render(null, root));
});

it('says which Homey devices can be added, and offers Homey Energy to one without a figure', async () => {
  const { readAddableDeviceIds, createGuidedSetupActions } = await load();
  const { acceptDevicePowerSetup } = await import('../src/ui/devicePowerSetup.ts');
  const entry = { name: 'Relay', homeId: 'main', configured: false, sourceId: null, sourceReady: true,
    usedBy: null, acceptsMeteringSocket: true, defaultBinarySwitchAvailable: true, lastResortAvailable: true };
  acceptDevicePowerSetup({ waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: {}, devices: [
    { ...entry, id: 'relay' },
    { ...entry, id: 'figure', lastResortAvailable: false, homeyEnergyW: 2000 },
    { ...entry, id: 'listed' },
    { ...entry, id: 'meter', usedBy: 'listed' },
    { ...entry, id: 'household-meter', homeId: null },
  ] });
  expect([...readAddableDeviceIds([device('listed', 'Listed')])]).toEqual(['relay', 'figure']);

  const actions = createGuidedSetupActions(vi.fn(), vi.fn(), vi.fn());
  expect(actions.offersHomeyEnergy('relay')).toBe(true);
  expect(actions.offersHomeyEnergy('figure')).toBe(false);
  expect(actions.powerGuidance('relay')).toBe(
    'No power reading. Set “Energy used when on” in Homey, or limit it as a last resort with a Maximum power.',
  );
});
