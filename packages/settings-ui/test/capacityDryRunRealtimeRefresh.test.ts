import { refreshHomeScope } from '../src/ui/homeScope.ts';
import type { CapacityScalarSettings } from '../../contracts/src/capacitySettings.ts';
import type { CapacityTariffStatus } from '../../contracts/src/capacityTariff.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitHomeyEvent, installHomeyMock, type MockHomeyClient } from './helpers/homeyApiMock.ts';
import { setHomeyClient } from '../src/ui/homey.ts';
import { initRealtimeListeners } from '../src/ui/realtime.ts';
import { registerPlanSurfaceRenderer } from '../src/ui/planSurfaceRefresh.ts';
import { state } from '../src/ui/state.ts';
import { hasActivePeakHoursTarget, isBelgianHomeOnHourlyPeriod, publishSetupMarket } from '../src/ui/setupPathFacts.ts';
import { getShownCapacityTariffStatus } from '../src/ui/capacityTariffControls.ts';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CAPACITY_PERIOD_MINUTES,
  POWER_SOURCE,
  PRICE_SCHEME,
} from '../../shared-domain/src/settings/settingsKeys.ts';
import {
  loadCapacitySettings, loadStaleDataStatus, saveCapacityPeriodSettings, saveSimulationModeSettings,
} from '../src/ui/capacity.ts';

vi.mock('../src/ui/toast.ts', () => ({
  ERROR_DURATION_MS: 6000,
  showToast: vi.fn().mockResolvedValue(undefined),
  showToastError: vi.fn().mockResolvedValue(undefined),
}));

// An external simulation-mode change (a second open WebView, or a Flow) reaches
// the UI as a `settings.set` for `capacity_dry_run`, routed through the realtime
// handler to `loadCapacitySettings`. That path must re-render the Overview so the
// hero decision sentence and device-card "(simulation)" framing flip with the
// banner — not linger stale until the next plan/power push.

const flushAsync = async () => {
  await new Promise((resolve) => { setTimeout(resolve, 0); });
  await new Promise((resolve) => { setTimeout(resolve, 0); });
};

