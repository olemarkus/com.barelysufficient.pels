// Unit coverage for the inline margin/hard-cap validation hint in Limits & safety.
// Verifies that the alert text appears as soon as the user enters an invalid
// pair, that it clears once the pair becomes valid, and that the save path
// blocks the API call without silently snapping the field back.

import { installHomeyMock } from './helpers/homeyApiMock.ts';
import { onTestFinished } from 'vitest';
import { resolvePowerLimitSettings } from '../../shared-domain/src/settings/powerLimits';
import { resolveGridImportCeiling, resolveMainFuseSetting } from '../../shared-domain/src/settings/mainFuse.ts';
import type { SettingsUiCapacityPeak } from '../../contracts/src/settingsUi/power.ts';
import { MARGIN_NOT_BELOW_LIMIT_MESSAGE } from '../src/ui/powerLimitControls.ts';

const LIMITS_FORM_TEMPLATE = [
  '<form id="settings-limits-form">',
  '<md-switch id="settings-capacity-enabled"></md-switch>',
  '<div id="settings-capacity-fields"></div>',
  '<md-switch id="settings-grid-import-enabled"></md-switch>',
  '<div id="settings-grid-import-field" hidden></div>',
  '<md-filled-text-field id="settings-grid-import-limit"></md-filled-text-field>',
  '<small id="settings-grid-import-hint"></small>',
  '<md-filled-text-field id="settings-capacity-limit"></md-filled-text-field>',
  '<md-filled-text-field id="settings-capacity-margin"></md-filled-text-field>',
  '<md-filled-select id="settings-capacity-period"></md-filled-select>',
  '<span id="settings-capacity-reaction-label">PELS starts each period with a reduction threshold of</span>',
  '<span id="settings-capacity-reaction"></span>',
  '<span id="settings-capacity-reaction-note">The threshold starts at your target minus the safety margin and adjusts as the period progresses.</span>',
  '<div id="settings-capacity-monthly-peak" hidden><span id="settings-capacity-monthly-peak-value">Peak unavailable</span>',
  '<span id="settings-capacity-monthly-peak-note">Based on readings PELS received</span>',
  '<span id="settings-capacity-monthly-peak-state" hidden></span></div>',
  '<div id="settings-capacity-follow-month-peak-row" hidden><md-switch id="settings-capacity-follow-month-peak"></md-switch></div>',
  '<small id="settings-capacity-margin-alert" hidden></small>',
  '<div id="settings-capacity-choice" hidden><small id="settings-capacity-choice-text"></small>',
  '<md-outlined-button id="settings-capacity-keep"></md-outlined-button></div>',
  '<md-filled-select id="settings-power-source"></md-filled-select>',
  '<md-switch id="settings-simulation-mode"></md-switch>',
  '<div id="dry-run-banner" hidden></div>',
  '<div id="stale-data-banner" hidden></div>',
  '<span id="stale-data-text"></span>',
  '</form>',
].join('');

const buildLimitsDom = () => {
  // Static template constructed from a literal — no untrusted content.
  document.body.innerHTML = LIMITS_FORM_TEMPLATE;
  (document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean }).selected = true;
  const limit = document.querySelector('#settings-capacity-limit') as HTMLElement & { value: string };
  const margin = document.querySelector('#settings-capacity-margin') as HTMLElement & { value: string };
  const powerSource = document.querySelector('#settings-power-source') as HTMLElement & { value: string };
  const period = document.querySelector('#settings-capacity-period') as HTMLElement & { value: string };
  limit.value = '';
  margin.value = '';
  powerSource.value = 'flow';
  period.value = '60';
  return {
    limit,
    margin,
    powerSource,
    period,
    alert: document.querySelector('#settings-capacity-margin-alert') as HTMLElement,
  };
};

// The running scalars the power read model hands the WebView: the owner's
// Grid import limit, and the ceiling it and the saved Main fuse set.
const runningPowerLimits = (settingsStore: Record<string, unknown>) => {
  const limits = resolvePowerLimitSettings(
    settingsStore.capacity_enabled ?? true,
    settingsStore.grid_import_enabled ?? false,
    settingsStore.grid_import_limit_kw,
  );
  const fuse = resolveMainFuseSetting(settingsStore.main_fuse_supply ?? 'off', settingsStore.main_fuse_amps);
  return limits && {
    ...limits,
    gridImportCeiling: resolveGridImportCeiling(
      limits.gridImportLimitKw,
      fuse.state === 'resolved' ? fuse.value : { kind: 'off' },
    ),
  };
};

const loadCapacityModuleWithWriter = async (
  settings: Record<string, unknown>,
  powerReadError: Error | undefined,
  capacityPeak: SettingsUiCapacityPeak,
  writeSetting: (
    key: string,
    value: unknown,
    settingsStore: Record<string, unknown>,
  ) => Promise<void>,
) => {
  vi.resetModules();
  const settingsStore: Record<string, unknown> = {
    capacity_limit_kw: 8,
    capacity_margin_kw: 0.5,
    capacity_dry_run: true,
    power_source: 'flow',
    ...settings,
  };
  const setSetting = vi.fn(async (key: string, value: unknown) => {
    await writeSetting(key, value, settingsStore);
  });
  const getSetting = vi.fn().mockImplementation(async (key: string) => settingsStore[key]);
  vi.doMock('../src/ui/homey.ts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/ui/homey.ts')>();
    return {
      ...actual,
      setSetting,
      getSetting,
    };
  });
  vi.doMock('../src/ui/power.ts', () => ({
    getPowerReadModel: powerReadError
      ? vi.fn().mockRejectedValue(powerReadError)
      : vi.fn().mockImplementation(async () => ({
        tracker: {},
        readings: { state: 'never' },
        status: { state: 'unavailable', reason: 'no_measurement' },
        capacityPeak,
        capacityScalars: {
          state: 'resolved',
          scalars: {
            limitKw: settingsStore.capacity_limit_kw ?? 10,
            marginKw: settingsStore.capacity_margin_kw,
            periodMinutes: settingsStore.capacity_period_minutes ?? 60,
            dryRun: settingsStore.capacity_dry_run,
            followMonthPeak: settingsStore.capacity_follow_month_peak === true,
            ...runningPowerLimits(settingsStore),
          },
        },
        hardCapConfiguration: { state: 'resolved', configured: settingsStore.capacity_limit_kw !== undefined },
      })),
  }));
  const showToast = vi.fn().mockResolvedValue(undefined);
  vi.doMock('../src/ui/toast.ts', () => ({
    showToast,
    showToastError: vi.fn().mockResolvedValue(undefined),
  }));
  const { setHomeyClient } = await import('../src/ui/homey.ts');
  const homey = installHomeyMock();
  setHomeyClient(homey);
  const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
  await refreshHomeScope();
  const capacity = await import('../src/ui/capacity.ts');
  return {
    capacity,
    homey,
    setSetting,
    getSetting,
    showToast,
    settingsStore,
  };
};

