import type { TargetDeviceSnapshot } from '../../contracts/src/types.ts';
import { withDescriptorIdentity } from './helpers/deviceSnapshotFixture.ts';

// A home battery's Power-limit control lives in `controllable_devices` like a
// load's, but reads through the battery's own gate: absent is on, `false` is
// off, and the switch is offered only while the battery is managed.

const store = new Map<string, unknown>();
const debouncedSetSetting = vi.fn().mockResolvedValue(undefined);

vi.mock('../src/ui/homey.ts', () => ({
  getSettingFresh: async (key: string) => store.get(key),
  setSetting: async (key: string, value: unknown) => { store.set(key, value); },
  callApi: vi.fn(),
  getApiReadModel: vi.fn(),
  invalidateApiCache: vi.fn(),
  invalidateApiCacheForAllHomes: vi.fn(),
  invalidateApiCacheForScopedHomes: vi.fn(),
  primeApiCache: vi.fn(),
}));
vi.mock('../src/ui/utils.ts', () => ({ debouncedSetSetting: (...args: unknown[]) => debouncedSetSetting(...args) }));
vi.mock('../src/ui/modes.ts', () => ({ renderPriorities: vi.fn() }));
vi.mock('../src/ui/priceConfig.ts', () => ({ renderPriceConfigDevices: vi.fn() }));
vi.mock('../src/ui/priceOptimization.ts', () => ({ savePriceOptimizationSettings: vi.fn() }));
vi.mock('../src/ui/plan.ts', () => ({ refreshPlan: vi.fn() }));
vi.mock('../src/ui/toast.ts', () => ({
  showToast: vi.fn().mockResolvedValue(undefined),
  showToastError: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/ui/logging.ts', () => ({
  logSettingsError: vi.fn().mockResolvedValue(undefined),
  logSettingsWarn: vi.fn().mockResolvedValue(undefined),
}));

const battery = withDescriptorIdentity<TargetDeviceSnapshot>({
  id: 'battery-1',
  name: 'Home battery',
  deviceClass: 'battery',
  available: true,
  targets: [],
  capabilities: ['measure_power'],
  expectedPowerKw: 0,
  expectedPowerSource: 'default',
});

const watchOnlyBattery = { ...battery, batteryControl: 'watch_only' as const };
const modeOnlyBattery = { ...battery, batteryControl: 'observe_only' as const };

const heater = withDescriptorIdentity<TargetDeviceSnapshot>({
  id: 'heater-1',
  name: 'Heater',
  deviceClass: 'heater',
  deviceType: 'onoff',
  available: true,
  targets: [],
  capabilities: ['measure_power', 'onoff'],
  powerCapable: true,
  expectedPowerKw: 1,
  expectedPowerSource: 'default',
});

/** Both batteries turned on by their owner. */
const MANAGED = { 'battery-1': true, 'battery-2': true };

const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

const loadState = async (
  managed: Record<string, boolean>,
  controllable: Record<string, boolean>,
  device: typeof battery = battery,
) => {
  const module = await import('../src/ui/state.ts');
  module.state.initialLoadComplete = true;
  module.state.latestDevices = [device];
  module.state.managedMap = {};
  module.state.batteryControl = { status: 'resolved', devices: managed };
  module.state.controllableMap = controllable;
  module.state.priceOptimizationSettings = {};
  module.state.budgetExemptMap = {};
  return module;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  store.clear();
});

// The device-page write test stubs the device list; a doMock outlives resetModules.
afterEach(() => {
  vi.doUnmock('../src/ui/devices.ts');
});

describe('battery Power-limit control read', () => {
  it('reads an absent entry as on and false as off', async () => {
    const { resolveBatteryPowerLimitOn } = await loadState(MANAGED, {});
    expect(resolveBatteryPowerLimitOn('battery-1')).toBe(true);
    await loadState(MANAGED, { 'battery-1': false });
    expect(resolveBatteryPowerLimitOn('battery-1')).toBe(false);
  });

  it('reads off while the battery is not managed or its Managed map does not parse', async () => {
    const { resolveBatteryPowerLimitOn, state } = await loadState({ 'battery-1': false }, { 'battery-1': true });
    expect(resolveBatteryPowerLimitOn('battery-1')).toBe(false);
    state.batteryControl = { status: 'unreadable' };
    expect(resolveBatteryPowerLimitOn('battery-1')).toBe(false);
  });
});

