import { createHomeyMock } from './helpers/homeyApiMock.ts';
import type { EvObservedFields } from '../../contracts/src/types.ts';
import type { SettingsUiDeviceDetailItem } from '../src/ui/deviceUtils.ts';

/**
 * The charger page's car picker. The list comes from backend-resolved car
 * candidates, so the API seam is mocked; everything else — the eligibility
 * write, the orphan handling, the status line — is the real controller.
 */

const callApi = vi.fn();
const getSetting = vi.fn();
const getSettingFresh = vi.fn();
const invalidateSettingCache = vi.fn();
const setSetting = vi.fn();
const sleep = vi.fn().mockResolvedValue(undefined);
const coldStartReadRetryDelays = vi.fn();

vi.mock('../src/ui/homey.ts', () => ({
  callApi: (...args: unknown[]) => callApi(...args),
  getSetting: (...args: unknown[]) => getSetting(...args),
  getSettingFresh: (...args: unknown[]) => getSettingFresh(...args),
  coldStartReadRetryDelays: (...args: unknown[]) => coldStartReadRetryDelays(...args),
  sleep: (...args: unknown[]) => sleep(...args),
  setSetting: (...args: unknown[]) => setSetting(...args),
  invalidateApiCache: vi.fn(),
  invalidateSettingCache: (key: string) => invalidateSettingCache(key),
  invalidateApiCacheForAllHomes: vi.fn(),
  getHomeyTimezone: () => 'Europe/Oslo',
}));
vi.mock('../src/ui/toast.ts', () => ({
  showToast: vi.fn().mockResolvedValue(undefined),
  showToastError: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn().mockResolvedValue(undefined) }));

const flush = () => new Promise<void>((resolve) => { setTimeout(() => resolve(), 0); });

const buildDom = () => {
  document.body.innerHTML = `
    <div id="toast"></div>
    <section id="device-detail-car-section" hidden>
      <p id="device-detail-car-intro"></p>
      <div id="device-detail-car-list"></div>
      <p id="device-detail-car-status"></p>
      <small id="device-detail-car-flow-note" hidden></small>
    </section>
  `;
};

const charger = (overrides: Partial<SettingsUiDeviceDetailItem & EvObservedFields> = {}): SettingsUiDeviceDetailItem => ({
  id: 'charger-1',
  name: 'Elbillader',
  deviceClass: 'evcharger',
  isEvCharger: true,
  targets: [],
  available: true,
  evChargingState: 'plugged_in',
  ...overrides,
} as SettingsUiDeviceDetailItem);

const CARS = [
  { id: 'car-1', name: 'Polestar 3', available: true, matchHistory: { state: 'resolved', chargerMatches: [] } },
];

// 2026-10-03 18:20 UTC: still 3 Oct in Oslo.
const MATCHED_AT_MS = Date.UTC(2026, 9, 3, 18, 20);

const matchedTo = (chargerId: string) => ({
  state: 'resolved' as const,
  chargerMatches: [{ chargerId, lastMatchedAtMs: MATCHED_AT_MS }],
});

const rows = () => [...document.querySelectorAll<HTMLInputElement>('#device-detail-car-list input')];
const matchHints = () => [...document.querySelectorAll('#device-detail-car-list .detail-car-row .field__hint')];
const status = () => document.querySelector('#device-detail-car-status')?.textContent ?? '';
const flowNote = () => document.querySelector('#device-detail-car-flow-note') as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  // The DOM handles in `dom.ts` bind at module load, so the module graph is
  // reset before each fixture — otherwise later tests write into detached nodes.
  vi.resetModules();
  buildDom();
  callApi.mockResolvedValue({ state: 'resolved', cars: CARS });
  getSetting.mockResolvedValue({});
  getSettingFresh.mockResolvedValue(undefined);
  invalidateSettingCache.mockReset();
  setSetting.mockResolvedValue(undefined);
  coldStartReadRetryDelays.mockImplementation((_key: string, delaysMs: readonly number[]) => delaysMs);
});

