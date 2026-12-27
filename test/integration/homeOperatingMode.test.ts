import { ModePriorityCatalog } from '../../packages/shared-domain/src/settings/modePriorities';
import { controlContestsForTest } from '../helpers/controlContests';
import { createExternalOffHoldPolicy as createSettingsExternalOffHoldPolicy } from '../../lib/observer/externalOffHoldSettings';
import { configuredLastResortFrom } from '../utils/configuredLastResortFixture';
import type { ExternalOffHoldSettingsStore } from '../../lib/observer/externalOffHold';
// Integration coverage for the per-home operating mode (multi-home):
// - the settings→bundle seam: an `operating_mode:<homeId>` write routes
//   through the REAL settings handler to ONE bundle's mode rebuild — never to
//   main's mode handler, main's snapshot loader, or the global Flow trigger;
// - the resolution chain (per-home value → global default) observable in the
//   bundle diagnostics, with transitions edge-logged NAMING the home;
// - the stuck-cold guard: a pinned mode with no `mode_device_targets` record
//   follows the global mode — the effective mode always indexes a real
//   record, never an empty-object default;
// - the global mode fan-out still reaching every home without a pinned mode;
// - the rename seam: the UI publishes the new record alongside the old one
//   before a `mode_aliases` write fans out to sub-home plans, then removes the
//   old record only after every pin resolves to the new one — no intermediate
//   global fallback may actuate a warmer target;
// - the malformed-pin boundary: a non-string `operating_mode:<homeId>` value
//   fails safe onto the global mode — never read as an intentional unpin;
// - the priorities seam: a `capacity_priorities` reorder fans out to sub-home
//   plans, so a pinned area adopts its new shedding order without waiting for
//   an unrelated rebuild;
// - the read-failure boundary: a THROWN `operating_mode:<homeId>` settings
//   read is contained at the adapter, `HomeModeCatalog` reports its own
//   unavailability, and the mode-change rebuild still completes;
// - fulfilled `undefined` for an existing pin is a suspect read that preserves
//   a known pin; only a key list that omits the pin proves a genuine unpin;
// - the device-scoped reader feeding a setpoint-only device's default limit: a
//   THROWN pin read answers unavailable, never the global mode's target.
// Pin faults (`unconfigured_mode`, `malformed_pin`) are NOT logged by any
// production path — `resolveOperatingModeForDevice` folds them into
// `unavailable` silently, so these tests assert the containment, not an event.
// Only outward seams are mocked: the shared mock Homey settings store backs
// the real homes store and settings handler; bundles run their real plan
// engine/service.
import { createModeOwnershipTransfer } from '../../setup/homeRuntime/createModeOwnershipTransfer';
import { createSampledMeterIdentityWithoutRestoredSample } from '../helpers/homeMembership';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Homey from 'homey';
import type { AppContext } from '../../lib/app/appContext';
import type { HomeConfig } from '../../lib/home/homeConfig';
import { createHomeRuntimeRegistry, type HomeRuntimeRegistry } from '../../setup/homeRuntime/homeRuntimeRegistry';
import { readGoverningModeDeviceTargetC } from '../../lib/home/modeDeviceTargetsRead';
import { HomeMembershipService } from '../../lib/home/homeMembershipService';
import {
  createDeviceHomeAssignmentsStore,
  createHomesStore as createRawHomesStore,
} from '../../lib/home/homeRegistryStore';
import { registerSettingsHandler } from '../../setup/appInit/registerSettingsHandler';
import { PlanService } from '../../lib/plan/planService';
import { getLogger } from '../../lib/logging/logger';
import {
  CAPACITY_PRIORITIES,
  CONTROLLABLE_DEVICES,
  MANAGED_DEVICES,
  MODE_ALIASES,
  MODE_DEVICE_TARGETS,
  OPERATING_MODE_SETTING,
  POWER_SOURCE,
} from '../../lib/utils/settingsKeys';
import {
  createHomeModeCatalog,
  readPersistedHomeModeCatalog,
} from '../../lib/home/homeModeCatalog';
import { transferModeTargetsForOwnershipMoves } from '../../lib/home/homeModeCatalogOwnership';
import { drainPending } from '../utils/asyncDrain';
import { captureLogger, type LoggerCapture } from '../utils/loggerCapture';
import { getHomeModeCatalogForTest, configureHomeModeCatalog, createAppContextMock } from '../helpers/appContextTestHelpers';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';
import { testLogger } from '../utils/testLogger';
import { MeterMonthlyPeaks } from '../../lib/power/meterMonthlyPeak';

const createExternalOffHoldPolicy = (store: ExternalOffHoldSettingsStore) => (
  createSettingsExternalOffHoldPolicy(store, configuredLastResortFrom(store))
);

const homeyLike = mockHomeyInstance as unknown as Homey.App['homey'];

const HOME_A = { homeId: 'h_a', name: 'Annex', rootZoneId: 'z2', meterDeviceId: 'm-a' };
const HOME_B = { homeId: 'h_b', name: 'Cabin', rootZoneId: 'z3', meterDeviceId: 'm-b' };
const writeHomesConfig = (config: HomeConfig): void => {
  createRawHomesStore(homeyLike.settings).write(config);
};

type Rig = { ctx: AppContext; registry: HomeRuntimeRegistry };

const createCatalogFor = (ctx: AppContext, homeId: string) => createHomeModeCatalog(
  homeId,
  ctx.homey.settings,
  () => getHomeModeCatalogForTest(ctx).getSnapshot(),
  () => ctx.deviceControlSettings.managedDevices,
  () => ctx.homeMembership,
  () => getLogger('homes'),
  { readHomeBatteryDevices: () => ({ status: 'resolved', deviceIds: new Set() }), readDeviceControlAdapter: () => undefined },
);

/** The sub-homes with a live runtime bundle. */
const liveHomeIds = (rig: Rig): string[] => rig.registry.getLiveBundles().map((bundle) => bundle.homeId);