describe('battery device page', () => {
  it('greys the switch out while Managed is off', async () => {
    await loadState({ 'battery-1': false }, {});
    const { resolveDeviceDetailControlState, setPowerLimitSwitch } = await import(
      '../src/ui/deviceDetail/controlState.ts'
    );
    const switchFor = () => {
      const switchEl = { selected: false, disabled: false };
      setPowerLimitSwitch(switchEl, resolveDeviceDetailControlState(battery, 'battery-1'), 'battery-1');
      return switchEl;
    };
    expect(switchFor()).toEqual({ selected: false, disabled: true });
    const { state } = await import('../src/ui/state.ts');
    state.batteryControl = { status: 'unreadable' };
    expect(switchFor()).toEqual({ selected: false, disabled: true });
    state.batteryControl = { status: 'resolved', devices: MANAGED };
    expect(switchFor()).toEqual({ selected: true, disabled: false });
  });

  it('moves the switch under Managed on a battery page and back for any other device', async () => {
    document.body.innerHTML = `
      <section id="device-detail-modes-section"></section>
      <section id="device-detail-battery-section">
        <div id="device-detail-battery-list">
          <div id="device-detail-battery-takeover-notice"></div>
          <div id="device-detail-battery-priority-row"></div>
        </div>
      </section>
      <section id="device-detail-shedding-section">
        <div id="shedding-list">
          <div id="device-detail-controllable-row"></div>
          <div id="device-detail-start-policy-row"></div>
          <div id="device-detail-shed-field"></div>
        </div>
      </section>
      <section id="device-detail-setup-section">
        <div id="setup-list">
          <div id="device-detail-managed-row"></div>
          <div id="device-detail-budget-exempt-row"></div>
        </div>
      </section>
    `;
    await loadState(MANAGED, {});
    const layout = await import('../src/ui/deviceDetail/sectionLayout.ts');
    const ids = (listId: string) => Array.from(document.getElementById(listId)!.children).map((el) => el.id);

    layout.applyDeviceDetailSectionLayout(battery);
    expect(ids('device-detail-battery-list')).toEqual([
      'device-detail-battery-takeover-notice',
      'device-detail-managed-row',
      'device-detail-controllable-row',
      'device-detail-battery-priority-row',
    ]);

    layout.applyDeviceDetailSectionLayout(heater);
    expect(ids('setup-list')).toEqual(['device-detail-managed-row', 'device-detail-budget-exempt-row']);
    expect(ids('shedding-list')).toEqual([
      'device-detail-controllable-row',
      'device-detail-start-policy-row',
      'device-detail-shed-field',
    ]);
  });

  it('writes an explicit false when the owner turns it off', async () => {
    vi.doMock('../src/ui/devices.ts', () => ({ renderDevices: vi.fn() }));
    document.body.innerHTML = `
      <md-switch id="device-detail-managed"></md-switch>
      <md-switch id="device-detail-controllable"></md-switch>
    `;
    const { state } = await loadState(MANAGED, {});
    store.set('controllable_devices', {});
    const { initDeviceDetailManagedControlHandlers } = await import('../src/ui/deviceDetail/managedControl.ts');
    initDeviceDetailManagedControlHandlers(() => 'battery-1', vi.fn(), vi.fn(), vi.fn());

    const limitSwitch = document.getElementById('device-detail-controllable') as HTMLElement & { selected: boolean };
    limitSwitch.selected = false;
    limitSwitch.dispatchEvent(new Event('change'));
    await flush();

    expect(store.get('controllable_devices')).toEqual({ 'battery-1': false });
    expect(state.controllableMap).toEqual({ 'battery-1': false });
  });
});

