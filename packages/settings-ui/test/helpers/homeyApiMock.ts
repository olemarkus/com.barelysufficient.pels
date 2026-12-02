import { taskPricePeriodsFixture } from './taskPricePeriodsFixture.ts';
import type { Mock } from 'vitest';
import type { ContinuousBatteryPlanRead } from '../../../contracts/src/continuousBatteryPlan.ts';
import { BATTERY_RECOVERY_PATH } from '../../../contracts/src/batteryRecovery.ts';
import { CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY, DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG,
  parseContinuousBatteryPlanConfigs } from '../../../shared-domain/src/settings/continuousBatteryPlan.ts';
import { CHARGING_ACCESS_PATH, CHARGING_ACCESS_CHECK_PATH, CHARGING_CURRENT_PATH } from '../../../contracts/src/chargingControl.ts';
import { fixtureDeviceReason } from './fixtureDeviceReason.ts';
import type {
  DailyBudgetModelSettings,
  DailyBudgetUiPayload,
  DailyBudgetUiRead,
} from '../../../contracts/src/dailyBudgetTypes.ts';
import type { TargetDeviceSnapshot } from '../../../contracts/src/types.ts';
import {
  MAX_DAILY_BUDGET_KWH,
  MIN_DAILY_BUDGET_KWH,
  PRICE_SHAPING_FLEX_SHARE,
  UNMANAGED_RESERVE_MODE,
} from '../../../shared-domain/src/settings/dailyBudgetSettings.ts';
import {
  SETTINGS_UI_BOOTSTRAP_PATH,
  SETTINGS_UI_CAR_ASSOCIATION_CONFIRM_PATH,
  SETTINGS_UI_CAR_ASSOCIATION_CLEAR_PATH,
  SETTINGS_UI_DEFERRED_OBJECTIVE_HISTORY_PATH,
  SETTINGS_UI_DEFERRED_OBJECTIVE_SETTINGS_PATH,
  SETTINGS_UI_DEVICE_DIAGNOSTICS_PATH,
  SETTINGS_UI_DEVICE_LOG_PATH,
  SETTINGS_UI_DEVICES_PATH,
  HOMEY_ENERGY_METERS_PATH,
  SETTINGS_UI_LOG_PATH,
  SETTINGS_UI_PLAN_PATH,
  SETTINGS_UI_POWER_PATH,
  SETTINGS_UI_PRICES_PATH,
  SETTINGS_UI_HUB_MARKET_PATH,
  SETTINGS_UI_PRICE_SETUP_SUGGESTION_PATH,
  SETTINGS_UI_RECOMMENDATION_CARS_PATH,
  SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH,
  SETTINGS_UI_VERSION_PATH,
  SETTINGS_UI_APPLY_DAILY_BUDGET_MODEL_PATH,
  SETTINGS_UI_PREVIEW_DAILY_BUDGET_MODEL_PATH,
  SETTINGS_UI_REFRESH_DEVICES_PATH,
  SETTINGS_UI_REFRESH_FLOW_CONFLICTS_PATH,
  SETTINGS_UI_REFRESH_GRID_TARIFF_PATH,
  SETTINGS_UI_REFRESH_PRICES_PATH,
  SETTINGS_UI_RESET_POWER_STATS_PATH,
  SETTINGS_UI_WEATHER_ADVISOR_READOUT_PATH,
  SETTINGS_UI_STARVATION_RESCUE_PREVIEW_PATH,
  SETTINGS_UI_STARVATION_RESCUE_CREATE_PATH,
  SETTINGS_UI_SMART_TASK_PREVIEW_PATH,
  SETTINGS_UI_SMART_TASK_UPDATE_PATH,
  SETTINGS_UI_SMART_TASK_CANCEL_PATH,
  SETTINGS_UI_SMART_TASK_CREATE_PATH,
  SETTINGS_UI_SMART_TASK_CREATE_PREVIEW_PATH,
  SETTINGS_UI_SMART_TASK_DEVICES_PATH,
} from '../../../contracts/src/settingsUi/paths.ts';
import { acknowledgeRecommendation } from '../../../../lib/app/recommendationAcknowledgement.ts';
import { SETTINGS_UI_BOOTSTRAP_KEYS } from '../../../../lib/utils/settingsUiBootstrapKeys.ts';
import { SETTINGS_UI_HOMES_PATH, SETTINGS_UI_HOMES_SAVE_PATH } from '../../../contracts/src/settingsUiHomes.ts';
import type { DeferredObjectiveActivePlansV2 } from '../../../contracts/src/deferredObjectiveActivePlans.ts';
import {
  DAILY_BUDGET_CONTROLLED_WEIGHT,
  DAILY_BUDGET_ENABLED,
  DAILY_BUDGET_KWH,
  DAILY_BUDGET_PRICE_FLEX_SHARE,
  DAILY_BUDGET_PRICE_SHAPING_ENABLED,
  HOMEY_ENERGY_METER_DEVICE_ID,
  POWER_SOURCE,
} from '../../../shared-domain/src/settings/settingsKeys.ts';
import type { HomeySettingsClient } from '../../src/ui/homey.ts';
import { uiDeviceFixture } from './deviceStatusFixture.ts';