const buildRig = (): Rig => {
  const ctx = createAppContextMock({
    homey: homeyLike,
    // Built with the device transport in production, before the settings handler.
    externalOffHold: createExternalOffHoldPolicy(homeyLike.settings),
    deviceManager: {
requestProductionControl: async () => { throw new Error('Unexpected inverter control'); },
      getSnapshot: () => [],
      getBinaryCommandConfirmationSnapshot: () => [],
      getAssociatedCar: () => undefined,
      requestBinaryControl: vi.fn(async () => undefined),
      requestTemperatureTarget: vi.fn(async (_deviceId: string, desired: number) => desired),
      canTurnOnDevice: () => true,
      resolveTemperatureTarget: vi.fn((_deviceId: string, desired: number) => desired),
      requestSteppedLoadStep: vi.fn(async () => ({ requested: false, reason: 'command_unavailable' })),
    } as unknown as AppContext['deviceManager'],
    latestTargetSnapshot: [],
    // Route the mock's structured-log seam to the REAL root logger so the
    // shared captureLogger helper observes the accessor's transition events.
    getStructuredLogger: (component: string) => getLogger(component),
  });
  configureHomeModeCatalog(ctx, { targets: {
    Home: { 'dev-1': 21 },
    Cooler: { 'dev-1': 16 },
    Away: { 'dev-1': 12 },
  }, priorities: {
    Home: { 'dev-1': 1 },
    Cooler: { 'dev-1': 7 },
  } });
  const registry = createHomeRuntimeRegistry(
    ctx,
    getHomeModeCatalogForTest(ctx),
    { isSubHomeExecutionReady: () => true },
    createRawHomesStore(ctx.homey.settings),
    createModeOwnershipTransfer(ctx, getHomeModeCatalogForTest(ctx)),
    controlContestsForTest().contests,
    new MeterMonthlyPeaks(),
    { onShortfallAlert: () => undefined },
  );
  return { ctx, registry };
};

const diagnosticsFor = (registry: HomeRuntimeRegistry, homeId: string) => {
  const entry = registry.getDiagnostics().find((diag) => diag.homeId === homeId);
  if (!entry) throw new Error(`no bundle diagnostics for ${homeId}`);
  return entry;
};

