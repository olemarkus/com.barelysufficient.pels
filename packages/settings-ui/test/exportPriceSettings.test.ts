import { taskPricePeriodsFixture } from './helpers/taskPricePeriodsFixture.ts';
import type { SettingsUiDeviceView } from '../src/ui/state.ts';
import { withDescriptorIdentities } from './helpers/deviceSnapshotFixture.ts';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

// The extra homey exports (callApi/getApiReadModel/primeApiCache/
// getHomeyTimezone) exist for the scheme-change tests below, which import
// the priceConfig orchestrator; Material Web registration is stubbed out so
// the md-* elements stay plain unknown elements with expando props. The mock
// objects are hoisted so `vi.resetModules()` (needed for a fresh priceConfig
// module instance per scheme-change test) keeps handing out the SAME fn
// instances the assertions reference.
const homeyMocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  callApi: vi.fn(),
  getApiReadModel: vi.fn(),
  invalidateApiCache: vi.fn(),
  primeApiCache: vi.fn(),
  getHomeyTimezone: vi.fn(() => 'UTC'),
}));
const toastMocks = vi.hoisted(() => ({
  showToast: vi.fn(),
  showToastError: vi.fn(),
}));
const loggingMocks = vi.hoisted(() => ({
  logSettingsError: vi.fn(),
}));
vi.mock('../src/ui/homey.ts', () => homeyMocks);
vi.mock('../src/ui/toast.ts', () => toastMocks);
vi.mock('../src/ui/logging.ts', () => loggingMocks);
vi.mock('../src/ui/materialWeb.ts', () => ({}));

import { getApiReadModel, getSetting, setSetting } from '../src/ui/homey.ts';
import { showToast, showToastError } from '../src/ui/toast.ts';
import {
  createExportPriceHandlers,
  createExportSourceHandler,
  recoverFromSchemeChangeFailure,
  resolveExportSchemeChangePlan,
  EXPORT_DISABLED_ON_SCHEME_CHANGE_TOAST,
  EXPORT_SHARE_NORMALIZED_TOAST,
  type ExportPriceHandlersContext,
} from '../src/ui/exportPriceSettings.ts';

import { EXPORT_PRICE_SOURCE } from '../../shared-domain/src/settings/settingsKeys.ts';
import { SETTINGS_UI_PRICES_PATH } from '../../contracts/src/settingsUi/paths.ts';
import { type PriceSchemeSetting as PriceScheme } from '../../contracts/src/settingsUi/prices.ts';

const setSettingMock = setSetting as Mock;
const getSettingMock = getSetting as Mock;
const getApiReadModelMock = getApiReadModel as Mock;

type HandlerState = ReturnType<ExportPriceHandlersContext['getState']>;

const buildContext = (overrides: Partial<HandlerState> = {}) => {
  let state: HandlerState = {
    priceScheme: 'norway',
    exportPriceEnabled: false,
    exportPriceSource: 'manual',
    exportSpotFactor: 90,
    exportFixed: -5,
    ...overrides,
  };
  const patchState = vi.fn((patch: Partial<HandlerState>) => {
    state = { ...state, ...patch };
  });
  const rerender = vi.fn();
  const ctx: ExportPriceHandlersContext = {
    getState: () => state,
    patchState,
    rerender,
  };
  return { ctx, patchState, rerender, getState: () => state };
};

beforeEach(() => {
  vi.clearAllMocks();
  setSettingMock.mockResolvedValue(undefined);
});

describe('createExportSourceHandler', () => {
  it("saves the owner's choice and repaints on it", async () => {
    const { ctx, getState } = buildContext({ priceScheme: 'homey' });
    setSettingMock.mockResolvedValue(undefined);

    await createExportSourceHandler(ctx)('homey_energy');

    expect(setSettingMock).toHaveBeenCalledWith(EXPORT_PRICE_SOURCE, 'homey_energy');
    expect(getState().exportPriceSource).toBe('homey_energy');
  });

  it('rolls back when the write fails, so the UI never claims a source PELS is not pricing from', async () => {
    const { ctx, getState } = buildContext({ priceScheme: 'homey' });
    setSettingMock.mockRejectedValue(new Error('offline'));

    await createExportSourceHandler(ctx)('homey_energy');

    expect(getState().exportPriceSource).toBe('manual');
  });

  it('writes nothing when the selection has not changed', async () => {
    const { ctx } = buildContext({ priceScheme: 'homey', exportPriceSource: 'homey_energy' });
    setSettingMock.mockClear();

    await createExportSourceHandler(ctx)('homey_energy');

    expect(setSettingMock).not.toHaveBeenCalled();
  });
});