const appManifest = require('../../../../app.json');

const HOMEY_DEVICES_PATH = '/homey_devices';
const DAILY_BUDGET_PATH = '/daily_budget';
const LOG_HOMEY_DEVICE_PATH = '/log_homey_device';

const DEFAULT_TIMEZONE = 'UTC';

const ALLOWED_HOMEY_API_ROUTES = new Set(
  Object.values(appManifest.api as Record<string, { method?: string; path?: string }>)
    .map((entry) => `${entry.method} ${entry.path}`),
);

export type HomeyApiMethod = 'DELETE' | 'GET' | 'POST' | 'PUT';

export type MockHomeyUiState = {
  continuousBatteryPlans?: Record<string, ContinuousBatteryPlanRead>;
  dailyBudget?: DailyBudgetUiPayload | null;
  deferredObjectiveActivePlans?: DeferredObjectiveActivePlansV2 | null;
  deferredObjectiveHistory?: unknown;
  deferredObjectiveSettings?: unknown;
  deviceDiagnostics?: unknown;
  deviceLog?: unknown;
  // Explicit device list returned by the `/ui_devices` and
  // `/ui_refresh_devices` handlers. Mirrors production's
  // `getSettingsUiDevicesPayload`, which serves the live in-memory device
  // snapshot (managed + unmanaged-eligible) rather than the persisted
  // `target_devices_snapshot` setting. Tests should configure this explicitly
  // when they need to assert against device-API consumers; legacy callers that
  // still seed `target_devices_snapshot` continue to work via the backward-
  // compat fallback in the handlers, but new tests should prefer this field.
  devices?: TargetDeviceSnapshot[];
  homeyDevices?: unknown;
  recommendationCars?: unknown;
  // `/homey_energy_meters` payload (`HomeyEnergyMeterEntry[]`) backing both
  // whole-home meter pickers. Defaults to an empty list.
  homeyEnergyMeters?: unknown;
  priceSetupSuggestion?: unknown;
  // `/ui_homes` payload (multi-home membership view). Defaults to production's
  // single-home empty shape (`SettingsUiHomesPayload`); tests seed this to
  // exercise multi-home UI states.
  homes?: unknown;
  // `/ui_homes_save` response (`SettingsUiHomesSaveResponse`). Defaults to an
  // applied op (`{ok: true}`); tests seed a typed refusal to exercise the
  // degraded/invalid/meter-ownership paths.
  homesSave?: unknown;
  plan?: unknown;
  power?: unknown;
  prices?: unknown;
  weatherAdvisorReadout?: unknown;
  // Overview "Let it run now" rescue. The set of device IDs the chip may offer
  // the rescue on, which the served plan carries as `rescuableDeviceIds` (as
  // the producer's does), plus the
  // preview/create responses. Defaults mirror production's "nothing rescuable
  // yet" steady state (empty set, unavailable preview/create); tests seed these
  // to exercise the chip's arm/commit path.
  starvationRescuableDeviceIds?: string[];
  starvationRescuePreview?: unknown;
  starvationRescueCreate?: unknown;
  smartTaskPreview?: unknown;
  smartTaskUpdate?: unknown;
  smartTaskDevices?: unknown;
  smartTaskCreatePreview?: unknown;
  smartTaskCreate?: unknown;
  smartTaskCancel?: unknown;
};

export type MockHomeyApiContext = {
  body: unknown;
  homey: MockHomeyClient;
  method: HomeyApiMethod;
  uri: string;
};

export type MockHomeyApiHandler = (context: MockHomeyApiContext) => Promise<unknown> | unknown;
type MockHomeyApiHandlerFactory = (homey: MockHomeyClient) => MockHomeyApiHandler;

export type CreateHomeyMockOptions = {
  apiHandlers?: Partial<Record<string, MockHomeyApiHandler>>;
  settings?: Record<string, unknown>;
  timeZone?: string;
  uiState?: MockHomeyUiState;
};

export type MockHomeyClient = HomeySettingsClient & {
  __listeners: Record<string, Array<(...args: unknown[]) => void>>;
  __settingsStore: Record<string, unknown>;
  __uiState: MockHomeyUiState;
  api: Mock;
  get: Mock;
  i18n: {
    getTimezone: () => string;
  };
  on: Mock;
  ready: Mock;
  set: Mock;
};

const buildRouteKey = (method: string, uri: string) => `${method} ${uri}`;

const buildHomeyApi404 = (method: string, uri: string) => (
  new Error(`Cannot ${method} /api/app/com.barelysufficient.pels${uri}`)
);

const getHomeySetting = async (homey: MockHomeyClient, key: string): Promise<unknown> => new Promise((resolve, reject) => {
  homey.get(key, (err: Error | null, value?: unknown) => {
    if (err) {
      reject(err);
      return;
    }
    resolve(value);
  });
});

const getUiOverride = (homey: MockHomeyClient, key: keyof MockHomeyUiState): unknown => {
  const uiState = homey.__uiState;
  if (!uiState || !Object.prototype.hasOwnProperty.call(uiState, key)) return undefined;
  return uiState[key];
};

