import { CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY } from '../../packages/shared-domain/src/settings/continuousBatteryPlan';
import { APPLIANCE_SETTINGS } from '../../packages/shared-domain/src/settings/applianceSettings';
import type { Mock } from 'vitest';
import { createSettingsHandler, type SettingsHandlerDeps } from '../../lib/utils/settingsHandlers';
import { settingsHandlerDepsDouble } from '../helpers/settingsHandlerDepsDouble';
import { createTemperatureControlFencedActuator } from '../../lib/actuator/temperatureControlFence';
import {
  BUDGET_EXEMPT_DEVICES,
  CAPACITY_DRY_RUN,
  CAPACITY_ENABLED,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  COMBINED_PRICES,
  DAILY_BUDGET_ENABLED,
  DAILY_BUDGET_KWH,
  DAILY_BUDGET_RESET,
  BATTERY_CONTROL_DEVICES,
  DEBUG_LOGGING_TOPICS,
  DEVICE_EXPECTED_POWER_OVERRIDES,
  DEVICE_HOME_ASSIGNMENTS,
  DEVICE_DRIVER_OVERRIDES,
  DEVICE_START_POLICIES,
  DEVICE_TARGET_POWER_CONFIGS,
  GRID_IMPORT_ENABLED,
  GRID_IMPORT_LIMIT_KW,
  HOMEY_ENERGY_METER_DEVICE_ID,
  HOMES_CONFIG,
  MANAGED_DEVICES,
  OVERSHOOT_BEHAVIORS,
  PRICE_OPTIMIZATION_SETTINGS,
  SWEDEN_TARIFF,
  SWEDEN_PRICE_AREA,
  SWEDEN_PROVIDER_SURCHARGE,
  RESPECT_EXTERNAL_OFF_DEVICES,
  TEMPERATURE_CONTROL_DISABLED_DEVICES,
  WEATHER_ADVISOR_SETTINGS,
} from '../../lib/utils/settingsKeys';
import { captureLogger } from '../utils/loggerCapture';

const {
  settingsLoggerDebug, settingsLoggerInfo, settingsLoggerWarn, settingsLoggerError,
} = vi.hoisted(() => ({
  settingsLoggerDebug: vi.fn(),
  settingsLoggerInfo: vi.fn(),
  settingsLoggerWarn: vi.fn(),
  settingsLoggerError: vi.fn(),
}));

vi.mock('../../lib/logging/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/logging/logger')>();
  return {
    ...actual,
    getLogger: (component: string) => (
      component === 'settings'
        ? {
          debug: settingsLoggerDebug,
          info: settingsLoggerInfo,
          warn: settingsLoggerWarn,
          error: settingsLoggerError,
        }
        : actual.getLogger(component)
    ),
  };
});

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const expectedForcedDailyBudgetPersist = { forcePlanRebuild: true, persistReason: 'manual' };

const buildDeps = settingsHandlerDepsDouble;

