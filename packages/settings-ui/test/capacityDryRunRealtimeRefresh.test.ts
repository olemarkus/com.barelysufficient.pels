import { refreshHomeScope } from '../src/ui/homeScope.ts';
import type { CapacityScalarSettings } from '../../contracts/src/capacitySettings.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitHomeyEvent, installHomeyMock, type MockHomeyClient } from './helpers/homeyApiMock.ts';
import { setHomeyClient } from '../src/ui/homey.ts';
import { initRealtimeListeners } from '../src/ui/realtime.ts';
import { registerPlanSurfaceRenderer } from '../src/ui/planSurfaceRefresh.ts';
import { state } from '../src/ui/state.ts';
import { isBelgianHomeOnHourlyPeriod, publishSetupMarket } from '../src/ui/setupPathFacts.ts';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  CAPACITY_PERIOD_MINUTES,
  POWER_SOURCE,
} from '../../shared-domain/src/settings/settingsKeys.ts';
import { loadCapacitySettings, saveCapacityPeriodSettings, saveSimulationModeSettings } from '../src/ui/capacity.ts';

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
    setup(undefined, true, { capacityEnabled: true, gridImportLimitKw: null, limitKw: 10, marginKw: 0.2, periodMinutes: 60, dryRun: false, followMonthPeak: false });

    await loadCapacitySettings();

    expect(state.dryRun).toBe(false);
    expect(renders).toBeGreaterThan(0);
  });

  it('does not materialize retained Main limits during a simulation-only save', async () => {
    setup(undefined, true, { capacityEnabled: true, gridImportLimitKw: null, limitKw: 12, marginKw: 0.4, periodMinutes: 60, dryRun: false, followMonthPeak: false });
    delete homey.__settingsStore[CAPACITY_LIMIT_KW];
    delete homey.__settingsStore[CAPACITY_MARGIN_KW];

    await loadCapacitySettings();
    await refreshHomeScope();
    await saveSimulationModeSettings(false);

    expect(homey.set).not.toHaveBeenCalledWith(CAPACITY_LIMIT_KW, expect.anything(), expect.any(Function));
    expect(homey.set).not.toHaveBeenCalledWith(CAPACITY_MARGIN_KW, expect.anything(), expect.any(Function));
  });

  it('does not materialize the runtime Belgian period during a simulation-only save', async () => {
    setup(undefined, true, { capacityEnabled: true, gridImportLimitKw: null, limitKw: 12, marginKw: 0.4, periodMinutes: 15, dryRun: false, followMonthPeak: false });
    delete homey.__settingsStore[CAPACITY_PERIOD_MINUTES];

    await loadCapacitySettings();
    await refreshHomeScope();
    await saveSimulationModeSettings(false);

    expect(homey.set).not.toHaveBeenCalledWith(CAPACITY_PERIOD_MINUTES, expect.anything(), expect.any(Function));
  });

  it.each([15, 60] as const)('rejects a stale period action (%i) after a tariff is saved', async (period) => {
    const runtimeScalars: CapacityScalarSettings = {
      capacityEnabled: true, gridImportLimitKw: null, limitKw: 10, marginKw: 0.2,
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
    await expect(saveCapacityPeriodSettings(period)).rejects.toThrow('Peak-hours tariffs use hourly averages.');
    expect(homey.set).not.toHaveBeenCalledWith(CAPACITY_PERIOD_MINUTES, expect.anything(), expect.any(Function));
    expect(isBelgianHomeOnHourlyPeriod()).toBe(false);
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