// The daily-budget endpoints answer the host API's discriminated read; tests
// still seed the plain payload, so the wrap lives here — mirroring the producer.
const getDailyBudgetPayload = (homey: MockHomeyClient): DailyBudgetUiPayload | null => (
  homey.__uiState?.dailyBudget ?? null
);

const getDailyBudgetRead = (homey: MockHomeyClient): DailyBudgetUiRead => {
  const payload = getDailyBudgetPayload(homey);
  return payload ? { kind: 'budget', payload } : { kind: 'unavailable' };
};

const isFiniteNumber = (value: unknown): value is number => (
  typeof value === 'number' && Number.isFinite(value)
);

const clampRatio = (value: number): number => Math.min(1, Math.max(0, value));

const buildDailyBudgetModelSettings = (
  homey: MockHomeyClient,
  input: unknown,
): DailyBudgetModelSettings => {
  const body = (input && typeof input === 'object' && !Array.isArray(input))
    ? input as Partial<DailyBudgetModelSettings>
    : {};
  const enabledSetting = homey.__settingsStore[DAILY_BUDGET_ENABLED];
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : enabledSetting === true;
  const storedBudget = homey.__settingsStore[DAILY_BUDGET_KWH];
  const rawBudget = isFiniteNumber(body.dailyBudgetKWh)
    ? Math.max(0, body.dailyBudgetKWh)
    : (isFiniteNumber(storedBudget) ? Math.max(0, storedBudget) : 0);
  if (enabled && (rawBudget < MIN_DAILY_BUDGET_KWH || rawBudget > MAX_DAILY_BUDGET_KWH)) {
    throw new Error(`Daily budget must be between ${MIN_DAILY_BUDGET_KWH} and ${MAX_DAILY_BUDGET_KWH} kWh.`);
  }
  const boundedBudget = rawBudget === 0
    ? 0
    : Math.min(MAX_DAILY_BUDGET_KWH, Math.max(MIN_DAILY_BUDGET_KWH, rawBudget));
  const storedPriceShaping = homey.__settingsStore[DAILY_BUDGET_PRICE_SHAPING_ENABLED];
  const storedControlledWeight = homey.__settingsStore[DAILY_BUDGET_CONTROLLED_WEIGHT];
  const storedPriceFlexShare = homey.__settingsStore[DAILY_BUDGET_PRICE_FLEX_SHARE];
  return {
    enabled,
    dailyBudgetKWh: boundedBudget,
    priceShapingEnabled: typeof body.priceShapingEnabled === 'boolean'
      ? body.priceShapingEnabled
      : storedPriceShaping !== false,
    controlledUsageWeight: isFiniteNumber(body.controlledUsageWeight)
      ? clampRatio(body.controlledUsageWeight)
      : (isFiniteNumber(storedControlledWeight) ? clampRatio(storedControlledWeight) : UNMANAGED_RESERVE_MODE),
    priceShapingFlexShare: isFiniteNumber(body.priceShapingFlexShare)
      ? clampRatio(body.priceShapingFlexShare)
      : (isFiniteNumber(storedPriceFlexShare) ? clampRatio(storedPriceFlexShare) : PRICE_SHAPING_FLEX_SHARE),
  };
};

const buildEmptyDiagnosticsPayload = () => ({
  generatedAt: Date.now(),
  windowDays: 21,
  diagnosticsByDeviceId: {},
});

const resolveFixtureReasonText = (plannedState: unknown): string => {
  switch (plannedState) {
    case 'shed':
      return 'shed due to capacity';
    case 'inactive':
      return 'inactive';
    case 'keep':
    default:
      return 'keep';
  }
};

export const normalizeUiTestPlanSnapshot = (plan: unknown): unknown => {
  if (!plan || typeof plan !== 'object') return plan;
  const snapshot = plan as { devices?: Array<Record<string, unknown>> };
  if (!Array.isArray(snapshot.devices)) return plan;
  return {
    ...snapshot,
    devices: snapshot.devices.map((device) => {
      if (!device || typeof device !== 'object' || device.status) return device;
      return uiDeviceFixture({ ...device, reason: typeof device.reason === 'object' ? device.reason
        : fixtureDeviceReason(typeof device.reason === 'string' ? device.reason
          : resolveFixtureReasonText(device.plannedState)) });
    }),
  };
};

const buildUiPlan = async (homey: MockHomeyClient) => {
  const override = getUiOverride(homey, 'plan');
  if (override === undefined) return null;
  const plan = normalizeUiTestPlanSnapshot(override);
  // The producer's plan always carries the rescue chip's gate.
  if (!plan || typeof plan !== 'object' || 'rescuableDeviceIds' in plan) return plan;
  return { ...plan, rescuableDeviceIds: getUiOverride(homey, 'starvationRescuableDeviceIds') ?? [] };
};

