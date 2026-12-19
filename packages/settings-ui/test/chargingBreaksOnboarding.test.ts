import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import type { PriceTimelinePeriod, PriceTimelineRead } from '../../contracts/src/priceTimeline';
import { SETTINGS_UI_SMART_TASK_DEVICES_PATH } from '../../contracts/src/settingsUi/paths';
import { EV_CHARGING_SESSION_SMOOTHING } from '../../shared-domain/src/settings/settingsKeys';
import type { SettingsUiDeviceListItem } from '../src/ui/deviceUtils.ts';
import { groupSetupRecommendations } from '../src/ui/recommendationsModel.ts';
import { readQuarterHourPriced } from '../src/ui/priceTimelineRead.ts';
import { SetupDevicePicker } from '../src/ui/views/SetupJourney.tsx';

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
// The managed opt-in's other steps have their own specs.
vi.mock('../src/ui/deviceDetail/targetPowerConfig.ts', () => ({ applyManagedOptInControlMode: vi.fn() }));
vi.mock('../src/ui/deviceDetail/managedOptInLimit.ts', () => ({ applyManagedOptInLimit: vi.fn() }));
vi.mock('../src/ui/deviceDetail/managedOptInSolarCharging.ts', () => ({ applyManagedOptInSolarCharging: vi.fn() }));

const CHARGER = 'garage-charger';

