import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { PriceTimelinePeriod, PriceTimelineRead } from '../../contracts/src/priceTimeline';
import { SETTINGS_UI_SMART_TASK_DEVICES_PATH } from '../../contracts/src/settingsUi/paths';
import { EV_CHARGING_SESSION_SMOOTHING } from '../../shared-domain/src/settings/settingsKeys';
import type { SettingsUiDeviceListItem } from '../src/ui/deviceUtils.ts';
import { groupSetupRecommendations } from '../src/ui/recommendationsModel.ts';
import { readQuarterHourPriced } from '../src/ui/priceTimelineRead.ts';
import { CHARGING_BREAKS_HINT } from '../src/ui/chargingBreaksRecommendation.ts';
import { SetupDevicePicker, type SetupDeviceChoice } from '../src/ui/views/SetupJourney.tsx';

const getSettingFresh = vi.fn();
const setSetting = vi.fn();
const callApi = vi.fn();
const getPrices = vi.fn();
vi.mock('../src/ui/prices.ts', () => ({ getPricesReadModel: () => getPrices() }));
vi.mock('../src/ui/homey.ts', async () => ({
  ...await vi.importActual<typeof import('../src/ui/homey.ts')>('../src/ui/homey.ts'),
  getSettingFresh: (...args: unknown[]) => getSettingFresh(...args),
  setSetting: (...args: unknown[]) => setSetting(...args),
  callApi: (...args: unknown[]) => callApi(...args),
}));
vi.mock('../src/ui/toast.ts', () => ({ showToast: vi.fn(), showToastError: vi.fn() }));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn() }));
// The charger current checks have their own spec; here they always resolve empty.
vi.mock('../src/ui/chargingSetupFacts.ts', () => ({
  loadChargingSetup: async () => ({ devices: [], access: { configured: false, state: 'not_configured' } }),
  isReportBackCardForUnroutedCharger: () => false,
}));
vi.mock('../src/ui/chargingRecommendations.ts', () => ({ chargingRecommendations: () => [] }));

const CHARGER = 'garage-charger';

const charger = (extra: Partial<SettingsUiDeviceListItem> = {}): SettingsUiDeviceListItem => ({
  id: CHARGER, name: 'Garage charger', available: true, targets: [], deviceClass: 'evcharger', deviceType: 'onoff',
  powerCapable: true, capabilities: [], controllable: true, budgetExempt: false,
  managed: false, isEvCharger: true, isBatteryOrSolar: false, expectedPowerKw: 7,
  expectedPowerSource: 'default', binaryControllable: true, batteryControl: 'not_battery', batteryTakenOver: false,
  batteryUsesHomeyApiKey: false, ...extra,
});

const periods = (durationMinutes: number, prices: readonly number[]): PriceTimelinePeriod[] => prices.map(
  (importPrice, index) => ({
    startsAt: new Date(Date.UTC(2026, 11, 19, 0, index * durationMinutes)).toISOString(),
    durationMinutes, importPrice, level: 'normal',
  }),
);

const timeline = (series: PriceTimelinePeriod[]): PriceTimelineRead => ({
  state: 'ready', periods: series, priceUnit: 'kr/kWh', hasExportPrice: false,
  lines: { average: 1, cheapAtOrBelow: 0.8, expensiveFrom: 1.2 },
});

const QUARTER_HOUR = timeline(periods(15, [1.1, 0.9, 1.3, 0.7]));
const HOURLY = timeline(periods(60, [1.1, 0.9, 1.3, 0.7]));
const FLAT_QUARTER_HOUR = timeline(periods(15, [1, 1, 1, 1]));

const dismissals = new Map<string, 'active' | 'dismissed'>();
const dismiss = vi.fn();

const load = async (prices: PriceTimelineRead, options: { managed?: boolean; candidate?: boolean } = {}) => {
  getPrices.mockResolvedValue({ priceTimeline: prices });
  callApi.mockImplementation(async (_method: string, path: string) => {
    if (path === SETTINGS_UI_SMART_TASK_DEVICES_PATH) {
      return { state: 'ready', devices: options.candidate === false ? [] : [{ deviceId: CHARGER }] };
    }
    throw new Error(`Unexpected API route ${path}`);
  });
  const { state } = await import('../src/ui/state.ts');
  state.managedMap = { [CHARGER]: options.managed ?? false };
  state.evChargingSessionSmoothingSettings = {};
  state.evChargingSessionSmoothingLoaded = true;
  const { registerRecommendationDismissals } = await import('../src/ui/recommendationDismissalOwner.ts');
  dismiss.mockImplementation(async ({ id }: { id: string }) => { dismissals.set(id, 'dismissed'); });
  registerRecommendationDismissals({ read: ({ id }) => dismissals.get(id) ?? 'active', dismiss });
  const facts = await import('../src/ui/chargingBreaksRecommendation.ts');
  await facts.loadChargingBreaksFacts();
  const setup = await import('../src/ui/setupChargingBreaks.ts');
  return { state, facts, setup };
};