// Mirrors the real read-boundary classification (`classifyMainPowerStatus`,
// setup/settingsUiApi.ts): a tracker with no `lastPowerW` latch is a home
// whose measurement gate is shut, and its status is never served as live.
// Keep in sync with the producer (and with the Playwright stub's
// `classifyPowerStatus`, tests/e2e/fixtures/homey.stub.js).
//
// The status the runtime holds in MEMORY is modelled by the settings-store
// slots `pels_status` / `pels_status:<homeId>` — this fake backend's own
// storage, which the UI never reads as a setting: it reaches the status only
// through this `ui_power` payload, exactly as it does in production.
const classifyUiPowerStatus = (tracker: unknown, statusBlob: unknown) => {
  const lastPowerW = tracker && typeof tracker === 'object'
    ? (tracker as { lastPowerW?: unknown }).lastPowerW
    : undefined;
  if (typeof lastPowerW !== 'number' || !Number.isFinite(lastPowerW)) {
    return { state: 'unavailable', reason: 'no_measurement' };
  }
  return statusBlob && typeof statusBlob === 'object' && !Array.isArray(statusBlob)
    ? { state: 'live', status: statusBlob }
    : { state: 'unavailable', reason: 'no_status_recorded' };
};

// The `?homeId=` of a scoped read model URI, or `null` for the whole-home read.
const scopedHomeIdOf = (uri: string): string | null => {
  const query = uri.split('?')[1];
  return query === undefined ? null : new URLSearchParams(query).get('homeId');
};

const buildUiPower = async (homey: MockHomeyClient, homeId: string | null) => {
  const override = getUiOverride(homey, 'power');
  if (override !== undefined && homeId === null) return override;
  // Mirrors the runtime producer: `{}` is the empty history, and the readings
  // fact resolves once from the tracker's own stamp. A scoped read serves the
  // area's OWN suffixed tracker slot and status slot (`powerPayloadForHome`).
  const suffix = homeId === null ? '' : `:${homeId}`;
  const rawTracker = await getHomeySetting(homey, `power_tracker_state${suffix}`);
  const tracker = rawTracker && typeof rawTracker === 'object' ? rawTracker as Record<string, unknown> : {};
  const lastTimestamp = tracker.lastTimestamp;
  return {
    tracker,
    readings: typeof lastTimestamp === 'number' && Number.isFinite(lastTimestamp)
      ? { state: 'received', lastPowerUpdateMs: lastTimestamp }
      : { state: 'never' },
    status: classifyUiPowerStatus(rawTracker ?? null, await getHomeySetting(homey, `pels_status${suffix}`)),
    ...(homeId === null ? {} : { hasManagedSolarDevice: false, homeScope: { state: 'resolved', homeId } }),
  };
};

const buildUiPrices = async (homey: MockHomeyClient) => {
  const override = getUiOverride(homey, 'prices');
  if (override !== undefined) return override;
  return {
    combinedPrices: await getHomeySetting(homey, 'combined_prices') || null,
    priceTimeline: { state: 'unavailable', reason: 'no_prices' },
    taskPricePeriods: taskPricePeriodsFixture(await getHomeySetting(homey, 'combined_prices')),
    priceArea: await getHomeySetting(homey, 'price_area') || null,
    flowToday: await getHomeySetting(homey, 'flow_prices_today') || null,
    flowTomorrow: await getHomeySetting(homey, 'flow_prices_tomorrow') || null,
    homeyCurrency: await getHomeySetting(homey, 'homey_prices_currency') || null,
    homeyToday: await getHomeySetting(homey, 'homey_prices_today') || null,
    homeyTomorrow: await getHomeySetting(homey, 'homey_prices_tomorrow') || null,
    powerhourCurrency: await getHomeySetting(homey, 'powerhour_prices_currency') || null,
    powerhourToday: await getHomeySetting(homey, 'powerhour_prices_today') || null,
    powerhourTomorrow: await getHomeySetting(homey, 'powerhour_prices_tomorrow') || null,
    // The producer's own boot-window answer: the seams are resolved by the
    // running app, and this stub has none. Mirrored rather than omitted — a
    // stub that is missing a field the producer always sends is a stub the
    // page can pass against and the real payload cannot.
    pvForecastSource: { kind: 'unknown' },
    homeyPriceFormula: { kind: 'unknown' },
    powerhourSource: { kind: 'unknown' },
    priceOptimizationSetup: { state: 'unavailable' },
    priceSetup: { state: 'unavailable' },
  };
};

const buildUiDiagnostics = async (homey: MockHomeyClient) => {
  const override = getUiOverride(homey, 'deviceDiagnostics');
  if (override !== undefined) return override;
  return buildEmptyDiagnosticsPayload();
};

// Resolve the device list served by `/ui_devices` and `/ui_refresh_devices`.
// Production's `getSettingsUiDevicesPayload` reads live in-memory device data
// (managed + unmanaged-eligible) from the app, not from any persisted setting.
// Tests should configure devices through `uiState.devices` so the mock surface
// matches that contract.
//
// @deprecated fallback: when `uiState.devices` is undefined, the handler still
// reads the `target_devices_snapshot` setting so older tests that pre-date
// this refactor keep passing. Prefer `uiState.devices` for new tests; the
// fallback will be removed once all callers migrate.
const resolveUiDevices = async (homey: MockHomeyClient): Promise<TargetDeviceSnapshot[]> => {
  const explicit = getUiOverride(homey, 'devices');
  if (Array.isArray(explicit)) return explicit as TargetDeviceSnapshot[];
  const legacy = await getHomeySetting(homey, 'target_devices_snapshot');
  return Array.isArray(legacy) ? legacy as TargetDeviceSnapshot[] : [];
};