describe('createExportPriceHandlers — onEnabledChange', () => {
  it('writes the enabled flag BEFORE the spot-share normalization (fail-safe ordering)', async () => {
    const { ctx } = buildContext({ priceScheme: 'flow', exportSpotFactor: 90 });
    await createExportPriceHandlers(ctx).onEnabledChange(true);
    // Enabling on a spot-less scheme normalizes the share to 0, but only after
    // the enabled write landed — a failure mid-sequence must leave the stored
    // share untouched rather than zeroing it under a half-applied toggle.
    expect(setSettingMock.mock.calls).toEqual([
      ['export_price_enabled', true],
      ['export_spot_factor', 0],
    ]);
  });

  it('does not touch the stored spot share on the norway scheme or when disabling', async () => {
    const norway = buildContext({ priceScheme: 'norway', exportSpotFactor: 90 });
    await createExportPriceHandlers(norway.ctx).onEnabledChange(true);
    expect(setSettingMock.mock.calls).toEqual([['export_price_enabled', true]]);

    setSettingMock.mockClear();
    const flowOff = buildContext({ priceScheme: 'flow', exportPriceEnabled: true, exportSpotFactor: 90 });
    await createExportPriceHandlers(flowOff.ctx).onEnabledChange(false);
    expect(setSettingMock.mock.calls).toEqual([['export_price_enabled', false]]);
  });

  it('rolls the optimistic patch back when the write fails so the switch never lies', async () => {
    setSettingMock.mockRejectedValue(new Error('boom'));
    const { ctx, rerender, getState } = buildContext({
      priceScheme: 'flow',
      exportPriceEnabled: false,
      exportSpotFactor: 90,
    });
    await createExportPriceHandlers(ctx).onEnabledChange(true);
    // Nothing persisted (the first write failed), so the pre-call state is
    // restored (enabled stays off, share stays 90) + repaint.
    expect(getState().exportPriceEnabled).toBe(false);
    expect(getState().exportSpotFactor).toBe(90);
    expect(rerender).toHaveBeenCalledTimes(2); // optimistic + rollback
    expect(showToastError).toHaveBeenCalled();
  });

  it('compensates a landed enabled-write when the normalization write fails (rollback succeeds)', async () => {
    // enabled=true lands, factor=0 fails, rollback enabled=false lands.
    setSettingMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('factor write failed'))
      .mockResolvedValueOnce(undefined);
    const { ctx, getState } = buildContext({
      priceScheme: 'flow',
      exportPriceEnabled: false,
      exportSpotFactor: 90,
    });
    await createExportPriceHandlers(ctx).onEnabledChange(true);
    // The compensating write rolled the persisted toggle back to its pre-call
    // value, so showing the pre-call UI state is truthful again.
    expect(setSettingMock.mock.calls).toEqual([
      ['export_price_enabled', true],
      ['export_spot_factor', 0],
      ['export_price_enabled', false],
    ]);
    expect(getState().exportPriceEnabled).toBe(false);
    expect(getState().exportSpotFactor).toBe(90);
    expect(showToastError).toHaveBeenCalled();
  });

  it('shows the state that actually persisted when the compensating rollback also fails', async () => {
    // enabled=true lands, factor=0 fails, rollback enabled=false ALSO fails:
    // persisted = {enabled: true, factor: 90} — the UI must show that, not the
    // pre-call state the store no longer holds.
    setSettingMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('factor write failed'))
      .mockRejectedValueOnce(new Error('rollback write failed'));
    const { ctx, getState, rerender } = buildContext({
      priceScheme: 'flow',
      exportPriceEnabled: false,
      exportSpotFactor: 90,
    });
    await createExportPriceHandlers(ctx).onEnabledChange(true);
    expect(setSettingMock.mock.calls).toEqual([
      ['export_price_enabled', true],
      ['export_spot_factor', 0],
      ['export_price_enabled', false],
    ]);
    expect(getState().exportPriceEnabled).toBe(true);
    expect(getState().exportSpotFactor).toBe(90);
    expect(rerender).toHaveBeenCalledTimes(2); // optimistic + truthful repaint
    expect(showToastError).toHaveBeenCalled();
  });
});