describe('15-minute prices', () => {
  it('counts varying quarter-hour prices only', () => {
    expect(readQuarterHourPriced(QUARTER_HOUR)).toBe(true);
    expect(readQuarterHourPriced(HOURLY)).toBe(false);
    expect(readQuarterHourPriced(FLAT_QUARTER_HOUR)).toBe(false);
    // A source that moved to 15-minute prices publishes quarters after its last hour.
    expect(readQuarterHourPriced(timeline([...periods(60, [1, 2]), ...periods(15, [1, 2]).slice(1)]))).toBe(true);
    expect(readQuarterHourPriced({ state: 'unavailable', reason: 'no_prices' })).toBe(false);
    expect(readQuarterHourPriced({ state: 'unavailable', reason: 'read_failed' })).toBeNull();
  });
});

describe('Avoid charging breaks in setup', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    getSettingFresh.mockResolvedValue({});
    setSetting.mockResolvedValue(undefined);
    dismissals.clear();
  });

  it('shows the saved state on a managed Smart task charger on 15-minute prices', async () => {
    const { setup, state } = await load(QUARTER_HOUR, { managed: true });
    expect(setup.readSetupChargingBreaks(charger(), true)).toBe(false);
    state.evChargingSessionSmoothingSettings = { [CHARGER]: { maxExtraCostPerBreak: 2, priceUnit: 'kr' } };
    expect(setup.readSetupChargingBreaks(charger(), true)).toBe(true);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('shows nothing on a charger that is not managed, saved or not', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    expect(setup.readSetupChargingBreaks(charger(), false)).toBeNull();
    state.evChargingSessionSmoothingSettings = { [CHARGER]: true };
    expect(setup.readSetupChargingBreaks(charger(), false)).toBeNull();
  });

  it('shows a saved entry where the Charging card does not offer the switch, and nothing without one', async () => {
    const { setup, state } = await load(QUARTER_HOUR, { managed: true, candidate: false });
    expect(setup.readSetupChargingBreaks(charger(), true)).toBeNull();
    state.evChargingSessionSmoothingSettings = { [CHARGER]: true };
    expect(setup.readSetupChargingBreaks(charger(), true)).toBe(true);
  });

  it.each([
    ['hourly', HOURLY], ['flat', FLAT_QUARTER_HOUR],
    ['no', { state: 'unavailable', reason: 'no_prices' } as const],
    ['unreadable', { state: 'unavailable', reason: 'read_failed' } as const],
  ])('shows nothing on %s prices', async (_name, prices) => {
    const { setup } = await load(prices, { managed: true });
    expect(setup.readSetupChargingBreaks(charger(), true)).toBeNull();
  });

  it('shows nothing before the setting is read, or on a device that is not a charger', async () => {
    const { setup, state } = await load(QUARTER_HOUR, { managed: true });
    state.evChargingSessionSmoothingLoaded = false;
    expect(setup.readSetupChargingBreaks(charger(), true)).toBeNull();
    state.evChargingSessionSmoothingLoaded = true;
    expect(setup.readSetupChargingBreaks(charger({ isEvCharger: false, deviceClass: 'socket' }), true)).toBeNull();
  });

  it('saves a managed charger’s switch at once', async () => {
    const { setup } = await load(QUARTER_HOUR, { managed: true });
    await setup.changeSetupChargingBreaks(CHARGER, true);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
  });

  it('switches a saved opt-in off first, then dismisses its recommendation', async () => {
    const { setup, facts } = await load(QUARTER_HOUR, { managed: true });
    getSettingFresh.mockResolvedValue({ [CHARGER]: true });
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {});
    expect(dismiss).toHaveBeenCalledOnce();
    expect(dismiss.mock.calls[0]?.[0]).toEqual({ id: `charging-breaks:${CHARGER}`, version: 1 });
    expect(setSetting.mock.invocationCallOrder[0]).toBeLessThan(dismiss.mock.invocationCallOrder[0]!);
    const cards = facts.readChargingBreaksRecommendations([charger()]);
    expect(groupSetupRecommendations(cards, { [`charging-breaks:${CHARGER}`]: 1 }).active).toEqual([]);
    // Switching off a charger without an entry is no choice to record.
    dismiss.mockClear();
    getSettingFresh.mockResolvedValue({});
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('stays off, with no second toast and no held setup save, when the dismissal does not land', async () => {
    const { setup, state } = await load(QUARTER_HOUR, { managed: true });
    getSettingFresh.mockResolvedValue({ [CHARGER]: true });
    // The real owner says why itself (`recommendationsLoad.test.ts`) and leaves the card active.
    dismiss.mockResolvedValue(undefined);
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {});
    expect(state.evChargingSessionSmoothingSettings).toEqual({});
    const { showToastError } = await import('../src/ui/toast.ts');
    expect(showToastError).not.toHaveBeenCalled();
    const { setupSavePending, waitForSetupSaves } = await import('../src/ui/setupJourneyState.ts');
    expect(setupSavePending()).toBe(false);
    await expect(waitForSetupSaves()).resolves.toBeUndefined();
  });

  it('says so and keeps the stored state when the switch cannot be saved', async () => {
    const { setup, state } = await load(QUARTER_HOUR, { managed: true });
    setSetting.mockRejectedValueOnce(new Error('Homey unavailable'));
    await setup.changeSetupChargingBreaks(CHARGER, true);
    const [{ showToastError }, { logSettingsError }] = await Promise.all([
      import('../src/ui/toast.ts'), import('../src/ui/logging.ts'),
    ]);
    expect(showToastError).toHaveBeenCalledOnce();
    expect(logSettingsError).toHaveBeenCalledWith('Failed to save Avoid charging breaks', expect.any(Error), 'setup devices');
    expect(state.evChargingSessionSmoothingSettings).toEqual({});
    expect(setup.readSetupChargingBreaks(charger(), true)).toBe(false);
  });
});

