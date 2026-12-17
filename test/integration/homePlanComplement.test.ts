import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import type { AppContext } from '../../lib/app/appContext';
import { partialDouble } from '../helpers/partialDouble';
import { scheduledBattery, scheduledBatteryRead } from '../helpers/batteryEvHoldFixture';
// Integration coverage for the R5 membership-complement filter — the single
// seam (`filterDevicesForHome`) shared by main's plan input
// (`buildMainHomeScope.getPlanDevices`) and the sample-pipeline snapshot view
// (`createHomePowerPipeline.getLatestTargetSnapshot`):
// - identity when `hasSubHomes()` is false (SAME array reference — the
//   single-home bit-identical proof) and when the service is not wired;
// - a sub-home zone member excluded from the plan devices AND from the
//   controlled side of the usage split (its draw lands in background usage);
// - a pin-to-main device inside a sub-home zone included again.
// Only outward seams are mocked: the membership service runs real over the
// shared mock settings store; the pipeline runs the real sample ingest.
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { createTestPlanRebuildScheduler, unchangedRebuildOutcome } from '../helpers/powerRebuildScheduler';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { createSampledMeterIdentityWithoutRestoredSample } from '../helpers/homeMembership';
import type Homey from 'homey';
import type { TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import type { MainMeterSelection } from '../../packages/contracts/src/mainMeterSelection';
import type { PlanEngine } from '../../lib/plan/planEngine';
import type { PlanService } from '../../lib/plan/planService';
import type { PowerTrackerState } from '../../lib/power/tracker';
import type { PlanRebuildScheduler } from '../../lib/plan/rebuildScheduler/scheduler';
import { PlanRebuildThrottle } from '../../lib/plan/rebuildScheduler/throttle';
import { MAIN_HOME_ID } from '../../lib/utils/settingsKeys';
import { buildHomePlanDevices } from '../../setup/homeRuntime/planDevicePrePass';
import { createHomePowerPipeline, createUnobservedHomeProduction } from '../../setup/homeRuntime/createHomePowerPipeline';
import {
  filterDevicesForHome,
  HomeMembershipService,
  type HomeMembershipDeviceInput,
} from '../../lib/home/homeMembershipService';
import {
  createDeviceHomeAssignmentsStore,
  createHomesStore,
} from '../../lib/home/homeRegistryStore';
import { buildMainHomeScopeForTest, createAppContextMock } from '../helpers/appContextTestHelpers';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';
import { testLogger } from '../utils/testLogger';
import { configuredHardCap } from '../helpers/configuredHardCap';

const homeyLike = mockHomeyInstance as unknown as Homey.App['homey'];

const ZONES = {
  z1: { id: 'z1', name: 'Home', parent: null },
  z2: { id: 'z2', name: 'Annex', parent: 'z1' },
};
const SUB_HOME = {
  homeId: 'h_sub', name: 'Annex', rootZoneId: 'z2', meterDeviceId: null,
};

const mainDevice = {
  id: 'device-main',
  name: 'Main heater',
  zoneId: 'z1',
  deviceClass: 'socket',
  deviceType: 'onoff',
  isEvCharger: false,
  binaryControllable: false,
  isBatteryOrSolar: false,
  available: true,
  capabilities: [],
  targets: [],
  controllable: true,
  measuredPowerKw: 2,
} as unknown as TargetDeviceSnapshot;
const subDevice = {
  id: 'device-sub',
  name: 'Annex heater',
  zoneId: 'z2',
  deviceClass: 'socket',
  deviceType: 'onoff',
  isEvCharger: false,
  binaryControllable: false,
  isBatteryOrSolar: false,
  available: true,
  capabilities: [],
  targets: [],
  controllable: true,
  measuredPowerKw: 1.5,
} as unknown as TargetDeviceSnapshot;

const makeMembershipService = (
  devices: readonly HomeMembershipDeviceInput[],
  mainMeterDeviceId: string = 'meter-main',
  powerSource: 'homey_energy' | 'flow' = 'homey_energy',
): HomeMembershipService => {
  const service = new HomeMembershipService({
    sampledMeterIdentity: createSampledMeterIdentityWithoutRestoredSample(),
    homesStore: createHomesStore(homeyLike.settings),
    assignmentsStore: createDeviceHomeAssignmentsStore(homeyLike.settings),
    getZoneTree: () => ZONES,
    getDevices: () => devices,
    getLogger: () => testLogger,
    getMainMeterSelection: () => ({ state: 'resolved', meterDeviceId: mainMeterDeviceId }),
    getConfiguredPowerSource: () => ({ state: 'resolved', value: powerSource }),
  });
  service.recompute();
  return service;
};

const membershipInputs: HomeMembershipDeviceInput[] = [
  { deviceId: 'device-main', zoneId: 'z1' },
  { deviceId: 'device-sub', zoneId: 'z2' },
];

const makeCtx = (service: HomeMembershipService | undefined) => createAppContextMock({
  latestTargetSnapshot: [mainDevice, subDevice],
  homeMembership: service,
  resolveManagedState: vi.fn(() => true),
});

beforeEach(() => {
  resetMockHomey();
  mockHomeyInstance.settings.set('test_fixture_initialized', true);
});

describe('filterDevicesForHome identity guard', () => {
  it('returns the SAME array reference with no sub-homes configured, and when the service is unwired', () => {
    // Flow: no configured meter sources, so the meter-exclusion arm has
    // nothing to filter. Under homey_energy a named Main meter always exists
    // now, and its exclusion filter legitimately allocates.
    const service = makeMembershipService(membershipInputs, 'meter-main', 'flow');
    const devices = [mainDevice, subDevice];
    expect(service.hasSubHomes()).toBe(false);
    expect(filterDevicesForHome(service, devices, MAIN_HOME_ID)).toBe(devices);
    expect(filterDevicesForHome(undefined, devices, MAIN_HOME_ID)).toBe(devices);
  });

  it('removes an explicit Main meter even when no sub-homes are configured', () => {
    const service = makeMembershipService(membershipInputs, 'device-main');
    const devices = [mainDevice, subDevice];

    expect(filterDevicesForHome(service, devices, MAIN_HOME_ID)).toEqual([subDevice]);
  });

  it('keeps persisted meter selections dormant while Flow supplies whole-home power', () => {
    const service = makeMembershipService(membershipInputs, 'device-main', 'flow');
    const devices = [mainDevice, subDevice];

    expect(service.getConfiguredMeterSources()).toEqual({
      state: 'resolved',
      deviceIds: new Set(),
    });
    expect(filterDevicesForHome(service, devices, MAIN_HOME_ID)).toBe(devices);
    expect(service.isMainHomeActuationFenced()).toBe(false);
  });

  it('does not read or fence on a malformed dormant meter selection in Flow mode', () => {
    const getMainMeterSelection = vi.fn((): MainMeterSelection => ({ state: 'unavailable' }));
    const service = new HomeMembershipService({
      sampledMeterIdentity: createSampledMeterIdentityWithoutRestoredSample(),
      homesStore: createHomesStore(homeyLike.settings),
      assignmentsStore: createDeviceHomeAssignmentsStore(homeyLike.settings),
      getZoneTree: () => ZONES,
      getDevices: () => membershipInputs,
      getLogger: () => testLogger,
      getMainMeterSelection,
      getConfiguredPowerSource: () => ({ state: 'resolved', value: 'flow' }),
    });
    service.recompute();
    const devices = [mainDevice, subDevice];

    expect(filterDevicesForHome(service, devices, MAIN_HOME_ID)).toBe(devices);
    expect(service.isMainHomeActuationFenced()).toBe(false);
    expect(getMainMeterSelection).not.toHaveBeenCalled();
  });

  it('fails every home closed and schedules recovery while power-source authority is suspect', () => {
    const getMainMeterSelection = vi.fn((): MainMeterSelection => ({
      state: 'resolved',
      meterDeviceId: 'device-main',
    }));
    const onMainAuthorityUnresolved = vi.fn();
    const service = new HomeMembershipService({
      sampledMeterIdentity: createSampledMeterIdentityWithoutRestoredSample(),
      homesStore: createHomesStore(homeyLike.settings),
      assignmentsStore: createDeviceHomeAssignmentsStore(homeyLike.settings),
      getZoneTree: () => ZONES,
      getDevices: () => membershipInputs,
      getLogger: () => testLogger,
      getMainMeterSelection,
      getConfiguredPowerSource: () => ({
        state: 'suspect',
        reason: 'read_failed',
        error: new Error('transient settings read failure'),
      }),
      onMainAuthorityUnresolved,
    });
    service.recompute();
    const devices = [mainDevice, subDevice];

    expect(service.getConfiguredMeterSources()).toEqual({
      state: 'unavailable',
      deviceIds: new Set(),
    });
    expect(onMainAuthorityUnresolved).toHaveBeenCalledOnce();
    expect(getMainMeterSelection).not.toHaveBeenCalled();
    expect(filterDevicesForHome(service, devices, MAIN_HOME_ID)).toEqual([]);
    expect(filterDevicesForHome(service, devices, 'h_sub')).toEqual([]);
    expect(service.isMainHomeActuationFenced()).toBe(true);
  });

  it('fails every home closed when Main meter authority becomes unavailable', () => {
    createHomesStore(homeyLike.settings).write({ subHomes: [SUB_HOME] });
    let selection: MainMeterSelection = {
      state: 'resolved',
      meterDeviceId: 'device-sub',
    };
    const service = new HomeMembershipService({
      sampledMeterIdentity: createSampledMeterIdentityWithoutRestoredSample(),
      getConfiguredPowerSource: () => ({ state: 'resolved', value: 'homey_energy' }),
      homesStore: createHomesStore(homeyLike.settings),
      assignmentsStore: createDeviceHomeAssignmentsStore(homeyLike.settings),
      getZoneTree: () => ZONES,
      getDevices: () => membershipInputs,
      getLogger: () => testLogger,
      getMainMeterSelection: () => selection,
    });
    service.recompute();
    const devices = [mainDevice, subDevice];

    expect(filterDevicesForHome(service, devices, MAIN_HOME_ID)).toEqual([mainDevice]);
    expect(filterDevicesForHome(service, devices, 'h_sub')).toEqual([]);

    selection = { state: 'unavailable' };
    expect(service.getConfiguredMeterSources()).toEqual({
      state: 'unavailable',
      deviceIds: new Set(['device-sub']),
    });
    expect(filterDevicesForHome(service, devices, MAIN_HOME_ID)).toEqual([]);
    expect(filterDevicesForHome(service, devices, 'h_sub')).toEqual([]);

    selection = { state: 'resolved', meterDeviceId: 'device-sub' };
    expect(filterDevicesForHome(service, devices, MAIN_HOME_ID)).toEqual([mainDevice]);
    expect(filterDevicesForHome(service, devices, 'h_sub')).toEqual([]);
  });
});

describe('main plan input (buildMainHomeScope.getPlanDevices)', () => {
  it('preserves commandability state while meter authority is unavailable', () => {
    const ctx = createAppContextMock({
      latestTargetSnapshot: [mainDevice],
      homeMembership: {
        hasSubHomes: () => false,
        getHomeIdForDevice: () => MAIN_HOME_ID,
        getConfiguredMeterSources: () => ({
          state: 'unavailable',
          deviceIds: new Set<string>(),
        }),
        filterDevicesForHome: () => [],
      } as unknown as NonNullable<ReturnType<typeof createAppContextMock>['homeMembership']>,
    });

    expect(buildMainHomeScopeForTest(ctx, () => false).getPlanDevices()).toEqual([]);
  });

  it('includes every device while no sub-homes exist', () => {
    const ctx = makeCtx(makeMembershipService(membershipInputs));
    const scope = buildMainHomeScopeForTest(ctx, () => false);
    expect(scope.getPlanDevices().map((device) => device.id)).toEqual(['device-main', 'device-sub']);
  });

  it('excludes a device until a trusted device-power reading exists', () => {
    const { measuredPowerKw: _measuredPowerKw, ...unmetered } = mainDevice as TargetDeviceSnapshot & {
      measuredPowerKw: number;
    };
    const ctx = createAppContextMock({
      latestTargetSnapshot: [unmetered as TargetDeviceSnapshot],
      homeMembership: makeMembershipService([{ deviceId: 'device-main', zoneId: 'z1' }]),
      resolveManagedState: vi.fn(() => true),
    });

    expect(buildMainHomeScopeForTest(ctx, () => false).getPlanDevices()).toEqual([]);
  });

  it('plans a temperature device without a power reading for its setpoints, with no power axis', () => {
    // Owner ruling 2026-09-23: the temperature logic applies, the power logic
    // does not. The same device without a temperature axis is excluded above.
    const { measuredPowerKw: _measuredPowerKw, ...unmetered } = mainDevice as TargetDeviceSnapshot & {
      measuredPowerKw: number;
    };
    const thermostat = {
      ...unmetered,
      deviceType: 'temperature',
      temperature: { currentTemperature: 20, target: { id: 'target_temperature', value: 21, unit: '°C' } },
      targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
      capabilities: ['target_temperature', 'measure_temperature'],
    } as unknown as TargetDeviceSnapshot;
    const ctx = createAppContextMock({
      latestTargetSnapshot: [thermostat],
      homeMembership: makeMembershipService([{ deviceId: 'device-main', zoneId: 'z1' }]),
      resolveManagedState: vi.fn(() => true),
    });

    const planned = buildMainHomeScopeForTest(ctx, () => false).getPlanDevices();
    expect(planned.map((device) => device.id)).toEqual(['device-main']);
    expect('currentDrawKw' in planned[0]!).toBe(false);
    expect(planned[0]!.control.commandAuthority).toBe(false);
  });

  it('excludes a sub-home zone member from the main plan devices', () => {
    createHomesStore(homeyLike.settings).write({ subHomes: [SUB_HOME] });
    const ctx = makeCtx(makeMembershipService(membershipInputs));
    const scope = buildMainHomeScopeForTest(ctx, () => false);
    expect(scope.getPlanDevices().map((device) => device.id)).toEqual(['device-main']);
  });

  it('uses observed charging only from the battery’s home, including a watch-only charger', () => {
    createHomesStore(homeyLike.settings).write({ subHomes: [SUB_HOME] });
    const charger = {
      ...subDevice,
      isEvCharger: true,
      measuredPowerKw: 1.5,
      measuredPowerSource: 'measure_power' as const,
    };
    const battery = scheduledBattery('battery', {
      reason: 'supply_house', setpointW: -1500, validUntilMs: 60_000, storesSurplus: true,
    });
    const decisions = () => {
      const ctx = createAppContextMock({
        latestTargetSnapshot: [charger],
        homeMembership: makeMembershipService(membershipInputs),
        readContinuousBatteryPlan: () => scheduledBatteryRead(true),
        deferredObjectiveActivePlanRecorder: partialDouble<NonNullable<AppContext['deferredObjectiveActivePlanRecorder']>>({
          getPlanningSnapshot: createEmptyActivePlans,
        }),
      });
      const scope = buildMainHomeScopeForTest(ctx, () => false);
      expect(scope.getPlanDevices()).toEqual([]);
      return scope.decorateDeferredObjectives({
        devices: [battery], temperatureHolds: new Map(), storageDischargeObservations: new Map(), dailyBudgetSnapshot: null, nowTs: 1,
      }, true).admittedDevices;
    };
    expect(decisions()).toEqual([battery]);

    createDeviceHomeAssignmentsStore(homeyLike.settings).write({ 'device-sub': 'main' });
    expect(decisions()[0]).toMatchObject({
      storage: { continuousPlan: { reason: 'hold_for_ev', setpointW: 0 } },
    });
  });

  it('includes a device pinned to main even inside a sub-home zone', () => {
    createHomesStore(homeyLike.settings).write({ subHomes: [SUB_HOME] });
    createDeviceHomeAssignmentsStore(homeyLike.settings).write({ 'device-sub': 'main' });
    const ctx = makeCtx(makeMembershipService(membershipInputs));
    const scope = buildMainHomeScopeForTest(ctx, () => false);
    expect(scope.getPlanDevices().map((device) => device.id)).toEqual(['device-main', 'device-sub']);
  });

  it('projects the lifecycle-visible active set to stable relative priorities', () => {
    const snapshot = [mainDevice, subDevice];
    const ctx = createAppContextMock({
      latestTargetSnapshot: snapshot,
      homeMembership: makeMembershipService(membershipInputs),
      resolveManagedState: vi.fn(() => true),
      // Simulate persisted gaps left by devices that are no longer active.
      modeCatalog: { priorities: { Home: { 'device-main': 5, 'device-sub': 9 } }, operatingMode: 'Home' },
    });
    const scope = buildMainHomeScopeForTest(ctx, () => false);
    const priorities = () => Object.fromEntries(
      scope.getPlanDevices().map((device) => [device.id, device.priority]),
    );

    expect(priorities()).toEqual({ 'device-main': 1, 'device-sub': 2 });

    // The smart-task lifecycle calls this same producer independently of
    // PlanBuilder. A transiently missing former rank 1 must promote the sole
    // remaining device, then restore the original order on reappearance.
    snapshot.shift();
    expect(priorities()).toEqual({ 'device-sub': 1 });
    snapshot.unshift(mainDevice);
    expect(priorities()).toEqual({ 'device-main': 1, 'device-sub': 2 });
  });

  it('uses the owning home priority resolver before assigning relative ranks', () => {
    createHomesStore(homeyLike.settings).write({ subHomes: [SUB_HOME] });
    createDeviceHomeAssignmentsStore(homeyLike.settings).write({
      'device-main': SUB_HOME.homeId,
      'device-sub': SUB_HOME.homeId,
    });
    const ctx = createAppContextMock({
      latestTargetSnapshot: [mainDevice, subDevice],
      homeMembership: makeMembershipService(membershipInputs),
      resolveManagedState: vi.fn(() => true),
      // Main's order deliberately conflicts with the area's order below.
      modeCatalog: { priorities: { Home: { 'device-main': 1, 'device-sub': 2 } }, operatingMode: 'Home' },
    });

    const devices = buildHomePlanDevices(ctx, SUB_HOME.homeId, {
      surplusPostureEnabled: false,
      storage: { kind: 'none' },
      projectCommandability: ({ base }) => ({ commandableNow: base, reason: 'none' }),
      clearRecentBinaryOffCommand: () => {},
      pruneCommandability: () => {},
      getPrioritiesForDevices: createFixturePriorityQuery([
        { id: 'device-sub', priority: 4 }, { id: 'device-main', priority: 8 },
      ]),
    });

    expect(devices.map(({ id, priority }) => ({ id, priority }))).toEqual([
      { id: 'device-main', priority: 2 },
      { id: 'device-sub', priority: 1 },
    ]);
  });

  it('prunes commandability against all configured devices before home filtering', () => {
    createHomesStore(homeyLike.settings).write({ subHomes: [SUB_HOME] });
    const pruneCommandability = vi.fn();
    const devices = buildHomePlanDevices(
      makeCtx(makeMembershipService(membershipInputs)),
      SUB_HOME.homeId,
      {
        surplusPostureEnabled: false,
        storage: { kind: 'none' },
        projectCommandability: ({ base }) => ({ commandableNow: base, reason: 'none' }),
        clearRecentBinaryOffCommand: () => {},
        pruneCommandability,
        getPrioritiesForDevices: createFixturePriorityQuery([
          { id: 'device-sub', priority: 1 },
        ]),
      },
    );

    expect(devices.map((device) => device.id)).toEqual(['device-sub']);
    expect(pruneCommandability).toHaveBeenCalledWith(new Set(['device-main', 'device-sub']));
  });

  // A device PELS cannot read or control right now (its only control reported
  // as `null`, say) leaves the snapshot but not Homey: what was learned about
  // it stays. Only a device missing from Homey's own list is pruned.
  it('prunes per-device data only for a device gone from Homey\'s device list', () => {
    const ctx = makeCtx(makeMembershipService(membershipInputs));
    const homeyDeviceIds = new Set(['device-main', 'device-sub', 'device-unreadable']);
    Object.assign(ctx, { deviceReads: { ...ctx.deviceReads, pruneToHomeyDevices: (prune: (ids: ReadonlySet<string>) => void) => prune(homeyDeviceIds) } });
    const peak = { kw: 2, observedAtMs: Date.now() };
    Object.assign(ctx.lastKnownPowerKw, { 'device-unreadable': peak, 'device-gone': peak });
    const pruneCommandability = vi.fn();

    buildHomePlanDevices(ctx, MAIN_HOME_ID, {
      surplusPostureEnabled: false,
      storage: { kind: 'none' },
      projectCommandability: ({ base }) => ({ commandableNow: base, reason: 'none' }),
      clearRecentBinaryOffCommand: () => {},
      pruneCommandability,
      getPrioritiesForDevices: createFixturePriorityQuery([]),
    });

    expect(Object.keys(ctx.lastKnownPowerKw)).toEqual(['device-unreadable']);
    expect(pruneCommandability).toHaveBeenCalledWith(homeyDeviceIds);
  });

  it('keeps an unconfigured device behind an explicitly saved rank 100', () => {
    const ctx = createAppContextMock({
      latestTargetSnapshot: [mainDevice, subDevice],
      homeMembership: makeMembershipService(membershipInputs),
      resolveManagedState: vi.fn(() => true),
      modeCatalog: { priorities: { Home: { 'device-sub': 100 } }, operatingMode: 'Home' },
    });

    expect(buildMainHomeScopeForTest(ctx, () => false).getPlanDevices().map(({ id, priority }) => ({ id, priority }))).toEqual([
      { id: 'device-main', priority: 2 },
      { id: 'device-sub', priority: 1 },
    ]);
  });
});

describe('sample-pipeline usage split (createHomePowerPipeline)', () => {
  const runSample = async (service: HomeMembershipService): Promise<PowerTrackerState> => {
    const ctx = makeCtx(service);
    let saved: PowerTrackerState = {};
    const planEngine = {
      computeShortfallThreshold: () => 10,
      computePhaseDeficitKw: () => 0,
      computePhasePower: () => ({ kind: 'off' }),
      state: createPlanEngineState(),
      clearStartupRestoreStabilization: vi.fn(),
    } as unknown as PlanEngine;
    const planService = {
      isPriceOnlyControl: () => false,
      getLatestPlanSnapshot: vi.fn(() => null),
      getHeatingDemandObservations: () => new Map(),
      getLatestPublishedPlan: () => null,
      rebuildPlanFromCache: vi.fn(async () => unchangedRebuildOutcome()),
      computePhysicalPowerLimit: () => 9.5,
    } as unknown as PlanService;
    const nowMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    const guard = createTestCapacityGuard({ homeId: 'main' });
    // Wired as production wires them: the scheduler executes by calling back
    // into the throttle, which resolves the sample's promise — an inert
    // executeIntent stub would hang the recordPowerSample await.
    const throttle: PlanRebuildThrottle = new PlanRebuildThrottle(
      {
        getScheduler: () => scheduler,
        getCapacityGuard: () => guard,
        getNowMs: () => nowMs,
        getWallClockMs: () => nowMs,
        rebuildPlanFromCache: async () => unchangedRebuildOutcome(),
      },
    );
    const scheduler: PlanRebuildScheduler = createTestPlanRebuildScheduler({
      getNowMs: () => nowMs,
      resolveDueAtMs: () => nowMs,
      executeIntent: () => throttle.execute(),
    });
    const pipeline = createHomePowerPipeline({
      observedHomePower: createUnobservedHomeProduction(),
      ctx,
      homeId: MAIN_HOME_ID,
      planRebuildThrottle: throttle,
      getPlanEngine: () => planEngine,
      readTaskBudgetExemptions: () => new Map(),
      getPlanService: () => planService,
      getPowerTracker: () => ctx.powerTracker,
      getHeldPowerLimits: () => configuredHardCap(ctx.capacitySettings),
      getGridImportCeiling: () => ({ kind: 'off' }),
      getCapacityGuard: () => guard,
      // Never called: these samples carry no meter identity.
      noteResolvedHomeMeter: () => {},
      // Write back as production does (`savePowerTracker` -> `setPowerTracker`),
      // so the latch the scheduler reads is the sample just admitted.
      savePowerTracker: (state) => { saved = state; ctx.powerTracker = state; },
    });
    await pipeline.recordPowerSample(5000, nowMs);
    return saved;
  };

  it('counts both devices as controlled while no sub-homes exist (identity)', async () => {
    const saved = await runSample(makeMembershipService(membershipInputs));
    expect(saved.lastControlledPowerW).toBe(3500);
    expect(saved.lastUncontrolledPowerW).toBe(1500);
  });

  it('moves a sub-home member out of the controlled split — its draw becomes background usage', async () => {
    createHomesStore(homeyLike.settings).write({ subHomes: [SUB_HOME] });
    const saved = await runSample(makeMembershipService(membershipInputs));
    expect(saved.lastControlledPowerW).toBe(2000);
    expect(saved.lastUncontrolledPowerW).toBe(3000);
  });

  it('keeps a pin-to-main device in the controlled split', async () => {
    createHomesStore(homeyLike.settings).write({ subHomes: [SUB_HOME] });
    createDeviceHomeAssignmentsStore(homeyLike.settings).write({ 'device-sub': 'main' });
    const saved = await runSample(makeMembershipService(membershipInputs));
    expect(saved.lastControlledPowerW).toBe(3500);
    expect(saved.lastUncontrolledPowerW).toBe(1500);
  });
});
