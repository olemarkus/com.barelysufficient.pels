import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices.ts';
import { SETTINGS_UI_SMART_TASK_DEVICES_PATH } from '../../contracts/src/settingsUi/paths';
import type { EvChargingSessionSmoothingSettings } from '../../shared-domain/src/settings/evChargingSessionSmoothing';
import { EV_CHARGING_SESSION_SMOOTHING } from '../../shared-domain/src/settings/settingsKeys';

// Setup's device step through its real Managed by PELS path: the card's switch,
// the list's managed write, then Avoid charging breaks with the Charging card's write.
const debouncedSetSetting = vi.fn().mockResolvedValue(undefined);
const getSettingFresh = vi.fn();
const setSetting = vi.fn();
const callApi = vi.fn();
const showToastError = vi.fn();
const logSettingsError = vi.fn();
let quarterHourPrices = true;

vi.mock('../src/ui/chargerPhasePresets.ts', () => ({
  applyChargerPhasePresetsRead: vi.fn(),
  ensureChargerPhasePresetsRead: async () => ({ state: 'resolved', presets: {} }),
}));
vi.mock('../src/ui/deviceDetail/targetPowerConfig.ts', () => ({ applyManagedOptInControlMode: vi.fn() }));
vi.mock('../src/ui/deviceDetail/managedOptInLimit.ts', () => ({ applyManagedOptInLimit: vi.fn() }));
vi.mock('../src/ui/deviceDetail/managedOptInSolarCharging.ts', () => ({ applyManagedOptInSolarCharging: vi.fn() }));
vi.mock('../src/ui/utils.ts', () => ({ debouncedSetSetting: (...args: unknown[]) => debouncedSetSetting(...args) }));
vi.mock('../src/ui/modes.ts', () => ({ renderPriorities: vi.fn() }));
vi.mock('../src/ui/priceConfig.ts', () => ({ renderPriceConfigDevices: vi.fn() }));
vi.mock('../src/ui/priceOptimization.ts', () => ({ savePriceOptimizationSettings: vi.fn() }));
vi.mock('../src/ui/plan.ts', () => ({ refreshPlan: vi.fn() }));
vi.mock('../src/ui/toast.ts', () => ({
  showToast: vi.fn(), showToastError: (...args: unknown[]) => showToastError(...args),
}));
vi.mock('../src/ui/logging.ts', () => ({
  logSettingsError: (...args: unknown[]) => logSettingsError(...args), logSettingsWarn: vi.fn(),
}));
vi.mock('../src/ui/prices.ts', () => ({
  getPricesReadModel: async () => ({ priceTimeline: {
    state: 'ready', priceUnit: 'kr/kWh', hasExportPrice: false,
    lines: { average: 1, cheapAtOrBelow: 0.8, expensiveFrom: 1.2 },
    periods: [1.1, 0.9, 1.3].map((importPrice, index) => ({
      startsAt: new Date(Date.UTC(2026, 11, 19, index)).toISOString(),
      durationMinutes: quarterHourPrices ? 15 : 60, importPrice, level: 'normal',
    })),
  } }),
}));
vi.mock('../src/ui/homeScope.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/ui/homeScope.ts')>(),
  readHomeMembership: () => ({ state: 'resolved', membershipByDeviceId: {} }),
}));
vi.mock('../src/ui/homey.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/ui/homey.ts')>(),
  getSettingFresh: (...args: unknown[]) => getSettingFresh(...args),
  setSetting: (...args: unknown[]) => setSetting(...args),
  callApi: (...args: unknown[]) => callApi(...args),
}));

const charger: SettingsUiDeviceSnapshot = {
  id: 'easee-1', name: 'Driveway charger', deviceClass: 'evcharger', isEvCharger: true, isBatteryOrSolar: false,
  managed: false, deviceType: 'onoff', binaryControllable: true, binaryControl: { on: false },
  expectedPowerKw: 7.36, expectedPowerSource: 'default', available: true, powerCapable: true, targets: [],
  capabilities: [], controllable: true, budgetExempt: false,
  batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
};