describe('charger car picker', () => {
  it('offers current limits for selected known cars and keeps a draft during device updates', async () => {
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1', 'deleted-car'] } };
    state.evCarCurrentLimitsLoaded = true;
    state.evCarCurrentLimits = {};
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();
    expect([...document.querySelectorAll<HTMLElement>('[data-car-current-limits]')]
      .map((element) => element.dataset.carCurrentLimits)).toEqual(['car-1']);
    const maximum = document.getElementById('car-charging-current-car-1-max') as HTMLElement & { value: string };
    maximum.value = '25';
    maximum.dispatchEvent(new Event('input'));
    await flush();
    renderCarAssociation(charger());
    expect(document.getElementById('car-charging-current-car-1-max')).toBe(maximum);
    expect(maximum.value).toBe('25');
    state.evCarAssociations = {};
    renderCarAssociation(charger());
    expect(document.querySelector('[data-car-current-limits]')).toBeNull();
  });

  it('saves and clears a selected car’s capacity without changing the charger fallback', async () => {
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
    const saved = { 'charger-1': { usableBatteryKWh: 45, pauseOnBatteryDischarge: true } };
    getSettingFresh.mockResolvedValue(saved);
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();

    const field = document.querySelector<HTMLElement & { value: string }>('[data-car-battery-capacity="car-1"]');
    if (!field) throw new Error('Missing car capacity field');
    field.value = '72,5';
    field.dispatchEvent(new Event('change'));
    const carOverride = { ...saved, 'car-1': { usableBatteryKWh: 72.5 } };
    await vi.waitFor(() => expect(setSetting).toHaveBeenLastCalledWith('ev_smart_task_settings', carOverride));

    getSettingFresh.mockResolvedValue(carOverride);
    field.value = '';
    field.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(setSetting).toHaveBeenLastCalledWith('ev_smart_task_settings', saved));
  });

  it('loads a saved car capacity after an unavailable read and keeps a later edit', async () => {
    const { state } = await import('../src/ui/state.ts');
    state.evCarAssociations = { 'charger-1': { carIds: ['car-1'] } };
    getSettingFresh.mockRejectedValueOnce(new Error('settings unavailable'));
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    const { loadEvSmartTaskSettings } = await import('../src/ui/deviceDetail/evSmartTaskSettings.ts');
    renderCarAssociation(charger());
    await flush();
    const field = document.querySelector<HTMLElement & { value: string }>('[data-car-battery-capacity="car-1"]');
    if (!field) throw new Error('Missing car capacity field');
    expect(field.hasAttribute('disabled')).toBe(true);
    expect(field.getAttribute('supporting-text')).toBe('Car battery capacity is unavailable.');

    getSettingFresh.mockResolvedValue({ 'car-1': { usableBatteryKWh: 72 } });
    await loadEvSmartTaskSettings();
    expect(field.hasAttribute('disabled')).toBe(false);
    expect(field.value).toBe('72');
    field.value = '74';
    await loadEvSmartTaskSettings();
    expect(field.value).toBe('74');
  });

  it('restores the newly saved charger capacity after a rapid invalid edit', async () => {
    document.body.insertAdjacentHTML('beforeend', `
      <div id="device-detail-ev-smart-task-settings" hidden>
        <md-filled-text-field id="device-detail-ev-usable-battery"></md-filled-text-field>
      </div>
    `);
    const { state } = await import('../src/ui/state.ts');
    state.managedMap = { 'charger-1': true };
    getSettingFresh.mockResolvedValue({ 'charger-1': { usableBatteryKWh: 45 } });
    let finishSave = () => {};
    setSetting.mockImplementationOnce(() => new Promise<void>((resolve) => { finishSave = resolve; }));
    const { initEvSmartTaskSettings, renderEvSmartTaskSettings } = await import('../src/ui/deviceDetail/evSmartTaskSettings.ts');
    initEvSmartTaskSettings({ getCurrentDetailDeviceId: () => 'charger-1' });
    await renderEvSmartTaskSettings(charger());
    const field = document.querySelector<HTMLElement & { value: string }>('#device-detail-ev-usable-battery');
    if (!field) throw new Error('Missing charger capacity field');
    field.value = '70';
    field.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(setSetting).toHaveBeenCalledTimes(1));
    field.value = 'wrong';
    field.dispatchEvent(new Event('change'));
    finishSave();
    await vi.waitFor(() => expect(field.value).toBe('70'));
  });

  it('loads, saves and clears the charger’s opt-in for departure power', async () => {
    document.body.insertAdjacentHTML('beforeend', `
      <div id="device-detail-ev-smart-task-settings" hidden>
        <md-switch id="device-detail-ev-departure-power"></md-switch>
      </div>
    `);
    const { state } = await import('../src/ui/state.ts');
    state.managedMap = { 'charger-1': true };
    const saved = { 'charger-1': { pauseOnBatteryDischarge: true }, 'car-1': { usableBatteryKWh: 72 } };
    getSettingFresh.mockResolvedValue(saved);
    const { initEvSmartTaskSettings, renderEvSmartTaskSettings, resetEvSmartTaskSettings } = await import(
      '../src/ui/deviceDetail/evSmartTaskSettings.ts'
    );
    initEvSmartTaskSettings({ getCurrentDetailDeviceId: () => 'charger-1' });
    const toggle = document.querySelector<HTMLElement & { selected: boolean }>('#device-detail-ev-departure-power');
    if (!toggle) throw new Error('Missing departure power switch');
    await renderEvSmartTaskSettings(charger());
    expect(toggle.selected).toBe(false);

    toggle.selected = true;
    toggle.dispatchEvent(new Event('change'));
    const optedIn = { ...saved, 'charger-1': { ...saved['charger-1'], departurePower: true } };
    await vi.waitFor(() => expect(setSetting).toHaveBeenLastCalledWith('ev_smart_task_settings', optedIn));

    getSettingFresh.mockResolvedValue(optedIn);
    resetEvSmartTaskSettings();
    toggle.selected = false;
    await renderEvSmartTaskSettings(charger());
    expect(toggle.selected).toBe(true);

    toggle.selected = false;
    toggle.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(setSetting).toHaveBeenLastCalledWith('ev_smart_task_settings', saved));
  });

  it('offers the backend-resolved eligible cars without repeating eligibility checks', async () => {
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();

    expect(rows().map((input) => input.dataset.carId)).toEqual(['car-1']);
    expect(callApi).toHaveBeenCalledWith('GET', '/ui_recommendation_cars');
    expect((document.querySelector('#device-detail-car-intro') as HTMLElement).hidden).toBe(false);
  });

  it('offers and saves eligible Kia and Hyundai vehicles', async () => {
    callApi.mockResolvedValue({
      state: 'resolved',
      // The resolved endpoint returns only id/name and match history, including
      // for `vehicle` devices. Requiring class or capability metadata here drops these cars.
      cars: [
        { id: 'hyundai-vehicle', name: 'Hyundai Ioniq 5', available: true, matchHistory: { state: 'resolved', chargerMatches: [] } },
        { id: 'kia-vehicle', name: 'Kia EV6', available: true, matchHistory: { state: 'resolved', chargerMatches: [] } },
      ],
    });
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();

    expect(rows().map((input) => input.dataset.carId)).toEqual(['hyundai-vehicle', 'kia-vehicle']);
    expect(document.querySelector('#device-detail-car-list')?.textContent)
      .toContain('Hyundai Ioniq 5');
    expect(document.querySelector('#device-detail-car-list')?.textContent)
      .toContain('Kia EV6');

    for (const carId of ['hyundai-vehicle', 'kia-vehicle']) {
      const input = rows().find((row) => row.dataset.carId === carId)!;
      input.checked = true;
      input.dispatchEvent(new Event('change'));
      await flush();
    }
    expect(setSetting).toHaveBeenLastCalledWith('ev_car_associations', {
      'charger-1': { carIds: ['hyundai-vehicle', 'kia-vehicle'] },
    });
  });

  it('stays hidden for a device that is not a charger', async () => {
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger({ deviceClass: 'heater', isEvCharger: false }));
    const section = document.querySelector('#device-detail-car-section') as HTMLElement;
    expect(section.hidden).toBe(true);
  });

  it('warns about the Flow card only once a car is ticked', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    renderCarAssociation(charger());
    await flush();
    expect(flowNote().hidden).toBe(true);

    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger());
    await flush();

    expect(flowNote().hidden).toBe(false);
    expect(rows()[0].checked).toBe(true);
  });

  it('writes the ticked car and drops the entry when the last one is cleared', async () => {
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();

    rows()[0].checked = true;
    rows()[0].dispatchEvent(new Event('change'));
    await flush();
    expect(setSetting).toHaveBeenCalledWith(
      'ev_car_associations',
      { 'charger-1': { carIds: ['car-1'] } },
    );

    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    setSetting.mockClear();
    rows()[0].checked = false;
    rows()[0].dispatchEvent(new Event('change'));
    await flush();
    // An empty set is indistinguishable from "off", so the charger's entry goes
    // away rather than persisting as configured-but-empty.
    expect(setSetting).toHaveBeenCalledWith('ev_car_associations', {});
  });

  it('keeps a ticked car that no longer exists visible so it can be cleared', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1', 'deleted-car'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger());
    await flush();

    expect(rows().map((input) => input.dataset.carId)).toEqual(['car-1', 'deleted-car']);
  });

  it('shows the empty-state hint when the backend resolves no eligible cars', async () => {
    // The bug this guards: not caching an empty payload (so a transient blip
    // re-fetches) left `carOptions` null, which the renderer reads as "still
    // loading" — a permanent spinner where the explanation should be.
    callApi.mockResolvedValue({ state: 'resolved', cars: [] });
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();

    expect(document.querySelector('#device-detail-car-list')?.textContent)
      .toContain('No cars found');
    // The instruction to select a car has nothing to act on with none listed.
    expect((document.querySelector('#device-detail-car-intro') as HTMLElement).hidden).toBe(true);
  });

  it.each([
    { state: 'unavailable' },
    { state: 'resolved', cars: [null, 'nonsense', { id: 42 }, ...CARS] },
  ])('shows an unavailable hint and retries an unresolved car read: %j', async (read) => {
    callApi.mockResolvedValue(read);
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();

    expect(rows()).toHaveLength(0);
    expect(document.querySelector('#device-detail-car-list')?.textContent)
      .toContain('Could not load cars');
    expect(document.querySelector('#device-detail-car-list')?.textContent)
      .not.toContain('No cars found');

    callApi.mockResolvedValue({ state: 'resolved', cars: CARS });
    renderCarAssociation(charger());
    await flush();

    expect(rows().map((input) => input.dataset.carId)).toEqual(['car-1']);
  });

  it('keeps the last-known selections when the settings read fails', async () => {
    const { loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    const { state } = await import('../src/ui/state.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();

    getSetting.mockRejectedValue(new Error('transient'));
    await loadEvCarAssociations();

    // Resetting to {} would make the empty map the fallback for the next write,
    // persisting every charger's cars away on the strength of one failed read.
    expect(state.evCarAssociations).toEqual({ 'charger-1': { carIds: ['car-1'] } });
    expect(state.evCarAssociationsLoaded).toBe(true);
    expect(invalidateSettingCache).not.toHaveBeenCalled();
  });

  it('recovers from a cached malformed association without losing the previous selection', async () => {
    const key = 'ev_car_associations';
    const previous = { 'charger-1': { carIds: ['car-1'] } };
    const recovered = { 'charger-1': { carIds: ['car-2'] } };
    const sdk = createHomeyMock({ settings: { [key]: [] } });
    const homey = await vi.importActual<typeof import('../src/ui/homey.ts')>('../src/ui/homey.ts');
    homey.setHomeyClient(sdk);
    getSetting.mockImplementation(homey.getSetting);
    invalidateSettingCache.mockImplementation(homey.invalidateSettingCache);
    const { loadEvCarAssociations, readCarAssociationStatus } = await import('../src/ui/deviceDetail/carAssociation.ts');
    const { state } = await import('../src/ui/state.ts');

    homey.applyBootstrapSettings({ [key]: previous });
    await loadEvCarAssociations();
    homey.invalidateSettingCache(key);
    await loadEvCarAssociations();
    expect(readCarAssociationStatus()).toBe('unavailable');
    expect(state.evCarAssociations).toEqual(previous);

    sdk.__settingsStore[key] = recovered;
    await loadEvCarAssociations();
    expect(readCarAssociationStatus()).toBe('resolved');
    expect(state.evCarAssociations).toEqual(recovered);
    await loadEvCarAssociations();
    expect(sdk.get).toHaveBeenCalledTimes(2);
    homey.setHomeyClient(null);
  });

  it('keeps the last-known selections when a live reload remains absent after retries', async () => {
    const { loadEvCarAssociations, renderCarAssociation } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    const { state } = await import('../src/ui/state.ts');
    getSetting.mockResolvedValueOnce({ 'other-charger': { carIds: ['car-2'] } });
    await loadEvCarAssociations();

    getSetting.mockResolvedValueOnce(undefined);
    getSettingFresh.mockResolvedValue(undefined);
    await loadEvCarAssociations();
    expect(state.evCarAssociations).toEqual({ 'other-charger': { carIds: ['car-2'] } });

    renderCarAssociation(charger());
    await flush();
    rows()[0].checked = true;
    rows()[0].dispatchEvent(new Event('change'));
    await flush();

    expect(setSetting).toHaveBeenCalledWith('ev_car_associations', {
      'other-charger': { carIds: ['car-2'] },
      'charger-1': { carIds: ['car-1'] },
    });
  });

  it('clears the last-known selections for an authoritative settings unset event', async () => {
    const { clearEvCarAssociations, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    const { state } = await import('../src/ui/state.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();

    clearEvCarAssociations();

    expect(state.evCarAssociations).toEqual({});
    expect(state.evCarAssociationsLoaded).toBe(true);
  });

  it.each([{ 'charger-1': { carIds: ['car-1'] } }, 'malformed'])(
    'ignores a superseded association response after an authoritative unset (%j)', async (value) => {
      const { clearEvCarAssociations, loadEvCarAssociations } = await import(
        '../src/ui/deviceDetail/carAssociation.ts'
      );
      const { state } = await import('../src/ui/state.ts');
      let resolveRead: (value: unknown) => void = () => {};
      getSetting.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));

      const pendingLoad = loadEvCarAssociations();
      clearEvCarAssociations();
      resolveRead(value);
      await pendingLoad;

      expect(state.evCarAssociations).toEqual({});
      expect(state.evCarAssociationsLoaded).toBe(true);
      expect(invalidateSettingCache).not.toHaveBeenCalled();
    },
  );

  it('keeps associations unresolved after a failed first read and resolves absence after retries', async () => {
    const { loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    const { state } = await import('../src/ui/state.ts');
    getSetting.mockRejectedValueOnce(new Error('transient'));

    await loadEvCarAssociations();
    expect(state.evCarAssociationsLoaded).toBe(false);

    getSetting.mockResolvedValueOnce(undefined);
    getSettingFresh.mockResolvedValue(undefined);
    await loadEvCarAssociations();

    expect(getSettingFresh).toHaveBeenCalledTimes(2);
    expect(state.evCarAssociations).toEqual({});
    expect(state.evCarAssociationsLoaded).toBe(true);
  });

  it('takes absence the bootstrap served as never written, without cold-start retries', async () => {
    const { loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    const { state } = await import('../src/ui/state.ts');
    coldStartReadRetryDelays.mockReturnValue([]);
    getSetting.mockResolvedValueOnce(null);

    await loadEvCarAssociations();

    expect(coldStartReadRetryDelays).toHaveBeenCalledWith('ev_car_associations', expect.any(Array));
    expect(getSettingFresh).not.toHaveBeenCalled();
    expect(invalidateSettingCache).not.toHaveBeenCalled();
    expect(state.evCarAssociations).toEqual({});
    expect(state.evCarAssociationsLoaded).toBe(true);
  });

  it('does not render a non-finite battery level', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({
      associatedCar: {
        carId: 'car-1', carName: 'Polestar 3', chargingState: 'plugged_in_charging',
        chargingStateObservedAtMs: 1_000, socPct: NaN,
      },
    }));
    await flush();

    expect(status()).toBe('Polestar 3 · Car reports: Charging');
  });

  it('stops naming a car as associated once it is unticked', async () => {
    // The payload decoration lags a write by one poll; naming a car the user
    // just removed reads as the write having failed.
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-2'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({
      associatedCar: {
        carId: 'car-1', carName: 'Polestar 3', chargingState: 'plugged_in_charging',
        chargingStateObservedAtMs: 1_000, socPct: 63,
      },
    }));
    await flush();

    expect(status()).toBe('Waiting to identify the connected car');
  });

  it('names the matched car with its state and level', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({
      associatedCar: {
        carId: 'car-1', carName: 'Polestar 3', chargingState: 'plugged_in_charging',
        chargingStateObservedAtMs: 1_000, socPct: 63,
      },
    }));
    await flush();

    expect(status()).toBe('Polestar 3 · Car reports: Charging');
  });

  it('does not claim there is no car while one may still be matching', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger());
    await flush();

    // A match takes 20 to 40 minutes after plug-in, so the wording says what PELS
    // knows now rather than asserting the car is absent.
    expect(status()).toBe('Waiting to identify the connected car');
  });

  it('does not claim the car is supplying a level before one is matched', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger());
    await flush();

    // Adoption switches on with the TICK, not the match, so this window really
    // has no battery level — saying otherwise would contradict the status line
    // above it and Setup's "Not reported" below it, on one screen.
    expect(flowNote().textContent).toContain('no battery level');
    // Both suppressed sources are named: an owner whose charger reports its own
    // level must not read a Flow-card-only warning and conclude it is free.
    expect(flowNote().textContent).toContain('Confirm which selected car is connected');
    expect(flowNote().classList.contains('field__hint--alert')).toBe(true);
  });

  it('states calmly where the level comes from once a car is matched', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({
      associatedCar: {
        carId: 'car-1', carName: 'Polestar 3', chargingState: 'plugged_in_charging',
        chargingStateObservedAtMs: 1_000, socPct: 63,
      },
    }));
    await flush();

    expect(flowNote().textContent).toBe('Battery level comes from Polestar 3.');
    // A one-time consequence of a choice, not an ongoing fault: once it works,
    // it stops shouting.
    expect(flowNote().classList.contains('field__hint--alert')).toBe(false);
  });

  it('warns when the matched car has not reported a battery level', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({
      associatedCar: {
        carId: 'car-1', carName: 'Polestar 3', chargingState: 'plugged_in_charging',
        chargingStateObservedAtMs: 1_000,
      },
    }));
    await flush();

    expect(flowNote().textContent).toContain('has not reported a battery level');
    expect(flowNote().textContent).toContain('Charge boost and Smart tasks cannot use it yet');
    expect(flowNote().classList.contains('field__hint--alert')).toBe(true);
  });

  it('shows under each car whether PELS has matched it to this charger', async () => {
    callApi.mockResolvedValue({
      state: 'resolved',
      cars: [
        { id: 'car-1', name: 'Polestar 3', available: true, matchHistory: matchedTo('charger-1') },
        { id: 'car-2', name: 'Kia EV6', available: true, matchHistory: matchedTo('charger-2') },
      ],
    });
    const { state } = await import('../src/ui/state.ts');
    state.latestDevices = [charger(), charger({ id: 'charger-2', name: 'Garasje' })] as typeof state.latestDevices;
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();

    const hints = matchHints()
      .map((element) => element.textContent);
    // A match to another charger says nothing about this one, and no "yet":
    // a car that charges elsewhere is not about to match here.
    expect(hints).toEqual([
      'Last matched to this charger on 3 Oct',
      'Not matched to this charger',
    ]);
  });

  it('says the car on this charger now is matched, before its first match is recorded', async () => {
    callApi.mockResolvedValue({
      state: 'resolved',
      cars: [{ id: 'car-1', name: 'Kia EV6', available: true, matchHistory: matchedTo('removed-charger') }],
    });
    const { state } = await import('../src/ui/state.ts');
    state.latestDevices = [charger()] as typeof state.latestDevices;
    const { renderCarAssociation, loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({
      associatedCar: {
        carId: 'car-1', carName: 'Kia EV6', chargingState: 'plugged_in_charging',
        chargingStateObservedAtMs: 1_000, socPct: 54,
      },
    }));
    await flush();

    const hints = matchHints()
      .map((element) => element.textContent);
    expect(hints).toEqual(['Matched to this charger now']);
    expect(status()).toBe('Kia EV6 · Car reports: Charging');
  });

  it('keeps "yet" for a car whose only other match is a charger no longer in Homey', async () => {
    // Match history is kept for 90 days, so it can name a charger that was
    // since removed or replaced. That car does not charge elsewhere.
    callApi.mockResolvedValue({
      state: 'resolved',
      cars: [{ id: 'car-1', name: 'Kia EV6', available: true, matchHistory: matchedTo('removed-charger') }],
    });
    const { state } = await import('../src/ui/state.ts');
    state.latestDevices = [charger()] as typeof state.latestDevices;
    const { renderCarAssociation } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();

    const hints = matchHints()
      .map((element) => element.textContent);
    expect(hints).toEqual(['Not matched to this charger yet']);
  });

  it('re-reads the match history each time a charger page opens', async () => {
    const { renderCarAssociation, invalidateCarOptions } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    renderCarAssociation(charger());
    await flush();
    renderCarAssociation(charger());
    await flush();
    expect(callApi).toHaveBeenCalledTimes(1);

    callApi.mockResolvedValue({
      state: 'resolved',
      cars: [{ id: 'car-1', name: 'Polestar 3', available: true, matchHistory: matchedTo('charger-1') }],
    });
    invalidateCarOptions();
    renderCarAssociation(charger());
    await flush();

    expect(callApi).toHaveBeenCalledTimes(2);
    expect(document.querySelector('#device-detail-car-list')?.textContent)
      .toContain('Last matched to this charger on 3 Oct');
  });

  it('hides the previous match history while a re-read is pending', async () => {
    callApi.mockResolvedValue({ state: 'resolved', cars: [{ id: 'car-1', name: 'Polestar 3', available: true, matchHistory: matchedTo('charger-1') }] });
    const { renderCarAssociation, invalidateCarOptions } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    renderCarAssociation(charger());
    await flush();
    expect(matchHints()).toHaveLength(1);

    callApi.mockReturnValue(new Promise(() => {}));
    invalidateCarOptions();
    renderCarAssociation(charger());

    expect(rows().map((input) => input.dataset.carId)).toEqual(['car-1']);
    expect(matchHints()).toHaveLength(0);
  });

  it('keeps the rows on screen when a re-read fails', async () => {
    const { renderCarAssociation, invalidateCarOptions } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    renderCarAssociation(charger());
    await flush();

    callApi.mockRejectedValue(new Error('offline'));
    invalidateCarOptions();
    renderCarAssociation(charger());
    await flush();

    expect(rows().map((input) => input.dataset.carId)).toEqual(['car-1']);
    // The old history can no longer vouch for "not matched".
    expect(matchHints()).toHaveLength(0);
  });

  it('gives a page opened during an in-flight read its own fresh read', async () => {
    let resolveFirst!: (value: unknown) => void;
    callApi.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }));
    const { renderCarAssociation, invalidateCarOptions } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    renderCarAssociation(charger());

    callApi.mockResolvedValue({ state: 'resolved', cars: [{ id: 'car-1', name: 'Polestar 3', available: true, matchHistory: matchedTo('charger-1') }] });
    invalidateCarOptions();
    renderCarAssociation(charger());
    resolveFirst({ state: 'resolved', cars: CARS });
    await flush();
    await flush();

    expect(callApi).toHaveBeenCalledTimes(2);
    expect(document.querySelector('#device-detail-car-list')?.textContent)
      .toContain('Last matched to this charger on 3 Oct');
  });

  it('offers confirmation for a selected car that has never matched this charger', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger());
    await flush();

    expect(flowNote().textContent)
      .toContain('Until a car is matched, this charger has no battery level');
    expect(flowNote().textContent).toContain('Confirm which selected car is connected');
  });

  it('keeps the waiting note for a selected car that has matched this charger before', async () => {
    callApi.mockResolvedValue({
      state: 'resolved',
      cars: [{ id: 'car-1', name: 'Polestar 3', available: true, matchHistory: matchedTo('charger-1') }],
    });
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger());
    await flush();

    expect(flowNote().textContent).toContain('Until a car is matched, this charger has no battery level');
    expect(flowNote().textContent).not.toContain('clear the selection');
  });

  it('shows no match hint and no clearing advice while the match history is unreadable', async () => {
    callApi.mockResolvedValue({
      state: 'resolved',
      cars: [{ id: 'car-1', name: 'Polestar 3', available: true, matchHistory: { state: 'unavailable' } }],
    });
    const { renderCarAssociation, loadEvCarAssociations } = await import(
      '../src/ui/deviceDetail/carAssociation.ts'
    );
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger());
    await flush();

    expect(matchHints()).toHaveLength(0);
    expect(flowNote().textContent).toContain('Until a car is matched, this charger has no battery level');
  });
});