describe('createExportPriceHandlers — numeric saves', () => {
  const field = () => ({ value: '250' });

  it('commits to config state only AFTER the write lands', async () => {
    const { ctx, patchState } = buildContext();
    let patchedAtWriteTime = false;
    setSettingMock.mockImplementation(async () => {
      patchedAtWriteTime = patchState.mock.calls.length > 0;
    });
    await createExportPriceHandlers(ctx).onSpotFactorChange(85, { value: '85' });
    expect(patchedAtWriteTime).toBe(false);
    expect(patchState).toHaveBeenCalledWith({ exportSpotFactor: 85 });
  });

  it('leaves config state untouched and snaps the field back when the write fails', async () => {
    setSettingMock.mockRejectedValue(new Error('boom'));
    const { ctx, patchState, rerender } = buildContext({ exportFixed: -5 });
    const el = { value: '12' };
    await createExportPriceHandlers(ctx).onFixedChange(12, el);
    expect(patchState).not.toHaveBeenCalled();
    // Snap-back writes the stored value onto the element (Preact's retained
    // VDOM won't rewrite an unchanged value prop) before the repaint.
    expect(el.value).toBe('-5');
    expect(rerender).toHaveBeenCalledTimes(1);
    expect(showToastError).toHaveBeenCalled();
  });

  it('rejects out-of-range input before any write and reverts the field', async () => {
    const { ctx, patchState } = buildContext({ exportSpotFactor: 90 });
    const el = field();
    await createExportPriceHandlers(ctx).onSpotFactorChange(250, el);
    expect(setSettingMock).not.toHaveBeenCalled();
    expect(patchState).not.toHaveBeenCalled();
    expect(el.value).toBe('90');
    expect(showToastError).toHaveBeenCalled();
  });
});

describe('resolveExportSchemeChangePlan', () => {
  it('keeps unit-compatible Swedish fixed export and native spot shares', () => {
    expect(resolveExportSchemeChangePlan('homey', 'sweden', true, 0, 0.5, { previous: 'SEK' })).toBe('none');
    expect(resolveExportSchemeChangePlan('sweden', 'homey', true, 0, 0.5, { next: 'EUR' })).toBe('disable_export');
    expect(resolveExportSchemeChangePlan('sweden', 'powerhour', true, 0, 0.5, { next: 'SEK' })).toBe('none');
    expect(resolveExportSchemeChangePlan('sweden', 'norway', true, 100, -0.5)).toBe('disable_export');
    expect(resolveExportSchemeChangePlan('norway', 'sweden', true, 100, 0)).toBe('none');
    expect(resolveExportSchemeChangePlan('sweden', 'flow', true, 100, 0)).toBe('normalize_share');
  });

  // Export on, a 90 % share of spot and a −5 fixed amount.
  const plan = (previous: PriceScheme, next: PriceScheme, enabled = true, spotFactor = 90, fixed = -5) => (
    resolveExportSchemeChangePlan(previous, next, enabled, spotFactor, fixed)
  );

  it('never acts when export pricing is off or the scheme keeps its unit meaning', () => {
    expect(plan('norway', 'norway')).toBe('none');
    expect(plan('flow', 'norway', false)).toBe('none');
  });

  it('disables export when a fixed amount would cross the unit boundary — in either direction', () => {
    // øre/kWh (divisor 100) does not translate into the flow/homey source
    // unit (divisor 1) — the fixed-amount case must turn export off, even
    // when a share is also set.
    expect(plan('norway', 'flow')).toBe('disable_export');
    expect(plan('norway', 'homey', true, 0)).toBe('disable_export');
    // Entering Norway: a source-unit fixed amount (e.g. 0.50 NOK/kWh) must
    // not be re-read as øre/kWh (100× off) — the mirror of the exit case.
    expect(plan('flow', 'norway', true, 0, 0.5)).toBe('disable_export');
  });

  it('normalizes a pure share config (fixed 0) when entering a spot-less scheme only', () => {
    expect(plan('norway', 'flow', true, 90, 0)).toBe('normalize_share');
    // A stale share moving between the two spot-less sources still settles.
    expect(plan('flow', 'homey', true, 90, 0)).toBe('normalize_share');
    // Entering Norway a stored share is meaningful again (a unitless percent
    // of the spot — it crosses the boundary safely): no action.
    expect(plan('flow', 'norway', true, 90, 0)).toBe('none');
  });

  it('does nothing for an already-settled config', () => {
    expect(plan('norway', 'flow', true, 0, 0)).toBe('none');
  });
});