const buildUiBootstrap = async (homey: MockHomeyClient) => ({
  settings: Object.fromEntries(await Promise.all(
    SETTINGS_UI_BOOTSTRAP_KEYS.map(async (key) => [key,
      (key === 'inverter_curtailment_devices' || key === CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY) && !(key in homey.__settingsStore)
        ? {} : await getHomeySetting(homey, key)]),
  )),
  dailyBudget: getDailyBudgetRead(homey),
  // The same roster the runtime serves at `SETTINGS_UI_DEFERRED_OBJECTIVE_SETTINGS_PATH`.
  deferredObjectives: getUiOverride(homey, 'deferredObjectiveSettings') ?? { objectivesByDeviceId: {} },
  // Seed the contract-required `deferredObjectiveActivePlans` field. Without
  // this the bootstrap response is missing a field declared on
  // `SettingsUiBootstrap`, which masks consumer regressions (the boot path in
  // `boot.ts` reads `bootstrap.deferredObjectiveActivePlans ?? null` so it
  // tolerates absence — but that means a UI feature relying on the field is
  // silently invisible in unit tests).
  deferredObjectiveActivePlans:
    getUiOverride(homey, 'deferredObjectiveActivePlans') ?? null,
  plan: await buildUiPlan(homey),
  power: await buildUiPower(homey, null),
  prices: await buildUiPrices(homey),
});

const buildUiBatteryPlans = async (homey: MockHomeyClient): Promise<Record<string, ContinuousBatteryPlanRead>> => {
  if (homey.__uiState.continuousBatteryPlans) return homey.__uiState.continuousBatteryPlans;
  const raw = homey.__settingsStore[CONTINUOUS_BATTERY_PLAN_SETTINGS_KEY];
  const configs = raw === undefined ? {} : parseContinuousBatteryPlanConfigs(raw);
  return Object.fromEntries((await resolveUiDevices(homey)).filter(device => device.deviceClass === 'battery').map(device => {
    const config = configs?.[device.id] ?? DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG;
    const read: ContinuousBatteryPlanRead = configs === null
      ? { status: 'waiting', config, reason: 'settings_unavailable' }
      : config.enabled ? { status: 'waiting', config, reason: 'battery_unavailable' } : { status: 'disabled', config };
    return [device.id, read];
  }));
};