describe('battery device page for a battery PELS cannot drive', () => {
  const renderPage = async (device: typeof battery & { batteryMode?: string }, managed: Record<string, boolean> = MANAGED) => {
    document.body.innerHTML = `
      <div id="device-detail-battery-takeover-notice" hidden></div>
      <div id="device-detail-controllable-row">
        <small id="device-detail-controllable-hint"></small>
        <small id="device-detail-controllable-battery-hint"></small>
      </div>
      <div id="device-detail-battery-mode-row" hidden><span id="device-detail-battery-mode-value"></span></div>
      <div id="device-detail-battery-priority-row" hidden>
        <span id="device-detail-battery-priority-value"></span>
        <small id="device-detail-battery-priority-hint"></small>
      </div>
    `;
    const { state } = await loadState(managed, {}, device);
    state.loadedModeHomeId = 'main';
    const { renderDeviceDetailBattery } = await import('../src/ui/deviceDetail/batterySection.ts');
    renderDeviceDetailBattery(device);
    const byId = (id: string) => document.getElementById(id)!;
    return {
      controllableRow: byId('device-detail-controllable-row'),
      priorityRow: byId('device-detail-battery-priority-row'),
      modeRow: byId('device-detail-battery-mode-row'),
      modeValue: byId('device-detail-battery-mode-value'),
    };
  };

  it.each([watchOnlyBattery, modeOnlyBattery])(
    'hides Power-limit control and the whole Priority row ($batteryControl)',
    async (device) => {
      const page = await renderPage(device);
      expect(page.controllableRow.hidden).toBe(true);
      expect(page.priorityRow.hidden).toBe(true);
    },
  );

  it('omits solar priority for a Main battery scheduled by prices', async () => {
    const { callApi } = await import('../src/ui/homey.ts');
    vi.mocked(callApi).mockResolvedValueOnce({
      configDegraded: false, homes: [], membershipByDeviceId: {}, operatingMode: { mode: 'price_only', generation: 1 },
    });
    const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
    await refreshHomeScope();
    const page = await renderPage(battery, { 'battery-1': true });
    expect(page.priorityRow.hidden).toBe(true);
    const { resolvePriorityBatteryNote } = await import('../src/ui/deviceDetail/batterySection.ts');
    expect(resolvePriorityBatteryNote(['battery-1'])).toBeNull();
  });

  it('keeps Power-limit control and the Priority row for a battery PELS can drive', async () => {
    const page = await renderPage(battery);
    expect(page.controllableRow.hidden).toBe(false);
    expect(page.priorityRow.hidden).toBe(false);
  });

  it('only shows a reported mode when the battery supplies one', async () => {
    const page = await renderPage({ ...battery, batteryMode: 'auto' });
    expect(page.modeRow.hidden).toBe(false);
    expect(page.modeValue.textContent).toBe('Auto');

    const { renderDeviceDetailBattery } = await import('../src/ui/deviceDetail/batterySection.ts');
    renderDeviceDetailBattery(battery);
    expect(page.modeRow.hidden).toBe(true);
  });

  it('reads its Power-limit switch as off and unavailable', async () => {
    await loadState(MANAGED, {}, watchOnlyBattery);
    const { resolveDeviceDetailControlState, setPowerLimitSwitch } = await import(
      '../src/ui/deviceDetail/controlState.ts'
    );
    const switchEl = { selected: true, disabled: false };
    setPowerLimitSwitch(switchEl, resolveDeviceDetailControlState(watchOnlyBattery, 'battery-1'), 'battery-1');
    expect(switchEl).toEqual({ selected: false, disabled: true });
  });
});

describe('Modes priority note', () => {
  it('gives batteries the same explanation at any rank and skips a watch-only battery', async () => {
    const { state } = await loadState(MANAGED, {});
    const drivable = { ...battery, id: 'battery-2', name: 'Battery 2' };
    state.latestDevices = [watchOnlyBattery, drivable, heater];
    state.batteryControl = { status: 'resolved', devices: MANAGED };
    const { resolvePriorityBatteryNote } = await import('../src/ui/deviceDetail/batterySection.ts');
    const note = 'Battery 2: your priority order decides when the battery gets spare solar. When your home needs help holding its power limit, PELS uses available battery power before limiting devices.';
    expect(resolvePriorityBatteryNote(['heater-1', 'battery-1', 'battery-2'])).toBe(note);
    expect(resolvePriorityBatteryNote(['battery-2', 'battery-1', 'heater-1'])).toBe(note);
    state.controllableMap = { 'battery-2': false };
    expect(resolvePriorityBatteryNote(['heater-1', 'battery-2']))
      .toBe('Battery 2: let PELS control this battery so it can hold your limit and store spare solar when its turn comes.');
    expect(resolvePriorityBatteryNote(['heater-1', 'battery-1'])).toBeNull();
  });

  it('names spare solar, not a limit, when no power limit is in force', async () => {
    const { state } = await loadState(MANAGED, {});
    const drivable = { ...battery, id: 'battery-2', name: 'Thuisbatterij' };
    state.latestDevices = [drivable, heater];
    state.batteryControl = { status: 'resolved', devices: MANAGED };
    const { publishSetupHardCapRead, publishSetupMainFuse } = await import('../src/ui/setupPathFacts.ts');
    publishSetupHardCapRead(true, {
      capacityEnabled: false, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' },
      limitKw: 10, marginKw: 0.2, dryRun: false, periodMinutes: 60, followMonthPeak: false,
    });
    publishSetupMainFuse({ kind: 'off' });
    const { resolvePriorityBatteryNote } = await import('../src/ui/deviceDetail/batterySection.ts');
    expect(resolvePriorityBatteryNote(['heater-1', 'battery-2']))
      .toBe('Thuisbatterij: last in the list, it stores the spare solar the devices above it leave.');
    expect(resolvePriorityBatteryNote(['battery-2', 'heater-1']))
      .toBe('Thuisbatterij: it stores spare solar before the devices below it get any.');
    state.controllableMap = { 'battery-2': false };
    expect(resolvePriorityBatteryNote(['heater-1', 'battery-2']))
      .toBe('Thuisbatterij: let PELS control this battery so it can store spare solar when its turn comes.');
  });
});

