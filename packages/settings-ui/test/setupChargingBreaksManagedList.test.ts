import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices.ts';
import { SETTINGS_UI_SMART_TASK_DEVICES_PATH } from '../../contracts/src/settingsUi/paths';
import { EV_CHARGING_SESSION_SMOOTHING } from '../../shared-domain/src/settings/settingsKeys';

// Setup's device step through its real Managed by PELS path: the card's switch,
// the list's managed write and the managed opt-in that saves the card's choice.
const debouncedSetSetting = vi.fn().mockResolvedValue(undefined);
const getSettingFresh = vi.fn();
const setSetting = vi.fn();
const callApi = vi.fn();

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
vi.mock('../src/ui/toast.ts', () => ({ showToast: vi.fn(), showToastError: vi.fn() }));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn(), logSettingsWarn: vi.fn() }));
vi.mock('../src/ui/prices.ts', () => ({
  getPricesReadModel: async () => ({ priceTimeline: {
    state: 'ready', priceUnit: 'kr/kWh', hasExportPrice: false,
    lines: { average: 1, cheapAtOrBelow: 0.8, expensiveFrom: 1.2 },
    periods: [1.1, 0.9, 1.3].map((importPrice, index) => ({
      startsAt: new Date(Date.UTC(2026, 11, 19, 0, index * 15)).toISOString(),
      durationMinutes: 15, importPrice, level: 'normal',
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
  batteryControl: 'not_battery', batteryTakenOver: false, batteryUsesHomeyApiKey: false,
};

const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });
const switchFor = (label: string) => document.querySelector<HTMLElement & { selected: boolean }>(
  `md-switch[aria-label="${label}"]`,
);
const flip = async (label: string, selected: boolean) => {
  const toggle = switchFor(label);
  if (!toggle) throw new Error(`${label} not found.`);
  toggle.selected = selected;
  toggle.dispatchEvent(new Event('change'));
  await vi.waitFor(async () => {
    const { setupSavePending } = await import('../src/ui/setupJourneyState.ts');
    expect(setupSavePending()).toBe(false);
  });
  await flush();
};

const BREAKS = 'Avoid charging breaks for Driveway charger';

const renderStep = async () => {
  window.history.replaceState(null, '', '/?setup=devices');
  callApi.mockImplementation(async (_method: string, path: string) => {
    if (path === SETTINGS_UI_SMART_TASK_DEVICES_PATH) return { state: 'ready', devices: [{ deviceId: charger.id }] };
    throw new Error(`Unexpected API route ${path}`);
  });
  const [{ renderDevices }, { state }, facts] = await Promise.all([
    import('../src/ui/devices.ts'), import('../src/ui/state.ts'), import('../src/ui/chargingBreaksRecommendation.ts'),
  ]);
  state.initialLoadComplete = true;
  state.devicesLoaded = true;
  state.latestDevices = [charger];
  state.managedMap = {};
  state.controllableMap = {};
  state.priceOptimizationSettings = {};
  state.budgetExemptMap = {};
  state.evChargingSessionSmoothingSettings = {};
  state.evChargingSessionSmoothingLoaded = true;
  await facts.loadChargingBreaksFacts();
  renderDevices([charger]);
  return { state, renderDevices };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  window.sessionStorage.clear();
  getSettingFresh.mockResolvedValue({});
  setSetting.mockResolvedValue(undefined);
  document.body.innerHTML = `
    <div id="device-card-list"></div>
    <div id="empty-state"></div>
    <md-outlined-button id="refresh-button"></md-outlined-button>
  `;
});

it('saves the switch the card showed once Managed by PELS lands', async () => {
  const { state } = await renderStep();
  expect(switchFor(BREAKS)?.selected).toBe(true);
  await flip('Manage Driveway charger', true);
  expect(state.managedMap[charger.id]).toBe(true);
  expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [charger.id]: true });
  expect(switchFor(BREAKS)?.selected).toBe(true);
});

it('saves nothing for a charger switched off on its card, and keeps it off through managing it', async () => {
  const { state } = await renderStep();
  await flip(BREAKS, false);
  await flip('Manage Driveway charger', true);
  expect(state.managedMap[charger.id]).toBe(true);
  expect(setSetting).not.toHaveBeenCalled();
  expect(switchFor(BREAKS)?.selected).toBe(false);
});

it('shows the stored choice again when switching off a managed charger fails', async () => {
  const { state } = await renderStep();
  await flip('Manage Driveway charger', true);
  expect(state.evChargingSessionSmoothingSettings).toEqual({ [charger.id]: true });
  getSettingFresh.mockResolvedValue({ [charger.id]: true });
  setSetting.mockRejectedValueOnce(new Error('Homey unavailable'));
  await flip(BREAKS, false);
  expect(state.evChargingSessionSmoothingSettings).toEqual({ [charger.id]: true });
  expect(switchFor(BREAKS)?.selected).toBe(true);
});