const DEFAULT_HOMEY_API_HANDLER_FACTORIES: Record<string, MockHomeyApiHandlerFactory> = {
  // Report scenarios supply apiHandlers; the default has no prepared report.
  [buildRouteKey('POST', '/support-report/prepare')]: () => async () => ({ ok: false, code: 'capture_failed' }),
  [buildRouteKey('GET', '/support-report/:id')]: () => async () => ({ ok: false, code: 'report_expired' }),
  [buildRouteKey('POST', '/support-report/:id/send')]: () => async () => ({ ok: false, code: 'report_expired' }),
  [buildRouteKey('POST', SETTINGS_UI_CAR_ASSOCIATION_CONFIRM_PATH)]: () => async () => {
    throw new Error('Configure a car association handler to test confirmation');
  },
  [buildRouteKey('POST', SETTINGS_UI_CAR_ASSOCIATION_CLEAR_PATH)]: () => async () => {
    throw new Error('Configure a car association handler to test clearing confirmation');
  },
  [buildRouteKey('GET', CHARGING_ACCESS_PATH)]: () => async ({ uri }) => {
    const provider = new URLSearchParams(uri.split('?')[1]).get('provider');
    return provider === 'deye' ? { connection: 'none', enabled: false, offered: false, state: 'disabled' } : { configured: false, state: 'not_configured' };
  },
  [buildRouteKey('POST', CHARGING_ACCESS_CHECK_PATH)]: () => async () => ({ configured: false, state: 'not_configured' }),
  [buildRouteKey('DELETE', CHARGING_ACCESS_PATH)]: () => async () => ({ configured: false, state: 'not_configured' }),
  [buildRouteKey('PUT', CHARGING_ACCESS_PATH)]: () => async () => {
    throw new Error('Configure a charging access handler to test key validation');
  },
  [buildRouteKey('GET', CHARGING_CURRENT_PATH)]: () => async () => [],
  [buildRouteKey('PUT', `${CHARGING_CURRENT_PATH}/:deviceId`)]: () => async () => {
    throw new Error('Unknown charging device');
  },
  [buildRouteKey('POST', `${BATTERY_RECOVERY_PATH}/:deviceId`)]: () => async () => {
    throw new Error('Configure a battery recovery handler to test restoring a claim');
  },
  [buildRouteKey('GET', SETTINGS_UI_BOOTSTRAP_PATH)]: (homey) => async () => buildUiBootstrap(homey),
  [buildRouteKey('GET', SETTINGS_UI_DEVICES_PATH)]: (homey) => async () => ({
    devices: await resolveUiDevices(homey),
    inverterDevices: [], continuousBatteryPlans: await buildUiBatteryPlans(homey),
    chargerPhasePresets: { state: 'resolved', presets: {} },
    hasManagedSolarDevice: false,
    hasExhibitedExport: false,
  }),
  [buildRouteKey('GET', SETTINGS_UI_PLAN_PATH)]: (homey) => async () => ({
    plan: await buildUiPlan(homey),
  }),
  [buildRouteKey('GET', SETTINGS_UI_POWER_PATH)]: (homey) => async ({ uri }) => buildUiPower(homey, scopedHomeIdOf(uri)),

  [buildRouteKey('GET', SETTINGS_UI_PRICES_PATH)]: (homey) => async () => buildUiPrices(homey),
  [buildRouteKey('GET', SETTINGS_UI_DEVICE_DIAGNOSTICS_PATH)]: (homey) => async () => buildUiDiagnostics(homey),
  [buildRouteKey('GET', SETTINGS_UI_DEVICE_LOG_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'deviceLog') ?? { version: 2, entries: [], retentionDays: 7, maxEntriesPerDevice: 100, maxEntries: 1000, persistence: 'stored' }
  ),
  [buildRouteKey('GET', SETTINGS_UI_DEFERRED_OBJECTIVE_HISTORY_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'deferredObjectiveHistory') ?? { version: 1, entriesByDeviceId: {} }
  ),
  [buildRouteKey('GET', SETTINGS_UI_DEFERRED_OBJECTIVE_SETTINGS_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'deferredObjectiveSettings') ?? { objectivesByDeviceId: {} }
  ),
  [buildRouteKey('GET', DAILY_BUDGET_PATH)]: (homey) => async () => getDailyBudgetRead(homey),
  // `inactive` = weather flag off (the production handler's structural-absence member).
  [buildRouteKey('GET', SETTINGS_UI_WEATHER_ADVISOR_READOUT_PATH)]: (homey) => async () => {
    const override = getUiOverride(homey, 'weatherAdvisorReadout');
    return override ? { kind: 'readout', payload: override } : { kind: 'inactive' };
  },
  // History requires an explicit range. Query-specific fixtures use apiHandlers.
  [buildRouteKey('GET', '/diagnostics/budget/days')]: () => async () => {
    throw new Error('from and to are required');
  },
  [buildRouteKey('GET', '/diagnostics/budget/decisions')]: () => async () => {
    throw new Error('from and to are required');
  },
  [buildRouteKey('GET', SETTINGS_UI_VERSION_PATH)]: () => async () => ({ version: '0.0.0-test', timeZone: 'Europe/Oslo', homeyId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }),
  [buildRouteKey('GET', HOMEY_DEVICES_PATH)]: (homey) => async () => getUiOverride(homey, 'homeyDevices') ?? [],
  [buildRouteKey('POST', SETTINGS_UI_RECOMMENDATION_ACKNOWLEDGE_PATH)]: (homey) => ({ body }) => (
    acknowledgeRecommendation({
      get: (key) => homey.__settingsStore[key],
      getKeys: () => Object.keys(homey.__settingsStore),
      set: (key, value) => { homey.__settingsStore[key] = value; },
      unset: (key) => { delete homey.__settingsStore[key]; },
    }, body)
  ),
  [buildRouteKey('GET', SETTINGS_UI_RECOMMENDATION_CARS_PATH)]: (homey) => async () => ({
    state: 'resolved',
    cars: getUiOverride(homey, 'recommendationCars') ?? [],
  }),
  // Mirrors `readHubMarket` (lib/home/hubMarket.ts). `unavailable` is the
  // baseline, the market-neutral copy every spec expects.
  [buildRouteKey('GET', SETTINGS_UI_HUB_MARKET_PATH)]: () => async () => ({ state: 'unavailable' }),
  // Mirrors `NorwayPriceSetupSuggester` (lib/price/norwayPriceSetupSuggestion.ts).
  // No suggestion is the baseline; a spec seeds one via the
  // `priceSetupSuggestion` override.
  [buildRouteKey('GET', SETTINGS_UI_PRICE_SETUP_SUGGESTION_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'priceSetupSuggestion') ?? { gridCompany: { kind: 'none' }, priceArea: { kind: 'none' }, powerhour: { kind: 'none' } }
  ),
  [buildRouteKey('GET', HOMEY_ENERGY_METERS_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'homeyEnergyMeters') ?? []
  ),
  // Multi-home membership view. Default mirrors production's boot-window /
  // single-home empty shape (`SettingsUiHomesPayload`).
  [buildRouteKey('GET', SETTINGS_UI_HOMES_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'homes') ?? {
      homes: [],
      membershipByDeviceId: {},
      zoneTree: null,
      hasSubHomes: false,
      configDegraded: false,
      mainMeterConflictAreaName: null,
    }
  ),
  [buildRouteKey('POST', SETTINGS_UI_HOMES_SAVE_PATH)]: (homey) => async ({ body }) => {
    const override = getUiOverride(homey, 'homesSave');
    if (override !== undefined) return override;
    const request = body as { op?: unknown; source?: unknown; meterDeviceId?: unknown } | undefined;
    // Mirrors the runtime seam (`savePowerSourceSelection`): the Homey Energy
    // arm persists the meter first and then the source, the Flow arm only the
    // source — so specs observe the same store the runtime would leave.
    if (request?.op === 'set_power_source' && request.source === 'homey_energy') {
      homey.__settingsStore[HOMEY_ENERGY_METER_DEVICE_ID] = request.meterDeviceId;
      homey.__settingsStore[POWER_SOURCE] = 'homey_energy';
    }
    if (request?.op === 'set_power_source' && request.source === 'flow') {
      homey.__settingsStore[POWER_SOURCE] = 'flow';
    }
    return { ok: true };
  },
  [buildRouteKey('POST', SETTINGS_UI_REFRESH_DEVICES_PATH)]: (homey) => async () => ({
    devices: await resolveUiDevices(homey),
    inverterDevices: [], continuousBatteryPlans: await buildUiBatteryPlans(homey),
    chargerPhasePresets: { state: 'resolved', presets: {} },
    hasManagedSolarDevice: false,
    hasExhibitedExport: false,
  }),
  [buildRouteKey('POST', SETTINGS_UI_REFRESH_FLOW_CONFLICTS_PATH)]: (homey) => async () => ({
    devices: (await resolveUiDevices(homey)).map((device) => ({
      id: device.id,
      ...(device.flowConflict ? { flowConflict: device.flowConflict } : {}),
      ...(device.controlAdapter ? { controlAdapter: device.controlAdapter } : {}),
    })),
    evSocReporters: [],
    ignoredPowerUsageFlows: { state: 'none' },
  }),
  [buildRouteKey('POST', SETTINGS_UI_REFRESH_PRICES_PATH)]: (homey) => async () => buildUiPrices(homey),
  [buildRouteKey('POST', SETTINGS_UI_REFRESH_GRID_TARIFF_PATH)]: (homey) => async () => buildUiPrices(homey),
  [buildRouteKey('POST', SETTINGS_UI_LOG_PATH)]: () => async () => ({ ok: true }),
  [buildRouteKey('POST', SETTINGS_UI_PREVIEW_DAILY_BUDGET_MODEL_PATH)]: (homey) => async ({ body }) => ({
    active: getDailyBudgetRead(homey),
    candidate: getDailyBudgetPayload(homey) ?? { days: {}, todayKey: '' },
    settings: buildDailyBudgetModelSettings(homey, body),
  }),
  [buildRouteKey('POST', SETTINGS_UI_APPLY_DAILY_BUDGET_MODEL_PATH)]: (homey) => async () => (
    getDailyBudgetRead(homey)
  ),
  [buildRouteKey('POST', SETTINGS_UI_RESET_POWER_STATS_PATH)]: (homey) => async () => ({
    power: await buildUiPower(homey, null),
    dailyBudget: getDailyBudgetRead(homey),
  }),
  // Overview "Let it run now" rescue. Defaults: an unavailable preview/create
  // (the plan's rescuable set defaults to empty, so the chip fails closed).
  // Tests seed `uiState.starvationRescue*` to drive the arm/commit path.
  [buildRouteKey('POST', SETTINGS_UI_STARVATION_RESCUE_PREVIEW_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'starvationRescuePreview') ?? { ok: false, reason: 'unavailable' }
  ),
  [buildRouteKey('POST', SETTINGS_UI_STARVATION_RESCUE_CREATE_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'starvationRescueCreate') ?? { ok: false, reason: 'unavailable' }
  ),
  // Smart-task detail edit/clear lane. Defaults are unavailable so tests that
  // never wire the lane fail closed; tests seed `uiState.smartTask*` overrides
  // to drive the preview/save/clear paths.
  [buildRouteKey('POST', SETTINGS_UI_SMART_TASK_PREVIEW_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'smartTaskPreview') ?? { ok: false, reason: 'unavailable' }
  ),
  [buildRouteKey('POST', SETTINGS_UI_SMART_TASK_UPDATE_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'smartTaskUpdate') ?? { ok: false, reason: 'unavailable' }
  ),
  [buildRouteKey('POST', SETTINGS_UI_SMART_TASK_CANCEL_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'smartTaskCancel') ?? { ok: false, reason: 'unavailable' }
  ),
  // Smart-task create lane (Smart tasks page and device page). Same fail-closed
  // defaults; tests seed `uiState.smartTaskDevices` / `smartTaskCreate*`.
  [buildRouteKey('GET', SETTINGS_UI_SMART_TASK_DEVICES_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'smartTaskDevices') ?? { state: 'unavailable' }
  ),
  [buildRouteKey('POST', SETTINGS_UI_SMART_TASK_CREATE_PREVIEW_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'smartTaskCreatePreview') ?? { ok: false, reason: 'unavailable' }
  ),
  [buildRouteKey('POST', SETTINGS_UI_SMART_TASK_CREATE_PATH)]: (homey) => async () => (
    getUiOverride(homey, 'smartTaskCreate') ?? { ok: false, reason: 'unavailable' }
  ),
  [buildRouteKey('POST', LOG_HOMEY_DEVICE_PATH)]: () => async () => ({ ok: true }),
};

