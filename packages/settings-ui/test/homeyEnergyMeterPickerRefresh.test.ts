import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOMEY_ENERGY_METERS_PATH } from '../../contracts/src/settingsUi/paths.ts';
import {
  WHOLE_HOME_METER_HINT,
  WHOLE_HOME_METER_LOAD_FAILED,
  WHOLE_HOME_METER_NONE_FOUND_HINT,
} from '../src/ui/homeAreaConfigRulesCopy.ts';

/* -------------------------------------------------------------------------- *
 * The whole-home meter picker refetches its list on every sync: an empty
 * answer names the remedy but is never the last word (a meter paired in Homey
 * shows on the next sync), and a failed fetch keeps the last good list.
 * -------------------------------------------------------------------------- */

const callApiMock = vi.fn();

vi.mock('../src/ui/homey.ts', () => ({
  callApi: (...args: unknown[]) => callApiMock(...args),
  applySettingsPatch: vi.fn(),
  getHomeyTimezone: () => 'Europe/Oslo',
}));
vi.mock('../src/ui/toast.ts', () => ({
  showToast: vi.fn().mockResolvedValue(undefined),
  showToastError: vi.fn().mockResolvedValue(undefined),
  ERROR_DURATION_MS: 5000,
}));
vi.mock('../src/ui/logging.ts', () => ({
  logSettingsError: vi.fn().mockResolvedValue(undefined),
}));

const flushAsync = async (): Promise<void> => new Promise((done) => { setTimeout(done, 0); });

const retry = (): HTMLButtonElement => document.querySelector('#settings-homey-energy-meter-retry')!;
const hintText = (): string | null => document.querySelector('#settings-homey-energy-meter-hint')!.textContent;
const optionValues = (): string[] => [...document.querySelectorAll('#settings-homey-energy-meter md-select-option')]
  .map((option) => option.getAttribute('value') ?? '');

beforeEach(async () => {
  vi.resetModules();
  const { state } = await import('../src/ui/state.ts');
  state.activePanel = 'limits';
  document.body.innerHTML = [
    '<div id="settings-homey-energy-meter-field">',
    '  <div id="settings-homey-energy-meter"></div>',
    '  <small id="settings-homey-energy-meter-hint"></small>',
    '  <button id="settings-homey-energy-meter-retry" hidden>Try again</button>',
    '</div>',
  ].join('');
  (document.querySelector('#settings-homey-energy-meter') as HTMLElement & { open: boolean }).open = false;
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('whole-home meter picker list', () => {
  it('shows a meter paired after an empty answer on the next sync', async () => {
    callApiMock.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'han', name: 'HAN meter' }]);
    const { syncHomeyEnergyMeterVisibility } = await import('../src/ui/homeyEnergyMeter.ts');

    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    expect(hintText()).toBe(WHOLE_HOME_METER_NONE_FOUND_HINT);

    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    expect(callApiMock).toHaveBeenLastCalledWith('GET', HOMEY_ENERGY_METERS_PATH);
    expect(optionValues()).toContain('han');
    expect(retry().hidden).toBe(true);
    expect(hintText()).toBe(WHOLE_HOME_METER_HINT);
  });

  it('keeps the selected meter name through silence and clears it when another meter is selected', async () => {
    callApiMock.mockResolvedValueOnce([{ id: 'han', name: 'HAN meter' }]).mockResolvedValueOnce([]);
    const { syncHomeyEnergyMeterSelection, syncHomeyEnergyMeterVisibility, getChosenWholeHomeMeterName } =
      await import('../src/ui/homeyEnergyMeter.ts');

    syncHomeyEnergyMeterSelection('han');
    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    expect(getChosenWholeHomeMeterName()).toBe('HAN meter');

    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    expect(getChosenWholeHomeMeterName()).toBe('HAN meter');
    syncHomeyEnergyMeterSelection('garage');
    expect(getChosenWholeHomeMeterName()).toBeNull();
  });

  it('offers another try immediately after each failure and clears the hint on recovery', async () => {
    const { logSettingsError } = await import('../src/ui/logging.ts');
    vi.mocked(logSettingsError).mockReturnValueOnce(new Promise(() => {}));
    callApiMock.mockRejectedValueOnce(new Error('warming up')).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ id: 'han', name: 'HAN meter' }]);
    const { initHomeyEnergyMeterHandlers, syncHomeyEnergyMeterVisibility } = await import('../src/ui/homeyEnergyMeter.ts');
    initHomeyEnergyMeterHandlers();
    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    expect(hintText()).toBe(WHOLE_HOME_METER_LOAD_FAILED);
    expect(retry().hidden).toBe(false);
    retry().click();
    expect(retry().disabled).toBe(true);
    retry().click();
    await flushAsync();
    expect(callApiMock).toHaveBeenCalledTimes(2);
    expect(retry().disabled).toBe(false);
    retry().click();
    await flushAsync();
    expect(optionValues()).toContain('han');
    expect(retry().hidden).toBe(true);
    expect(hintText()).toBe(WHOLE_HOME_METER_HINT);
  });

  it('preserves a saved selection when an empty list becomes unreadable', async () => {
    callApiMock.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    const { syncHomeyEnergyMeterSelection, syncHomeyEnergyMeterVisibility } = await import('../src/ui/homeyEnergyMeter.ts');
    syncHomeyEnergyMeterSelection('han');
    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    expect(optionValues()).toEqual(['han']);
    expect(document.querySelector('md-select-option')?.textContent).toBe('Selected meter');
    expect(hintText()).toBe(WHOLE_HOME_METER_LOAD_FAILED);
    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    expect(hintText()).toBe(WHOLE_HOME_METER_NONE_FOUND_HINT);
    expect(retry().hidden).toBe(true);
  });

  it('keeps the last good list when a later fetch fails', async () => {
    callApiMock
      .mockResolvedValueOnce([{ id: 'han', name: 'HAN meter' }])
      .mockRejectedValueOnce(new Error('Homey Energy live report lists no devices yet'));
    const { syncHomeyEnergyMeterVisibility } = await import('../src/ui/homeyEnergyMeter.ts');

    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    syncHomeyEnergyMeterVisibility('homey_energy');
    await flushAsync();
    expect(callApiMock).toHaveBeenCalledTimes(2);
    expect(optionValues()).toContain('han');
    expect(retry().hidden).toBe(true);
    expect(hintText()).toBe(WHOLE_HOME_METER_HINT);
  });
});