describe('recoverFromSchemeChangeFailure', () => {
  it('skips recovery when a newer selection superseded this call (no clobber)', async () => {
    // A later handleSchemeChange already moved the store/UI to 'homey'; the earlier
    // 'flow' call's failure must not roll anything back to its stale 'norway'.
    const restore = await recoverFromSchemeChangeFailure({
      scheme: 'flow', currentScheme: 'homey', previousScheme: 'norway', schemePersisted: true,
    });
    expect(restore).toBe(false);
    expect(setSettingMock).not.toHaveBeenCalled();
  });

  it('reverts optimistic UI only when the scheme write never landed (no store write)', async () => {
    const restore = await recoverFromSchemeChangeFailure({
      scheme: 'flow', currentScheme: 'flow', previousScheme: 'norway', schemePersisted: false,
    });
    expect(restore).toBe(true); // caller reverts configState.priceScheme…
    expect(setSettingMock).not.toHaveBeenCalled(); // …but the store never changed, so no write
  });

  it('re-persists the previous scheme when it landed but the export follow-up failed', async () => {
    const restore = await recoverFromSchemeChangeFailure({
      scheme: 'flow', currentScheme: 'flow', previousScheme: 'norway', schemePersisted: true,
    });
    expect(restore).toBe(true);
    expect(setSettingMock).toHaveBeenCalledWith('price_scheme', 'norway');
  });
});

describe('Price-aware devices power support (via priceConfig)', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('lists a thermostat without power support, since PELS still applies its price shift', async () => {
    const { state } = await import('../src/ui/state.ts');
    state.latestDevices = withDescriptorIdentities<SettingsUiDeviceView>([
      {
        id: 'unsupported',
        name: 'Unsupported thermostat',
        available: true,
        expectedPowerKw: 1,
        expectedPowerSource: 'default',
        powerCapable: false,
        targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
      },
      {
        id: 'supported',
        name: 'Supported thermostat without sample',
        available: true,
        expectedPowerKw: 1,
        expectedPowerSource: 'default',
        powerCapable: true,
        targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
      },
    ]);
    state.managedMap = { unsupported: true, supported: true };
    const stored: Record<string, unknown> = {
      price_optimization_settings: {
        unsupported: { enabled: true, cheapDelta: 2, expensiveDelta: -1 },
        supported: { enabled: true, cheapDelta: 2, expensiveDelta: -1 },
      },
    };
    getSettingMock.mockImplementation(async (key: string) => stored[key]);
    const { initPriceAwareDevicesView } = await import('../src/ui/priceConfig.ts');
    const surface = document.createElement('div');
    document.body.appendChild(surface);

    await initPriceAwareDevicesView(surface);

    const names = Array.from(surface.querySelectorAll('.price-aware-grid__name'));
    expect(names.map((name) => name.textContent)).toEqual(['Unsupported thermostat', 'Supported thermostat without sample']);
  });
});