const buildDefaultApiHandlers = (homey: MockHomeyClient): Record<string, MockHomeyApiHandler> => (
  Object.fromEntries(
    Object.entries(DEFAULT_HOMEY_API_HANDLER_FACTORIES).map(([routeKey, buildHandler]) => [routeKey, buildHandler(homey)]),
  )
);

const resolveDeclaredRouteKey = (method: string, uri: string): string | undefined => {
  const requested = buildRouteKey(method, uri).split('/');
  return [...ALLOWED_HOMEY_API_ROUTES].find((key) => {
    const declared = key.split('/');
    return declared.length === requested.length && declared.every((part, index) => (
      part.startsWith(':') ? requested[index] !== '' : part === requested[index]
    ));
  });
};

export const getUnhandledDeclaredHomeyApiRoutes = (): string[] => (
  [...ALLOWED_HOMEY_API_ROUTES].filter((routeKey) => !Object.prototype.hasOwnProperty.call(DEFAULT_HOMEY_API_HANDLER_FACTORIES, routeKey))
);

export const buildHomeyApiMock = (
  homey: MockHomeyClient,
  apiHandlers: Partial<Record<string, MockHomeyApiHandler>> = {},
): Mock => {
  const handlers = {
    ...buildDefaultApiHandlers(homey),
    ...apiHandlers,
  };

  return vi.fn((method, uri, bodyOrCallback, cb) => {
  const callback = typeof bodyOrCallback === 'function' ? bodyOrCallback : cb;
  const body = typeof bodyOrCallback === 'function' ? undefined : bodyOrCallback;
  if (!callback) return;

  void (async () => {
    // A query-bearing URI resolves to its exact handler when a test installed
    // one, else to the path's default handler for the ONE scoped read model
    // this mock serves from settings slots (`ui_power?homeId=`); every other
    // scoped read keeps 404ing, which is how the cache specs observe a miss.
    const path = uri.split('?')[0];
    const declaredRouteKey = resolveDeclaredRouteKey(method, path);
    if (!declaredRouteKey) {
      callback(buildHomeyApi404(method, uri));
      return;
    }

    const handler = handlers[buildRouteKey(method, uri)]
      ?? (path === uri || path === SETTINGS_UI_POWER_PATH ? handlers[declaredRouteKey] : undefined);

    if (!handler) {
      callback(new Error(`No Homey API mock configured for ${method} ${uri}`));
      return;
    }

    callback(null, await handler({
      body,
      homey,
      method,
      uri,
    }));
  })().catch((error) => {
    callback(error instanceof Error ? error : new Error(String(error)));
  });
  });
};