describe('confirming the connected car', () => {
  it('explains, instead of offering Confirm, while Homey reports the selected car unavailable', async () => {
    callApi.mockResolvedValue({
      state: 'resolved',
      cars: [{ id: 'car-1', name: 'Polestar 3', available: false, matchHistory: { state: 'resolved', chargerMatches: [] } }],
    });
    const { renderCarAssociation, loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({ carIdentificationState: 'timed_out' }));
    await flush();

    expect(document.querySelector('.detail-car-confirm')).toBeNull();
    expect(flowNote().textContent).not.toContain('Confirm which selected car is connected');
    expect(status()).toBe('Could not identify the connected car.');
    expect(document.querySelector('#device-detail-car-list')?.textContent)
      .toContain('Polestar 3 is not available in Homey right now, so PELS cannot confirm it.');
  });

  it('confirms only a selected car and shows the authoritative response with its reported state', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger());
    await flush();
    const button = document.querySelector<HTMLElement>('.detail-car-confirm');
    expect(button?.getAttribute('aria-label')).toBe('Confirm Polestar 3 as the connected car');
    const stateOfCharge = { level: { kind: 'known', percent: 63, observedAtMs: 1_000 } };
    callApi.mockResolvedValueOnce({
      carConfirmation: { carId: 'car-1', carName: 'Polestar 3', available: true },
      associatedCar: {
        carId: 'car-1', carName: 'Polestar 3', confirmed: true,
        chargingState: 'plugged_out', chargingStateObservedAtMs: 1_000, socPct: 63,
      },
      stateOfCharge,
    });
    const { state } = await import('../src/ui/state.ts');
    state.latestDevices = [charger()];
    button?.click();
    await flush();
    expect(callApi).toHaveBeenLastCalledWith('POST', '/ui_car_association_confirm', {
      chargerId: 'charger-1', carId: 'car-1',
    });
    expect(status()).toContain('Car app reports:');
    expect(status()).not.toContain('63 %');
    const updated: SettingsUiDeviceDetailItem = state.latestDevices[0];
    expect(updated.stateOfCharge).toEqual(stateOfCharge);
    expect(document.querySelector('#device-detail-car-list')?.textContent).toContain('Polestar 3 · confirmed for this connection');
    expect(document.querySelector('.detail-car-confirm')).toBeNull();
  });

  it('clears the previous charger level when the confirmed car has no battery reading', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    const { state } = await import('../src/ui/state.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    const device = charger({ stateOfCharge: { level: { kind: 'known', percent: 70, observedAtMs: 1_000, carId: null } } });
    state.latestDevices = [device];
    renderCarAssociation(device);
    await flush();
    callApi.mockResolvedValueOnce({
      carConfirmation: { carId: 'car-1', carName: 'Polestar 3', available: true },
      associatedCar: {
        carId: 'car-1', carName: 'Polestar 3', confirmed: true,
        chargingState: 'plugged_out', chargingStateObservedAtMs: 1_000,
      },
    });
    document.querySelector<HTMLElement>('.detail-car-confirm')?.click();
    await flush();
    const updated: SettingsUiDeviceDetailItem = state.latestDevices[0];
    expect(updated.stateOfCharge).toBeUndefined();
    expect(flowNote().textContent).toContain('has not reported a battery level');
  });

  it('keeps confirmed identity visible when the car app is unavailable', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({
      carConfirmation: { carId: 'car-1', carName: 'Polestar 3', available: false },
    }));
    await flush();
    expect(status()).toBe('Car app unavailable');
    expect(document.querySelector('#device-detail-car-list')?.textContent)
      .toContain('Polestar 3 · confirmed for this connection');
    expect(flowNote().textContent).toContain('Battery level will return');
    expect(flowNote().textContent).not.toContain('Confirm which');
    expect(document.querySelector('.detail-car-confirm')).toBeNull();
    expect(document.querySelector('.detail-car-clear')).not.toBeNull();
  });

  it('clears confirmation and its battery level, then offers confirmation again', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    const { state } = await import('../src/ui/state.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    const device = charger({
      carConfirmation: { carId: 'car-1', carName: 'Polestar 3', available: true },
      associatedCar: {
        carId: 'car-1', carName: 'Polestar 3', confirmed: true,
        chargingState: 'plugged_out', chargingStateObservedAtMs: 1_000, socPct: 63,
      },
      stateOfCharge: { level: { kind: 'known', percent: 63, observedAtMs: 1_000, carId: 'car-1' } },
    });
    state.latestDevices = [device];
    renderCarAssociation(device);
    await flush();
    callApi.mockResolvedValueOnce({});
    document.querySelector<HTMLElement>('.detail-car-clear')?.click();
    await flush();
    expect(callApi).toHaveBeenLastCalledWith('POST', '/ui_car_association_clear', { chargerId: 'charger-1' });
    const updated: SettingsUiDeviceDetailItem = state.latestDevices[0];
    expect(updated.carConfirmation).toBeUndefined();
    expect(updated.associatedCar).toBeUndefined();
    expect(updated.stateOfCharge).toBeUndefined();
    expect(status()).toBe('Waiting to identify the connected car');
    expect(document.querySelector('.detail-car-clear')).toBeNull();
    expect(document.querySelector('.detail-car-confirm')).not.toBeNull();
  });

  it('asks for the confirmation once PELS will not identify the car by itself', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({ carIdentificationState: 'selected_cars_unplugged' }));
    await flush();
    expect(status()).toBe('No selected car reports a plug-in. Confirm the connected car below.');
    renderCarAssociation(charger({ carIdentificationState: 'timed_out' }));
    await flush();
    expect(status()).toBe('Could not identify the connected car. Confirm it below.');
  });

  it('places the confirm button right under its car, ahead of its current limits', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger());
    await flush();
    const list = [...(document.querySelector('#device-detail-car-list')?.children ?? [])];
    const row = list.findIndex((element) => element.classList.contains('detail-car-row'));
    const button = list.findIndex((element) => element.classList.contains('detail-car-confirm'));
    const editor = list.findIndex((element) => (element as HTMLElement).dataset.carCurrentLimits === 'car-1');
    expect(button).toBe(row + 1);
    expect(editor).toBeGreaterThan(button);
  });

  it('does not offer confirmation for an unplugged charger or an unselected car', async () => {
    const { renderCarAssociation, loadEvCarAssociations } = await import('../src/ui/deviceDetail/carAssociation.ts');
    renderCarAssociation(charger());
    await flush();
    expect(document.querySelector('.detail-car-confirm')).toBeNull();
    getSetting.mockResolvedValue({ 'charger-1': { carIds: ['car-1'] } });
    await loadEvCarAssociations();
    renderCarAssociation(charger({ evChargingState: 'plugged_out' }));
    expect(status()).toBe('No car connected');
    expect(flowNote().hidden).toBe(true);
    expect(flowNote().textContent).toBe('');
    expect(flowNote().classList.contains('field__hint--alert')).toBe(false);
    expect(document.querySelector('.detail-car-confirm')).toBeNull();
  });
});