const charger = (extra: Partial<SettingsUiDeviceListItem> = {}): SettingsUiDeviceListItem => ({
  id: CHARGER, name: 'Garage charger', available: true, targets: [], deviceClass: 'evcharger', deviceType: 'onoff',
  powerCapable: true, managed: false, isEvCharger: true, isBatteryOrSolar: false, expectedPowerKw: 7,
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
    window.sessionStorage.clear();
  });

  // The device step drew the charger's card.
  const draw = async (canManage = true) => {
    const setup = await import('../src/ui/setupChargingBreaks.ts');
    const shown = setup.readSetupChargingBreaks(charger(), canManage);
    setup.holdSetupChargingBreaks({ state: 'ready', devices: [{
      id: CHARGER, name: 'Garage charger', detail: '', managed: false, disabled: false, hint: null, chargingBreaks: shown,
    }] });
    return shown;
  };

  // Managed by PELS landed, from any surface: the managed opt-in runs with that write's intent.
  const optIn = async (state: { managedMap: Record<string, boolean>; latestDevices: unknown[] }) => {
    const [{ beginManagedControlIntent }, { applyManagedOptIn }] = await Promise.all([
      import('../src/ui/managedControlIntent.ts'), import('../src/ui/deviceDetail/managedOptIn.ts'),
    ]);
    state.latestDevices = [charger()];
    state.managedMap[CHARGER] = true;
    const refresh = vi.fn();
    await applyManagedOptIn(CHARGER, beginManagedControlIntent(CHARGER), {}, refresh, vi.fn());
    return refresh;
  };

  it('starts switched on for a new charger on 15-minute prices', async () => {
    const { setup } = await load(QUARTER_HOUR);
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: true, savedWithManaged: true });
    expect(setSetting).not.toHaveBeenCalled();
  });

  it.each([
    ['hourly', HOURLY], ['flat', FLAT_QUARTER_HOUR],
    ['no', { state: 'unavailable', reason: 'no_prices' } as const],
    ['unreadable', { state: 'unavailable', reason: 'read_failed' } as const],
  ])('offers nothing on %s prices', async (_name, prices) => {
    const { setup } = await load(prices);
    expect(setup.readSetupChargingBreaks(charger(), true)).toBeNull();
  });

  it('offers nothing before the setting is read, or for a charger its card cannot manage', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    expect(setup.readSetupChargingBreaks(charger(), false)).toBeNull();
    state.evChargingSessionSmoothingLoaded = false;
    expect(setup.readSetupChargingBreaks(charger(), true)).toBeNull();
    state.evChargingSessionSmoothingLoaded = true;
    expect(setup.readSetupChargingBreaks(charger({ isEvCharger: false, deviceClass: 'socket' }), true)).toBeNull();
  });

  it('shows a saved entry on a charger that is no longer managed, and saves its change', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    state.evChargingSessionSmoothingSettings = { [CHARGER]: { maxExtraCostPerBreak: 2, priceUnit: 'kr' } };
    getSettingFresh.mockResolvedValue({ [CHARGER]: { maxExtraCostPerBreak: 2, priceUnit: 'kr' } });
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: true, savedWithManaged: false });
    expect(setup.readSetupChargingBreaks(charger(), false)).toEqual({ selected: true, savedWithManaged: false });
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {});
    // Switched off, it stays off as an unsaved choice instead of starting on again.
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: false, savedWithManaged: true });
  });

  it('reads without holding anything', async () => {
    const { setup } = await load(QUARTER_HOUR);
    const drafts = await import('../src/ui/chargingBreaksDrafts.ts');
    setup.readSetupChargingBreaks(charger(), true);
    expect(drafts.readChargingBreaksDraft(CHARGER)).toBeUndefined();
    expect(window.sessionStorage.length).toBe(0);
  });

  it('saves the drawn choice through the Charging card write once the managed opt-in runs', async () => {
    const { state } = await load(QUARTER_HOUR);
    expect(await draw()).toEqual({ selected: true, savedWithManaged: true });
    expect(setSetting).not.toHaveBeenCalled();
    const refresh = await optIn(state);
    expect(setSetting).toHaveBeenCalledOnce();
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
    expect(state.evChargingSessionSmoothingSettings).toEqual({ [CHARGER]: true });
    // The surface that turned Managed on, such as the open device page, redraws.
    expect(refresh).toHaveBeenCalled();
    const { readChargingBreaksDraft } = await import('../src/ui/chargingBreaksDrafts.ts');
    expect(readChargingBreaksDraft(CHARGER)).toBeUndefined();
  });

  it('keeps the switch on while Managed by PELS and the opt-in are landing', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    await draw();
    state.managedMap[CHARGER] = true; // The card's optimistic flip, before anything is saved.
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: true, savedWithManaged: false });
  });

  it('writes nothing when the owner switches it off, and still recommends it afterwards', async () => {
    const { setup, state, facts } = await load(QUARTER_HOUR);
    await draw();
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: false, savedWithManaged: true });
    await optIn(state);
    expect(setSetting).not.toHaveBeenCalled();
    expect(getSettingFresh).not.toHaveBeenCalled();
    expect(facts.readChargingBreaksRecommendations([charger()]).map(({ id }) => id))
      .toEqual([`charging-breaks:${CHARGER}`]);
  });

  it('keeps an off choice made on a managed charger through turning Managed off and on', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    await draw();
    await optIn(state);
    getSettingFresh.mockResolvedValue({ [CHARGER]: true });
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(state.evChargingSessionSmoothingSettings).toEqual({});
    setSetting.mockClear();
    state.managedMap[CHARGER] = false;
    expect(await draw()).toEqual({ selected: false, savedWithManaged: true });
    await optIn(state);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('saves nothing when Managed by PELS was switched off again before the opt-in', async () => {
    const { state } = await load(QUARTER_HOUR);
    await draw();
    const [{ beginManagedControlIntent }, { applyManagedOptIn }] = await Promise.all([
      import('../src/ui/managedControlIntent.ts'), import('../src/ui/deviceDetail/managedOptIn.ts'),
    ]);
    state.latestDevices = [charger()];
    const generation = beginManagedControlIntent(CHARGER);
    beginManagedControlIntent(CHARGER); // A later click on either surface.
    await applyManagedOptIn(CHARGER, generation, {}, vi.fn(), vi.fn());
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('never saves a charger its setup card did not draw, or could not manage', async () => {
    const { state } = await load(QUARTER_HOUR);
    expect(await draw(false)).toBeNull();
    await optIn(state);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('keeps a declined choice across a reload', async () => {
    const first = await load(QUARTER_HOUR);
    await draw();
    await first.setup.changeSetupChargingBreaks(CHARGER, false);
    vi.resetModules();
    const { setup } = await load(QUARTER_HOUR);
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: false, savedWithManaged: true });
  });

  it('clears the held choice and says so when the opt-in save fails', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    await draw();
    setSetting.mockRejectedValueOnce(new Error('Homey unavailable'));
    await optIn(state);
    const { showToastError } = await import('../src/ui/toast.ts');
    expect(showToastError).toHaveBeenCalledOnce();
    // The card now shows what is stored.
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: false, savedWithManaged: false });
  });

  it('switches a saved opt-in off first, then dismisses its recommendation', async () => {
    const { setup, facts } = await load(QUARTER_HOUR, { managed: true });
    getSettingFresh.mockResolvedValue({ [CHARGER]: true });
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {});
    expect(dismiss).toHaveBeenCalledOnce();
    expect(dismiss.mock.calls[0]?.[0]).toMatchObject({ id: `charging-breaks:${CHARGER}`, version: 1 });
    expect(setSetting.mock.invocationCallOrder[0]).toBeLessThan(dismiss.mock.invocationCallOrder[0]!);
    const cards = facts.readChargingBreaksRecommendations([charger()]);
    expect(groupSetupRecommendations(cards, { [`charging-breaks:${CHARGER}`]: 1 }).active).toEqual([]);
    // Switching off a charger without an entry is no choice to record.
    dismiss.mockClear();
    getSettingFresh.mockResolvedValue({});
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('still switches off when the dismissal fails', async () => {
    const { setup, state } = await load(QUARTER_HOUR, { managed: true });
    getSettingFresh.mockResolvedValue({ [CHARGER]: true });
    dismiss.mockRejectedValue(new Error('Acknowledgements unavailable'));
    await expect(setup.changeSetupChargingBreaks(CHARGER, false)).resolves.toBeUndefined();
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {});
    expect(state.evChargingSessionSmoothingSettings).toEqual({});
  });

  it('saves a managed charger’s switch at once', async () => {
    const { setup } = await load(QUARTER_HOUR, { managed: true });
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: false, savedWithManaged: false });
    await setup.changeSetupChargingBreaks(CHARGER, true);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
  });

  it('shows the switch on the charger card and says when it is saved', () => {
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    const onChargingBreaks = vi.fn();
    act(() => render(h(SetupDevicePicker, {
      choices: { state: 'ready', devices: [{
        id: CHARGER, name: 'Garage charger', detail: 'EV charger', managed: false, disabled: false, hint: null,
        chargingBreaks: { selected: true, savedWithManaged: true },
      }] },
      onManaged: vi.fn(), onChargingBreaks, onOpen: vi.fn(), onRetry: vi.fn(),
    }), root));
    const toggle = root.querySelector<HTMLElement & { selected: boolean }>(
      'md-switch[aria-label="Avoid charging breaks for Garage charger"]',
    );
    expect(toggle?.selected).toBe(true);
    expect(root.textContent).toContain('Charges in one go where possible. '
      + 'Each break can make the car heat its battery again. Saved when you turn on Managed by PELS.');
    toggle!.selected = false;
    act(() => { toggle!.dispatchEvent(new Event('change')); });
    expect(onChargingBreaks).toHaveBeenCalledWith(CHARGER, false);
  });
});

