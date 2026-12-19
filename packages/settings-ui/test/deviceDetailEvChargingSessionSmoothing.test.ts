import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices';
import {
  SETTINGS_UI_BOOTSTRAP_PATH,
  SETTINGS_UI_SMART_TASK_DEVICES_PATH,
} from '../../contracts/src/settingsUi/paths';
import { EV_CHARGING_SESSION_SMOOTHING } from '../../shared-domain/src/settings/settingsKeys';
import { withDescriptorIdentity } from './helpers/deviceSnapshotFixture';

const getSetting = vi.fn();
const getSettingFresh = vi.fn();
const setSetting = vi.fn();
const callApi = vi.fn();
const getPrices = vi.fn();
vi.mock('../src/ui/prices.ts', () => ({ getPricesReadModel: () => getPrices() }));
vi.mock('../src/ui/homey.ts', async () => ({
  ...await vi.importActual<typeof import('../src/ui/homey.ts')>('../src/ui/homey.ts'),
  getSetting: (...args: unknown[]) => getSetting(...args),
  getSettingFresh: (...args: unknown[]) => getSettingFresh(...args),
  setSetting: (...args: unknown[]) => setSetting(...args),
  callApi: (...args: unknown[]) => callApi(...args),
}));
vi.mock('../src/ui/toast.ts', () => ({ showToast: vi.fn(), showToastError: vi.fn() }));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn() }));

const DEVICE_ID = 'garage-charger';
type TestSwitch = HTMLElement & { selected: boolean; disabled: boolean };
const toggle = (): TestSwitch => document.getElementById('device-detail-charging-session-smoothing-enabled') as TestSwitch;
const allowance = (): HTMLElement & { value: string } =>
  document.querySelector('#device-detail-charging-break-allowance-amount')!;
const allowanceRow = (): HTMLElement => document.querySelector('#device-detail-charging-break-allowance')!;
const publishPrices = (priceUnit: string, durationMinutes = 60) => {
  getPrices.mockResolvedValue({ priceTimeline: { state: 'ready', priceUnit, periods: [{ durationMinutes }] } });
};
const row = (): HTMLElement => document.getElementById('device-detail-charging-session-smoothing')!;
const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

const device = (isEvCharger = true): SettingsUiDeviceSnapshot => withDescriptorIdentity<SettingsUiDeviceSnapshot>({
  id: DEVICE_ID, name: 'Garage charger', available: true,
  targets: [], expectedPowerKw: 7, expectedPowerSource: 'default',
  deviceClass: isEvCharger ? 'evcharger' : 'socket', isEvCharger,
  binaryControllable: true, binaryControl: { on: false },
});

const load = async (options: { candidate?: boolean; isEvCharger?: boolean; managed?: boolean } = {}) => {
  const { state } = await import('../src/ui/state.ts');
  const shownDevice = device(options.isEvCharger ?? true);
  state.latestDevices = [shownDevice];
  state.managedMap = { [DEVICE_ID]: options.managed ?? true };
  state.evChargingSessionSmoothingSettings = {};
  callApi.mockImplementation(async (_method: string, path: string) => {
    if (path === SETTINGS_UI_SMART_TASK_DEVICES_PATH) {
      return { state: 'ready', devices: options.candidate === false ? [] : [{ deviceId: DEVICE_ID }] };
    }
    if (path === SETTINGS_UI_BOOTSTRAP_PATH) return { settings: { [EV_CHARGING_SESSION_SMOOTHING]: {} } };
    throw new Error(`Unexpected API route ${path}`);
  });
  // The Recommendations page registers the dismissal owner at boot; switching a saved opt-in off dismisses its card.
  const dismissed = new Set<string>();
  const { registerRecommendationDismissals } = await import('../src/ui/recommendationDismissalOwner.ts');
  registerRecommendationDismissals({
    read: ({ id }) => (dismissed.has(id) ? 'dismissed' : 'active'),
    dismiss: async ({ id }) => { dismissed.add(id); },
  });
  const subject = await import('../src/ui/deviceDetail/evChargingSessionSmoothing.ts');
  const refresh = vi.fn(() => { void subject.renderEvChargingSessionSmoothing(shownDevice); });
  subject.initEvChargingSessionSmoothingHandlers({
    getCurrentDetailDeviceId: () => DEVICE_ID,
    refreshOpenDeviceDetail: refresh,
  });
  await subject.renderEvChargingSessionSmoothing(shownDevice);
  await flush();
  return { subject, state, refresh, device: shownDevice };
};