export const createHomeyMock = (options: CreateHomeyMockOptions = {}): MockHomeyClient => {
  const settingsStore = { ...(options.settings ?? {}) };
  const uiState = { ...(options.uiState ?? {}) };
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {};
  const timeZone = options.timeZone ?? DEFAULT_TIMEZONE;

  const homey = {
    __listeners: listeners,
    __settingsStore: settingsStore,
    __uiState: uiState,
    ready: vi.fn().mockResolvedValue(undefined),
    get: vi.fn((key: string, cb: (err: Error | null, value?: unknown) => void) => {
      if (Object.prototype.hasOwnProperty.call(settingsStore, key)) {
        cb(null, settingsStore[key]);
        return;
      }
      cb(null, null);
    }),
    set: vi.fn((key: string, value: unknown, cb?: (err: Error | null) => void) => {
      settingsStore[key] = value;
      cb?.(null);
    }),
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      if (!listeners[event]) listeners[event] = [];
      listeners[event].push(cb);
    }),
    clock: {
      getTimezone: () => timeZone,
    },
    i18n: {
      getTimezone: () => timeZone,
    },
  } as MockHomeyClient;

  homey.api = buildHomeyApiMock(homey, options.apiHandlers);
  return homey;
};

export const installHomeyMock = (options: CreateHomeyMockOptions = {}): MockHomeyClient => {
  const homey = createHomeyMock(options);
  (globalThis as { Homey?: MockHomeyClient }).Homey = homey;
  if (typeof window !== 'undefined') {
    (window as Window & { Homey?: MockHomeyClient }).Homey = homey;
  }
  return homey;
};

/**
 * Typed view of the mock `installHomeyMock` parked on `globalThis`, for suites that drive the
 * WebView through the global rather than the returned handle.
 *
 * An accessor rather than a `declare global`, because the global is not always this mock:
 * `homey.test.ts` parks arbitrary values there to exercise client discovery, and the Playwright
 * fixtures install a different browser-side stub. Declaring it repo-wide would type those as a
 * `MockHomeyClient` they are not.
 */
export const installedHomeyMock = (): MockHomeyClient => {
  const homey = (globalThis as { Homey?: MockHomeyClient }).Homey;
  if (!homey) throw new Error('installedHomeyMock() called before installHomeyMock()');
  return homey;
};

export const emitHomeyEvent = (homey: MockHomeyClient, event: string, ...args: unknown[]) => {
  const listeners = homey.__listeners[event] || [];
  listeners.forEach((listener) => {
    listener(...args);
  });
};