const persistSettingImmediately = async (
  key: string,
  value: unknown,
  settingsStore: Record<string, unknown>,
): Promise<void> => {
  settingsStore[key] = value;
};

const loadCapacityModule = async (
  settings: Record<string, unknown> = {},
  powerReadError?: Error,
  capacityPeak: SettingsUiCapacityPeak = { state: 'recorded', peakKw: 4.75, source: 'tracked' },
) => loadCapacityModuleWithWriter(
  settings,
  powerReadError,
  capacityPeak,
  persistSettingImmediately,
);

describe('Limits & safety inline validation', () => {

  it('offers to keep the built-in peak demand target until the owner saves one, and keeping it saves it', async () => {
    // The form saves only a change, so without Keep an owner happy with the
    // built-in number could never make it theirs.
    const dom = buildLimitsDom();
    const { capacity, settingsStore } = await loadCapacityModule({ capacity_limit_kw: undefined });
    await capacity.loadCapacitySettings();
    const choice = document.querySelector('#settings-capacity-choice') as HTMLElement;
    expect(choice.hidden).toBe(false);
    expect(document.querySelector('#settings-capacity-choice-text')?.textContent)
      .toBe('Not chosen yet. PELS uses 10 kW. Set the level you want to stay under, keep 10 kW, or turn off Peak demand target.');
    expect(document.querySelector('#settings-capacity-keep')?.textContent).toBe('Keep 10 kW');
    expect(dom.limit.value).toBe('10');

    await capacity.saveSettingsLimitsSettings();
    expect(settingsStore.capacity_limit_kw).toBe(10);
    expect(choice.hidden).toBe(true);
  });

  it('offers nothing to keep once a peak demand target is saved', async () => {
    buildLimitsDom();
    const { capacity } = await loadCapacityModule();
    await capacity.loadCapacitySettings();
    expect((document.querySelector('#settings-capacity-choice') as HTMLElement).hidden).toBe(true);
  });

  it('writes the grid threshold before enabling grid control, independently of capacity', async () => {
    const dom = buildLimitsDom();
    const { capacity, setSetting, settingsStore } = await loadCapacityModule();
    await capacity.loadCapacitySettings();
    const grid = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    const cap = document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean };
    const input = document.querySelector('#settings-grid-import-limit') as HTMLElement & { value: string };
    grid.selected = true;
    cap.selected = false;
    input.value = '3.3';
    capacity.refreshPowerLimitControls();
    expect(document.querySelector('#settings-capacity-fields')?.hasAttribute('hidden')).toBe(true);
    expect(document.querySelector('#settings-grid-import-hint')?.textContent).toBe('PELS starts reducing loads near 3.1 kW.');
    await capacity.saveSettingsLimitsSettings();
    const keys = setSetting.mock.calls.map(([key]) => key);
    expect(keys.indexOf('grid_import_limit_kw')).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf('grid_import_limit_kw')).toBeLessThan(keys.indexOf('grid_import_enabled'));
    expect(keys.indexOf('grid_import_enabled')).toBeLessThan(keys.indexOf('capacity_enabled'));
    expect(settingsStore.capacity_enabled).toBe(false);
    expect(dom.limit.value).toBe('8');
  });

  it('moves no switch when a threshold write fails, and reconciles after every started write settles', async () => {
    const dom = buildLimitsDom();
    let releaseGrid!: () => void;
    let markGridStarted!: () => void;
    const gridStarted = new Promise<void>((resolve) => { markGridStarted = resolve; });
    const gridWrite = new Promise<void>((resolve) => { releaseGrid = resolve; });
    const { capacity, settingsStore } = await loadCapacityModuleWithWriter(
      {}, undefined, { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      async (key, value, store) => {
        if (key === 'capacity_limit_kw') throw new Error('capacity write failed');
        if (key === 'grid_import_limit_kw') {
          markGridStarted();
          await gridWrite;
        }
        store[key] = value;
      },
    );
    await capacity.loadCapacitySettings();
    const grid = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    const input = document.querySelector('#settings-grid-import-limit') as HTMLElement & { value: string };
    grid.selected = true;
    input.value = '3.3';
    dom.limit.value = '12';
    dom.margin.value = '0.8';
    let settled = false;
    const save = capacity.saveSettingsLimitsSettings().catch((caught: unknown) => {
      settled = true;
      return caught;
    });
    await gridStarted;
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    expect(settled).toBe(false);
    expect(settingsStore.grid_import_limit_kw).toBeUndefined();
    expect(settingsStore.grid_import_enabled).toBeUndefined();
    releaseGrid();
    expect(await save).toEqual(new Error('capacity write failed'));
    expect(settingsStore.capacity_margin_kw).toBe(0.5);
    expect(settingsStore.grid_import_limit_kw).toBe(3.3);
    expect(settingsStore.grid_import_enabled).toBeUndefined();
    expect(grid.selected).toBe(false);
    expect(input.value).toBe('3.3');
    await capacity.loadCapacitySettings();
    expect(grid.selected).toBe(false);
  });

  it('shows the saved control posture while the running app cannot be read', async () => {
    buildLimitsDom();
    const { capacity, setSetting } = await loadCapacityModule(
      {
        capacity_enabled: false, grid_import_enabled: true, grid_import_limit_kw: 3.3, capacity_period_minutes: 60,
      },
      new Error('power read failed'),
    );
    await capacity.loadCapacitySettings();
    const cap = document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean };
    const grid = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    const input = document.querySelector('#settings-grid-import-limit') as HTMLElement & { value: string };
    expect(cap.selected).toBe(false);
    expect(grid.selected).toBe(true);
    input.value = '4';
    await capacity.saveSettingsLimitsSettings();
    expect(setSetting.mock.calls).toEqual([['grid_import_limit_kw', 4]]);
  });

  it('keeps the first power reading when the price scheme read overlaps it', async () => {
    buildLimitsDom();
    const { capacity, getSetting, settingsStore } = await loadCapacityModule({});
    const { getPowerReadModel } = await import('../src/ui/power.ts');
    const { hasReceivedSetupPower } = await import('../src/ui/setupPathFacts.ts');
    const beforeReading = await getPowerReadModel();
    let startSchemeRead!: () => void;
    let finishSchemeRead!: () => void;
    const schemeReadStarted = new Promise<void>((resolve) => { startSchemeRead = resolve; });
    const schemeReadPending = new Promise<void>((resolve) => { finishSchemeRead = resolve; });
    getSetting.mockImplementation(async (key: string) => {
      if (key === 'price_scheme') {
        startSchemeRead();
        await schemeReadPending;
      }
      return settingsStore[key];
    });

    const refresh = capacity.loadStaleDataStatus();
    await schemeReadStarted;
    const afterReading = { ...beforeReading, readings: { state: 'received' as const, lastPowerUpdateMs: Date.now() } };
    vi.mocked(getPowerReadModel).mockResolvedValue(afterReading);
    capacity.updateStaleDataStatusFromPowerPayload(afterReading);
    finishSchemeRead();
    await refresh;

    expect(hasReceivedSetupPower()).toBe(true);
  });

  it('takes the running posture for a switch that reads back null', async () => {
    buildLimitsDom();
    const { capacity, setSetting } = await loadCapacityModule({
      capacity_enabled: null, grid_import_enabled: true, grid_import_limit_kw: 3.3, capacity_period_minutes: 60,
    });
    const power = await import('../src/ui/power.ts');
    vi.mocked(power.getPowerReadModel).mockResolvedValue({ phaseLoad: { state: 'none' },
      tracker: {}, readings: { state: 'never' },
      status: { state: 'unavailable', reason: 'no_measurement' },
      capacityPeak: { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      capacityScalars: {
        state: 'resolved',
        scalars: { limitKw: 8, marginKw: 0.5, periodMinutes: 60, dryRun: true, followMonthPeak: false,
          capacityEnabled: false, gridImportLimitKw: 3.3,
          gridImportCeiling: { kind: 'on', limitKw: 3.3, source: 'grid_import_limit' } },
      },
      hardCapConfiguration: { state: 'resolved', configured: true },
    });
    await capacity.loadCapacitySettings();
    const cap = document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean };
    expect(cap.selected).toBe(false);
    (document.querySelector('#settings-grid-import-limit') as HTMLElement & { value: string }).value = '4';
    await capacity.saveSettingsLimitsSettings();
    expect(setSetting.mock.calls).toEqual([['grid_import_limit_kw', 4]]);
  });

  it('turns capacity control on before turning grid control off', async () => {
    buildLimitsDom();
    const { capacity, setSetting } = await loadCapacityModule({
      capacity_enabled: false, grid_import_enabled: true, grid_import_limit_kw: 3.3, capacity_period_minutes: 60,
    });
    await capacity.loadCapacitySettings();
    (document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean }).selected = true;
    (document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean }).selected = false;
    await capacity.saveSettingsLimitsSettings();
    expect(setSetting.mock.calls).toEqual([['capacity_enabled', true], ['grid_import_enabled', false]]);
  });

  it('does not let a load that started mid-save repaint the switches it replaced', async () => {
    buildLimitsDom();
    let releaseEnable!: () => void;
    let markEnableStarted!: () => void;
    const enableStarted = new Promise<void>((resolve) => { markEnableStarted = resolve; });
    const enableWrite = new Promise<void>((resolve) => { releaseEnable = resolve; });
    const { capacity, settingsStore } = await loadCapacityModuleWithWriter(
      { capacity_enabled: false, grid_import_enabled: true, grid_import_limit_kw: 3.3, capacity_period_minutes: 60 },
      undefined,
      { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      async (key, value, store) => {
        if (key === 'capacity_enabled') {
          markEnableStarted();
          await enableWrite;
        }
        store[key] = value;
      },
    );
    await capacity.loadCapacitySettings();
    const cap = document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean };
    const grid = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    cap.selected = true;
    grid.selected = false;
    const save = capacity.saveSettingsLimitsSettings();
    await enableStarted;

    // A realtime refresh reads the store mid-save, then waits on the power read.
    const power = await import('../src/ui/power.ts');
    let releasePowerRead!: () => void;
    let markPowerReadStarted!: () => void;
    const powerReadStarted = new Promise<void>((resolve) => { markPowerReadStarted = resolve; });
    const powerReadGate = new Promise<void>((resolve) => { releasePowerRead = resolve; });
    const settledRead = await power.getPowerReadModel();
    vi.mocked(power.getPowerReadModel).mockImplementationOnce(async () => {
      markPowerReadStarted();
      await powerReadGate;
      return settledRead;
    });
    const staleLoad = capacity.loadCapacitySettings();
    await powerReadStarted;

    releaseEnable();
    await save;
    expect(settingsStore.capacity_enabled).toBe(true);
    expect(settingsStore.grid_import_enabled).toBe(false);
    releasePowerRead();
    await staleLoad;
    expect(cap.selected).toBe(true);
    expect(grid.selected).toBe(false);
  });

  it('shows a half-landed switch move when the running app cannot be read', async () => {
    buildLimitsDom();
    const { capacity, settingsStore } = await loadCapacityModuleWithWriter(
      { capacity_enabled: false, grid_import_enabled: true, grid_import_limit_kw: 3.3, capacity_period_minutes: 60 },
      new Error('power read failed'),
      { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      async (key, value, store) => {
        if (key === 'grid_import_enabled') throw new Error('grid switch write failed');
        store[key] = value;
      },
    );
    await capacity.loadCapacitySettings();
    const cap = document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean };
    const grid = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    cap.selected = true;
    grid.selected = false;
    await expect(capacity.saveSettingsLimitsSettings()).rejects.toThrow('grid switch write failed');
    expect(settingsStore.capacity_enabled).toBe(true);
    expect(settingsStore.grid_import_enabled).toBe(true);
    expect(cap.selected).toBe(true);
    expect(grid.selected).toBe(true);
  });

  it('does not write switch defaults the owner never set', async () => {
    const dom = buildLimitsDom();
    const { capacity, setSetting } = await loadCapacityModule({ capacity_period_minutes: 60 });
    await capacity.loadCapacitySettings();
    dom.margin.value = '0.6';
    await capacity.saveSettingsLimitsSettings();
    expect(setSetting.mock.calls).toEqual([['capacity_margin_kw', 0.6]]);
  });

  it('keeps the runtime control posture when one persisted control field is unreadable', async () => {
    buildLimitsDom();
    const { capacity } = await loadCapacityModule({
      capacity_enabled: false, grid_import_enabled: true, grid_import_limit_kw: undefined,
    });
    const power = await import('../src/ui/power.ts');
    vi.mocked(power.getPowerReadModel).mockResolvedValue({ phaseLoad: { state: 'none' },
      tracker: {}, readings: { state: 'never' },
      status: { state: 'unavailable', reason: 'no_measurement' },
      capacityPeak: { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      capacityScalars: {
        state: 'resolved',
        scalars: { limitKw: 8, marginKw: 0.5, periodMinutes: 60, dryRun: true, followMonthPeak: false,
          capacityEnabled: true, gridImportLimitKw: 3.3,
          gridImportCeiling: { kind: 'on', limitKw: 3.3, source: 'grid_import_limit' } },
      },
      hardCapConfiguration: { state: 'resolved', configured: true },
    });
    await capacity.loadCapacitySettings();
    const cap = document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean };
    const grid = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    expect(cap.selected).toBe(true);
    expect(grid.selected).toBe(true);
  });

  it('returns a failed enable switch to the confirmed posture without discarding typed values', async () => {
    const dom = buildLimitsDom();
    const { capacity } = await loadCapacityModule();
    const enabled = document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean };
    enabled.selected = false;
    await capacity.saveSettingsLimitsSettings();
    enabled.selected = true;
    dom.limit.value = '8';
    dom.margin.value = '10';
    await expect(capacity.saveSettingsLimitsSettings()).rejects.toThrow(MARGIN_NOT_BELOW_LIMIT_MESSAGE);
    expect(enabled.selected).toBe(false);
    expect(dom.margin.value).toBe('10');
  });

  it('rejects a nonpositive enabled grid limit before writing either switch', async () => {
    const dom = buildLimitsDom();
    const { capacity, setSetting } = await loadCapacityModule();
    dom.limit.value = '8';
    dom.margin.value = '0.5';
    (document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean }).selected = true;
    (document.querySelector('#settings-grid-import-limit') as HTMLElement & { value: string }).value = '0';
    await expect(capacity.saveSettingsLimitsSettings()).rejects.toThrow('Grid import limit must be positive.');
    expect(setSetting).not.toHaveBeenCalled();
  });
  it('names a typed nonpositive grid limit at the field and holds the save until it is valid', async () => {
    buildLimitsDom();
    const { capacity } = await loadCapacityModule();
    const grid = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    const input = document.querySelector('#settings-grid-import-limit') as HTMLElement & { value: string };
    const hint = document.querySelector('#settings-grid-import-hint') as HTMLElement;
    grid.selected = true;

    input.value = '';
    capacity.refreshPowerLimitControls();
    expect(capacity.isGridImportLimitIncomplete()).toBe(true);
    expect(hint.classList.contains('field__hint--alert')).toBe(false);

    input.value = '0';
    capacity.refreshPowerLimitControls();
    expect(capacity.isGridImportLimitIncomplete()).toBe(true);
    expect(hint.textContent).toBe('Enter a limit above 0 kW. PELS saves it once it is valid.');
    expect(hint.classList.contains('field__hint--alert')).toBe(true);

    input.value = '12';
    capacity.refreshPowerLimitControls();
    expect(capacity.isGridImportLimitIncomplete()).toBe(false);
    expect(hint.classList.contains('field__hint--alert')).toBe(false);
  });

  it('shows an alert when the margin meets or exceeds the peak demand target', async () => {
    const dom = buildLimitsDom();
    const { capacity } = await loadCapacityModule();
    dom.limit.value = '8';
    dom.margin.value = '10';

    capacity.refreshLimitsValidationHints();

    expect(dom.alert.hidden).toBe(false);
    expect(dom.alert.textContent).toBe(MARGIN_NOT_BELOW_LIMIT_MESSAGE);
  });

  it('treats margin equal to the peak demand target as invalid', async () => {
    const dom = buildLimitsDom();
    const { capacity } = await loadCapacityModule();
    dom.limit.value = '8';
    dom.margin.value = '8';

    capacity.refreshLimitsValidationHints();

    expect(dom.alert.hidden).toBe(false);
    expect(dom.alert.textContent).toBe(MARGIN_NOT_BELOW_LIMIT_MESSAGE);
  });

  it('hides the alert once the margin is below the peak demand target', async () => {
    const dom = buildLimitsDom();
    const { capacity } = await loadCapacityModule();
    dom.limit.value = '8';
    dom.margin.value = '10';
    capacity.refreshLimitsValidationHints();
    expect(dom.alert.hidden).toBe(false);

    dom.margin.value = '0.5';
    capacity.refreshLimitsValidationHints();

    expect(dom.alert.hidden).toBe(true);
    expect(dom.alert.textContent).toBe('');
  });

  it('stays quiet while either field is empty or non-numeric', async () => {
    const dom = buildLimitsDom();
    const { capacity } = await loadCapacityModule();
    dom.limit.value = '8';
    dom.margin.value = '';

    capacity.refreshLimitsValidationHints();

    expect(dom.alert.hidden).toBe(true);
  });

  it('blocks the API call and surfaces the alert when saving an invalid pair', async () => {
    const dom = buildLimitsDom();
    const { capacity, setSetting } = await loadCapacityModule();
    dom.limit.value = '8';
    dom.margin.value = '10';

    await expect(capacity.saveSettingsLimitsSettings()).rejects.toThrow(
      MARGIN_NOT_BELOW_LIMIT_MESSAGE,
    );

    expect(setSetting).not.toHaveBeenCalled();
    expect(dom.alert.hidden).toBe(false);
    expect(dom.alert.textContent).toBe(MARGIN_NOT_BELOW_LIMIT_MESSAGE);
  });

  it('clears the alert after loadCapacitySettings restores persisted values', async () => {
    const dom = buildLimitsDom();
    const { capacity } = await loadCapacityModule({
      capacity_limit_kw: 8,
      capacity_margin_kw: 0.5,
    });
    dom.limit.value = '8';
    dom.margin.value = '10';
    capacity.refreshLimitsValidationHints();
    expect(dom.alert.hidden).toBe(false);

    await capacity.loadCapacitySettings();

    expect(dom.alert.hidden).toBe(true);
    expect(dom.limit.value).toBe('8');
    expect(dom.margin.value).toBe('0.5');
  });

  it('loads and saves the Belgian capacity period', async () => {
    const dom = buildLimitsDom();
    const { capacity, setSetting } = await loadCapacityModule({ capacity_period_minutes: 15 });

    await capacity.loadCapacitySettings();
    expect(dom.period.value).toBe('15');
    expect(document.querySelector('#settings-capacity-monthly-peak')?.hasAttribute('hidden')).toBe(false);
    expect(document.querySelector('#settings-capacity-monthly-peak-value')?.textContent).toBe('4.75 kW');
    expect(document.querySelector('#settings-capacity-monthly-peak-note')?.textContent).toContain('not your grid operator');

    dom.period.value = '60';
    await capacity.saveSettingsLimitsSettings();
    expect(setSetting).toHaveBeenCalledWith('capacity_period_minutes', 60);
  });

  it('says the meter reported the month peak when its own value is in use', async () => {
    buildLimitsDom();
    const { capacity } = await loadCapacityModule(
      { capacity_period_minutes: 15 },
      undefined,
      { state: 'recorded', peakKw: 6.8, source: 'meter' },
    );

    await capacity.loadCapacitySettings();
    expect(document.querySelector('#settings-capacity-monthly-peak-value')?.textContent).toBe('6.80 kW');
    expect(document.querySelector('#settings-capacity-monthly-peak-note')?.textContent).toBe('Reported by your meter.');
  });

  it('offers following this month\'s peak with the quarter-hour period, and saves only that switch', async () => {
    buildLimitsDom();
    const { capacity, setSetting } = await loadCapacityModule({ capacity_period_minutes: 15 });

    await capacity.loadCapacitySettings();
    const row = document.querySelector('#settings-capacity-follow-month-peak-row');
    const sw = document.querySelector('#settings-capacity-follow-month-peak') as HTMLElement & { selected: boolean };
    expect(row?.hasAttribute('hidden')).toBe(false);
    expect(sw.selected).toBe(false);

    sw.selected = true;
    sw.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(setSetting.mock.calls).toEqual([['capacity_follow_month_peak', true]]));
  });

  it('says what PELS holds while this month\'s peak is above the peak demand target and followed', async () => {
    buildLimitsDom();
    const { capacity } = await loadCapacityModule(
      { capacity_limit_kw: 4, capacity_margin_kw: 0.2, capacity_period_minutes: 15, capacity_follow_month_peak: true },
      undefined,
      { state: 'recorded', peakKw: 6.4, source: 'tracked' },
    );

    await capacity.loadCapacitySettings();
    expect(document.querySelector('#settings-capacity-reaction-label')?.textContent)
      .toBe('This month PELS holds 6.4 kW, your highest completed quarter so far. The reduction threshold starts each period at');
    expect(document.querySelector('#settings-capacity-reaction')?.textContent).toBe('6.2 kW');
    expect(document.querySelector('#settings-capacity-reaction-note')?.textContent)
      .toBe('(that peak minus the safety margin). Your peak demand target of 4 kW applies again from the 1st of next month.');
    expect(document.querySelector('#settings-capacity-monthly-peak-state')?.hasAttribute('hidden')).toBe(true);
  });

  it('points to the switch while it is off and this month\'s peak is above the peak demand target', async () => {
    buildLimitsDom();
    const { capacity } = await loadCapacityModule(
      { capacity_limit_kw: 4, capacity_margin_kw: 0.2, capacity_period_minutes: 15 },
      undefined,
      { state: 'recorded', peakKw: 6.4, source: 'tracked' },
    );

    await capacity.loadCapacitySettings();
    expect(document.querySelector('#settings-capacity-reaction-label')?.textContent)
      .toBe('PELS starts each period with a reduction threshold of');
    expect(document.querySelector('#settings-capacity-reaction')?.textContent).toBe('3.8 kW');
    const stateLine = document.querySelector('#settings-capacity-monthly-peak-state');
    expect(stateLine?.hasAttribute('hidden')).toBe(false);
    expect(stateLine?.textContent).toBe('Above your peak demand target. Turn on Follow this month’s peak to let devices use it.');
  });

  it('toasts which way the month-peak switch moved', async () => {
    buildLimitsDom();
    const { capacity, showToast } = await loadCapacityModule({ capacity_period_minutes: 15 });

    await capacity.loadCapacitySettings();
    const sw = document.querySelector('#settings-capacity-follow-month-peak') as HTMLElement & { selected: boolean };
    sw.selected = true;
    sw.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('Follow this month’s peak turned on.', 'ok'));
  });

  it('shows a saved month-peak switch, and hides it for the hourly period', async () => {
    buildLimitsDom();
    const { capacity } = await loadCapacityModule({ capacity_follow_month_peak: true });

    await capacity.loadCapacitySettings();
    const sw = document.querySelector('#settings-capacity-follow-month-peak') as HTMLElement & { selected: boolean };
    expect(sw.selected).toBe(true);
    expect(document.querySelector('#settings-capacity-follow-month-peak-row')?.hasAttribute('hidden')).toBe(true);
  });

  it('does not restore stale simulation state when an older limits save finishes last', async () => {
    const dom = buildLimitsDom();
    let releaseLimitWrite!: () => void;
    let markLimitWriteStarted!: () => void;
    const limitWriteStarted = new Promise<void>((resolve) => { markLimitWriteStarted = resolve; });
    const limitWrite = new Promise<void>((resolve) => { releaseLimitWrite = resolve; });
    const { capacity, settingsStore } = await loadCapacityModuleWithWriter(
      {},
      undefined,
      { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      async (key, value, store) => {
        if (key === 'capacity_limit_kw') {
          markLimitWriteStarted();
          await limitWrite;
        }
        store[key] = value;
      },
    );
    await capacity.loadCapacitySettings();
    dom.limit.value = '12';
    dom.margin.value = '0.5';

    const limitsSave = capacity.saveSettingsLimitsSettings();
    await limitWriteStarted;
    await capacity.saveSimulationModeSettings(false);
    releaseLimitWrite();
    await limitsSave;

    const simulation = document.querySelector('#settings-simulation-mode') as HTMLElement & { selected: boolean };
    expect(simulation.selected).toBe(false);
    expect(settingsStore.capacity_dry_run).toBe(false);
    expect(dom.limit.value).toBe('12');
  });

  it('does not restore stale limits when an older simulation save finishes last', async () => {
    const dom = buildLimitsDom();
    let releaseSimulationWrite!: () => void;
    let markSimulationWriteStarted!: () => void;
    const simulationWriteStarted = new Promise<void>((resolve) => { markSimulationWriteStarted = resolve; });
    const simulationWrite = new Promise<void>((resolve) => { releaseSimulationWrite = resolve; });
    const { capacity, settingsStore } = await loadCapacityModuleWithWriter(
      {},
      undefined,
      { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      async (key, value, store) => {
        if (key === 'capacity_dry_run') {
          markSimulationWriteStarted();
          await simulationWrite;
        }
        store[key] = value;
      },
    );
    await capacity.loadCapacitySettings();

    const simulationSave = capacity.saveSimulationModeSettings(false);
    await simulationWriteStarted;
    dom.limit.value = '12';
    dom.margin.value = '0.5';
    await capacity.saveSettingsLimitsSettings();
    releaseSimulationWrite();
    await simulationSave;

    expect(dom.limit.value).toBe('12');
    expect(settingsStore.capacity_limit_kw).toBe(12);
    const simulation = document.querySelector('#settings-simulation-mode') as HTMLElement & { selected: boolean };
    expect(simulation.selected).toBe(false);
  });

  it('keeps Simulation on from Advanced and setup when the operating mode cannot be read', async () => {
    buildLimitsDom();
    const { capacity, settingsStore, setSetting } = await loadCapacityModule();
    await capacity.loadCapacitySettings();
    const { acceptOperatingMode } = await import('../src/ui/operatingMode.ts');
    acceptOperatingMode(null);
    const simulation = document.querySelector('#settings-simulation-mode') as HTMLElement & { selected: boolean };
    simulation.selected = false;
    await expect(capacity.saveSimulationModeSettings()).rejects.toThrow('Home control settings could not be read');
    expect(simulation.selected).toBe(true);
    const validatePreview = vi.fn();
    await expect(capacity.saveSimulationModeSettings(false, validatePreview)).rejects.toThrow('could not be read');
    expect(validatePreview).not.toHaveBeenCalled();
    expect(settingsStore.capacity_dry_run).toBe(true);
    expect(setSetting).not.toHaveBeenCalled();
    await expect(capacity.saveSimulationModeSettings(true)).resolves.toBeUndefined();
  });

  it('keeps Simulation on when Main mode is known but membership is degraded', async () => {
    buildLimitsDom();
    const { capacity, homey, setSetting } = await loadCapacityModule();
    await capacity.loadCapacitySettings();
    homey.__uiState.homes = { configDegraded: true, operatingMode: { mode: 'metered', generation: 0 } };
    const { refreshHomeScope } = await import('../src/ui/homeScope.ts');
    await refreshHomeScope();
    const { readMainOperatingMode } = await import('../src/ui/operatingMode.ts');
    expect(readMainOperatingMode()).toEqual({ mode: 'metered', generation: 0 });
    const simulation = document.querySelector('#settings-simulation-mode') as HTMLElement & { selected: boolean };
    simulation.selected = false;
    await expect(capacity.saveSimulationModeSettings()).rejects.toThrow('could not be read');
    expect(simulation.selected).toBe(true);
    const validatePreview = vi.fn();
    await expect(capacity.saveSimulationModeSettings(false, validatePreview)).rejects.toThrow('could not be read');
    expect(validatePreview).not.toHaveBeenCalled();
    expect(setSetting).not.toHaveBeenCalled();
    await expect(capacity.saveSimulationModeSettings(true)).resolves.toBeUndefined();
  });

  it('puts the Simulation switch back when turning simulation off could not be saved', async () => {
    buildLimitsDom();
    const { capacity, settingsStore } = await loadCapacityModuleWithWriter(
      {},
      undefined,
      { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      async (key, value, store) => {
        if (key === 'capacity_dry_run') throw new Error('write failed');
        store[key] = value;
      },
    );
    await capacity.loadCapacitySettings();
    const simulation = document.querySelector('#settings-simulation-mode') as HTMLElement & { selected: boolean };
    expect(simulation.selected).toBe(true);

    simulation.selected = false;
    await expect(capacity.saveSimulationModeSettings()).rejects.toThrow('write failed');

    expect(settingsStore.capacity_dry_run).toBe(true);
    expect(simulation.selected).toBe(true);
  });

  it('keeps valid Belgian settings visible when the optional peak read fails', async () => {
    const dom = buildLimitsDom();
    const { capacity } = await loadCapacityModule(
      { capacity_period_minutes: 15 },
      new Error('peak read failed'),
    );

    await expect(capacity.loadCapacitySettings()).resolves.toBeUndefined();

    expect(dom.period.value).toBe('15');
    expect(dom.limit.value).toBe('8');
    expect(document.querySelector('#settings-capacity-monthly-peak-value')?.textContent)
      .toBe('Peak unavailable');
  });

  it('keeps legacy settings visible when runtime capacity state is unavailable', async () => {
    const dom = buildLimitsDom();
    const { capacity } = await loadCapacityModule({}, new Error('power read failed'));

    await expect(capacity.loadCapacitySettings()).resolves.toBeUndefined();

    expect(dom.limit.value).toBe('8');
    expect(dom.margin.value).toBe('0.5');
    expect(dom.period.value).toBe('60');
    expect(document.querySelector('#settings-capacity-monthly-peak')?.hasAttribute('hidden')).toBe(true);
  });

});

// The Budget page reads the Limits form through this reader: it never throws and
// never fills in a value the form does not hold.
describe('readPowerLimitFormSettings', () => {
  const loadReader = async () => {
    const dom = buildLimitsDom();
    vi.resetModules();
    const { readPowerLimitFormSettings, readPowerLimitFormView } = await import('../src/ui/powerLimitControls.ts');
    const gridSwitch = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    const gridLimit = document.querySelector('#settings-grid-import-limit') as HTMLElement & { value: string };
    const capacitySwitch = document.querySelector('#settings-capacity-enabled') as HTMLElement & { selected: boolean };
    return { ...dom, readPowerLimitFormSettings, readPowerLimitFormView, gridSwitch, gridLimit, capacitySwitch };
  };

  it('reads the form as power-limit settings', async () => {
    const form = await loadReader();
    form.limit.value = '10';
    form.margin.value = '0.2';
    expect(form.readPowerLimitFormSettings({ kind: 'off' })).toEqual({
      capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' },
      limitKw: 10, marginKw: 0.2, periodMinutes: 60,
    });
    form.capacitySwitch.selected = false;
    form.gridSwitch.selected = true;
    form.gridLimit.value = '7.4';
    expect(form.readPowerLimitFormSettings({ kind: 'off' })).toMatchObject({ capacityEnabled: false, gridImportLimitKw: 7.4 });
    // A 3x25 A fuse carries 17.25 kW, so the 7.4 kW limit still sets the ceiling.
    expect(form.readPowerLimitFormSettings({ kind: 'on', supply: 'three_phase_neutral', amps: 25 })).toMatchObject({
      gridImportLimitKw: 7.4,
      gridImportCeiling: { kind: 'on', limitKw: 7.4, source: 'grid_import_limit' },
    });
    // A 1x10 A fuse carries 2.3 kW and sets the ceiling below the configured limit.
    expect(form.readPowerLimitFormSettings({ kind: 'on', supply: 'one_phase', amps: 10 })).toMatchObject({
      gridImportLimitKw: 7.4,
      gridImportCeiling: { kind: 'on', limitKw: 2.3, source: 'main_fuse' },
    });
  });

  it('answers null, never throws, while a value the settings carry is unreadable', async () => {
    const form = await loadReader();
    expect(form.readPowerLimitFormSettings({ kind: 'off' })).toBeNull();
    form.limit.value = '10';
    form.margin.value = '0.2';
    form.gridSwitch.selected = true;
    form.gridLimit.value = '';
    expect(form.readPowerLimitFormSettings({ kind: 'off' })).toBeNull();
  });

  it('keeps the switch states when a value is unreadable, so a display hides no limit that is on', async () => {
    const form = await loadReader();
    form.limit.value = '10';
    form.margin.value = '0.2';
    form.capacitySwitch.selected = false;
    form.gridSwitch.selected = true;
    form.gridLimit.value = '';
    expect(form.readPowerLimitFormView()).toEqual({
      capacityEnabled: false, gridImportEnabled: true, limitKw: 10, marginKw: 0.2, gridImportLimitKw: null,
    });
  });

  // Setup asks Keep / Change target for the built-in peak demand target; the
  // switches beside it save their own setting and leave that question open.
  it('saves the grid import limit and the peak demand target switch without choosing the built-in target', async () => {
    buildLimitsDom();
    const { capacity, settingsStore } = await loadCapacityModule({ capacity_limit_kw: undefined });
    const { readUnchosenSetupHardCap } = await import('../src/ui/setupPathFacts.ts');
    const { autoSaveCapacityEnabled, autoSaveGridImportLimit } = await import('../src/ui/limitsControlSaves.ts');
    await capacity.loadCapacitySettings();
    const field = (id: string) => document.querySelector(id) as HTMLElement & { value: string; selected: boolean };

    field('#settings-grid-import-enabled').selected = true;
    field('#settings-grid-import-limit').value = '7.4';
    await autoSaveGridImportLimit();
    expect(settingsStore).toMatchObject({ grid_import_enabled: true, grid_import_limit_kw: 7.4 });
    field('#settings-grid-import-enabled').selected = false;
    await autoSaveGridImportLimit();
    expect(settingsStore).toMatchObject({ grid_import_enabled: false, grid_import_limit_kw: 7.4 });

    field('#settings-capacity-enabled').selected = false;
    await autoSaveCapacityEnabled();
    expect(settingsStore.capacity_enabled).toBe(false);
    field('#settings-capacity-enabled').selected = true;
    await autoSaveCapacityEnabled();
    expect(settingsStore.capacity_enabled).toBe(true);

    await capacity.loadStaleDataStatus();
    expect(settingsStore.capacity_limit_kw).toBeUndefined();
    expect(settingsStore.capacity_margin_kw).toBe(0.5);
    expect((document.querySelector('#settings-capacity-choice') as HTMLElement).hidden).toBe(false);
    expect(readUnchosenSetupHardCap()).toEqual({ state: 'unset', runningLimitKw: 10, periodMinutes: 60 });
  });

  it('saves the safety margin alone without choosing the built-in peak demand target', async () => {
    const dom = buildLimitsDom();
    const { capacity, settingsStore, setSetting } = await loadCapacityModule({ capacity_limit_kw: undefined });
    const { readUnchosenSetupHardCap } = await import('../src/ui/setupPathFacts.ts');
    const { autoSaveCapacityMargin } = await import('../src/ui/limitsControlSaves.ts');
    await capacity.loadCapacitySettings();
    setSetting.mockClear();

    dom.margin.value = '0.8';
    await autoSaveCapacityMargin();
    await capacity.loadStaleDataStatus();

    expect(setSetting.mock.calls).toEqual([['capacity_margin_kw', 0.8]]);
    expect(settingsStore.capacity_limit_kw).toBeUndefined();
    expect((document.querySelector('#settings-capacity-choice') as HTMLElement).hidden).toBe(false);
    expect(readUnchosenSetupHardCap()).toEqual({ state: 'unset', runningLimitKw: 10, periodMinutes: 60 });
  });

  it('saves a corrected target and margin pair apart from an incomplete grid import draft', async () => {
    const dom = buildLimitsDom();
    const { capacity, settingsStore, setSetting } = await loadCapacityModule({
      capacity_limit_kw: 4, capacity_margin_kw: 1, grid_import_enabled: false, grid_import_limit_kw: 9,
    });
    const { autoSaveCapacityMargin, autoSaveCapacityTarget } = await import('../src/ui/limitsControlSaves.ts');
    const gridSwitch = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    const gridLimit = document.querySelector('#settings-grid-import-limit') as HTMLElement & { value: string };
    await capacity.loadCapacitySettings();
    setSetting.mockClear();
    gridSwitch.selected = true;
    gridLimit.value = '';

    dom.limit.value = '0.8';
    await autoSaveCapacityTarget();
    expect(settingsStore.capacity_limit_kw).toBe(4);
    expect(dom.limit.value).toBe('0.8');
    expect(dom.alert.hidden).toBe(false);

    dom.margin.value = '0.2';
    await autoSaveCapacityMargin();
    await capacity.loadCapacitySettings();

    expect(settingsStore).toMatchObject({ capacity_limit_kw: 0.8, capacity_margin_kw: 0.2 });
    expect(setSetting.mock.calls).toEqual([['capacity_margin_kw', 0.2], ['capacity_limit_kw', 0.8]]);
    expect(gridSwitch.selected).toBe(true);
    expect(gridLimit.value).toBe('');
    expect(dom.limit.value).toBe('0.8');
    expect(dom.alert.hidden).toBe(true);
  });

  it.each([
    { oldTarget: 4, oldMargin: 1, target: 0.8, margin: 0.2, first: 'capacity_margin_kw', second: 'capacity_limit_kw' },
    { oldTarget: 0.8, oldMargin: 0.2, target: 4, margin: 1, first: 'capacity_limit_kw', second: 'capacity_margin_kw' },
  ])('keeps the peak demand pair valid when either save fails ($first, $second)', async (testCase) => {
    const initialUrl = window.location.href;
    window.history.replaceState(null, '', '?setup=hardCap');
    onTestFinished(() => { window.history.replaceState(null, '', initialUrl); });
    const dom = buildLimitsDom();
    let refused: string | null = testCase.first;
    const { capacity, settingsStore, setSetting } = await loadCapacityModuleWithWriter(
      { capacity_limit_kw: testCase.oldTarget, capacity_margin_kw: testCase.oldMargin }, undefined,
      { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      async (key, value, store) => {
        if (key === refused) throw new Error('Write refused');
        store[key] = value;
        expect(Number(store.capacity_margin_kw)).toBeLessThan(Number(store.capacity_limit_kw));
      },
    );
    const { autoSaveCapacityMargin, autoSaveCapacityTarget } = await import('../src/ui/limitsControlSaves.ts');
    const { waitForSetupSaves } = await import('../src/ui/setupJourneyState.ts');
    const { showToastError } = await import('../src/ui/toast.ts');
    await capacity.loadCapacitySettings();
    setSetting.mockClear();
    dom.limit.value = String(testCase.target);
    dom.margin.value = String(testCase.margin);

    await autoSaveCapacityMargin();
    await expect(waitForSetupSaves()).rejects.toThrow('A setting could not be saved');
    expect(setSetting.mock.calls.map(([key]) => key)).toEqual([testCase.first]);
    expect(settingsStore).toMatchObject({
      capacity_limit_kw: testCase.oldTarget, capacity_margin_kw: testCase.oldMargin,
    });

    setSetting.mockClear();
    refused = testCase.second;
    await autoSaveCapacityTarget();
    expect(setSetting.mock.calls.map(([key]) => key)).toEqual([testCase.first, testCase.second]);
    expect(Number(settingsStore.capacity_margin_kw)).toBeLessThan(Number(settingsStore.capacity_limit_kw));
    expect(showToastError).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: expect.stringContaining('was saved') }), expect.any(String),
    );
    expect(dom.limit.value).toBe(String(testCase.target));
    expect(dom.margin.value).toBe(String(testCase.margin));

    refused = null;
    await autoSaveCapacityMargin();
    await expect(waitForSetupSaves()).resolves.toBeUndefined();
    expect(settingsStore).toMatchObject({ capacity_limit_kw: testCase.target, capacity_margin_kw: testCase.margin });
  });

  it('keeps a typed safety margin and grid import limit for correction when their writes fail', async () => {
    const dom = buildLimitsDom();
    const { capacity, settingsStore } = await loadCapacityModuleWithWriter(
      { grid_import_enabled: true, grid_import_limit_kw: 9 },
      undefined,
      { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      async (key, value, store) => {
        if (key === 'capacity_margin_kw' || key === 'grid_import_limit_kw') throw new Error(`${key} write failed`);
        store[key] = value;
      },
    );
    const { autoSaveCapacityMargin, autoSaveGridImportLimit } = await import('../src/ui/limitsControlSaves.ts');
    await capacity.loadCapacitySettings();
    const grid = document.querySelector('#settings-grid-import-enabled') as HTMLElement & { selected: boolean };
    const gridInput = document.querySelector('#settings-grid-import-limit') as HTMLElement & { value: string };
    expect(grid.selected).toBe(true);

    dom.margin.value = '0.8';
    await autoSaveCapacityMargin();
    gridInput.value = '12';
    await autoSaveGridImportLimit();

    expect(settingsStore.capacity_margin_kw).toBe(0.5);
    expect(settingsStore.grid_import_limit_kw).toBe(9);
    expect(dom.margin.value).toBe('0.8');
    expect(gridInput.value).toBe('12');
    expect(grid.selected).toBe(true);
  });

  it('refuses a safety margin at or above the peak demand target without writing it', async () => {
    const dom = buildLimitsDom();
    const { capacity, settingsStore, setSetting } = await loadCapacityModule({ capacity_limit_kw: undefined });
    const { autoSaveCapacityMargin } = await import('../src/ui/limitsControlSaves.ts');
    await capacity.loadCapacitySettings();
    setSetting.mockClear();

    dom.margin.value = '10';
    await autoSaveCapacityMargin();

    expect(setSetting).not.toHaveBeenCalled();
    expect(settingsStore.capacity_margin_kw).toBe(0.5);
    expect(settingsStore.capacity_limit_kw).toBeUndefined();
    // The field keeps what the owner typed and says why it was not saved.
    expect(dom.margin.value).toBe('10');
    expect(dom.alert.hidden).toBe(false);
    expect(dom.alert.textContent).toBe(MARGIN_NOT_BELOW_LIMIT_MESSAGE);
  });

  it('saves the main fuse without choosing the built-in peak demand target', async () => {
    // Setup offers Set main fuse beside Keep / Change for the built-in target;
    // sizing the fuse must leave that question for the owner to answer.
    buildLimitsDom();
    document.querySelector('form')!.insertAdjacentHTML('beforeend', [
      '<md-switch id="settings-main-fuse-enabled"></md-switch>',
      '<md-filled-select id="settings-main-fuse-supply"></md-filled-select>',
      '<md-filled-text-field id="settings-main-fuse-amps"></md-filled-text-field>',
    ].join(''));
    const { capacity, settingsStore } = await loadCapacityModule({ capacity_limit_kw: undefined });
    const { readUnchosenSetupHardCap } = await import('../src/ui/setupPathFacts.ts');
    await capacity.loadCapacitySettings();
    const field = (id: string) => document.querySelector(id) as HTMLElement & { value: string; selected: boolean };
    field('#settings-main-fuse-enabled').selected = true;
    field('#settings-main-fuse-supply').value = 'three_phase_neutral';
    field('#settings-main-fuse-amps').value = '25';

    const { autoSaveMainFuse } = await import('../src/ui/limitsControlSaves.ts');
    await autoSaveMainFuse();
    await capacity.loadStaleDataStatus();

    expect(settingsStore).toMatchObject({ main_fuse_supply: 'three_phase_neutral', main_fuse_amps: 25 });
    expect(settingsStore.capacity_limit_kw).toBeUndefined();
    expect((document.querySelector('#settings-capacity-choice') as HTMLElement).hidden).toBe(false);
    expect(readUnchosenSetupHardCap()).toEqual({ state: 'unset', runningLimitKw: 10, periodMinutes: 60 });
  });

  it('does not repaint the switch from a half-written fuse while its save is landing', async () => {
    buildLimitsDom();
    document.querySelector('form')!.insertAdjacentHTML('beforeend', [
      '<md-switch id="settings-main-fuse-enabled"></md-switch>',
      '<md-filled-select id="settings-main-fuse-supply"></md-filled-select>',
      '<md-filled-text-field id="settings-main-fuse-amps"></md-filled-text-field>',
    ].join(''));
    let releaseSupply: () => void = () => undefined;
    const { capacity, settingsStore } = await loadCapacityModuleWithWriter({}, undefined, { state: 'recorded', peakKw: 4.75, source: 'tracked' },
      async (key, value, store) => {
        if (key === 'main_fuse_supply') await new Promise<void>((resolve) => { releaseSupply = resolve; });
        store[key] = value;
      });
    const field = (id: string) => document.querySelector(id) as HTMLElement & { value: string; selected: boolean };
    await capacity.loadCapacitySettings();
    field('#settings-main-fuse-enabled').selected = true;
    field('#settings-main-fuse-supply').value = 'three_phase_neutral';
    field('#settings-main-fuse-amps').value = '25';
    const save = capacity.saveSettingsLimitsSettings();
    await vi.waitFor(() => expect(settingsStore.main_fuse_amps).toBe(25));
    await capacity.loadCapacitySettings();
    expect(field('#settings-main-fuse-enabled').selected).toBe(true);
    releaseSupply();
    await save;
    expect(settingsStore.main_fuse_supply).toBe('three_phase_neutral');
    expect(field('#settings-main-fuse-enabled').selected).toBe(true);
  });
});