const change = async (enabled: boolean): Promise<void> => {
  toggle().selected = enabled;
  toggle().dispatchEvent(new Event('change'));
  await flush();
};

describe('per-charger charging session smoothing opt-in', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    publishPrices('kr/kWh');
    getSetting.mockResolvedValue(null);
    getSettingFresh.mockResolvedValue({});
    setSetting.mockResolvedValue(undefined);
    document.body.innerHTML = `
      <div id="device-detail-charging-session-smoothing" hidden>
        <md-switch id="device-detail-charging-session-smoothing-enabled"></md-switch>
        <div id="device-detail-charging-break-allowance" hidden></div>
      </div>
    `;
  });

  it('offers the setting off by default after the server admits the charger for smart tasks', async () => {
    await load();
    expect(callApi).toHaveBeenCalledWith('GET', SETTINGS_UI_SMART_TASK_DEVICES_PATH);
    expect(row().hidden).toBe(false);
    expect(toggle().selected).toBe(false);
    expect(toggle().disabled).toBe(false);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it.each([
    { isEvCharger: false }, { candidate: false }, { managed: false },
  ])('hides the setting for an ineligible device: %j', async (options) => {
    await load(options);
    expect(row().hidden).toBe(true);
  });

  it('hides the setting while candidate eligibility is unavailable', async () => {
    const { subject, device: shownDevice } = await load();
    const { hideDeviceSmartTaskBox } = await import('../src/ui/deviceDetail/smartTaskBox.ts');
    hideDeviceSmartTaskBox();
    callApi.mockRejectedValueOnce(new Error('Homey unavailable'));
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    await flush();
    expect(row().hidden).toBe(true);
  });

  const registerDismissals = async (lands: boolean) => {
    const dismissed = new Set<string>();
    const dismiss = vi.fn(async ({ id }: { id: string }) => { if (lands) dismissed.add(id); });
    const { registerRecommendationDismissals } = await import('../src/ui/recommendationDismissalOwner.ts');
    registerRecommendationDismissals({ read: ({ id }) => (dismissed.has(id) ? 'dismissed' : 'active'), dismiss });
    return dismiss;
  };

  it('dismisses the charging-breaks recommendation when a saved opt-in is switched off', async () => {
    const { subject, state, device: shownDevice } = await load();
    const dismiss = await registerDismissals(true);
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: true };
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    getSettingFresh.mockResolvedValue({ [DEVICE_ID]: true });
    await change(false);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(dismiss.mock.calls[0]?.[0]).toMatchObject({ id: `charging-breaks:${DEVICE_ID}`, version: 1 });
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {});
    const { showToast } = await import('../src/ui/toast.ts');
    expect(showToast).toHaveBeenCalledWith('Saved', 'ok', { durationMs: 1500 });
  });

  it('switches a saved opt-in off even when its dismissal does not land, and claims no save', async () => {
    const { subject, state, device: shownDevice } = await load();
    // The dismissal owner says why itself and leaves the card active.
    const dismiss = await registerDismissals(false);
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: true };
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    getSettingFresh.mockResolvedValue({ [DEVICE_ID]: true });
    await change(false);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {});
    expect(state.evChargingSessionSmoothingSettings).toEqual({});
    expect(toggle().selected).toBe(false);
    expect(allowanceRow().hidden).toBe(true);
    expect(dismiss).toHaveBeenCalledOnce();
    const { showToast, showToastError } = await import('../src/ui/toast.ts');
    expect(showToastError).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('returns the switch and the amount to the stored opt-in when switching off fails', async () => {
    const { subject, state, device: shownDevice } = await load();
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: true };
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    getSettingFresh.mockResolvedValue({ [DEVICE_ID]: true });
    setSetting.mockRejectedValueOnce(new Error('Homey unavailable'));
    await change(false);
    expect(state.evChargingSessionSmoothingSettings).toEqual({ [DEVICE_ID]: true });
    expect(toggle().selected).toBe(true);
    expect(allowanceRow().hidden).toBe(false);
  });

  it('shows hourly chargers and offers Automatic when opted in', async () => {
    await load();
    expect(row().hidden).toBe(false);
    expect(allowanceRow().hidden).toBe(true);
    await change(true);
    expect(allowanceRow().hidden).toBe(false);
    expect(allowance().getAttribute('placeholder')).toBe('Automatic');
    expect(allowance().getAttribute('suffix-text')).toBe('kr');
    expect(document.querySelector('#device-detail-charging-break-allowance .field__hint')?.textContent)
      .toContain('1 kWh at the plan’s average price');
  });

  it('allows opting in even when the price read fails', async () => {
    getPrices.mockRejectedValue(new Error('Price read failed'));
    await load();
    await change(true);
    expect(row().hidden).toBe(false);
    expect(allowance().hasAttribute('disabled')).toBe(true);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [DEVICE_ID]: true });
  });

  it('does not display an older currency response after the price source has changed', async () => {
    const { subject, state, device: shownDevice } = await load();
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: { maxExtraCostPerBreak: 2, priceUnit: 'kr' } };
    let finish: (value: unknown) => void = () => {};
    getPrices.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const older = subject.renderEvChargingSessionSmoothing(shownDevice);
    publishPrices('EUR');
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    finish({ priceTimeline: { state: 'ready', priceUnit: 'kr/kWh' } });
    await older;
    expect(row().hidden).toBe(false);
    expect(toggle().selected).toBe(true);
    expect(allowance().getAttribute('suffix-text')).toBe('EUR');
    expect(allowance().value ?? '').toBe('');
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('redraws an open charger in Automatic on a changed currency without writing settings', async () => {
    const { subject, state, device: shownDevice } = await load();
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: { maxExtraCostPerBreak: 2, priceUnit: 'NOK' } };
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    expect(allowance().value).toBe('2');
    publishPrices('EUR/kWh');
    document.dispatchEvent(new Event('prices-updated'));
    await flush();
    expect(allowance().value ?? '').toBe('');
    expect(allowance().getAttribute('suffix-text')).toBe('EUR');
    expect(toggle().selected).toBe(true);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it.each([
    ['0,25', { maxExtraCostPerBreak: 0.25, priceUnit: 'kr' }],
    ['0', { maxExtraCostPerBreak: 0, priceUnit: 'kr' }],
    ['', true],
  ])('saves %j from the amount field while preserving sibling charger entries', async (value, expected) => {
    const { subject, state, device: shownDevice } = await load();
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: { maxExtraCostPerBreak: 2, priceUnit: 'NOK' } };
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    const sibling = { maxExtraCostPerBreak: 1, priceUnit: 'EUR' };
    getSettingFresh.mockResolvedValue({ [DEVICE_ID]: true, sibling, disabled: false });
    allowance().value = value;
    allowance().dispatchEvent(new Event('change', { bubbles: true }));
    await flush();

    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { [DEVICE_ID]: expected, sibling, disabled: false });
  });

  it.each(['missing', 'unavailable'])('allows a saved opt-in to be disabled when eligibility is %s', async (eligibility) => {
    const { subject, state, device: shownDevice } = await load({ candidate: false });
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: true, sibling: true };
    if (eligibility === 'unavailable') {
      const candidates = await import('../src/ui/deviceDetail/smartTaskBox.ts');
      candidates.hideDeviceSmartTaskBox();
      callApi.mockRejectedValueOnce(new Error('Homey unavailable'));
      candidates.isDeviceSmartTaskCandidate(DEVICE_ID);
      await flush();
    }
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    expect(row().hidden).toBe(false);
    expect(toggle().selected).toBe(true);
    getSettingFresh.mockResolvedValue({ [DEVICE_ID]: true, sibling: true });
    await change(false);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { sibling: true });
    expect(row().hidden).toBe(true);
  });

  it('merges fresh sibling opt-ins, including chargers absent from the visible roster', async () => {
    const { state } = await load();
    state.evChargingSessionSmoothingSettings = { stale: true };
    getSettingFresh.mockResolvedValue({ 'hidden-charger': true, 'other-charger': true, 'disabled-charger': false });
    await change(true);

    expect(getSettingFresh).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {
      'hidden-charger': true, 'other-charger': true, 'disabled-charger': false, [DEVICE_ID]: true,
    });
    expect(state.evChargingSessionSmoothingSettings).toEqual({
      'hidden-charger': true, 'other-charger': true, [DEVICE_ID]: true,
    });
    expect(toggle().selected).toBe(true);
  });

  it('removes only this charger when turned off', async () => {
    const { state, subject, device: shownDevice } = await load();
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: true, sibling: true };
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    getSettingFresh.mockResolvedValue({ [DEVICE_ID]: true, sibling: true });
    await change(false);

    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, { sibling: true });
    expect(toggle().selected).toBe(false);
  });

  it('uses complete bootstrap evidence after a null fresh read instead of the page snapshot', async () => {
    const { state } = await load();
    state.evChargingSessionSmoothingSettings = { stale: true };
    getSettingFresh.mockResolvedValue(null);
    callApi.mockResolvedValueOnce({ settings: { [EV_CHARGING_SESSION_SMOOTHING]: { 'hidden-charger': true } } });
    await change(true);

    expect(callApi).toHaveBeenCalledWith('GET', SETTINGS_UI_BOOTSTRAP_PATH);
    expect(setSetting).toHaveBeenCalledWith(EV_CHARGING_SESSION_SMOOTHING, {
      'hidden-charger': true, [DEVICE_ID]: true,
    });
  });

  it('requests new bootstrap evidence for every null-read save', async () => {
    await load();
    getSettingFresh.mockResolvedValue(null);
    callApi.mockResolvedValueOnce({ settings: { [EV_CHARGING_SESSION_SMOOTHING]: {} } });
    await change(true);
    callApi.mockResolvedValueOnce({ settings: { [EV_CHARGING_SESSION_SMOOTHING]: {
      [DEVICE_ID]: true, 'new-hidden-charger': true,
    } } });
    await change(false);

    expect(callApi.mock.calls.filter(([, path]) => path === SETTINGS_UI_BOOTSTRAP_PATH)).toHaveLength(2);
    expect(setSetting).toHaveBeenLastCalledWith(EV_CHARGING_SESSION_SMOOTHING, { 'new-hidden-charger': true });
  });

  it.each([
    null, {}, { settings: {} },
    { settings: { [EV_CHARGING_SESSION_SMOOTHING]: null } },
    { settings: { [EV_CHARGING_SESSION_SMOOTHING]: { sibling: 'malformed' } } },
  ])('does not save from missing or malformed complete bootstrap evidence: %j', async (bootstrap) => {
    const { state } = await load();
    state.evChargingSessionSmoothingSettings = { sibling: true };
    getSettingFresh.mockResolvedValue(null);
    callApi.mockResolvedValueOnce(bootstrap);
    await change(true);

    expect(setSetting).not.toHaveBeenCalled();
    expect(state.evChargingSessionSmoothingSettings).toEqual({ sibling: true });
    expect(toggle().selected).toBe(false);
  });

  it('does not save if bootstrap evidence is unavailable', async () => {
    await load();
    getSettingFresh.mockResolvedValue(null);
    callApi.mockRejectedValueOnce(new Error('Homey unavailable'));
    await change(true);
    expect(setSetting).not.toHaveBeenCalled();
    expect(toggle().selected).toBe(false);
  });

  it('rejects a malformed fresh map without replacing it with cached state', async () => {
    const { state } = await load();
    state.evChargingSessionSmoothingSettings = { sibling: true };
    getSettingFresh.mockResolvedValue({ sibling: 'malformed' });
    await change(true);
    expect(setSetting).not.toHaveBeenCalled();
    expect(callApi.mock.calls.some(([, path]) => path === SETTINGS_UI_BOOTSTRAP_PATH)).toBe(false);
    expect(state.evChargingSessionSmoothingSettings).toEqual({ sibling: true });
  });

  it('keeps the previous opt-in and redraws it when saving fails', async () => {
    const { state, subject, device: shownDevice } = await load();
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: true, sibling: true };
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    getSettingFresh.mockResolvedValue({ [DEVICE_ID]: true, sibling: true });
    setSetting.mockRejectedValueOnce(new Error('Save failed'));
    await change(false);

    expect(state.evChargingSessionSmoothingSettings).toEqual({ [DEVICE_ID]: true, sibling: true });
    expect(toggle().selected).toBe(true);
  });

  it('reflects later setting loads and keeps known state across transient null reads', async () => {
    const { subject, state, device: shownDevice } = await load();
    getSetting.mockResolvedValueOnce({ [DEVICE_ID]: true, malformed: 'ignored' });
    await subject.loadEvChargingSessionSmoothingSettings();
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    expect(state.evChargingSessionSmoothingSettings).toEqual({ [DEVICE_ID]: true });
    expect(toggle().selected).toBe(true);

    getSetting.mockResolvedValueOnce(null);
    await subject.loadEvChargingSessionSmoothingSettings();
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    expect(toggle().selected).toBe(true);

    getSetting.mockResolvedValueOnce({});
    await subject.loadEvChargingSessionSmoothingSettings();
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    expect(toggle().selected).toBe(false);
  });

  it('lands a recommendation on the switch once the row shows, and only on that charger', async () => {
    const { subject, device: shownDevice } = await load({ candidate: false });
    expect(row().hidden).toBe(true);
    const scrolled = vi.fn();
    row().scrollIntoView = scrolled;
    const focused = vi.spyOn(toggle(), 'focus');
    subject.requestChargingBreaksFocus(DEVICE_ID);
    expect(scrolled).not.toHaveBeenCalled();
    const { state } = await import('../src/ui/state.ts');
    state.evChargingSessionSmoothingSettings = { [DEVICE_ID]: true };
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    expect(row().hidden).toBe(false);
    expect(scrolled).toHaveBeenCalledOnce();
    expect(focused).toHaveBeenCalledOnce();
    // The landing is used once.
    await subject.renderEvChargingSessionSmoothing(shownDevice);
    expect(scrolled).toHaveBeenCalledOnce();
  });

  it('counts the setting as read only when the read holds a map', async () => {
    const { subject, state } = await load();
    state.evChargingSessionSmoothingLoaded = false;
    getSetting.mockResolvedValueOnce(null);
    await subject.loadEvChargingSessionSmoothingSettings();
    expect(state.evChargingSessionSmoothingLoaded).toBe(false);
    // The bootstrap serves an empty map for a key never saved.
    getSetting.mockResolvedValueOnce({});
    await subject.loadEvChargingSessionSmoothingSettings();
    expect(state.evChargingSessionSmoothingLoaded).toBe(true);
    expect(state.evChargingSessionSmoothingSettings).toEqual({});
  });
});
