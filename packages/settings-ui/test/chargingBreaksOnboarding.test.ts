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
const dismissSetupRecommendation = vi.fn();
const readRecommendationDismissal = vi.fn();
vi.mock('../src/ui/prices.ts', () => ({ getPricesReadModel: () => getPrices() }));
vi.mock('../src/ui/homey.ts', async () => ({
  ...await vi.importActual<typeof import('../src/ui/homey.ts')>('../src/ui/homey.ts'),
  getSettingFresh: (...args: unknown[]) => getSettingFresh(...args),
  setSetting: (...args: unknown[]) => setSetting(...args),
  callApi: (...args: unknown[]) => callApi(...args),
}));
vi.mock('../src/ui/recommendationDismissalOwner.ts', () => ({
  readRecommendationDismissals: () => ({
    read: (...args: unknown[]) => readRecommendationDismissal(...args),
    dismiss: (...args: unknown[]) => dismissSetupRecommendation(...args),
  }),
}));
vi.mock('../src/ui/toast.ts', () => ({ showToast: vi.fn(), showToastError: vi.fn() }));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn() }));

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
    dismissSetupRecommendation.mockResolvedValue(undefined);
    readRecommendationDismissal.mockReturnValue('active');
  });

  // Managed by PELS as the device step's card sets it: the real write stands in as a state flip.
  const manage = (state: { managedMap: Record<string, boolean> }, sticks = true) => async (managed: boolean) => {
    if (sticks) state.managedMap[CHARGER] = managed;
  };

  it('starts switched on for a new charger on 15-minute prices', async () => {
    const { setup } = await load(QUARTER_HOUR);
    expect(setup.readSetupChargingBreaks(charger())).toEqual({ selected: true, savedWithManaged: true });
    expect(setSetting).not.toHaveBeenCalled();
  });

  it.each([
    ['hourly', HOURLY], ['flat', FLAT_QUARTER_HOUR],
    ['no', { state: 'unavailable', reason: 'no_prices' } as const],
    ['unreadable', { state: 'unavailable', reason: 'read_failed' } as const],
  ])('offers nothing on %s prices', async (_name, prices) => {
    const { setup } = await load(prices);
    expect(setup.readSetupChargingBreaks(charger())).toBeNull();
  });

  it('offers nothing for a charger that already has an entry, or before the setting is read', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    state.evChargingSessionSmoothingSettings = { [CHARGER]: { maxExtraCostPerBreak: 2, priceUnit: 'kr' } };
    expect(setup.readSetupChargingBreaks(charger())).toBeNull();
    state.evChargingSessionSmoothingSettings = {};
    state.evChargingSessionSmoothingLoaded = false;
    expect(setup.readSetupChargingBreaks(charger())).toBeNull();
    expect(setup.readSetupChargingBreaks(charger({ isEvCharger: false, deviceClass: 'socket' }))).toBeNull();
  });

  it('saves the explicit opt-in through the Charging card write when the charger becomes managed', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    await setup.setManagedWithChargingBreaks(charger(), true, manage(state));
    expect(setSetting).toHaveBeenCalledOnce();
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
    expect(state.evChargingSessionSmoothingSettings).toEqual({ [CHARGER]: true });
    expect(dismissSetupRecommendation).not.toHaveBeenCalled();
    // Managed, the switch now shows the saved choice.
    expect(setup.readSetupChargingBreaks(charger())).toEqual({ selected: true, savedWithManaged: false });
  });

  it('writes nothing when the owner switches it off, and does not recommend it again', async () => {
    const { setup, state, facts } = await load(QUARTER_HOUR);
    await setup.changeSetupChargingBreaks(CHARGER, false);
    const shown = setup.readSetupChargingBreaks(charger());
    expect(shown).toEqual({ selected: false, savedWithManaged: true });
    await setup.setManagedWithChargingBreaks(charger(), true, manage(state));
    expect(state.managedMap[CHARGER]).toBe(true);
    expect(setSetting).not.toHaveBeenCalled();
    expect(getSettingFresh).not.toHaveBeenCalled();
    expect(dismissSetupRecommendation).toHaveBeenCalledWith(facts.chargingBreaksRecommendation(charger()));
  });

  it('saves nothing when Managed by PELS did not stick', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    await setup.setManagedWithChargingBreaks(charger(), true, manage(state, false));
    expect(setSetting).not.toHaveBeenCalled();
    expect(dismissSetupRecommendation).not.toHaveBeenCalled();
    // Turning Managed off saves nothing either.
    state.managedMap[CHARGER] = true;
    await setup.setManagedWithChargingBreaks(charger(), false, manage(state));
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('starts off for a charger whose recommendation was dismissed, and waits for dismissals', async () => {
    const { setup, state, facts } = await load(QUARTER_HOUR);
    readRecommendationDismissal.mockReturnValue('dismissed');
    expect(setup.readSetupChargingBreaks(charger())).toEqual({ selected: false, savedWithManaged: true });
    expect(readRecommendationDismissal).toHaveBeenCalledWith(facts.chargingBreaksRecommendation(charger()));
    await setup.setManagedWithChargingBreaks(charger(), true, manage(state));
    expect(setSetting).not.toHaveBeenCalled();
    readRecommendationDismissal.mockReturnValue('loading');
    state.managedMap[CHARGER] = false;
    expect(setup.readSetupChargingBreaks(charger())).toBeNull();
  });

  it('saves a dismissed charger the owner switches on in setup', async () => {
    const { setup, state } = await load(QUARTER_HOUR);
    readRecommendationDismissal.mockReturnValue('dismissed');
    await setup.changeSetupChargingBreaks(CHARGER, true);
    await setup.setManagedWithChargingBreaks(charger(), true, manage(state));
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [CHARGER]: true });
  });

  it('saves a managed charger’s switch at once', async () => {
    const { setup } = await load(QUARTER_HOUR, { managed: true });
    expect(setup.readSetupChargingBreaks(charger())).toEqual({ selected: false, savedWithManaged: false });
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
      body: 'Charges in one go where possible instead of in many short sessions on 15-minute prices.',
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