const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });
const switchFor = (label: string) => document.querySelector<HTMLElement & { selected: boolean }>(
  `md-switch[aria-label="${label}"]`,
);
const settle = async () => {
  await vi.waitFor(async () => {
    const { setupSavePending } = await import('../src/ui/setupJourneyState.ts');
    expect(setupSavePending()).toBe(false);
  });
  await flush();
};
const flip = async (label: string, selected: boolean) => {
  const toggle = switchFor(label);
  if (!toggle) throw new Error(`${label} not found.`);
  toggle.selected = selected;
  toggle.dispatchEvent(new Event('change'));
  await settle();
};

const BREAKS = 'Avoid charging breaks for Driveway charger';
const MANAGE = 'Manage Driveway charger';
const smoothingWrites = () => setSetting.mock.calls.filter(([key]) => key === EV_CHARGING_SESSION_SMOOTHING);

type Dismissals = 'unread' | Record<string, number>;
const renderStep = async (
  options: { managed?: boolean; saved?: EvChargingSessionSmoothingSettings; dismissals?: Dismissals } = {},
) => {
  window.history.replaceState(null, '', '/?setup=devices');
  callApi.mockImplementation(async (_method: string, path: string) => {
    if (path === SETTINGS_UI_SMART_TASK_DEVICES_PATH) return { state: 'ready', devices: [{ deviceId: charger.id }] };
    throw new Error(`Unexpected API route ${path}`);
  });
  const [{ renderDevices }, { state }, facts, owner] = await Promise.all([
    import('../src/ui/devices.ts'), import('../src/ui/state.ts'), import('../src/ui/chargingBreaksRecommendation.ts'),
    import('../src/ui/recommendationDismissalOwner.ts'),
  ]);
  const dismissals = options.dismissals ?? {};
  // The Recommendations page registers the dismissal owner at boot; `unread` is its state before the first read.
  owner.registerRecommendationDismissals({
    read: ({ id, version }) => {
      if (dismissals === 'unread') return 'loading';
      return dismissals[id] === version ? 'dismissed' : 'active';
    },
    dismiss: async ({ id, version }) => { if (dismissals !== 'unread') dismissals[id] = version; },
  });
  state.initialLoadComplete = true;
  state.devicesLoaded = true;
  state.latestDevices = [charger];
  state.managedMap = options.managed ? { [charger.id]: true } : {};
  state.controllableMap = {};
  state.priceOptimizationSettings = {};
  state.budgetExemptMap = {};
  state.evChargingSessionSmoothingSettings = { ...options.saved };
  state.evChargingSessionSmoothingLoaded = true;
  getSettingFresh.mockResolvedValue({ ...options.saved });
  await facts.loadChargingBreaksFacts();
  renderDevices([charger]);
  return { state, facts, renderDevices };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  quarterHourPrices = true;
  setSetting.mockImplementation(async (_key: string, value: unknown) => { getSettingFresh.mockResolvedValue(value); });
  document.body.innerHTML = `
    <div id="device-card-list"></div>
    <div id="empty-state"></div><p id="no-homey-devices" hidden></p><div id="missing-device-card"></div>
    <md-outlined-button id="refresh-button"></md-outlined-button>
  `;
});

it('shows only Managed by PELS until the charger is managed, then saves Avoid charging breaks on', async () => {
  const { state } = await renderStep();
  expect(switchFor(BREAKS)).toBeNull();
  await flip(MANAGE, true);
  expect(state.managedMap[charger.id]).toBe(true);
  expect(smoothingWrites()).toEqual([[EV_CHARGING_SESSION_SMOOTHING, { [charger.id]: true }]]);
  expect(switchFor(BREAKS)?.selected).toBe(true);
});

it('saves nothing while the recommendation dismissals are unread', async () => {
  await renderStep({ dismissals: 'unread' });
  await flip(MANAGE, true);
  expect(smoothingWrites()).toEqual([]);
  expect(switchFor(BREAKS)?.selected).toBe(false);
});

it('saves nothing when prices turned hourly during setup', async () => {
  const { facts } = await renderStep();
  quarterHourPrices = false;
  await facts.loadChargingBreaksFacts();
  await flip(MANAGE, true);
  expect(smoothingWrites()).toEqual([]);
  expect(switchFor(BREAKS)).toBeNull();
});