describe('handleSchemeChange export transition (via priceConfig)', () => {
  beforeEach(() => {
    // Fresh priceConfig module per test: its config state, surface pointer,
    // and settingsLoaded latch are module-level. The hoisted mocks above keep
    // their identities across the reset.
    vi.resetModules();
  });
  afterEach(() => {
    document.body.replaceChildren();
  });

  const bootPricesView = async (stored: Record<string, unknown>, pricesReadModel: unknown = null) => {
    getSettingMock.mockImplementation(async (key: string) => stored[key]);
    getApiReadModelMock.mockImplementation(async (uri: string) => (
      uri === SETTINGS_UI_PRICES_PATH ? pricesReadModel : null
    ));
    const { initElectricityPricesView } = await import('../src/ui/priceConfig.ts');
    const surface = document.createElement('div');
    document.body.appendChild(surface);
    await initElectricityPricesView(surface);
    return surface;
  };

  // With Material Web registration mocked out, md-filled-text-field is an
  // unknown element, so Preact writes `value` as an attribute rather than a
  // property — read whichever carries it.
  const factorValue = (surface: HTMLElement) => {
    const el = surface.querySelector('#electricity-prices-export-spot-factor') as (HTMLElement & { value?: string }) | null;
    return el?.value ?? el?.getAttribute('value') ?? null;
  };

  const switchScheme = (surface: HTMLElement, scheme: string) => {
    const select = surface.querySelector('#price-source-select') as HTMLElement & { value: string };
    select.value = scheme;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };

  it('updates the setup return action before a navigation status read finishes', async () => {
    const originalUrl = window.location.href;
    window.history.replaceState({}, '', '?page=settings/electricity-prices');
    const surface = await bootPricesView({ price_scheme: 'homey' });
    expect(surface.textContent).not.toContain('Choose what PELS does');
    const finishReads: Array<(value: null) => void> = [];
    getApiReadModelMock.mockImplementation(() => new Promise<null>((resolve) => { finishReads.push(resolve); }));
    window.history.replaceState({}, '', '?page=settings/electricity-prices&setup=prices');
    const { openElectricityPricesView } = await import('../src/ui/priceConfig.ts');
    const opening = openElectricityPricesView();
    expect(surface.textContent).toContain('Choose what PELS does');
    getApiReadModelMock.mockResolvedValue(null);
    finishReads.forEach((finishRead) => finishRead(null));
    await opening;
    window.history.replaceState({}, '', originalUrl);
  });

  it('a failed scheme save leaves the export config untouched (no premature writes or state)', async () => {
    // Stored config: Norway scheme, export enabled, share + fixed set.
    const surface = await bootPricesView({
      price_scheme: 'norway',
      export_price_enabled: true,
      export_spot_factor: 90,
      export_fixed: -5,
    });
    expect(factorValue(surface)).toBe('90');

    // Switch away from Norway while every settings write fails.
    setSettingMock.mockRejectedValue(new Error('save failed'));
    switchScheme(surface, 'flow');
    await vi.waitFor(() => expect(showToastError).toHaveBeenCalled());

    // Neither export follow-up write was attempted (they only run after the
    // scheme save lands) and the config state was never mutated — switching
    // back to Norway must show the untouched stored share, not 0 or off.
    expect(setSettingMock).not.toHaveBeenCalledWith('export_spot_factor', 0);
    expect(setSettingMock).not.toHaveBeenCalledWith('export_price_enabled', false);
    setSettingMock.mockResolvedValue(undefined);
    switchScheme(surface, 'norway');
    await vi.waitFor(() => expect(factorValue(surface)).toBe('90'));
  });

  it('rolls the scheme back when the export-disable follow-up write fails, keeping the stored pair coherent', async () => {
    // Norway + a non-zero fixed export ⇒ leaving Norway plans `disable_export`.
    const surface = await bootPricesView({
      price_scheme: 'norway',
      export_price_enabled: true,
      export_spot_factor: 0,
      export_fixed: -5,
    });

    // The scheme save lands, but the export-disable follow-up write rejects: the
    // store would be left holding the NEW scheme beside an export config still in
    // the OLD (Norway) unit — an incoherent pair.
    setSettingMock.mockImplementation(async (key: string) => {
      if (key === 'export_price_enabled') throw new Error('export write failed');
    });
    switchScheme(surface, 'flow');
    await vi.waitFor(() => expect(showToastError).toHaveBeenCalled());

    const keys = setSettingMock.mock.calls.map((call) => call[0] as string);
    // Forward scheme write landed, the export-disable write was attempted and failed…
    expect(setSettingMock).toHaveBeenCalledWith('price_scheme', 'flow');
    expect(setSettingMock).toHaveBeenCalledWith('export_price_enabled', false);
    // …so the scheme is rolled back to Norway — the value the untouched export
    // config still agrees with — AFTER the failed export write.
    expect(setSettingMock).toHaveBeenCalledWith('price_scheme', 'norway');
    expect(keys.lastIndexOf('price_scheme')).toBeGreaterThan(keys.indexOf('export_price_enabled'));
    // The export config itself is never wiped by the rollback.
    expect(setSettingMock).not.toHaveBeenCalledWith('export_fixed', 0);
  });

  it('leaving norway with a non-zero fixed amount turns export off and keeps the stored numbers', async () => {
    const surface = await bootPricesView({
      price_scheme: 'norway',
      export_price_enabled: true,
      export_spot_factor: 90,
      export_fixed: -5,
    });
    switchScheme(surface, 'flow');
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(EXPORT_DISABLED_ON_SCHEME_CHANGE_TOAST, 'ok'));

    // The disable write runs strictly AFTER the scheme save; the stored
    // numbers are kept inert (no share/fixed writes) so switching back to
    // Norway only needs a re-enable.
    const keys = setSettingMock.mock.calls.map((call) => call[0] as string);
    expect(setSettingMock).toHaveBeenCalledWith('export_price_enabled', false);
    expect(keys.indexOf('price_scheme')).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf('price_scheme')).toBeLessThan(keys.indexOf('export_price_enabled'));
    expect(setSettingMock).not.toHaveBeenCalledWith('export_spot_factor', 0);
    expect(keys).not.toContain('export_fixed');
    // Toggle renders off → the fields are structurally absent.
    await vi.waitFor(() => expect(surface.querySelector('#electricity-prices-export-spot-factor')).toBeNull());
  });

  it('leaving norway with a pure share config normalizes the share to 0 after the scheme save', async () => {
    const surface = await bootPricesView({
      price_scheme: 'norway',
      export_price_enabled: true,
      export_spot_factor: 90,
      export_fixed: 0,
    });
    switchScheme(surface, 'flow');
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(EXPORT_SHARE_NORMALIZED_TOAST, 'ok'));

    const keys = setSettingMock.mock.calls.map((call) => call[0] as string);
    expect(setSettingMock).toHaveBeenCalledWith('export_spot_factor', 0);
    expect(keys.indexOf('price_scheme')).toBeLessThan(keys.indexOf('export_spot_factor'));
    expect(setSettingMock).not.toHaveBeenCalledWith('export_price_enabled', false);
    // Export stays on; the share settles at 0 (disabled fixed-only state).
    await vi.waitFor(() => expect(factorValue(surface)).toBe('0'));
  });

  it('entering norway with a source-unit fixed amount turns export off (mirror of the exit case)', async () => {
    // Flow-entered fixed amount (0.50 in the source unit, divisor 1); read as
    // øre/kWh on Norway it would be 100× off — export must turn off instead,
    // keeping the stored numbers inert.
    const surface = await bootPricesView({
      price_scheme: 'flow',
      export_price_enabled: true,
      export_spot_factor: 0,
      export_fixed: 0.5,
    });
    switchScheme(surface, 'norway');
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(EXPORT_DISABLED_ON_SCHEME_CHANGE_TOAST, 'ok'));

    const keys = setSettingMock.mock.calls.map((call) => call[0] as string);
    expect(setSettingMock).toHaveBeenCalledWith('export_price_enabled', false);
    expect(keys.indexOf('price_scheme')).toBeLessThan(keys.indexOf('export_price_enabled'));
    expect(keys).not.toContain('export_fixed');
    expect(setSettingMock).not.toHaveBeenCalledWith('export_spot_factor', 0);
    // Toggle renders off → the fields are structurally absent.
    await vi.waitFor(() => expect(surface.querySelector('#electricity-prices-export-fixed')).toBeNull());
  });

  it('judges a switch from an assumed source against the source PELS has in force', async () => {
    // Never chosen: the runtime assumed Homey Energy from the hub's country, so
    // the 0.50 was entered in Homey Energy's currency and cannot become øre.
    const surface = await bootPricesView({
      export_price_enabled: true,
      export_spot_factor: 0,
      export_fixed: 0.5,
    }, {
      priceSetup: {
        state: 'resolved',
        setup: {
          source: { scheme: 'homey', basis: { kind: 'hub_location', country: 'NL' } },
          norway: {
            county: { value: '03', chosen: false },
            gridCompany: { kind: 'none' },
            tariffGroup: { value: 'Husholdning', chosen: false },
            pricingModel: { value: 'stromstotte', chosen: false },
            priceArea: { value: 'NO1', chosen: false },
          },
        },
      },
    });
    switchScheme(surface, 'norway');
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(EXPORT_DISABLED_ON_SCHEME_CHANGE_TOAST, 'ok'));

    expect(setSettingMock).toHaveBeenCalledWith('price_scheme', 'norway');
    expect(setSettingMock).toHaveBeenCalledWith('export_price_enabled', false);
  });

  it('writes nothing when it cannot read which source PELS has in force', async () => {
    // Without the runtime's read the page only guesses Norway, and judging the
    // switch against that guess could leave a Homey Energy amount enabled.
    const surface = await bootPricesView({
      export_price_enabled: true,
      export_spot_factor: 0,
      export_fixed: 0.5,
    });
    switchScheme(surface, 'flow');
    await vi.waitFor(() => expect(showToastError).toHaveBeenCalled());

    expect(setSettingMock).not.toHaveBeenCalled();
  });

  const exportSection = (surface: HTMLElement) => surface.querySelector('#electricity-prices-export-section');

  it('shows the export-price config section for a meter-only PV home even with export off', async () => {
    // No managed solar device, export pricing not yet enabled — but the home
    // exhibits material grid export, so the solar gate (resolveHomeExhibitsSolar)
    // must surface the export-price config so the prosumer can set what they earn.
    const { state } = await import('../src/ui/state.ts');
    state.hasManagedSolarDevice = false;
    state.hasExhibitedExport = true;
    const surface = await bootPricesView({ price_scheme: 'norway', export_price_enabled: false });
    expect(exportSection(surface)).not.toBeNull();
  });

  it('hides the export-price config section for a home with neither solar signal (export off)', async () => {
    const { state } = await import('../src/ui/state.ts');
    state.hasManagedSolarDevice = false;
    state.hasExhibitedExport = false;
    const surface = await bootPricesView({ price_scheme: 'norway', export_price_enabled: false });
    expect(exportSection(surface)).toBeNull();
  });

  // A current-hour combined-prices row still carrying an export price AND a
  // divergent planning price (budgetPrice != total) — the exact state right after
  // a user disables export pricing but before combined_prices rebuilds (up to an
  // hour). The live "Right now" export row must read the current enabled
  // setting, not the stale prices. The level is on the import price, so the
  // card never carries a `using your solar` note, divergent planning price or not.
  const bootWithLivePrices = async (exportEnabled: boolean) => {
    const hourMs = 60 * 60 * 1000;
    const startsAt = new Date(Math.floor(Date.now() / hourMs) * hourMs).toISOString();
    const stored: Record<string, unknown> = { price_scheme: 'norway', export_price_enabled: exportEnabled };
    const combinedPrices = { lastFetched: startsAt, prices: [{ startsAt, total: 1, exportPrice: -0.05, budgetPrice: 0.3 }] };
    getSettingMock.mockImplementation(async (key: string) => stored[key]);
    // A live `normal` level makes the card render its `Last fetched` row from the
    // same read that carries the stale prices, so a test can wait for the prices
    // to have landed before asserting what the card leaves out.
    const powerPayload = { status: { state: 'live', status: { priceLevel: 'normal' } } };
    getApiReadModelMock.mockImplementation(async (path: string) => {
      if (path === '/ui_prices') return {
        combinedPrices,
        taskPricePeriods: taskPricePeriodsFixture(combinedPrices),
        priceTimeline: {
          state: 'ready', priceUnit: 'øre/kWh', hasExportPrice: true,
          periods: [{ startsAt, durationMinutes: 60, importPrice: 1, exportPrice: -0.05, level: 'normal' }],
          lines: { average: 1, cheapAtOrBelow: 0.8, expensiveFrom: 1.2 },
        },
      };
      if (path === '/ui_power') return powerPayload;
      return null;
    });
    const { initElectricityPricesView } = await import('../src/ui/priceConfig.ts');
    const surface = document.createElement('div');
    document.body.appendChild(surface);
    await initElectricityPricesView(surface);
    return surface;
  };
  const liveSummary = (surface: HTMLElement) => surface.querySelector('.electricity-prices-live-summary');

  it('shows the live export row, and no solar note, when export pricing is enabled', async () => {
    const surface = await bootWithLivePrices(true);
    await vi.waitFor(() => expect(liveSummary(surface)?.textContent).toContain('Export price'));
    expect(liveSummary(surface)?.textContent).not.toContain('using your solar');
  });

  it('suppresses the live export row when export pricing is off, despite stale prices', async () => {
    const surface = await bootWithLivePrices(false);
    // Same stale prices, but the toggle reads OFF → the gate suppresses it.
    await vi.waitFor(() => expect(liveSummary(surface)?.textContent).toContain('Last fetched'));
    expect(liveSummary(surface)?.textContent).not.toContain('Export price');
  });
});