describe('createSettingsHandler', () => {
  beforeEach(() => {
    settingsLoggerDebug.mockClear();
    settingsLoggerInfo.mockClear();
    settingsLoggerWarn.mockClear();
    settingsLoggerError.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores unknown keys', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler('unknown_key');

    expect(deps.loadCapacitySettings).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('re-reads a carried capacity key only when the write dedupe skipped its handler', async () => {
    const deps = buildDeps();
    vi.mocked(deps.homey.settings.get).mockImplementation((key: string) => (key === 'grid_import_limit_kw' ? 3.3 : undefined));
    const handler = createSettingsHandler(deps);

    await handler('grid_import_limit_kw');
    expect(deps.noteCapacitySettingWritten).toHaveBeenCalledWith('grid_import_limit_kw');
    expect(deps.loadCapacitySettings).toHaveBeenCalledTimes(1);
    expect(deps.recoverCapacitySettingsAfterSkippedWrite).not.toHaveBeenCalled();

    // The same value again: the dedupe skips the handler, so its reload never runs.
    await handler('grid_import_limit_kw');
    expect(deps.noteCapacitySettingWritten).toHaveBeenCalledTimes(2);
    expect(deps.loadCapacitySettings).toHaveBeenCalledTimes(1);
    expect(deps.recoverCapacitySettingsAfterSkippedWrite).toHaveBeenCalledWith('grid_import_limit_kw');
  });

  it('runs the appliance tick on an appliance settings write, and rebuilds no plan', async () => {
    const deps = buildDeps();
    vi.mocked(deps.homey.settings.get).mockImplementation((key: string) => (
      key === APPLIANCE_SETTINGS ? { dw: { enabled: false } } : undefined
    ));
    const handler = createSettingsHandler(deps);

    await handler(APPLIANCE_SETTINGS);

    expect(deps.onApplianceSettingsObserved).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('fetches prices when the owner changes price source', async () => {
    // A new source has nothing mirrored yet — on Homey Energy the price
    // formula and the feed-in terms both arrive by fetch. Rebuilding alone
    // would leave the home unpriced until the next three-hourly refresh.
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler('price_scheme');

    expect(deps.priceService.refreshSpotPrices).toHaveBeenCalledWith(true);
  });

  it('resolves the Swedish tariff before recomputing capacity and prices', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);
    await handler(SWEDEN_TARIFF);
    expect(deps.syncGridTariffSelection).toHaveBeenCalledTimes(1);
    expect(deps.priceService.updateCombinedPrices).toHaveBeenCalledTimes(1);
    expect(deps.priceService.refreshSpotPrices).not.toHaveBeenCalled();
    expect(vi.mocked(deps.syncGridTariffSelection).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deps.priceService.updateCombinedPrices).mock.invocationCallOrder[0]);
  });

  it('recombines before fetching a new Swedish area and when the markup changes', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);
    await handler(SWEDEN_PRICE_AREA);
    expect(deps.priceService.updateCombinedPrices).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.priceService.updateCombinedPrices).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deps.priceService.refreshSpotPrices).mock.invocationCallOrder[0]);
    await handler(SWEDEN_PROVIDER_SURCHARGE);
    expect(deps.priceService.updateCombinedPrices).toHaveBeenCalledTimes(3);
    expect(deps.priceService.refreshSpotPrices).toHaveBeenCalledTimes(1);
  });

  it('fetches Homey terms when the owner changes export price source', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler('export_price_source');

    expect(deps.priceService.refreshSpotPrices).toHaveBeenCalledWith(true);
  });

  it.each(['mode_device_targets', 'operating_mode'])('replans %s once without refreshing devices', async (key) => {
    const deps = buildDeps();
    vi.mocked(deps.homey.settings.get).mockReturnValue(key === 'operating_mode' ? 'Away' : { Away: { heater: 18 } });
    const handler = createSettingsHandler(deps);

    await handler(key);
    await handler(key);

    expect(deps.refreshTargetDevicesSnapshot).not.toHaveBeenCalled();
    expect(deps.loadCapacitySettings).toHaveBeenCalledBefore(vi.mocked(deps.persistFilledModeTargets));
    expect(deps.persistFilledModeTargets).toHaveBeenCalledBefore(vi.mocked(deps.rebuildPlanFromCache));
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledExactlyOnceWith('mode_targets');
    expect(deps.rebuildHomeRuntimePlansForModeChange).toHaveBeenCalledTimes(1);
  });

  it('rebuilds every home\'s plan when any device\'s override key is written', async () => {
    const rebuildAllHomeRuntimePlansForDeviceControlChange = vi.fn();
    const deps = buildDeps({ rebuildAllHomeRuntimePlansForDeviceControlChange });
    const handler = createSettingsHandler(deps);

    await handler('device_override.heater-1');

    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith('device_override.');
    expect(rebuildAllHomeRuntimePlansForDeviceControlChange).toHaveBeenCalledTimes(1);
  });

  it('does not rebuild when a device override is written again with the same temperature', async () => {
    const store = new Map<string, unknown>();
    const settings = {
      get: (key: string) => store.get(key) ?? null,
      set: (key: string, value: unknown) => { store.set(key, value); },
    };
    const rebuildAllHomeRuntimePlansForDeviceControlChange = vi.fn();
    const deps = buildDeps({
      homey: { settings } as unknown as SettingsHandlerDeps['homey'],
      rebuildAllHomeRuntimePlansForDeviceControlChange,
    });
    const handler = createSettingsHandler(deps);
    const write = async (targetC: number) => {
      store.set('device_override.heater-1', {
        untilMs: Date.now() + 10 * 60_000, setting: { type: 'temperature', targetC },
      });
      await handler('device_override.heater-1');
    };

    await write(24.5);
    await write(24.5);
    await write(24.5);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(1);

    await write(20.5);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(2);
    expect(rebuildAllHomeRuntimePlansForDeviceControlChange).toHaveBeenCalledTimes(2);
  });

  it('replans an overshoot behavior update from cached observations and fans it out to sub-homes', async () => {
    const rebuildHomeRuntimePlansForModeChange = vi.fn();
    const deps = buildDeps({ rebuildHomeRuntimePlansForModeChange });
    const handler = createSettingsHandler(deps);

    await handler(OVERSHOOT_BEHAVIORS);

    expect(deps.loadCapacitySettings).toHaveBeenCalledBefore(vi.mocked(deps.rebuildPlanFromCache));
    expect(deps.refreshTargetDevicesSnapshot).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(OVERSHOOT_BEHAVIORS);
    expect(rebuildHomeRuntimePlansForModeChange).toHaveBeenCalledTimes(1);
  });

  it('refreshes all plan views when temperature control is disabled for a device', async () => {
    const rebuildAllHomeRuntimePlansForDeviceControlChange = vi.fn();
    const deps = buildDeps({ rebuildAllHomeRuntimePlansForDeviceControlChange });
    const handler = createSettingsHandler(deps);

    await handler(TEMPERATURE_CONTROL_DISABLED_DEVICES);

    expect(deps.loadCapacitySettings).toHaveBeenCalledTimes(1);
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(
      TEMPERATURE_CONTROL_DISABLED_DEVICES,
    );
    expect(rebuildAllHomeRuntimePlansForDeviceControlChange).toHaveBeenCalledTimes(1);
  });

  it('fans an expected-power override out to sub-home plans, after re-reading it', async () => {
    // The map is keyed on device, not on meter area, so a device living in an
    // initialized sub-home is replanned only by that home's runtime.
    const rebuildAllHomeRuntimePlansForDeviceControlChange = vi.fn();
    const deps = buildDeps({ rebuildAllHomeRuntimePlansForDeviceControlChange });
    const handler = createSettingsHandler(deps);

    await handler(DEVICE_EXPECTED_POWER_OVERRIDES);

    expect(deps.reloadExpectedPowerOverrides).toHaveBeenCalledTimes(1);
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(
      DEVICE_EXPECTED_POWER_OVERRIDES,
    );
    expect(rebuildAllHomeRuntimePlansForDeviceControlChange).toHaveBeenCalledTimes(1);
  });

  it('fans a "leave off" opt-in change out to sub-home plans, after releasing de-opted holds', async () => {
    // The hold store is shared by every home, so a held device in a meter area
    // is replanned only by that area's runtime.
    const calls: string[] = [];
    const deps = buildDeps({
      releaseDeOptedExternalOffHolds: vi.fn(() => { calls.push('release'); }),
      rebuildPlanFromCache: vi.fn(async () => { calls.push('main'); }),
      rebuildAllHomeRuntimePlansForDeviceControlChange: vi.fn(() => { calls.push('areas'); }),
    });
    const handler = createSettingsHandler(deps);

    await handler(RESPECT_EXTERNAL_OFF_DEVICES);

    expect(calls).toEqual(['release', 'main', 'areas']);
    expect(deps.refreshTargetDevicesSnapshot).not.toHaveBeenCalled();
  });

  it('fans a start-policy change out to sub-home plans, after refreshing the charging installation', async () => {
    const calls: string[] = [];
    const deps = buildDeps({
      loadCapacitySettings: vi.fn(() => { calls.push('load'); }),
      refreshTargetDevicesSnapshot: vi.fn(async () => { calls.push('snapshot'); }),
      rebuildPlanFromCache: vi.fn(async () => { calls.push('main'); }),
      rebuildAllHomeRuntimePlansForDeviceControlChange: vi.fn(() => { calls.push('areas'); }),
    });
    const handler = createSettingsHandler(deps);

    await handler(DEVICE_START_POLICIES);

    expect(calls).toEqual(['load', 'snapshot', 'main', 'areas']);
  });

  it('publishes the setpoint command fence before a parked settings queue drains', async () => {
    let releaseRefresh: (() => void) | undefined;
    const parkedRefresh = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let temperatureControlDisabled = false;
    const deps = buildDeps({
      refreshTargetDevicesSnapshot: vi.fn(() => parkedRefresh),
      onTemperatureControlPolicyObserved: vi.fn(() => { temperatureControlDisabled = true; }),
    });
    const handler = createSettingsHandler(deps);
    const parkedWrite = handler(DEVICE_DRIVER_OVERRIDES);
    await flushMicrotasks();
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(1);

    const apply = vi.fn(async () => ({ requested: false as const, reason: 'command_unavailable' as const }));
    const actuator = createTemperatureControlFencedActuator(
      {
        apply,
        canTurnOnDevice: () => true,
        resolveTemperatureTarget: (_deviceId, desired) => desired,
      },
      { temperatureControlPolicyState: 'resolved', isTemperatureControlDisabled: () => temperatureControlDisabled },
      { descriptor: () => undefined },
      { allowsTarget: () => true, hasTemperatureHold: () => false },
    );
    const temperatureToggle = handler(TEMPERATURE_CONTROL_DISABLED_DEVICES);

    expect(deps.onTemperatureControlPolicyObserved).toHaveBeenCalledTimes(1);
    await expect(actuator.apply({
      kind: 'target', deviceId: 'thermostat', target: 'temperature', purpose: 'plan', value: 18,
    })).resolves.toEqual({ requested: false, reason: 'command_unavailable' });
    // Only the setpoint is fenced: the step axis is untouched by this setting
    // and reaches the base actuator.
    await expect(actuator.apply({
      kind: 'step',
      deviceId: 'thermostat',
      profile: { steps: [{ id: 'off', planningPowerW: 0 }] },
      desiredStepId: 'off',
      planningPowerW: 0,
      planningCurrentA: 0,
    })).resolves.toEqual({ requested: false, reason: 'command_unavailable' });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: 'step' }));

    releaseRefresh?.();
    await Promise.all([parkedWrite, temperatureToggle]);
  });

  it('still replans when writing a missing mode target fails', async () => {
    const deps = buildDeps({
      persistFilledModeTargets: () => { throw new Error('write failed'); },
    });
    const handler = createSettingsHandler(deps);

    await handler('mode_device_targets');

    expect(settingsLoggerError).toHaveBeenCalledWith(expect.objectContaining({ event: 'mode_target_fill_failed' }));
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledExactlyOnceWith('mode_targets');
    expect(deps.rebuildHomeRuntimePlansForModeChange).toHaveBeenCalledTimes(1);
  });

  it('reloads capacity settings and updates the overhead token', async () => {
    // Nothing mirrors the capacity scalars any more: reloading the store IS the
    // propagation, so the handler's job is the reload plus its side effects.
    const deps = buildDeps({
      getCapacitySettings: vi.fn().mockReturnValue({ limitKw: 12, marginKw: 0.5, periodMinutes: 60 }),
    });
    const handler = createSettingsHandler(deps);

    await handler(CAPACITY_LIMIT_KW);

    expect(deps.loadCapacitySettings).toHaveBeenCalled();
    expect(deps.updateOverheadToken).toHaveBeenCalledWith(0.5);
    expect(deps.updateDailyBudgetState).toHaveBeenCalledWith(expectedForcedDailyBudgetPersist);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalled();
  });

  it.each([CAPACITY_ENABLED, GRID_IMPORT_ENABLED, GRID_IMPORT_LIMIT_KW])(
    'replans the daily budget when %s moves the planning ceiling',
    async (key) => {
      // The daily budget's hours are capped by the planning ceiling these switches
      // move; leaving the day on its old caps would keep shaping it against a
      // Capacity limit that was just switched off.
      const deps = buildDeps();
      const handler = createSettingsHandler(deps);

      await handler(key);

      expect(deps.loadCapacitySettings).toHaveBeenCalled();
      expect(deps.updateDailyBudgetState).toHaveBeenCalledWith(expectedForcedDailyBudgetPersist);
      expect(deps.rebuildPlanFromCache).toHaveBeenCalled();
    },
  );

  it('reloads capacity settings, refreshes snapshot, and rebuilds when device driver overrides change', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler(DEVICE_DRIVER_OVERRIDES);

    expect(deps.loadCapacitySettings).toHaveBeenCalled();
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(DEVICE_DRIVER_OVERRIDES);
  });

  it('reloads capacity settings, refreshes snapshot, and rebuilds when target power configs change', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler(DEVICE_TARGET_POWER_CONFIGS);

    expect(deps.loadCapacitySettings).toHaveBeenCalled();
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(DEVICE_TARGET_POWER_CONFIGS);
  });

  it('wakes a price-only home when its first battery schedule or control grant changes', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);
    await handler(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, 'price_only');
    vi.mocked(deps.rebuildPlanFromCache).mockClear();
    await handler(BATTERY_CONTROL_DEVICES);
    expect(deps.applyBatteryControlSettings).toHaveBeenCalledBefore(vi.mocked(deps.rebuildPlanFromCache));
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(BATTERY_CONTROL_DEVICES, 'price_only');
  });

  it('replans a device price adjustment from cached observations', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler(PRICE_OPTIMIZATION_SETTINGS);

    expect(deps.priceService.loadPriceOptimizationSettings).toHaveBeenCalledBefore(vi.mocked(deps.rebuildPlanFromCache));
    expect(deps.refreshTargetDevicesSnapshot).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(PRICE_OPTIMIZATION_SETTINGS);
  });

  it('logs when a refresh snapshot fails', async () => {
    const deps = buildDeps({
      refreshTargetDevicesSnapshot: vi.fn().mockRejectedValue(new Error('fail')),
    });
    const handler = createSettingsHandler(deps);

    await handler(TEMPERATURE_CONTROL_DISABLED_DEVICES);

    expect(settingsLoggerError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'settings_snapshot_refresh_failed',
      reasonCode: 'temperature_control_disabled_change',
    }));
  });

  it('logs handler failures and continues', async () => {
    const deps = buildDeps({
      rebuildPlanFromCache: vi.fn().mockRejectedValue(new Error('fail')),
    });
    const handler = createSettingsHandler(deps);

    await handler('capacity_priorities');

    expect(settingsLoggerError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'settings_handler_failed',
      settingKey: 'capacity_priorities',
    }));
  });

  it('handles debug logging toggle keys', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler('debug_logging_enabled');
    await handler(DEBUG_LOGGING_TOPICS);

    expect(deps.updateDebugLoggingEnabled).toHaveBeenCalledTimes(2);
  });

  it('reloads the weather collector when its settings blob changes', async () => {
    const reloadWeatherAdvisor = vi.fn();
    const deps = buildDeps({ reloadWeatherAdvisor });
    const handler = createSettingsHandler(deps);

    await handler(WEATHER_ADVISOR_SETTINGS);

    expect(reloadWeatherAdvisor).toHaveBeenCalledTimes(1);
  });

  it('recomputes combined prices when price threshold changes', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler('price_threshold_percent');

    expect(deps.priceService.updateCombinedPrices).toHaveBeenCalled();
    expect(deps.updateDailyBudgetState).toHaveBeenCalledWith(expectedForcedDailyBudgetPersist);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalled();
  });

  it('recomputes combined prices when minimum price difference changes', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler('price_min_diff_ore');

    expect(deps.priceService.updateCombinedPrices).toHaveBeenCalled();
    expect(deps.updateDailyBudgetState).toHaveBeenCalledWith(expectedForcedDailyBudgetPersist);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalled();
  });

  it('recomputes combined prices when an export-price setting changes', async () => {
    const enabledDeps = buildDeps();
    await createSettingsHandler(enabledDeps)('export_price_enabled');
    expect(enabledDeps.priceService.updateCombinedPrices).toHaveBeenCalled();
    expect(enabledDeps.rebuildPlanFromCache).toHaveBeenCalled();

    const factorDeps = buildDeps();
    await createSettingsHandler(factorDeps)('export_spot_factor');
    expect(factorDeps.priceService.updateCombinedPrices).toHaveBeenCalled();

    const fixedDeps = buildDeps();
    await createSettingsHandler(fixedDeps)('export_fixed');
    expect(fixedDeps.priceService.updateCombinedPrices).toHaveBeenCalled();
  });

  it('recomputes combined prices when provider surcharge changes', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler('provider_surcharge');

    expect(deps.priceService.updateCombinedPrices).toHaveBeenCalled();
    expect(deps.updateDailyBudgetState).toHaveBeenCalledWith(expectedForcedDailyBudgetPersist);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalled();
  });

  it('skips repeated no-op writes for deduped settings keys', async () => {
    const deps = buildDeps();
    deps.homey.settings.get = vi.fn().mockReturnValue(25);
    const handler = createSettingsHandler(deps);

    await handler('price_threshold_percent');
    await handler('price_threshold_percent');

    expect(deps.priceService.updateCombinedPrices).toHaveBeenCalledTimes(1);
    expect(deps.updateDailyBudgetState).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(1);
  });

  it('processes deduped settings keys again when value changes', async () => {
    const deps = buildDeps();
    let value = 25;
    deps.homey.settings.get = vi.fn(() => value);
    const handler = createSettingsHandler(deps);

    await handler('price_threshold_percent');
    value = 30;
    await handler('price_threshold_percent');

    expect(deps.priceService.updateCombinedPrices).toHaveBeenCalledTimes(2);
    expect(deps.updateDailyBudgetState).toHaveBeenCalledTimes(2);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(2);
  });

  it('processes an unset arriving while the previous override refresh awaits', async () => {
    let releaseRefresh!: () => void;
    const parkedRefresh = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const manual = { 'dev-1': { kw: 1.337, ts: 12345 } };
    let stored: unknown = manual;
    const acceptedReads: unknown[] = [];
    const deps = buildDeps({
      reloadExpectedPowerOverrides: vi.fn(() => { acceptedReads.push(stored); }),
      refreshTargetDevicesSnapshot: vi.fn()
        .mockResolvedValue(undefined)
        .mockImplementationOnce(() => parkedRefresh),
    });
    deps.homey.settings.get = vi.fn(() => stored);
    const handler = createSettingsHandler(deps);

    const firstWrite = handler(DEVICE_EXPECTED_POWER_OVERRIDES);
    await flushMicrotasks();
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(1);

    stored = null;
    const unset = handler(DEVICE_EXPECTED_POWER_OVERRIDES);
    releaseRefresh();
    await Promise.all([firstWrite, unset]);

    expect(acceptedReads).toEqual([manual, null]);
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(2);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(2);
  });

  it('retries an unchanged setting after its handler failed', async () => {
    const deps = buildDeps({
      reloadExpectedPowerOverrides: vi.fn().mockImplementationOnce(() => {
        throw new Error('Override reload failed');
      }),
    });
    deps.homey.settings.get = vi.fn().mockReturnValue({ 'dev-1': { kw: 1.337, ts: 12345 } });
    const handler = createSettingsHandler(deps);

    await handler(DEVICE_EXPECTED_POWER_OVERRIDES);
    await handler(DEVICE_EXPECTED_POWER_OVERRIDES);

    expect(deps.reloadExpectedPowerOverrides).toHaveBeenCalledTimes(2);
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(1);
    expect(settingsLoggerError).toHaveBeenCalledTimes(1);
  });

  // The combined prices live in the price cache, and a change of price is not a
  // rebuild trigger (`lib/plan/planRebuildTrigger.ts`): the daily budget shaped
  // on them is recomputed at the next reading's rebuild.
  it('does not sync the daily budget or rebuild on a combined_prices key', async () => {
    vi.useFakeTimers();
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler(COMBINED_PRICES);
    await vi.advanceTimersByTimeAsync(5000);

    expect(deps.updateDailyBudgetState).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('debounces daily budget setting writes into one sync and rebuild', async () => {
    vi.useFakeTimers();
    const settingsStore: Record<string, unknown> = {
      [DAILY_BUDGET_KWH]: 40,
      [DAILY_BUDGET_ENABLED]: true,
    };
    const deps = buildDeps();
    deps.homey.settings.get = vi.fn((key: string) => settingsStore[key]);
    const handler = createSettingsHandler(deps);

    const first = handler(DAILY_BUDGET_KWH);
    const second = handler(DAILY_BUDGET_ENABLED);
    await Promise.all([first, second]);

    expect(deps.loadDailyBudgetSettings).not.toHaveBeenCalled();
    expect(deps.updateDailyBudgetState).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(499);
    await flushMicrotasks();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(deps.loadDailyBudgetSettings).toHaveBeenCalledTimes(1);
    expect(deps.updateDailyBudgetState).toHaveBeenCalledTimes(1);
    expect(deps.updateDailyBudgetState).toHaveBeenCalledWith(expectedForcedDailyBudgetPersist);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith('daily_budget_settings');
  });

  it('resets the daily budget debounce window when another write arrives later', async () => {
    vi.useFakeTimers();
    const settingsStore: Record<string, unknown> = {
      [DAILY_BUDGET_KWH]: 40,
      [DAILY_BUDGET_ENABLED]: false,
    };
    const deps = buildDeps();
    deps.homey.settings.get = vi.fn((key: string) => settingsStore[key]);
    const handler = createSettingsHandler(deps);

    await handler(DAILY_BUDGET_KWH);
    await vi.advanceTimersByTimeAsync(300);
    await flushMicrotasks();

    settingsStore[DAILY_BUDGET_ENABLED] = true;
    await handler(DAILY_BUDGET_ENABLED);

    await vi.advanceTimersByTimeAsync(199);
    await flushMicrotasks();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300);
    await flushMicrotasks();

    expect(deps.loadDailyBudgetSettings).toHaveBeenCalledTimes(1);
    expect(deps.updateDailyBudgetState).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(1);
  });

  it('reruns daily budget sync once after in-flight writes finish', async () => {
    vi.useFakeTimers();
    let resolveFirstRebuild: (() => void) | null = null;
    const firstRebuildPromise = new Promise<void>((resolve) => {
      resolveFirstRebuild = resolve;
    });
    const settingsStore: Record<string, unknown> = {
      [DAILY_BUDGET_KWH]: 40,
    };
    const deps = buildDeps({
      rebuildPlanFromCache: vi.fn()
        .mockImplementationOnce(() => firstRebuildPromise)
        .mockResolvedValue(undefined),
    });
    deps.homey.settings.get = vi.fn((key: string) => settingsStore[key]);
    const handler = createSettingsHandler(deps);

    const first = handler(DAILY_BUDGET_KWH);
    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();

    expect(deps.loadDailyBudgetSettings).toHaveBeenCalledTimes(1);
    expect(deps.updateDailyBudgetState).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(1);

    settingsStore[DAILY_BUDGET_KWH] = 45;
    const second = handler(DAILY_BUDGET_KWH);
    await flushMicrotasks();
    await Promise.all([first, second]);

    expect(deps.loadDailyBudgetSettings).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(1);

    (resolveFirstRebuild as (() => void) | null)?.();
    await flushMicrotasks();
    await flushMicrotasks();

    expect(deps.loadDailyBudgetSettings).toHaveBeenCalledTimes(2);
    expect(deps.updateDailyBudgetState).toHaveBeenCalledTimes(2);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(2);
    expect((deps.rebuildPlanFromCache as Mock).mock.calls[1]?.[0]).toBe('daily_budget_settings');
  });

  it('cancels pending debounced daily budget syncs on stop', async () => {
    vi.useFakeTimers();
    const settingsStore: Record<string, unknown> = {
      [DAILY_BUDGET_KWH]: 40,
    };
    const deps = buildDeps();
    deps.homey.settings.get = vi.fn((key: string) => settingsStore[key]);
    const handler = createSettingsHandler(deps);

    await handler(DAILY_BUDGET_KWH);
    handler.stop();

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();

    expect(deps.loadDailyBudgetSettings).not.toHaveBeenCalled();
    expect(deps.updateDailyBudgetState).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('reconciles a managed change that arrives during a pending refresh', async () => {
    vi.useFakeTimers();
    let managed = { heater: true };
    const valuesAtReload: Array<typeof managed> = [];
    let releaseRefresh: (() => void) | undefined;
    const refreshBlocked = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const deps = buildDeps({
      loadCapacitySettings: vi.fn(() => { valuesAtReload.push(managed); }),
      refreshTargetDevicesSnapshot: vi.fn().mockReturnValueOnce(refreshBlocked).mockResolvedValue(undefined),
    });
    vi.mocked(deps.homey.settings.get).mockImplementation((key) => (key === MANAGED_DEVICES ? managed : undefined));
    const handler = createSettingsHandler(deps);

    const firstChange = handler(MANAGED_DEVICES);
    await vi.advanceTimersByTimeAsync(500);
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledOnce();

    managed = { heater: false };
    const laterChange = handler(MANAGED_DEVICES);
    await vi.advanceTimersByTimeAsync(500);
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledOnce();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();

    releaseRefresh?.();
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all([firstChange, laterChange]);

    expect(valuesAtReload).toEqual([{ heater: true }, { heater: false }]);
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.rebuildPlanFromCache).mock.calls).toEqual([[MANAGED_DEVICES], [MANAGED_DEVICES]]);

    const repeated = handler(MANAGED_DEVICES);
    await vi.advanceTimersByTimeAsync(500);
    await repeated;
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(3);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(3);
  });

  it('cancels an unsettled managed-device batch when the handler stops', async () => {
    vi.useFakeTimers();
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    const pending = handler(MANAGED_DEVICES);
    handler.stop();
    await pending;
    await handler(MANAGED_DEVICES);
    await vi.advanceTimersByTimeAsync(500);

    expect(deps.refreshTargetDevicesSnapshot).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('reconciles managed devices even while writes keep arriving', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);
    let managed: Record<string, boolean> = {};
    vi.mocked(deps.homey.settings.get).mockImplementation((key) => (key === MANAGED_DEVICES ? managed : undefined));

    for (let index = 0; index < 12; index += 1) {
      managed = { ...managed, [`heater-${index}`]: true };
      void handler(MANAGED_DEVICES);
      expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledOnce();
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(MANAGED_DEVICES);

    managed = {};
    const pending = handler(MANAGED_DEVICES);
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalledTimes(2);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(2);
  });

  it('refreshes budget exempt devices, updates daily budget state, and rebuilds', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler(BUDGET_EXEMPT_DEVICES);

    expect(deps.loadCapacitySettings).toHaveBeenCalled();
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalled();
    expect(deps.updateDailyBudgetState).toHaveBeenCalledWith(expectedForcedDailyBudgetPersist);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith(BUDGET_EXEMPT_DEVICES);
  });

  it('refreshes snapshot, restarts poll, and rebuilds plan when power source changes', async () => {
    const order: string[] = [];
    const reloadWeatherAdvisor = vi.fn();
    const deps = buildDeps({
      onHomeRuntimePowerSourceObserved: vi.fn(() => { order.push('reset'); }),
      onHomeRuntimePowerSourceChanged: vi.fn(() => { order.push('home-runtime'); }),
      restartHomeyEnergyPoll: vi.fn(() => { order.push('poll'); }),
      reloadWeatherAdvisor,
    });
    const handler = createSettingsHandler(deps);

    await handler('power_source');

    expect(settingsLoggerInfo).toHaveBeenCalledWith(expect.objectContaining({ event: 'power_source_changed' }));
    expect(deps.onHomeRuntimePowerSourceChanged).toHaveBeenCalled();
    expect(deps.restartHomeyEnergyPoll).toHaveBeenCalled();
    expect(order).toEqual(['reset', 'home-runtime', 'poll']);
    // The source is part of the weather meter-scope fingerprint: the switch
    // must hit the collector's restart edge so its reconcile can invalidate.
    expect(reloadWeatherAdvisor).toHaveBeenCalledTimes(1);
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith('power_source');
  });

  it('restarts the poll and rebuilds the plan when the whole-home meter changes', async () => {
    const order: string[] = [];
    const deps = buildDeps({
      onHomeyEnergyMeterObserved: vi.fn(() => { order.push('reset'); }),
      restartHomeyEnergyPoll: vi.fn(() => { order.push('poll'); }),
    });
    const handler = createSettingsHandler(deps);

    await handler('homey_energy_meter_device_id');

    expect(settingsLoggerInfo).toHaveBeenCalledWith(expect.objectContaining({ event: 'homey_energy_meter_changed' }));
    expect(deps.restartHomeyEnergyPoll).toHaveBeenCalled();
    expect(order).toEqual(['reset', 'poll']);
    // Unlike a power-source change, the snapshot is untouched — the source
    // itself did not change.
    expect(deps.refreshTargetDevicesSnapshot).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledWith('homey_energy_meter');
  });

  it('invalidates an old-meter poll before a queued settings handler can restart it', async () => {
    let releaseRefresh: (() => void) | undefined;
    const refreshBlocked = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const onHomeyEnergyMeterObserved = vi.fn();
    const onMainMeterSelectionObserved = vi.fn();
    const onHomeOwnershipConfigurationObserved = vi.fn();
    const deps = buildDeps({
      refreshTargetDevicesSnapshot: vi.fn(() => refreshBlocked),
      onHomeyEnergyMeterObserved,
      onMainMeterSelectionObserved,
      onHomeOwnershipConfigurationObserved,
    });
    const handler = createSettingsHandler(deps);

    vi.useFakeTimers();
    const prior = handler(MANAGED_DEVICES);
    await vi.advanceTimersByTimeAsync(500);
    expect(deps.refreshTargetDevicesSnapshot).toHaveBeenCalled();

    const meterChange = handler(HOMEY_ENERGY_METER_DEVICE_ID);
    // Both safety edges run synchronously, before the serialized handler can
    // reach restart/rebuild behind the blocked managed-devices refresh.
    expect(onHomeyEnergyMeterObserved).toHaveBeenCalledOnce();
    expect(onMainMeterSelectionObserved).toHaveBeenCalledOnce();
    expect(deps.restartHomeyEnergyPoll).not.toHaveBeenCalled();
    const areaChange = handler(HOMES_CONFIG);
    const assignmentsChange = handler(DEVICE_HOME_ASSIGNMENTS);
    expect(onMainMeterSelectionObserved).toHaveBeenCalledOnce();
    expect(onHomeOwnershipConfigurationObserved).toHaveBeenCalledTimes(2);

    releaseRefresh?.();
    await Promise.all([prior, meterChange, areaChange, assignmentsChange]);
    expect(deps.restartHomeyEnergyPoll).toHaveBeenCalledOnce();
  });

  it('resets daily budget learning and clears the reset flag', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler(DAILY_BUDGET_RESET);

    expect(deps.resetDailyBudgetLearning).toHaveBeenCalled();
    expect(deps.updateDailyBudgetState).toHaveBeenCalledWith(expectedForcedDailyBudgetPersist);
    expect(deps.homey.settings.set).toHaveBeenCalledWith(DAILY_BUDGET_RESET, null);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalled();
  });

  it('routes a home-suffixed capacity write to the hook, not the main handlers', async () => {
    const onHomeScopedSettingChanged = vi.fn();
    const deps = buildDeps({ onHomeScopedSettingChanged });
    const handler = createSettingsHandler(deps);

    await handler(`${CAPACITY_LIMIT_KW}:cabin`);

    expect(onHomeScopedSettingChanged).toHaveBeenCalledTimes(1);
    expect(onHomeScopedSettingChanged).toHaveBeenCalledWith(CAPACITY_LIMIT_KW, 'cabin');
    expect(deps.loadCapacitySettings).not.toHaveBeenCalled();
    expect(deps.updateOverheadToken).not.toHaveBeenCalled();
    expect(deps.updateDailyBudgetState).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('routes a home-suffixed capacity write to the hook and never reloads the main settings', async () => {
    const onHomeScopedSettingChanged = vi.fn();
    const deps = buildDeps({ onHomeScopedSettingChanged });
    const handler = createSettingsHandler(deps);

    await handler(`${CAPACITY_MARGIN_KW}:cabin`);

    expect(onHomeScopedSettingChanged).toHaveBeenCalledWith(CAPACITY_MARGIN_KW, 'cabin');
  });

  it('never runs the main home\'s handler for a home-suffixed write', async () => {
    const deps = buildDeps();
    const handler = createSettingsHandler(deps);

    await handler(`${CAPACITY_MARGIN_KW}:cabin`);

    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();
    expect(settingsLoggerError).not.toHaveBeenCalled();
  });

  it('dispatches a colon key with a non-scopable base as an ordinary exact key', async () => {
    const onHomeScopedSettingChanged = vi.fn();
    const deps = buildDeps({ onHomeScopedSettingChanged });
    const handler = createSettingsHandler(deps);

    // No handler is registered for `foo:bar`, so an exact-key dispatch ignores
    // it — the hook must not fire for a base outside the home-scopable set.
    await handler('foo:bar');

    expect(onHomeScopedSettingChanged).not.toHaveBeenCalled();
    expect(deps.loadCapacitySettings).not.toHaveBeenCalled();
    expect(deps.rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('keeps unsuffixed dispatch and dedupe unchanged when the hook is wired', async () => {
    const onHomeScopedSettingChanged = vi.fn();
    const deps = buildDeps({ onHomeScopedSettingChanged });
    deps.homey.settings.get = vi.fn().mockReturnValue(25);
    const handler = createSettingsHandler(deps);

    await handler('price_threshold_percent');
    await handler('price_threshold_percent');

    expect(deps.priceService.updateCombinedPrices).toHaveBeenCalledTimes(1);
    expect(onHomeScopedSettingChanged).not.toHaveBeenCalled();
  });

  it('logs and keeps dispatching when the home-scoped hook throws', async () => {
    const onHomeScopedSettingChanged = vi.fn(() => {
      throw new Error('hook fail');
    });
    const deps = buildDeps({ onHomeScopedSettingChanged });
    const handler = createSettingsHandler(deps);

    await handler(`${CAPACITY_DRY_RUN}:cabin`);
    await handler(MANAGED_DEVICES);

    expect(settingsLoggerError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'home_scoped_settings_hook_failed',
      settingKey: `${CAPACITY_DRY_RUN}:cabin`,
    }));
    expect(deps.loadCapacitySettings).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(1);
  });

  it('contains a rejecting async hook: logged, dispatch continues, no unhandled rejection', async () => {
    const onHomeScopedSettingChanged = vi.fn(async () => {
      throw new Error('async hook fail');
    });
    const deps = buildDeps({ onHomeScopedSettingChanged });
    const handler = createSettingsHandler(deps);

    // Mirrors the settings `set` listener seam: the awaited handle must
    // resolve (not reject) even though the hook's promise rejects.
    await expect(handler(`${CAPACITY_MARGIN_KW}:cabin`)).resolves.toBeUndefined();
    await handler(MANAGED_DEVICES);

    expect(settingsLoggerError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'home_scoped_settings_hook_failed',
      settingKey: `${CAPACITY_MARGIN_KW}:cabin`,
    }));
    expect(deps.loadCapacitySettings).toHaveBeenCalledTimes(1);
    expect(deps.rebuildPlanFromCache).toHaveBeenCalledTimes(1);
  });

  it('debug-logs a scopable base with a malformed home suffix before exact dispatch', async () => {
    const capture = captureLogger('info', ['settings']);
    const malformed = () => capture.findEvents('home_scoped_settings_key_malformed');
    const onHomeScopedSettingChanged = vi.fn();
    const deps = buildDeps({ onHomeScopedSettingChanged });
    const handler = createSettingsHandler(deps);

    // Empty suffix and explicit `:main` both parse back to ordinary exact
    // keys (no registered handler → ignored) but leave a diagnosable trace.
    await handler(`${CAPACITY_LIMIT_KW}:`);
    await handler(`${CAPACITY_LIMIT_KW}:main`);

    expect(malformed()).toEqual([
      expect.objectContaining({ component: 'settings', settingKey: `${CAPACITY_LIMIT_KW}:` }),
      expect.objectContaining({ component: 'settings', settingKey: `${CAPACITY_LIMIT_KW}:main` }),
    ]);
    expect(onHomeScopedSettingChanged).not.toHaveBeenCalled();
    expect(deps.loadCapacitySettings).not.toHaveBeenCalled();

    // Non-scopable colon keys and plain unsuffixed keys stay silent.
    capture.events.splice(0);
    await handler('foo:bar');
    await handler(MANAGED_DEVICES);
    expect(malformed()).toHaveLength(0);
    capture.restore();
  });
});