it('keeps a charger switched off on its Charging card off through unmanaging and managing it again', async () => {
  const { state } = await renderStep({ managed: true, saved: { [charger.id]: true } });
  const { saveChargingBreaksEnabled } = await import('../src/ui/deviceDetail/evChargingSessionSmoothing.ts');
  await saveChargingBreaksEnabled(charger.id, false);
  expect(state.evChargingSessionSmoothingSettings).toEqual({});
  await flip(MANAGE, false);
  expect(switchFor(BREAKS)).toBeNull();
  setSetting.mockClear();
  await flip(MANAGE, true);
  expect(smoothingWrites()).toEqual([]);
  expect(switchFor(BREAKS)?.selected).toBe(false);
});

it('leaves a saved entry, and its amount, as it is', async () => {
  const saved = { [charger.id]: { maxExtraCostPerBreak: 2, priceUnit: 'kr' } };
  await renderStep({ saved });
  await flip(MANAGE, true);
  expect(smoothingWrites()).toEqual([]);
  expect(switchFor(BREAKS)?.selected).toBe(true);
});

it('says so, and shows what is stored, when saving it with Managed fails', async () => {
  const { state } = await renderStep();
  setSetting.mockRejectedValueOnce(new Error('Homey unavailable'));
  await flip(MANAGE, true);
  expect(state.managedMap[charger.id]).toBe(true);
  expect(showToastError).toHaveBeenCalledWith(expect.any(Error), 'Failed to save Avoid charging breaks.');
  expect(logSettingsError).toHaveBeenCalledWith('Failed to save Avoid charging breaks', expect.any(Error), 'setup devices');
  expect(switchFor(BREAKS)?.selected).toBe(false);
  expect(smoothingWrites()).toHaveLength(1);
});

it('saves nothing when the Managed by PELS write fails', async () => {
  const { state } = await renderStep();
  debouncedSetSetting.mockRejectedValueOnce(new Error('Homey unavailable'));
  await flip(MANAGE, true);
  expect(state.managedMap[charger.id]).not.toBe(true);
  expect(smoothingWrites()).toEqual([]);
  expect(switchFor(BREAKS)).toBeNull();
});

it('saves nothing for a Managed turn-on that a later toggle elsewhere superseded', async () => {
  const { state } = await renderStep();
  const { beginManagedControlIntent } = await import('../src/ui/managedControlIntent.ts');
  // The device page turns Managed off and on again while setup's write is still landing.
  debouncedSetSetting.mockImplementationOnce(async () => {
    beginManagedControlIntent(charger.id);
    state.managedMap[charger.id] = true;
  });
  await flip(MANAGE, true);
  expect(state.managedMap[charger.id]).toBe(true);
  expect(smoothingWrites()).toEqual([]);
});

it('shows the stored choice again when switching off a managed charger fails', async () => {
  const { state } = await renderStep({ managed: true, saved: { [charger.id]: true } });
  setSetting.mockRejectedValueOnce(new Error('Homey unavailable'));
  await flip(BREAKS, false);
  expect(state.evChargingSessionSmoothingSettings).toEqual({ [charger.id]: true });
  expect(switchFor(BREAKS)?.selected).toBe(true);
});

it('saves nothing when Managed by PELS is turned on outside setup, and reads the charger checks again', async () => {
  const { state } = await renderStep();
  const [{ beginManagedControlIntent }, { applyManagedOptIn }] = await Promise.all([
    import('../src/ui/managedControlIntent.ts'), import('../src/ui/deviceDetail/managedOptIn.ts'),
  ]);
  const checksChanged = vi.fn();
  document.addEventListener('charging-control-changed', checksChanged, { once: true });
  state.managedMap[charger.id] = true;
  await applyManagedOptIn(charger.id, beginManagedControlIntent(charger.id), {}, vi.fn(), vi.fn());
  expect(checksChanged).toHaveBeenCalledOnce();
  expect(smoothingWrites()).toEqual([]);
});
