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

const CHARGER = 'garage-charger';
const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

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

  // Managed by PELS as the device step's card sets it: the real write stands in as a state flip.
  const manage = (state: { managedMap: Record<string, boolean> }, sticks = true) => async (managed: boolean) => {
    if (sticks) state.managedMap[CHARGER] = managed;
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

  it('saves the explicit opt-in through the Charging card write when the charger becomes managed', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    setup.readSetupChargingBreaks(charger(), true);
    await setup.setManagedWithChargingBreaks(CHARGER, true, manage(state));
    expect(setSetting).toHaveBeenCalledOnce();
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
    expect(state.evChargingSessionSmoothingSettings).toEqual({ [CHARGER]: true });
    // Managed, the switch now shows the saved choice.
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: true, savedWithManaged: false });
  });

  it('writes nothing when the owner switches it off, and still recommends it afterwards', async () => {
    const { setup, state, facts } = await load(QUARTER_HOUR);
    await setup.changeSetupChargingBreaks(CHARGER, false);
    const shown = setup.readSetupChargingBreaks(charger(), true);
    expect(shown).toEqual({ selected: false, savedWithManaged: true });
    await setup.setManagedWithChargingBreaks(CHARGER, true, manage(state));
    expect(state.managedMap[CHARGER]).toBe(true);
    expect(setSetting).not.toHaveBeenCalled();
    expect(getSettingFresh).not.toHaveBeenCalled();
    expect(facts.readChargingBreaksRecommendations([charger()]).map(({ id }) => id))
      .toEqual([`charging-breaks:${CHARGER}`]);
  });

  it('saves nothing when Managed by PELS did not stick', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    setup.readSetupChargingBreaks(charger(), true);
    await setup.setManagedWithChargingBreaks(CHARGER, true, manage(state, false));
    expect(setSetting).not.toHaveBeenCalled();
    // Turning Managed off saves nothing either.
    state.managedMap[CHARGER] = true;
    await setup.setManagedWithChargingBreaks(CHARGER, false, manage(state));
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('saves the shown choice when the charger is managed from another path', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    const onSaved = vi.fn();
    // Each render of the device step settles, then reads the cards.
    const renderStep = () => { setup.settleSetupChargingBreaks(onSaved); setup.readSetupChargingBreaks(charger(), true); };
    renderStep();
    renderStep();
    expect(onSaved).not.toHaveBeenCalled();
    // Managed by PELS from the charger's device page.
    state.managedMap[CHARGER] = true;
    setup.settleSetupChargingBreaks(onSaved);
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(setSetting).toHaveBeenCalledOnce();
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
    setup.settleSetupChargingBreaks(onSaved);
    await flush();
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('does not save the shown choice for a charger switched off on its device page after managing it', async () => {
    const { setup, state, facts } = await load(QUARTER_HOUR);
    setup.readSetupChargingBreaks(charger(), true);
    state.managedMap[CHARGER] = true;
    // Switched on and then off on its device page: the off write dismisses the card.
    await facts.dismissChargingBreaksRecommendation(CHARGER);
    const onSaved = vi.fn();
    setup.settleSetupChargingBreaks(onSaved);
    await flush();
    expect(onSaved).not.toHaveBeenCalled();
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('waits for a pending Managed by PELS write before saving the shown choice', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    const { trackSetupSave } = await import('../src/ui/setupJourneyState.ts');
    setup.readSetupChargingBreaks(charger(), true);
    let finish: () => void = () => {};
    const pending = trackSetupSave('managed', () => new Promise<void>((resolve) => { finish = resolve; }));
    state.managedMap[CHARGER] = true; // The card's optimistic flip.
    setup.settleSetupChargingBreaks(vi.fn());
    await flush();
    expect(setSetting).not.toHaveBeenCalled();
    finish();
    await pending;
    setup.settleSetupChargingBreaks(vi.fn());
    await vi.waitFor(() => expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true }));
  });

  it('saves the shown choice when an earlier dismissal predates the card', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    dismissals.set(`charging-breaks:${CHARGER}`, 'dismissed');
    setup.readSetupChargingBreaks(charger(), true);
    state.managedMap[CHARGER] = true;
    setup.settleSetupChargingBreaks(vi.fn());
    await vi.waitFor(() => expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true }));
  });

  it('keeps showing the choice while Managed by PELS and its save are landing', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    const { trackSetupSave } = await import('../src/ui/setupJourneyState.ts');
    const shownNow = () => setup.readSetupChargingBreaks(charger(), true)?.selected;
    expect(shownNow()).toBe(true);
    let finish: () => void = () => {};
    const pending = trackSetupSave('managed', () => new Promise<void>((resolve) => { finish = resolve; }));
    state.managedMap[CHARGER] = true; // The card's optimistic flip.
    setup.settleSetupChargingBreaks(vi.fn());
    await flush();
    expect(setSetting).not.toHaveBeenCalled();
    expect(shownNow()).toBe(true);
    let saved: () => void = () => {};
    setSetting.mockReturnValueOnce(new Promise<void>((resolve) => { saved = resolve; }));
    finish();
    await pending;
    const onSaved = vi.fn();
    setup.settleSetupChargingBreaks(onSaved);
    await vi.waitFor(() => expect(setSetting).toHaveBeenCalledOnce());
    expect(shownNow()).toBe(true);
    saved();
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(state.evChargingSessionSmoothingSettings).toEqual({ [CHARGER]: true });
    expect(shownNow()).toBe(true);
  });

  it('holds a choice changed while Managed by PELS is landing for the settle', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    setup.readSetupChargingBreaks(charger(), true);
    state.managedMap[CHARGER] = true; // The card's optimistic flip, its write still pending.
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(setSetting).not.toHaveBeenCalled();
    expect(setup.readSetupChargingBreaks(charger(), true)?.selected).toBe(false);
    setup.settleSetupChargingBreaks(vi.fn());
    await flush();
    expect(setSetting).not.toHaveBeenCalled();
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: false, savedWithManaged: false });
  });

  it('never saves a charger its setup card did not show', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    setup.readSetupChargingBreaks(charger(), false);
    state.managedMap[CHARGER] = true;
    setup.settleSetupChargingBreaks(vi.fn());
    await flush();
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('keeps a declined choice across a reload', async () => {
    const first = await load(QUARTER_HOUR);
    await first.setup.changeSetupChargingBreaks(CHARGER, false);
    vi.resetModules();
    const { setup } = await load(QUARTER_HOUR);
    expect(setup.readSetupChargingBreaks(charger(), true)).toEqual({ selected: false, savedWithManaged: true });
  });

  it('drops the shown choice once the card stops offering it', async () => {
    const { setup, state, facts } = await load(QUARTER_HOUR);
    setup.readSetupChargingBreaks(charger(), true);
    getPrices.mockResolvedValue({ priceTimeline: HOURLY });
    await facts.loadChargingBreaksFacts();
    expect(setup.readSetupChargingBreaks(charger(), true)).toBeNull();
    state.managedMap[CHARGER] = true;
    setup.settleSetupChargingBreaks(vi.fn());
    await flush();
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('keeps a saved opt-in when its dismissal does not land', async () => {
    const { setup } = await load(QUARTER_HOUR, { managed: true });
    dismiss.mockResolvedValue(undefined); // The owner could not save it.
    getSettingFresh.mockResolvedValue({ [CHARGER]: true });
    await expect(setup.changeSetupChargingBreaks(CHARGER, false)).rejects.toThrow('could not be saved');
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('dismisses the recommendation when a saved opt-in is switched off', async () => {
    const { setup, facts } = await load(QUARTER_HOUR, { managed: true });
    getSettingFresh.mockResolvedValue({ [CHARGER]: true });
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(dismiss.mock.calls[0]?.[0]).toMatchObject({ id: `charging-breaks:${CHARGER}`, version: 1 });
    expect(dismiss.mock.invocationCallOrder[0]).toBeLessThan(setSetting.mock.invocationCallOrder[0]!);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {});
    const cards = facts.readChargingBreaksRecommendations([charger()]);
    expect(groupSetupRecommendations(cards, { [`charging-breaks:${CHARGER}`]: 1 }).active).toEqual([]);
    // Switching off a charger without an entry is no choice to record.
    dismiss.mockClear();
    getSettingFresh.mockResolvedValue({});
    await setup.changeSetupChargingBreaks(CHARGER, false);
    expect(dismiss).not.toHaveBeenCalled();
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
      body: 'Charges in one go where possible. On 15-minute prices, each break can make the car heat its battery again.',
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