describe('battery device list row', () => {
  const renderRow = async (
    managed: Record<string, boolean>,
    controllable: Record<string, boolean>,
    device: typeof battery = battery,
  ) => {
    document.body.innerHTML = `
      <div id="device-card-list"></div>
      <div id="empty-state"></div><p id="no-homey-devices" hidden></p><div id="missing-device-card"></div>
      <md-outlined-button id="refresh-button"></md-outlined-button>
    `;
    const { state } = await loadState(managed, controllable, device);
    const { renderDevices } = await import('../src/ui/devices.ts');
    renderDevices([device]);
    const row = document.querySelector<HTMLElement>('[data-device-id="battery-1"]');
    const [, limit, price] = Array.from(row?.querySelectorAll<HTMLElement>('.pels-icon-toggle') ?? []);
    if (!row || !limit || !price) throw new Error('Row toggles not found.');
    const reasons = Array.from(row.querySelectorAll('.pels-device-card__reasons li')).map((li) => li.textContent);
    return { state, row, limit, price, reasons };
  };
  const renderLimitToggle = renderRow;

  it('shows no Limit switch for a battery PELS can only watch, and says why', async () => {
    const { limit, reasons } = await renderRow(MANAGED, {}, watchOnlyBattery);
    expect(limit.getAttribute('aria-checked')).toBe('false');
    expect(limit.getAttribute('aria-disabled')).toBe('true');
    expect(limit.closest('.pels-device-card__cell')?.classList.contains('pels-device-card__cell--disabled')).toBe(true);
    expect(limit.getAttribute('aria-label')).toBe('PELS can only watch it: its app does not accept control');
    expect(reasons).toEqual(['PELS can only watch it: its app does not accept control']);
  });

  it('says a battery whose app actions need a Homey API key needs one, in place of its Limit switch', async () => {
    const { limit, reasons } = await renderRow(MANAGED, {}, { ...battery, batteryControl: 'needs_homey_api_key' as const });
    expect(limit.getAttribute('aria-disabled')).toBe('true');
    expect(reasons).toEqual(['Add a Homey API key with Flow permission to let PELS control the battery']);
  });

  it('says a battery whose app reports no readings is one PELS only watches, and why', async () => {
    const { limit, reasons } = await renderRow(MANAGED, {}, { ...battery, batteryControl: 'not_reporting' as const });
    expect(limit.getAttribute('aria-disabled')).toBe('true');
    expect(reasons).toEqual(['PELS can only watch it: its app reports no readings from the battery']);
  });

  it.each([
    ['needs_local_api', 'PELS can only watch it: turn on the battery\'s Local API so its app reports it'],
    ['controlled_through_local_device',
      'PELS can only watch this device: PELS controls this battery through its local network device'],
  ] as const)('says what a %s battery needs in place of its Limit switch', async (batteryControl, line) => {
    const { limit, reasons } = await renderRow(MANAGED, {}, { ...battery, batteryControl });
    expect(limit.getAttribute('aria-disabled')).toBe('true');
    expect(reasons).toEqual([line]);
  });

  it('shows the takeover notice on the row of a battery PELS turned Managed off for', async () => {
    const { reasons } = await renderRow({ 'battery-1': false }, {}, { ...battery, batteryTakenOver: true });
    expect(reasons).toEqual([
      'You changed its mode in the battery app. PELS leaves it alone until you turn on Managed.',
    ]);
  });

  it('shows no line on the row of a battery the owner turned off themselves', async () => {
    const { reasons } = await renderRow({ 'battery-1': false }, {});
    expect(reasons).toEqual([]);
  });

  it('offers Limit as on by default while the battery is managed, and Price as not applicable', async () => {
    const { limit, price } = await renderLimitToggle(MANAGED, {});
    expect(limit.getAttribute('aria-checked')).toBe('true');
    expect(limit.getAttribute('aria-disabled')).toBeNull();
    expect(price.getAttribute('aria-disabled')).toBe('true');
  });

  it('greys Limit out while Managed is off', async () => {
    const { limit } = await renderLimitToggle({ 'battery-1': false }, {});
    expect(limit.getAttribute('aria-checked')).toBe('false');
    expect(limit.getAttribute('aria-disabled')).toBe('true');
    expect(limit.getAttribute('aria-label')).toBe('Let PELS control this battery (requires Managed by PELS)');
  });

  it('writes an explicit false when the owner turns Limit off', async () => {
    const { state, limit } = await renderLimitToggle(MANAGED, {});
    limit.click();
    await flush();
    expect(state.controllableMap).toEqual({ 'battery-1': false });
    expect(debouncedSetSetting).toHaveBeenCalledWith('controllable_devices', expect.any(Function));
    const buildValue = debouncedSetSetting.mock.calls[0]?.[1] as () => unknown;
    expect(buildValue()).toEqual({ 'battery-1': false });
  });
});