describe('Avoid charging breaks switch on a setup card', () => {
  it('shows a saved state without the note, greyed while the card is disabled', () => {
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    act(() => render(h(SetupDevicePicker, {
      choices: { state: 'ready', devices: [{
        id: CHARGER, name: 'Garage charger', detail: 'EV charger', managed: false, disabled: true, hint: null,
        chargingBreaks: { selected: true, savedWithManaged: false },
      }] },
      onManaged: vi.fn(), onChargingBreaks: vi.fn(), onOpen: vi.fn(), onRetry: vi.fn(),
    }), root));
    const toggle = root.querySelector<HTMLElement & { selected: boolean; disabled: boolean }>(
      'md-switch[aria-label="Avoid charging breaks for Garage charger"]',
    );
    expect(toggle?.selected).toBe(true);
    expect(toggle?.disabled).toBe(true);
    expect(toggle?.closest('label')?.classList.contains('md-switch-row--disabled')).toBe(true);
    expect(root.textContent).not.toContain('Saved when you turn on Managed by PELS.');
    expect(root.textContent).toContain('Applies while Managed by PELS is on.');
    expect(root.querySelectorAll('.md-switch-row--disabled')).toHaveLength(2);
  });

  it('says nothing about saving an unsaved choice that is off', () => {
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    act(() => render(h(SetupDevicePicker, {
      choices: { state: 'ready', devices: [{
        id: CHARGER, name: 'Garage charger', detail: 'EV charger', managed: false, disabled: false,
        hint: 'Needs a power reading.', chargingBreaks: { selected: false, savedWithManaged: true },
      }] },
      onManaged: vi.fn(), onChargingBreaks: vi.fn(), onOpen: vi.fn(), onRetry: vi.fn(),
    }), root));
    expect(root.textContent).not.toContain('Saved when you turn on Managed by PELS.');
    expect(root.textContent).not.toContain('Applies while Managed by PELS is on.');
    // The Managed row carries its hint in the row, as the charging-breaks row does.
    const managed = root.querySelector('md-switch[aria-label="Manage Garage charger"]')!.closest('label')!;
    expect(managed.querySelector('.md-switch-row__content small.field__hint')?.textContent)
      .toBe('Needs a power reading.');
    expect(root.querySelector('.md-switch-row--disabled')).toBeNull();
  });
});

describe('Avoid charging breaks switch rollback', () => {
  it('shows the stored choice again after a write that did not stick', () => {
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    const draw = () => act(() => render(h(SetupDevicePicker, {
      choices: { state: 'ready', devices: [{
        id: CHARGER, name: 'Garage charger', detail: 'EV charger', managed: true, disabled: false, hint: null,
        chargingBreaks: { selected: true, savedWithManaged: false },
      }] },
      onManaged: vi.fn(), onChargingBreaks: vi.fn(), onOpen: vi.fn(), onRetry: vi.fn(),
    }), root));
    draw();
    const toggle = root.querySelector<HTMLElement & { selected: boolean }>('md-switch[aria-label^="Avoid charging breaks"]')!;
    toggle.selected = false; // The owner flipped it; the write failed, so the stored choice is still on.
    draw();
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
      body: 'Charges in one go where possible. On 15‑minute prices, each break can make the car heat its battery again.',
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