describe('external capacity_dry_run settings.set refreshes the plan surface', () => {
  let homey: MockHomeyClient;
  let renders: number;

  beforeEach(() => {
    document.body.innerHTML = '<div id="plan-redesign-surface"></div>';
    renders = 0;
    // Registering after `initRealtimeListeners` (which imports planRedesign and
    // registers its real doRender) would be overwritten; register the spy in the
    // setup helper instead, after listeners are wired.
  });

  afterEach(() => {
    setHomeyClient(null);
    registerPlanSurfaceRenderer(() => {});
    document.body.innerHTML = '';
  });

  const setup = (
    dryRunSetting: boolean | undefined,
    priorState: boolean,
    runtimeScalars?: CapacityScalarSettings,
    runtimeTariff?: CapacityTariffStatus,
  ) => {
    homey = installHomeyMock({
      settings: {
        ...(dryRunSetting === undefined ? {} : { [CAPACITY_DRY_RUN]: dryRunSetting }),
        [CAPACITY_LIMIT_KW]: 10,
        [CAPACITY_MARGIN_KW]: 0.2,
        [CAPACITY_PERIOD_MINUTES]: 60,
        [POWER_SOURCE]: 'flow',
      },
      ...(runtimeScalars
        ? {
          uiState: {
            power: {
              tracker: null,
              status: { state: 'unavailable', reason: 'no_status_recorded' },
              readings: { state: 'received', lastPowerUpdateMs: 1_700_000_000_000 },
              capacityScalars: { state: 'resolved', scalars: runtimeScalars },
              capacityTariff: runtimeTariff,
              hardCapConfiguration: { state: 'resolved', configured: true },
            },
          },
        }
        : {}),
    });
    setHomeyClient(homey as never);
    state.dryRun = priorState;
    initRealtimeListeners();
    // Register the counting renderer last so it wins over planRedesign's real one.
    registerPlanSurfaceRenderer(() => { renders += 1; });
  };

  it('uses the simulation boot default before any dry-run value has resolved', async () => {
    setup(undefined, false);

    emitHomeyEvent(homey, 'settings.unset', CAPACITY_DRY_RUN);
    await flushAsync();

    expect(state.dryRun).toBe(true);
    expect(renders).toBeGreaterThan(0);
  });

  it('uses the running Main posture after a reload when the persisted key is absent', async () => {
    setup(undefined, true, { capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2, periodMinutes: 60, dryRun: false, followMonthPeak: false });

    await loadCapacitySettings();

    expect(state.dryRun).toBe(false);
    expect(renders).toBeGreaterThan(0);
  });

  it('does not materialize retained Main limits during a simulation-only save', async () => {
    setup(undefined, true, { capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 12, marginKw: 0.4, periodMinutes: 60, dryRun: false, followMonthPeak: false });
    delete homey.__settingsStore[CAPACITY_LIMIT_KW];
    delete homey.__settingsStore[CAPACITY_MARGIN_KW];

    await loadCapacitySettings();
    await refreshHomeScope();
    await saveSimulationModeSettings(false);

    expect(homey.set).not.toHaveBeenCalledWith(CAPACITY_LIMIT_KW, expect.anything(), expect.any(Function));
    expect(homey.set).not.toHaveBeenCalledWith(CAPACITY_MARGIN_KW, expect.anything(), expect.any(Function));
  });

  it('does not materialize the runtime Belgian period during a simulation-only save', async () => {
    setup(undefined, true, { capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 12, marginKw: 0.4, periodMinutes: 15, dryRun: false, followMonthPeak: false });
    delete homey.__settingsStore[CAPACITY_PERIOD_MINUTES];

    await loadCapacitySettings();
    await refreshHomeScope();
    await saveSimulationModeSettings(false);

    expect(homey.set).not.toHaveBeenCalledWith(CAPACITY_PERIOD_MINUTES, expect.anything(), expect.any(Function));
  });

  it('rejects a stale 15-minute action after a tariff is saved', async () => {
    const runtimeScalars: CapacityScalarSettings = {
      capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2,
      periodMinutes: 60, dryRun: true, followMonthPeak: false,
    };
    setup(true, true, runtimeScalars);
    publishSetupMarket({ state: 'resolved', country: 'BE' });
    await loadCapacitySettings();
    expect(isBelgianHomeOnHourlyPeriod()).toBe(true);
    // Another view saves a tariff before this view receives the settings event.
    runtimeScalars.capacityTariff = {
      kind: 'peakHours', companyOrgNo: '123456-7890', tariffName: 'Peak tariff', peakLimitKw: 3,
    };
    await expect(saveCapacityPeriodSettings(15)).rejects.toThrow('Peak-hours tariffs use hourly averages.');
    expect(homey.set).not.toHaveBeenCalledWith(CAPACITY_PERIOD_MINUTES, expect.anything(), expect.any(Function));
    expect(isBelgianHomeOnHourlyPeriod()).toBe(false);
  });

  it('allows an hourly period save with a saved peak-hours tariff', async () => {
    setup(true, true, {
      capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2,
      periodMinutes: 60, dryRun: true, followMonthPeak: false,
      capacityTariff: { kind: 'peakHours', companyOrgNo: '123456-7890', tariffName: 'Peak tariff', peakLimitKw: 3 },
    });
    homey.__settingsStore[CAPACITY_PERIOD_MINUTES] = 15;

    await saveCapacityPeriodSettings(60);

    expect(homey.set).toHaveBeenCalledWith(CAPACITY_PERIOD_MINUTES, 60, expect.any(Function));
  });

  it('retires the peak-hours status and setup fact when the source leaves Sweden', async () => {
    const selection = {
      kind: 'peakHours', companyOrgNo: '123456-7890', tariffName: 'Peak tariff', peakLimitKw: 3,
    } as const;
    setup(true, true, {
      capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2,
      periodMinutes: 60, dryRun: true, followMonthPeak: false, capacityTariff: selection,
    }, {
      kind: 'peakHours', selection, currentLimitKw: 3, nextTransition: null,
      coverage: { kind: 'covered', endsAtMs: 1_800_000_000_000 },
      peakHoursDescription: 'Weekdays, 07:00–20:00', tariffNameListed: true,
    });
    homey.__settingsStore[PRICE_SCHEME] = 'sweden';
    await loadCapacitySettings();
    expect(getShownCapacityTariffStatus()?.kind).toBe('peakHours');
    expect(hasActivePeakHoursTarget()).toBe(true);

    // The setting notification can arrive ahead of the new runtime power read.
    homey.__settingsStore[PRICE_SCHEME] = 'homey';
    emitHomeyEvent(homey, 'settings.set', PRICE_SCHEME);
    await flushAsync();
    await loadStaleDataStatus();

    expect(getShownCapacityTariffStatus()?.kind).toBe('none');
    expect(hasActivePeakHoursTarget()).toBe(false);
  });

  it('re-renders when simulation flips off in another WebView', async () => {
    setup(false, true); // the setting is now off; this UI still thinks it is on
    emitHomeyEvent(homey, 'settings.set', CAPACITY_DRY_RUN);
    await flushAsync();
    expect(state.dryRun).toBe(false);
    expect(renders).toBeGreaterThan(0);
  });

  it('does not re-render when the dry-run value is unchanged', async () => {
    setup(true, true); // the setting is on; this UI already has it on
    emitHomeyEvent(homey, 'settings.set', CAPACITY_DRY_RUN);
    await flushAsync();
    expect(state.dryRun).toBe(true);
    expect(renders).toBe(0);
  });

  // The Homey bridge types event arguments as `unknown[]`, so a settings event can arrive
  // carrying anything at all. The WebView seam drops a non-string key instead of letting it
  // reach the router, where every downstream comparison would silently miss.
  it('ignores a settings event whose key is not a string', async () => {
    setup(false, true); // the setting is off; this UI still thinks it is on
    emitHomeyEvent(homey, 'settings.set', undefined);
    emitHomeyEvent(homey, 'settings.set', { key: CAPACITY_DRY_RUN });
    await flushAsync();
    expect(state.dryRun).toBe(true);
    expect(renders).toBe(0);
  });

  it('keeps the runtime last-good posture when the setting is cleared externally', async () => {
    setup(false, false);
    emitHomeyEvent(homey, 'settings.set', CAPACITY_DRY_RUN);
    await flushAsync();
    delete homey.__settingsStore[CAPACITY_DRY_RUN];

    emitHomeyEvent(homey, 'settings.unset', CAPACITY_DRY_RUN);
    await flushAsync();

    expect(state.dryRun).toBe(false);
    expect(renders).toBe(0);
  });
});