describe('Avoid charging breaks switch on a setup card', () => {
  const choice = (extra: Partial<SetupDeviceChoice> = {}): SetupDeviceChoice => ({
    id: CHARGER, name: 'Garage charger', detail: 'EV charger', managed: true, canManage: true, busy: false,
    hint: 'PELS may lower or pause this device.', chargingBreaks: false, hasDevicePage: true, ...extra,
  });
  const draw = (root: HTMLElement, device: SetupDeviceChoice, onChargingBreaks = vi.fn()) => act(() => render(
    h(SetupDevicePicker, {
      choices: { state: 'ready', devices: [device] },
      onManaged: vi.fn(), onChargingBreaks, onOpen: vi.fn(), onRetry: vi.fn(),
    }), root,
  ));
  const breaksSwitch = (root: HTMLElement) => root.querySelector<HTMLElement & { selected: boolean; disabled: boolean }>(
    'md-switch[aria-label="Avoid charging breaks for Garage charger"]',
  );
  let root: HTMLElement;
  beforeEach(() => {
    root = document.createElement('div');
    document.body.replaceChildren(root);
  });

  it('shows only Managed by PELS on a charger that is not managed', () => {
    draw(root, choice({ managed: false, chargingBreaks: null }));
    expect(breaksSwitch(root)).toBeNull();
    expect(root.textContent).not.toContain('Avoid charging breaks');
    expect(root.querySelectorAll('md-switch')).toHaveLength(1);
  });

  it('shows the saved state with the Charging card’s first two sentences, and saves a flip', () => {
    const onChargingBreaks = vi.fn();
    draw(root, choice({ chargingBreaks: true }), onChargingBreaks);
    const toggle = breaksSwitch(root)!;
    expect(toggle.selected).toBe(true);
    expect(toggle.closest('label')?.querySelector('small.field__hint')?.textContent).toBe(CHARGING_BREAKS_HINT);
    expect(CHARGING_BREAKS_HINT).toBe('Charges in one go when that costs little extra. Each break can make the car heat its battery again.');
    toggle.selected = false;
    act(() => { toggle.dispatchEvent(new Event('change')); });
    expect(onChargingBreaks).toHaveBeenCalledWith(CHARGER, false);
  });

  it('dims both rows only while setup is busy', () => {
    draw(root, choice({ busy: true }));
    expect(breaksSwitch(root)?.disabled).toBe(true);
    expect(root.querySelectorAll('.md-switch-row--disabled')).toHaveLength(2);
  });

  it('locks the Managed row of a device it cannot manage and keeps the reason legible below it', () => {
    draw(root, choice({
      managed: false, canManage: false, chargingBreaks: null, hint: 'Used to measure Heat pump.',
    }));
    const managed = root.querySelector<HTMLElement & { disabled: boolean }>('md-switch[aria-label="Manage Garage charger"]')!;
    expect(managed.disabled).toBe(true);
    const row = managed.closest('label')!;
    expect(row.classList.contains('md-switch-row--disabled')).toBe(true);
    expect(row.querySelector('small.field__hint')).toBeNull();
    expect(row.nextElementSibling?.matches('small.field__hint')).toBe(true);
    expect(row.nextElementSibling?.textContent).toBe('Used to measure Heat pump.');
  });

  it('keeps Managed by PELS and Avoid charging breaks together, apart from Device settings', () => {
    draw(root, choice({ chargingBreaks: true }));
    const group = root.querySelector('md-switch[aria-label="Manage Garage charger"]')!.closest('label')!.parentElement!;
    expect(group.tagName).toBe('DIV');
    expect(group.contains(breaksSwitch(root))).toBe(true);
    expect(group.textContent).not.toContain('Device settings');
  });

  it('shows the stored choice again after a write that did not stick', () => {
    draw(root, choice({ chargingBreaks: true }));
    const toggle = breaksSwitch(root)!;
    toggle.selected = false; // The owner flipped it; the write failed, so the stored choice is still on.
    draw(root, choice({ chargingBreaks: true }));
    expect(toggle.selected).toBe(true);
  });
});