describe('per-home operating mode (settings → bundle seam)', () => {
  let rig: Rig;
  let logs: LoggerCapture;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'],
    });
    vi.setSystemTime(Date.UTC(2026, 0, 15, 12, 0, 0));
    resetMockHomey();
    mockHomeyInstance.settings.set(POWER_SOURCE, 'homey_energy');
    logs = captureLogger();
    rig = buildRig();
  });

  afterEach(async () => {
    rig.registry.teardownAll();
    await drainPending();
    rig.ctx.timers.clearAll();
    logs.restore();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('initializes an area catalog once, filters it by ownership, and commits the marker last', () => {
    configureHomeModeCatalog(rig.ctx, {
      aliases: { cooler: 'Cooler' },
      priorities: {
        Home: { 'dev-1': 1, 'dev-main': 2 },
        Cooler: { 'dev-main': 1, 'dev-1': 2 },
      },
      targets: {
        Home: { 'dev-1': 21, 'dev-main': 20 },
        Cooler: { 'dev-1': 16, 'dev-main': 18 },
      },
    });
    rig.ctx.homeMembership = {
      isOwnershipReady: () => true,
      hasPendingOwnershipGeneration: () => false,
      getHomeIdForDevice: (deviceId: string) => deviceId === 'dev-1' ? 'h_a' : 'main',
    } as unknown as AppContext['homeMembership'];
    const setSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const catalog = createCatalogFor(rig.ctx, 'h_a');

    catalog.reload();

    expect(catalog.isInitialized()).toBe(true);
    expect(catalog.getSnapshot()).toEqual({
      modePriorityCatalog: expect.any(ModePriorityCatalog),
      operatingMode: 'Home',
      aliases: { cooler: 'Cooler' },
      priorities: {
        Home: { 'dev-1': 1 },
        Cooler: { 'dev-1': 1 },
      },
      targets: {
        Home: { 'dev-1': 21 },
        Cooler: { 'dev-1': 16 },
      },
    });
    expect(setSpy.mock.calls.at(-1)).toEqual(['mode_catalog_initialized:h_a', true]);
    const writeCount = setSpy.mock.calls.length;
    catalog.reload();
    expect(setSpy).toHaveBeenCalledTimes(writeCount);
  });

  it('defers a new area catalog initialization until its registry can publish the bundle', () => {
    const setSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const catalog = createCatalogFor(rig.ctx, 'h_a');

    expect(catalog.isInitialized()).toBe(false);
    expect(setSpy).not.toHaveBeenCalled();

    catalog.reload();

    expect(catalog.isInitialized()).toBe(true);
    expect(setSpy.mock.calls.at(-1)).toEqual(['mode_catalog_initialized:h_a', true]);
  });

  it('retains an initialized area catalog when a committed settings key disappears', () => {
    mockHomeyInstance.settings.set('mode_catalog_initialized:h_a', true);
    mockHomeyInstance.settings.set('mode_aliases:h_a', {});
    mockHomeyInstance.settings.set('capacity_priorities:h_a', { Home: { 'dev-1': 1 } });
    mockHomeyInstance.settings.set('mode_device_targets:h_a', { Home: { 'dev-1': 22 } });
    mockHomeyInstance.settings.set('operating_mode:h_a', 'Home');
    const catalog = createCatalogFor(rig.ctx, 'h_a');
    catalog.reload();
    expect(catalog.getSnapshot().targets).toEqual({ Home: { 'dev-1': 22 } });

    const getValue = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    vi.spyOn(mockHomeyInstance.settings, 'get').mockImplementation((key: string) => (
      key === 'mode_device_targets:h_a' ? null : getValue(key)
    ));
    const getKeys = mockHomeyInstance.settings.getKeys.bind(mockHomeyInstance.settings);
    const keyList = vi.spyOn(mockHomeyInstance.settings, 'getKeys').mockImplementation(() => (
      getKeys().filter((key) => key !== 'mode_device_targets:h_a')
    ));
    catalog.reload();

    expect(catalog.getSnapshot().targets).toEqual({ Home: { 'dev-1': 22 } });
    expect(logs.findEvents('home_mode_catalog_unavailable')).toContainEqual(expect.objectContaining({ homeId: 'h_a' }));
    keyList.mockRestore();
  });

  it('adopts a valid Main mode change while retaining a malformed sibling preference', () => {
    configureHomeModeCatalog(rig.ctx, {
      priorities: { Home: { 'dev-1': 1 } },
      targets: { Home: { 'dev-1': 22 } },
    });
    mockHomeyInstance.settings.set('capacity_priorities', { malformed: null });
    mockHomeyInstance.settings.set(OPERATING_MODE_SETTING, 'Away');

    getHomeModeCatalogForTest(rig.ctx).reload();

    expect(getHomeModeCatalogForTest(rig.ctx).getSnapshot()).toMatchObject({
      operatingMode: 'Away',
      priorities: { Home: { 'dev-1': 1 } },
      targets: { Home: { 'dev-1': 22 } },
    });
  });

  it('initializes an unwritten area catalog when Homey returns null for missing settings', () => {
    rig.ctx.homeMembership = {
      isOwnershipReady: () => true,
      hasPendingOwnershipGeneration: () => false,
      getHomeIdForDevice: (deviceId: string) => deviceId === 'dev-1' ? 'h_a' : 'main',
    } as unknown as AppContext['homeMembership'];
    const originalGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    vi.spyOn(mockHomeyInstance.settings, 'get').mockImplementation((key: string) => (
      originalGet(key) ?? null
    ));
    const setSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const catalog = createCatalogFor(rig.ctx, 'h_a');

    catalog.reload();

    expect(catalog.isInitialized()).toBe(true);
    expect(catalog.getSnapshot()).toMatchObject({
      operatingMode: 'Home',
      priorities: { Home: { 'dev-1': 1 } },
      targets: { Home: { 'dev-1': 21 } },
    });
    expect(setSpy.mock.calls.at(-1)).toEqual(['mode_catalog_initialized:h_a', true]);
  });

  it('creates an independent Home mode instead of inheriting Main’s active mode', () => {
    configureHomeModeCatalog(rig.ctx, {
      operatingMode: 'Away', priorities: { Away: { 'dev-1': 1 } }, targets: { Away: { 'dev-1': 12 } },
    });
    rig.ctx.homeMembership = {
      isOwnershipReady: () => true,
      hasPendingOwnershipGeneration: () => false,
      getHomeIdForDevice: () => 'h_a',
    } as unknown as AppContext['homeMembership'];
    const catalog = createCatalogFor(rig.ctx, 'h_a');

    catalog.reload();

    expect(catalog.getSnapshot()).toMatchObject({
      operatingMode: 'Home',
      priorities: {
        Away: { 'dev-1': 1 },
        Home: {},
      },
      targets: {
        Away: { 'dev-1': 12 },
        Home: {},
      },
    });
    expect(mockHomeyInstance.settings.get(`${OPERATING_MODE_SETTING}:h_a`)).toBe('Home');
  });

  it('keeps the new Home mode literal when Main previously renamed Home', () => {
    configureHomeModeCatalog(rig.ctx, {
      operatingMode: 'Work', aliases: { home: 'Work' },
      priorities: { Work: { 'dev-1': 1 } }, targets: { Work: { 'dev-1': 20 } },
    });
    const catalog = createCatalogFor(rig.ctx, 'h_a');

    catalog.reload();

    expect(catalog.getSnapshot()).toMatchObject({
      operatingMode: 'Home',
      aliases: {},
      priorities: { Home: {} },
      targets: { Home: {} },
    });
  });

  it('rejects an active mode that has priorities but no target record', () => {
    mockHomeyInstance.settings.set('mode_catalog_initialized:h_a', true);
    mockHomeyInstance.settings.set('mode_aliases:h_a', {});
    mockHomeyInstance.settings.set('capacity_priorities:h_a', {
      Home: { 'dev-1': 1 },
      Cooler: { 'dev-1': 2 },
    });
    mockHomeyInstance.settings.set('mode_device_targets:h_a', {
      Home: { 'dev-1': 21 },
    });
    mockHomeyInstance.settings.set('operating_mode:h_a', 'Cooler');

    const catalog = createCatalogFor(rig.ctx, 'h_a');
    catalog.reload();

    expect(catalog.getSnapshot().operatingMode).toBe('Home');
  });

  it('initializes area catalogs before owner-aware mode resolution', () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    getHomeModeCatalogForTest(rig.ctx).setOperatingMode('Away');
    rig.ctx.homeMembership = {
      isOwnershipReady: () => true,
      hasPendingOwnershipGeneration: () => false,
      getHomeIdForDevice: () => 'h_a',
    } as unknown as AppContext['homeMembership'];
    const originalGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    vi.spyOn(mockHomeyInstance.settings, 'get').mockImplementation((key: string) => (
      originalGet(key) ?? null
    ));

    expect(rig.registry.prepareModeCatalogsForOwnership()).toBe(true);

    expect(mockHomeyInstance.settings.get('mode_catalog_initialized:h_a')).toBe(true);
    expect(getHomeModeCatalogForTest(rig.ctx).resolveOperatingModeForDevice('dev-1')).toMatchObject({
      state: 'resolved',
      mode: 'Home',
      homeId: 'h_a',
      catalogHomeId: 'h_a',
    });
  });

  it('carries the configured target, not a lowered live setpoint, across an area move', () => {
    mockHomeyInstance.settings.set('mode_catalog_initialized:h_a', true);
    mockHomeyInstance.settings.set('mode_aliases:h_a', {});
    mockHomeyInstance.settings.set('capacity_priorities:h_a', { Home: { 'dev-1': 1 } });
    mockHomeyInstance.settings.set('mode_device_targets:h_a', { Home: { 'dev-1': 22 } });
    mockHomeyInstance.settings.set('operating_mode:h_a', 'Home');
    mockHomeyInstance.settings.set('mode_catalog_initialized:h_b', true);
    mockHomeyInstance.settings.set('mode_aliases:h_b', {});
    mockHomeyInstance.settings.set('capacity_priorities:h_b', { Home: {} });
    mockHomeyInstance.settings.set('mode_device_targets:h_b', { Home: {} });
    mockHomeyInstance.settings.set('operating_mode:h_b', 'Home');

    const result = transferModeTargetsForOwnershipMoves(
      rig.ctx.homey.settings,
      getHomeModeCatalogForTest(rig.ctx),
      () => rig.ctx.deviceControlSettings.managedDevices,
      () => rig.ctx.homeMembership,
      [{ deviceId: 'dev-1', fromHomeId: 'h_a', toHomeId: 'h_b' }],
    );

    expect(result).toEqual({ completedDeviceIds: ['dev-1'], failedDeviceIds: [] });
    expect(mockHomeyInstance.settings.get('mode_device_targets:h_b')).toEqual({
      Home: { 'dev-1': 22 },
    });
  });

  it.each([undefined, null])(
    'never recopies Main when the existing initialization marker reads %s',
    (ambiguousMarker) => {
      const catalog = createCatalogFor(rig.ctx, 'h_a');
      catalog.reload();
      mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Cooler');
      catalog.reload();
      expect(catalog.getSnapshot().operatingMode).toBe('Cooler');
      const writeCount = vi.spyOn(mockHomeyInstance.settings, 'set').mock.calls.length;
      const originalGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
      vi.spyOn(mockHomeyInstance.settings, 'get').mockImplementation((key: string) => (
        key === 'mode_catalog_initialized:h_a' ? ambiguousMarker : originalGet(key)
      ));

      catalog.reload();

      expect(catalog.getSnapshot().operatingMode).toBe('Cooler');
      expect(mockHomeyInstance.settings.set).toHaveBeenCalledTimes(writeCount);
      expect(logs.findEvents('home_mode_catalog_unavailable')).toContainEqual(expect.objectContaining({ homeId: 'h_a' }));
    },
  );

  it('waits rather than overwriting a pre-migration area selection on an ambiguous read', () => {
    const pinKey = `${OPERATING_MODE_SETTING}:h_a`;
    mockHomeyInstance.settings.set(pinKey, 'Cooler');
    const originalGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    const getSpy = vi.spyOn(mockHomeyInstance.settings, 'get').mockImplementation((key: string) => (
      key === pinKey ? undefined : originalGet(key)
    ));
    const setSpy = vi.spyOn(mockHomeyInstance.settings, 'set');
    const catalog = createCatalogFor(rig.ctx, 'h_a');

    catalog.reload();

    expect(catalog.isInitialized()).toBe(false);
    expect(setSpy).not.toHaveBeenCalled();
    getSpy.mockRestore();
    catalog.reload();
    expect(catalog.getSnapshot().operatingMode).toBe('Cooler');
  });

  // Mirror of the real `loadCapacitySettings` for the rename seam: reload
  // aliases + targets from the settings store into the ctx state the accessor
  // closures read — same order as the app's loader.
  const reloadCapacitySettingsFromStore = (): void => {
    const aliasesRaw = mockHomeyInstance.settings.get('mode_aliases') as
      Record<string, string> | null;
    const targets = mockHomeyInstance.settings.get('mode_device_targets') as
      Record<string, Record<string, number>> | null;
    configureHomeModeCatalog(rig.ctx, {
      aliases: aliasesRaw ?? {},
      ...(targets === null ? {} : { targets }),
    });
  };

  const registerAreaSettings = () => registerSettingsHandler(
    rig.ctx,
    () => getHomeModeCatalogForTest(rig.ctx).getOperatingMode(),
    () => {},
    () => rig.registry,
    () => {}, () => {}, () => {}, () => {}, () => {},
  );

  it('routes a suffixed operating_mode write to ONE bundle; main\'s mode dispatch never runs', async () => {
    writeHomesConfig({ subHomes: [HOME_A, HOME_B] });
    rig.registry.reconcile();
    await drainPending();
    const rebuild = vi.spyOn(PlanService.prototype, 'rebuildPlanFromCache');

    const stopSettingsHandler = registerAreaSettings();
    try {
      mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Cooler');
      await drainPending();

      expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
      // The sibling home keeps following the global mode.
      expect(diagnosticsFor(rig.registry, 'h_b').operatingMode).toBe('Home');
      // Exactly ONE bundle re-planned on the mode write.
      expect(rebuild.mock.calls.filter(
        ([trigger, options]) => trigger === 'settings' && options?.detail === 'mode_targets',
      ))
        .toHaveLength(1);

      // Mutation guards: the suffixed write must never fall through to the
      // main home's exact-key dispatch.
      expect(getHomeModeCatalogForTest(rig.ctx).getSnapshot().operatingMode).toBe('Home');
      expect(rig.ctx.loadCapacitySettings).not.toHaveBeenCalled();
      expect(rig.ctx.notifyOperatingModeChanged).not.toHaveBeenCalled();

      // The transition is edge-logged, naming the home.
      const transitions = logs.findEvents('home_operating_mode_changed')
        .filter((event) => event.homeId === 'h_a');
      expect(transitions.at(-1)).toMatchObject({
        homeId: 'h_a',
        mode: 'Cooler',
        previousMode: 'Home',
        source: 'per_home',
      });
    } finally {
      stopSettingsHandler();
    }
  });

  it('rebuilds the owning bundle when a per-home operating mode pin is unset', async () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Cooler');
    rig.registry.reconcile();
    await drainPending();
    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
    const rebuild = vi.spyOn(PlanService.prototype, 'rebuildPlanFromCache');

    const stopSettingsHandler = registerAreaSettings();
    try {
      mockHomeyInstance.settings.unset(`${OPERATING_MODE_SETTING}:h_a`);
      await drainPending();

      expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Home');
      expect(rebuild.mock.calls.filter(
        ([trigger, options]) => trigger === 'settings' && options?.detail === 'mode_targets',
      ))
        .toHaveLength(1);
      expect(rig.ctx.loadCapacitySettings).not.toHaveBeenCalled();
      expect(rig.ctx.notifyOperatingModeChanged).not.toHaveBeenCalled();
    } finally {
      stopSettingsHandler();
    }
  });

  it('keeps an area on a configured local mode when an invalid active mode is written', async () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    rig.registry.reconcile();
    await drainPending();

    mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Ghost');
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();

    const effectiveMode = diagnosticsFor(rig.registry, 'h_a').operatingMode;
    expect(effectiveMode).toBe('Home');
    const targets = mockHomeyInstance.settings.get(`${MODE_DEVICE_TARGETS}:h_a`) as
      Record<string, Record<string, number>>;
    expect(targets[effectiveMode]).toEqual({ 'dev-1': 21 });
  });

  it('an additive mode rename never rebuilds a pinned area through the global fallback', async () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    rig.registry.reconcile();
    await drainPending();

    // The mock ctx loader is inert; mirror the real `loadCapacitySettings` so
    // the handler's reload updates what the accessor closures read.
    vi.mocked(rig.ctx.loadCapacitySettings)
      .mockImplementation(reloadCapacitySettingsFromStore);

    const stopSettingsHandler = registerAreaSettings();
    try {
      mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Cooler');
      await drainPending();
      expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');

      const rebuild = vi.spyOn(PlanService.prototype, 'rebuildPlanFromCache');
      const countModeRebuilds = (): number => rebuild.mock.calls
        .filter(([trigger, options]) => trigger === 'settings' && options?.detail === 'mode_targets')
        .length;
      const transitionsBefore = logs.findEvents('home_operating_mode_changed')
        .filter((event) => event.homeId === 'h_a').length;

      // The rename flow mutates only this area's catalog and first adds the
      // new record alongside the old one.
      mockHomeyInstance.settings.set(`${MODE_DEVICE_TARGETS}:h_a`, {
        Home: { 'dev-1': 21 },
        Cooler: { 'dev-1': 16 },
        Chill: { 'dev-1': 16 },
        Away: { 'dev-1': 12 },
      });
      await drainPending();
      const additiveRebuilds = countModeRebuilds();
      expect(additiveRebuilds).toBeGreaterThan(0);
      expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');

      // The alias commit switches the pin to the new, already-present record.
      mockHomeyInstance.settings.set(`${MODE_ALIASES}:h_a`, { cooler: 'Chill' });
      await drainPending();
      expect(countModeRebuilds()).toBeGreaterThan(additiveRebuilds);

      // Only after aliases resolve every old pin does the UI remove the old
      // record. That final targets write must keep the area on Chill.
      mockHomeyInstance.settings.set(`${MODE_DEVICE_TARGETS}:h_a`, {
        Home: { 'dev-1': 21 },
        Chill: { 'dev-1': 16 },
        Away: { 'dev-1': 12 },
      });
      await drainPending();
      expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Chill');

      // The entire transition has exactly one effective-mode edge:
      // Cooler → Chill. In particular, no intermediate Home/global rebuild
      // can command a warmer target and add load.
      const transitions = logs.findEvents('home_operating_mode_changed')
        .filter((event) => event.homeId === 'h_a')
        .slice(transitionsBefore);
      expect(transitions).toHaveLength(1);
      expect(transitions.at(-1)).toMatchObject({ mode: 'Chill', source: 'per_home' });
      } finally {
      stopSettingsHandler();
    }
  });

  it('an area priority reorder rebuilds only that area with its new order', async () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    rig.registry.reconcile();
    await drainPending();

    const stopSettingsHandler = registerAreaSettings();
    try {
      mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Cooler');
      await drainPending();
      expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');

      const rebuild = vi.spyOn(PlanService.prototype, 'rebuildPlanFromCache');
      const countBundleRebuilds = (): number => rebuild.mock.calls
        .filter(([trigger, options]) => trigger === 'settings' && options?.detail === 'mode_targets')
        .length;

      // Reorder the pinned mode's ranking. Priorities are ranked per mode and
      // a sub-home resolves them through its OWN effective mode, so this write
      // must re-run the pinned area's planner — an area whose meter is silent
      // gets no power-driven rebuild to pick the new order up later.
      mockHomeyInstance.settings.set(`${CAPACITY_PRIORITIES}:h_a`, {
        Home: { 'dev-1': 1 },
        Cooler: { 'dev-2': 1, 'dev-1': 2 },
      });
      await drainPending();

      // Without the fan-out the pinned area keeps its previous shedding order
      // until an unrelated rebuild.
      expect(countBundleRebuilds()).toBeGreaterThan(0);
      const persisted = readPersistedHomeModeCatalog(
        rig.ctx.homey.settings, 'h_a', rig.ctx.deviceControlSettings.managedDevices, rig.ctx.homeMembership,
      );
      expect(persisted.state).toBe('resolved');
      if (persisted.state === 'resolved') {
        expect(persisted.snapshot.modePriorityCatalog
          .getOrder(persisted.snapshot.operatingMode, ['dev-1', 'dev-2'], () => false).getPriority('dev-1')).toBe(2);
      }
    } finally {
      stopSettingsHandler();
    }
  });

  it('fails a malformed area active-mode value safe onto Home', async () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    rig.registry.reconcile();
    await drainPending();

    mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 42);
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();

    const effectiveMode = diagnosticsFor(rig.registry, 'h_a').operatingMode;
    expect(effectiveMode).toBe('Home');
    // Corrupt persisted input never becomes a planner lookup key.
    const targets = mockHomeyInstance.settings.get(`${MODE_DEVICE_TARGETS}:h_a`) as
      Record<string, Record<string, number>>;
    expect(targets[effectiveMode]).toBeDefined();
  });

  it('contains a THROWN pinned-mode read: last-known mode held, catalog reports unavailable, rebuild completes', async () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    rig.registry.reconcile();
    await drainPending();
    mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Cooler');
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();
    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
    const transitionsBefore = logs.findEvents('home_operating_mode_changed')
      .filter((event) => event.homeId === 'h_a').length;

    // A transient settings-backend failure for the pin key only.
    const passthroughGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    const readSpy = vi.spyOn(mockHomeyInstance.settings, 'get')
      .mockImplementation((key: string) => {
        if (key === `${OPERATING_MODE_SETTING}:h_a`) {
          throw new Error('settings backend unavailable');
        }
        return passthroughGet(key);
      });

    // The mode-change rebuild fan-out must complete despite the failing read:
    // an escaping exception fails the rebuild with NO retry, and a silent-meter
    // area gets no power-driven rebuild to self-heal from that miss.
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();
    expect(logs.findEvents('home_mode_targets_rebuild_failed')).toHaveLength(0);

    // The persisted pin truth is unknown: hold the LAST-KNOWN effective mode
    // (never a flip to the global fallback), with its own surfaced fault.
    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
    expect(logs.findEvents('home_mode_catalog_unavailable')).toContainEqual(expect.objectContaining({ homeId: 'h_a' }));

    // Edge-triggered: repeated failing resolves surface ONE fault, and holding
    // the last-known mode is never logged as a mode transition.
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();
    expect(logs.findEvents('home_mode_catalog_unavailable').filter((event) => event.homeId === 'h_a')).toHaveLength(1);
    expect(logs.findEvents('home_operating_mode_changed')
      .filter((event) => event.homeId === 'h_a')).toHaveLength(transitionsBefore);

    // Recovery: the next successful read re-adopts the pin, no residue.
    readSpy.mockRestore();
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();
    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
  });

  it('holds an established pin across a fulfilled undefined for the existing key', async () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    rig.registry.reconcile();
    await drainPending();
    const pinKey = `${OPERATING_MODE_SETTING}:h_a`;
    mockHomeyInstance.settings.set(pinKey, 'Cooler');
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();
    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
    const transitionsBefore = logs.findEvents('home_operating_mode_changed')
      .filter((event) => event.homeId === 'h_a').length;

    const originalGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    const getSpy = vi.spyOn(mockHomeyInstance.settings, 'get')
      .mockImplementation((key: string) => (key === pinKey ? undefined : originalGet(key)));

    // A fulfilled miss is not positive evidence that the user cleared the
    // pin. The one-shot fan-out must keep the established Cooler mode, never
    // rebuild against the warmer global Home targets.
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();
    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
    expect(logs.findEvents('home_operating_mode_changed')
      .filter((event) => event.homeId === 'h_a')).toHaveLength(transitionsBefore);
    expect(logs.findEvents('home_mode_catalog_unavailable')).toContainEqual(expect.objectContaining({ homeId: 'h_a' }));

    getSpy.mockRestore();
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();
    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
  });

  it('holds an established pin when a listed key reads null', async () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    rig.registry.reconcile();
    await drainPending();
    const pinKey = `${OPERATING_MODE_SETTING}:h_a`;
    mockHomeyInstance.settings.set(pinKey, 'Cooler');
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();
    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');

    const originalGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    const getSpy = vi.spyOn(mockHomeyInstance.settings, 'get')
      .mockImplementation((key: string) => (key === pinKey ? null : originalGet(key)));

    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();

    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
    expect(logs.findEvents('home_mode_catalog_unavailable')).toContainEqual(expect.objectContaining({ homeId: 'h_a' }));
    getSpy.mockRestore();
  });

  it('a global mode change leaves every initialized area catalog independent', async () => {
    writeHomesConfig({ subHomes: [HOME_A, HOME_B] });
    rig.registry.reconcile();
    await drainPending();
    mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Cooler');
    rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_a');
    await drainPending();

    // The real app reloads its Main mode catalog before
    // the fan-out; the mock's loader is inert, so the rig mirrors that order.
    getHomeModeCatalogForTest(rig.ctx).setOperatingMode('Away');
    rig.registry.onModeSettingsChanged();
    await drainPending();

    expect(diagnosticsFor(rig.registry, 'h_b').operatingMode).toBe('Home');
    expect(diagnosticsFor(rig.registry, 'h_a').operatingMode).toBe('Cooler');
    const followerTransitions = logs.findEvents('home_operating_mode_changed')
      .filter((event) => event.homeId === 'h_b');
    expect(followerTransitions).toHaveLength(0);
  });

  it('treats a pinned-mode write for an unknown homeId as transient (no throw, no teardown)', async () => {
    writeHomesConfig({ subHomes: [HOME_A] });
    rig.registry.reconcile();
    await drainPending();

    expect(() => rig.registry.onHomeScopedSettingChanged(OPERATING_MODE_SETTING, 'h_ghost'))
      .not.toThrow();
    expect(liveHomeIds(rig)).toEqual(['h_a']);
  });
});