describe('Avoid charging breaks on the Recommendations page status', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
  });

  const status = async (prices: PriceTimelineRead, devices: SettingsUiDeviceListItem[], smartTasksFail = false) => {
    getPrices.mockResolvedValue({ priceTimeline: prices });
    callApi.mockImplementation(async () => {
      if (smartTasksFail) throw new Error('Homey unavailable');
      return { state: 'ready', devices: [] };
    });
    const { state } = await import('../src/ui/state.ts');
    state.latestDevices = devices;
    state.managedMap = Object.fromEntries(devices.map(({ id }) => [id, true]));
    const read = await import('../src/ui/chargingRecommendationRead.ts');
    await read.loadChargingRecommendations(vi.fn(), true);
    return read.chargingRecommendationStatus();
  };

  const battery = charger({
    id: 'battery-1', isEvCharger: false, deviceClass: 'battery', batteryUsesHomeyApiKey: true,
  });

  it('is complete for a home with a key battery but no managed charger, even when its read fails', async () => {
    expect(await status(QUARTER_HOUR, [battery], true)).toBe('resolved');
  });

  it('is complete on hourly prices even when the Smart task chargers cannot be read', async () => {
    expect(await status(HOURLY, [charger()], true)).toBe('resolved');
  });

  it('is partial for a managed charger on 15-minute prices when the Smart task chargers cannot be read', async () => {
    expect(await status(QUARTER_HOUR, [charger()], true)).toBe('unavailable');
    vi.resetModules();
    expect(await status(QUARTER_HOUR, [charger()])).toBe('resolved');
  });
});

describe('Avoid charging breaks recommendation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
  });

  it('names each managed charger without an entry on 15-minute prices and opens it at the switch', async () => {
    const { facts } = await load(QUARTER_HOUR, { managed: true });
    const cards = facts.readChargingBreaksRecommendations([charger()]);
    expect(cards).toEqual([{
      id: `charging-breaks:${CHARGER}`, version: 1, category: 'recommendation',
      title: 'Avoid charging breaks for Garage charger',
      body: 'Charges in one go when that costs little extra. On 15‑minute prices, each break can make the car heat its battery again.',
      actionLabel: 'Review device',
      target: { kind: 'device', deviceId: CHARGER, focus: 'charging-breaks' },
    }]);
  });

  it.each([
    ['hourly prices', HOURLY, {}],
    ['flat prices', FLAT_QUARTER_HOUR, {}],
    ['no prices', { state: 'unavailable', reason: 'no_prices' } as const, {}],
    ['an unmanaged charger', QUARTER_HOUR, { managed: false }],
    ['a charger the Charging card does not offer it on', QUARTER_HOUR, { candidate: false }],
  ])('offers nothing for %s', async (_name, prices, options) => {
    const { facts } = await load(prices, { managed: true, ...options });
    expect(facts.readChargingBreaksRecommendations([charger()])).toEqual([]);
  });

  it('offers nothing for a charger with an entry, or while the setting is unread', async () => {
    const { facts, state } = await load(QUARTER_HOUR, { managed: true });
    state.evChargingSessionSmoothingSettings = { [CHARGER]: true };
    expect(facts.readChargingBreaksRecommendations([charger()])).toEqual([]);
    state.evChargingSessionSmoothingSettings = {};
    state.evChargingSessionSmoothingLoaded = false;
    expect(facts.readChargingBreaksRecommendations([charger()])).toEqual([]);
  });

  it('stays dismissed once dismissed', async () => {
    const { facts } = await load(QUARTER_HOUR, { managed: true });
    const [card] = facts.readChargingBreaksRecommendations([charger()]);
    const groups = groupSetupRecommendations(
      facts.readChargingBreaksRecommendations([charger()]), { [card!.id]: card!.version },
    );
    expect(groups.active).toEqual([]);
    expect(groups.dismissed).toEqual([card]);
  });

  it('keeps the last accepted facts when a later read fails', async () => {
    const { facts } = await load(QUARTER_HOUR, { managed: true });
    callApi.mockRejectedValue(new Error('Homey unavailable'));
    await facts.loadChargingBreaksFacts();
    expect(facts.readChargingBreaksStatus()).toBe('resolved');
    expect(facts.readChargingBreaksRecommendations([charger()])).toHaveLength(1);
  });
});