// The device-scoped reader (`resolveOperatingModeForDevice`) feeds the target a
// setpoint-only device's shed default is derived from each plan build
// (`readGoverningModeDeviceTargetC`). It is stateless: a failed pin read answers
// unavailable, never the global mode's target, and the catalog owner answers
// that with the last resolved target. Nothing is persisted from it.
// Only outward seams are mocked: the shared mock settings store backs the real
// membership service.
describe('per-home operating mode (device-scoped mode target)', () => {
  const ZONES = {
    z1: { id: 'z1', name: 'Home', parent: null },
    z2: { id: 'z2', name: 'Annex', parent: 'z1' },
  };
  // Distinguishable targets: pinned 'Cooler' → 20, global 'Home' → 24.
  const MODE_TARGETS = { Home: { 'vt-1': 24 }, Cooler: { 'vt-1': 20 } };

  let ctx: AppContext;
  let membership: HomeMembershipService;

  const buildMembership = (
    getZoneTree: () => typeof ZONES | null,
  ): HomeMembershipService => (
    new HomeMembershipService({
      sampledMeterIdentity: createSampledMeterIdentityWithoutRestoredSample(),
      homesStore: createRawHomesStore(homeyLike.settings),
      assignmentsStore: createDeviceHomeAssignmentsStore(homeyLike.settings),
      getZoneTree,
      getDevices: () => [{ deviceId: 'vt-1', zoneId: 'z2' }],
      getLogger: () => testLogger,
      getMainMeterSelection: () => ({ state: 'resolved', meterDeviceId: 'm-main' }),
      getConfiguredPowerSource: () => ({ state: 'resolved', value: 'homey_energy' }),
    })
  );

  const readTargetC = (): number | null | 'unavailable' => {
    const read = readGoverningModeDeviceTargetC(
      homeyLike.settings,
      getHomeModeCatalogForTest(ctx).resolveOperatingModeForDevice('vt-1'),
      'vt-1',
    );
    return read.state === 'resolved' ? read.targetC : 'unavailable';
  };

  beforeEach(() => {
    resetMockHomey();
    mockHomeyInstance.settings.set(POWER_SOURCE, 'homey_energy');
    mockHomeyInstance.settings.set(MANAGED_DEVICES, { 'vt-1': true });
    mockHomeyInstance.settings.set(CONTROLLABLE_DEVICES, { 'vt-1': true });
    mockHomeyInstance.settings.set('mode_device_targets', MODE_TARGETS);
    writeHomesConfig({ subHomes: [HOME_A] });
    mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Cooler');

    membership = buildMembership(() => ZONES);
    membership.recompute();

    ctx = createAppContextMock({ homey: homeyLike, homeMembership: membership });
    configureHomeModeCatalog(ctx, { targets: MODE_TARGETS });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses each home’s catalog once per device list and refreshes it for the next list', () => {
    const catalog = getHomeModeCatalogForTest(ctx);
    const read = catalog.createModeTargetReadForUi();
    expect(read('main-device')).toBeNull();
    expect(read('vt-1')).toBe(20);
    const readSpy = vi.spyOn(mockHomeyInstance.settings, 'get');
    expect(read('vt-1')).toBe(20);
    expect(read('other-main-device')).toBeNull();
    expect(readSpy).not.toHaveBeenCalled();

    mockHomeyInstance.settings.set('mode_aliases:h_a', {});
    mockHomeyInstance.settings.set('capacity_priorities:h_a', { Night: { 'vt-1': 1 } });
    mockHomeyInstance.settings.set('mode_device_targets:h_a', { Night: { 'vt-1': 18 } });
    mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Night');
    mockHomeyInstance.settings.set('mode_catalog_initialized:h_a', true);
    expect(catalog.readGoverningModeDeviceTargetC('vt-1')).toBe(18);
    mockHomeyInstance.settings.set('mode_device_targets:h_a', { Night: { 'vt-1': 17 } });
    expect(catalog.createModeTargetReadForUi()('vt-1')).toBe(17);
    mockHomeyInstance.settings.set('mode_device_targets:h_a', null);
    expect(catalog.createModeTargetReadForUi()('vt-1')).toBe(17);
    expect(catalog.readGoverningModeDeviceTargetC('vt-1')).toBe(18);

    mockHomeyInstance.settings.set('mode_device_targets:h_a', { Night: {} });
    expect(catalog.createModeTargetReadForUi()('vt-1')).toBeNull();
    mockHomeyInstance.settings.set('mode_device_targets:h_a', null);
    expect(catalog.createModeTargetReadForUi()('vt-1')).toBeNull();
    expect(catalog.readGoverningModeDeviceTargetC('vt-1')).toBe(18);
  });

  it('classifies a failed Main operating-mode read as unavailable', () => {
    const passthroughGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    const readSpy = vi.spyOn(mockHomeyInstance.settings, 'get')
      .mockImplementation((key: string) => {
        if (key === OPERATING_MODE_SETTING) throw new Error('settings backend unavailable');
        return passthroughGet(key);
      });

    expect(getHomeModeCatalogForTest(ctx).resolveOperatingModeForDevice('main-device'))
      .toEqual({ state: 'unavailable' });
    readSpy.mockRestore();
  });

  // Where a Flow's temperature edit for a device lands: Main's catalog while
  // the area still follows Main, in the area's own pinned mode, and the area's
  // own catalog once it is initialized.
  it('edits Main\'s catalog in the pinned mode for a legacy area device', () => {
    const catalog = getHomeModeCatalogForTest(ctx);

    expect(catalog.listDeviceTargetModes('vt-1')).toEqual(['Cooler', 'Home']);
    expect(catalog.setDeviceModeTarget('vt-1', { kind: 'active' }, 19)).toEqual({ state: 'written', mode: 'Cooler' });
    expect(mockHomeyInstance.settings.get('mode_device_targets')).toEqual({ Home: { 'vt-1': 24 }, Cooler: { 'vt-1': 19 } });
  });

  it('edits the area\'s own catalog for an initialized area device', () => {
    mockHomeyInstance.settings.set('mode_aliases:h_a', {});
    mockHomeyInstance.settings.set('capacity_priorities:h_a', { Night: { 'vt-1': 1 } });
    mockHomeyInstance.settings.set('mode_device_targets:h_a', { Night: { 'vt-1': 18 } });
    mockHomeyInstance.settings.set(`${OPERATING_MODE_SETTING}:h_a`, 'Night');
    mockHomeyInstance.settings.set('mode_catalog_initialized:h_a', true);
    const catalog = getHomeModeCatalogForTest(ctx);

    expect(catalog.listDeviceTargetModes('vt-1')).toEqual(['Night']);
    expect(catalog.setDeviceModeTarget('vt-1', { kind: 'active' }, 17)).toEqual({ state: 'written', mode: 'Night' });
    expect(mockHomeyInstance.settings.get('mode_device_targets:h_a')).toEqual({ Night: { 'vt-1': 17 } });
    expect(mockHomeyInstance.settings.get('mode_device_targets')).toEqual(MODE_TARGETS);
  });

  it('edits Main\'s catalog in Main\'s active mode for a Main device', () => {
    expect(getHomeModeCatalogForTest(ctx).setDeviceModeTarget('main-device', { kind: 'active' }, 20))
      .toEqual({ state: 'written', mode: 'Home' });
    expect(mockHomeyInstance.settings.get('mode_device_targets'))
      .toEqual({ ...MODE_TARGETS, Home: { ...MODE_TARGETS.Home, 'main-device': 20 } });
  });

  it('answers unavailable while the pinned mode read throws, then the PIN\'s once it recovers', () => {
    // Precondition: the device really is a sub-home member, so the read would
    // otherwise resolve through the pin.
    expect(membership.getHomeIdForDevice('vt-1')).toBe('h_a');

    const passthroughGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    const readSpy = vi.spyOn(mockHomeyInstance.settings, 'get')
      .mockImplementation((key: string) => {
        if (key === `${OPERATING_MODE_SETTING}:h_a`) {
          throw new Error('settings backend unavailable');
        }
        return passthroughGet(key);
      });

    // Never the global mode's 24 °C.
    expect(readTargetC()).toBe('unavailable');

    readSpy.mockRestore();
    expect(readTargetC()).toBe(20);
  });

  it('keeps the last resolved target at the catalog owner while a read is unavailable', () => {
    const catalog = getHomeModeCatalogForTest(ctx);
    expect(catalog.readGoverningModeDeviceTargetC('vt-1')).toBe(20);

    const passthroughGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    const readSpy = vi.spyOn(mockHomeyInstance.settings, 'get')
      .mockImplementation((key: string) => (
        key === 'mode_device_targets' ? undefined : passthroughGet(key)
      ));
    // Not the fixed fallback base a "no target" answer would derive a limit from.
    expect(catalog.readGoverningModeDeviceTargetC('vt-1')).toBe(20);
    readSpy.mockRestore();

    // A resolved absence replaces it.
    mockHomeyInstance.settings.set('mode_device_targets', { Home: MODE_TARGETS.Home });
    expect(catalog.readGoverningModeDeviceTargetC('vt-1')).toBeNull();
  });

  it('answers unavailable while the pinned mode targets are unavailable, then retries', () => {
    const passthroughGet = mockHomeyInstance.settings.get.bind(mockHomeyInstance.settings);
    const readSpy = vi.spyOn(mockHomeyInstance.settings, 'get')
      .mockImplementation((key: string) => (
        key === 'mode_device_targets' ? undefined : passthroughGet(key)
      ));

    expect(readTargetC()).toBe('unavailable');

    readSpy.mockRestore();
    expect(readTargetC()).toBe(20);
  });

  it('answers no target when a valid targets blob has no active-mode map', () => {
    mockHomeyInstance.settings.set('mode_device_targets', {
      Home: MODE_TARGETS.Home,
    });

    expect(readTargetC()).toBeNull();
  });

  it('answers unavailable until zone-based device ownership is committed', () => {
    let zoneTree: typeof ZONES | null = null;
    membership = buildMembership(() => zoneTree);
    ctx = createAppContextMock({ homey: homeyLike, homeMembership: membership });
    configureHomeModeCatalog(ctx, { targets: MODE_TARGETS });
    membership.recompute();

    // Before the detached zone-tree result lands, the membership lookup's Main
    // answer is deliberately provisional and cannot select the global mode.
    expect(membership.isOwnershipReady()).toBe(false);
    expect(membership.getHomeIdForDevice('vt-1')).toBe('main');
    expect(readTargetC()).toBe('unavailable');
    expect(getHomeModeCatalogForTest(ctx).createModeTargetReadForUi()('vt-1')).toBeNull();

    zoneTree = ZONES;
    membership.recompute();
    expect(membership.isOwnershipReady()).toBe(true);
    expect(membership.getHomeIdForDevice('vt-1')).toBe('h_a');
    expect(readTargetC()).toBe(20);
    expect(getHomeModeCatalogForTest(ctx).createModeTargetReadForUi()('vt-1')).toBe(20);
  });

  it('answers unavailable between rename target and alias commits', () => {
    const renamedTargets = { Home: { 'vt-1': 24 }, Chill: { 'vt-1': 20 } };
    mockHomeyInstance.settings.set('mode_device_targets', renamedTargets);
    configureHomeModeCatalog(ctx, { targets: renamedTargets });

    // The targets write removed `Cooler`, but the alias write has not landed.
    expect(readTargetC()).toBe('unavailable');

    mockHomeyInstance.settings.set('mode_aliases', { cooler: 'Chill' });
    configureHomeModeCatalog(ctx, { targets: renamedTargets, aliases: { cooler: 'Chill' } });
    expect(readTargetC()).toBe(20);
  });

  it('reads the home\'s pinned mode when the read succeeds (never the global mode)', () => {
    expect(readTargetC()).toBe(20);
  });
});
