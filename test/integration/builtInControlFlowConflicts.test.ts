import type MyApp from '../../app.ts';
import { partialDouble } from '../helpers/partialDouble';
import { createApp, cleanupApps } from '../utils/appTestUtils';
import { captureLogger } from '../utils/loggerCapture';
import { RouteViewReadFailedError } from '../../lib/device/transport/snapshotRouteRefresh';
import { setRestClient } from '../../lib/device/transport/managerHomeyApi';
import { ADVANCED_FLOW_API_PATH } from '../../lib/flowApi/readUserFlows';
import { mockHomeyInstance } from '../mocks/homey';
import { DEVICE_CONTROL_PROFILES, NATIVE_EV_WIRING_DEVICES } from '../../lib/utils/settingsKeys';
import type { TargetDeviceSnapshot } from '../../packages/contracts/src/types';

// Drives BuiltInControlFlowConflicts end-to-end: real flow read
// (via the REST-client seam) + real detection, with the app's snapshot /
// plan collaborators stubbed so we can observe the apply orchestration.

const hoiaxCandidate = (id: string): TargetDeviceSnapshot => ({
  id,
  name: id,
  nativeWriteCapabilities: ['max_power_3000', 'onoff'],
} as unknown as TargetDeviceSnapshot);

describe('BuiltInControlFlowConflicts', () => {
  afterEach(async () => {
    await cleanupApps();
    vi.restoreAllMocks();
  });

  const stubApp = (snapshot: TargetDeviceSnapshot[]) => {
    const app = createApp();
    const reprojectRouteViews = vi.fn().mockResolvedValue(undefined);
    const rebuildPlanFromCache = vi.fn().mockResolvedValue({ failed: false });
    app.snapshotWarmupGate = partialDouble<NonNullable<MyApp['snapshotWarmupGate']>>({ wait: async () => {} });
    const requestInventoryRefresh = vi.fn();
    app.deviceManager = partialDouble<MyApp['deviceManager']>({
      getSnapshot: () => snapshot, refreshRouteViews: reprojectRouteViews, requestInventoryRefresh,
      chargingCurrentControl: partialDouble<MyApp['deviceManager']['chargingCurrentControl']>({
        acceptFlowFacts: () => new Set(),
        acceptedFlowWrites: new Map(),
        restoreFlowWrites: () => new Set(),
      }),
    });
    app.planService = partialDouble<MyApp['planService']>({ rebuildPlanFromCache });
    return { app, reprojectRouteViews, rebuildPlanFromCache, requestInventoryRefresh };
  };

  it('requires a native route or an explicit Flow choice while the first scan is unavailable', async () => {
    const device = {
      ...hoiaxCandidate('heater'), controlAdapter: {
        activationAvailable: true, activationEnabled: false,
      },
    };
    const { app } = stubApp([device]);
    setRestClient({ get: async () => { throw new Error('Flow inventory unavailable'); }, put: vi.fn() });
    const owner = app.builtInControlFlowConflicts;
    await owner.applyBackgroundScan('scheduled');
    expect(owner.resolveGatedStepRoute(device)).toBe('waiting');

    mockHomeyInstance.settings.set(NATIVE_EV_WIRING_DEVICES, { [device.id]: false });
    app.deviceControlSettings.reload();
    expect(owner.resolveGatedStepRoute(device)).toBe('flow');
  });

  it('keeps a verified stepped Flow through a failed scan and revokes it before changing to native', async () => {
    const deviceId = 'heater';
    const device = {
      ...hoiaxCandidate(deviceId), controlAdapter: {
        activationAvailable: true, activationEnabled: false,
      },
    };
    const args = { device: { id: deviceId } };
    const bridge = {
      trigger: { id: 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed', args },
      actions: [{ id: 'homey:app:com.barelysufficient.pels:report_stepped_load_actual_step', args }],
    };
    let inventory: Record<string, typeof bridge> | undefined = { bridge };
    setRestClient({
      get: async (path) => {
        if (!inventory) throw new Error('Flow inventory unavailable');
        return path === ADVANCED_FLOW_API_PATH ? {} : inventory;
      },
      put: vi.fn(),
    });
    const { app, rebuildPlanFromCache } = stubApp([device]);
    const owner = app.builtInControlFlowConflicts;
    await owner.applyBackgroundScan('scheduled');
    expect(owner.resolveGatedStepRoute(device)).toBe('flow');
    expect(owner.resolveNativeWiringEnabled(deviceId)).toBe(false);

    inventory = undefined;
    await owner.applyBackgroundScan('scheduled');
    expect(owner.resolveGatedStepRoute(device)).toBe('flow');

    inventory = {};
    rebuildPlanFromCache.mockResolvedValueOnce({ failed: true });
    await expect(owner.applyBackgroundScan('scheduled')).rejects.toThrow('Plan rebuild failed');
    expect(owner.resolveGatedStepRoute(device)).toBe('waiting');
    await owner.applyBackgroundScan('scheduled');
    expect(owner.resolveGatedStepRoute(device)).toBe('native');
  });

  it('auto-enables a conflict-free Hoiax device and rebuilds once', async () => {
    // Empty flow lists → no conflicts.
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([hoiaxCandidate('hoiax-1')]);

    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');

    expect(app['builtInControlFlowConflicts']['autoDecisions']).toEqual({ 'hoiax-1': true });
    expect(reprojectRouteViews).toHaveBeenCalledExactlyOnceWith(new Set(['hoiax-1']));
    expect(rebuildPlanFromCache).toHaveBeenCalledWith('native_wiring_auto_decision');

    // Second run with the same decision set must not refresh/rebuild again.
    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
    expect(reprojectRouteViews).toHaveBeenCalledTimes(1);
    expect(rebuildPlanFromCache).toHaveBeenCalledTimes(1);
  });

  it('reprojects saved manual ladders as the Flow pair changes and retains verified setup on read failure', async () => {
    const deviceId = 'heater';
    const trigger = {
      id: 'homey:app:com.barelysufficient.pels:desired_stepped_load_changed',
      args: { device: { id: deviceId } },
    };
    const report = {
      id: 'homey:app:com.barelysufficient.pels:report_stepped_load_actual_step',
      args: { device: { id: deviceId } },
    };
    let actions: typeof report[] = [];
    let readFails = false;
    setRestClient({
      get: async (path) => {
        if (readFails) throw new Error('Flow API unavailable');
        return path === ADVANCED_FLOW_API_PATH ? {} : { heat: { trigger, actions } };
      },
      put: vi.fn(),
    });
    const descriptor = { ...hoiaxCandidate(deviceId), nativeWriteCapabilities: [] };
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([descriptor]);
    mockHomeyInstance.settings.set(DEVICE_CONTROL_PROFILES, {
      [deviceId]: { steps: [{ id: 'low', planningPowerW: 100 }, { id: 'high', planningPowerW: 200 }] },
    });
    app.deviceControlSettings.reload();
    const owner = app.builtInControlFlowConflicts;
    expect(owner.steppedLoadFlowSetup(deviceId)).toBe('unverified');

    await app.refreshFlowConflictsForUi();
    expect(owner.steppedLoadFlowSetup(deviceId)).toBe('missing_report');

    actions = [report];
    await app.refreshFlowConflictsForUi();
    expect(owner.steppedLoadFlowSetup(deviceId)).toBe('ready');
    expect(reprojectRouteViews).toHaveBeenCalledTimes(2);

    readFails = true;
    await expect(app.refreshFlowConflictsForUi()).resolves.toEqual({ state: 'unavailable' });
    expect(owner.steppedLoadFlowSetup(deviceId)).toBe('ready');

    actions = [];
    readFails = false;
    rebuildPlanFromCache.mockResolvedValueOnce({ failed: true });
    await expect(app.refreshFlowConflictsForUi()).rejects.toThrow('Plan rebuild failed');
    expect(owner.steppedLoadFlowSetup(deviceId)).toBe('missing_report');
    const previousBuildCount = rebuildPlanFromCache.mock.calls.length;
    await app.refreshFlowConflictsForUi();
    expect(rebuildPlanFromCache).toHaveBeenCalledTimes(previousBuildCount + 1);
  });

  it('holds an explicit choice back when a conflicting Flow appears, and re-parses each time', async () => {
    const easee = {
      id: 'easee-1',
      name: 'Easee',
      nativeWriteCapabilities: ['target_charger_current', 'setDynamicChargerCurrent'],
    } as unknown as TargetDeviceSnapshot;
    let flowWrites = true;
    setRestClient({
      get: async (path) => (path === ADVANCED_FLOW_API_PATH && flowWrites
        ? { bev: { name: 'PELS BEV', cards: { set: { type: 'action', id: 'homey:device:easee-1:setDynamicChargerCurrent' } } } }
        : {}),
      put: vi.fn(),
    });
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([easee]);
    mockHomeyInstance.settings.set(NATIVE_EV_WIRING_DEVICES, { 'easee-1': true });
    app.deviceControlSettings.reload();
    const resolve = () => app['builtInControlFlowConflicts'].resolveNativeWiringEnabled('easee-1');

    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
    expect(resolve()).toBe(false);
    expect(reprojectRouteViews).toHaveBeenCalledTimes(1);
    expect(rebuildPlanFromCache).toHaveBeenCalledWith('native_wiring_auto_decision');

    flowWrites = false;
    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
    expect(resolve()).toBe(true);
    expect(reprojectRouteViews).toHaveBeenCalledTimes(2);
  });

  it('re-projects when only a charging-current route changes, and restores it when the refresh fails', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([]);
    const accepted = new Map([['tesla', new Map()]]);
    const acceptFlowFacts = vi.fn(() => new Set(['tesla']));
    const restoreFlowWrites = vi.fn(() => new Set<string>());
    app.deviceManager = partialDouble<MyApp['deviceManager']>({
      ...app.deviceManager,
      getSnapshot: () => [hoiaxCandidate('hoiax-1')],
      chargingCurrentControl: partialDouble<MyApp['deviceManager']['chargingCurrentControl']>({
        acceptFlowFacts, acceptedFlowWrites: accepted, restoreFlowWrites,
      }),
    });
    app['builtInControlFlowConflicts']['autoDecisions'] = { 'hoiax-1': true };

    // The native maps are unchanged; the charging route change alone re-projects.
    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
    expect(acceptFlowFacts).toHaveBeenCalledTimes(1);
    expect(reprojectRouteViews).toHaveBeenCalledExactlyOnceWith(new Set(['tesla']));
    expect(rebuildPlanFromCache).toHaveBeenCalledWith('native_wiring_auto_decision');
    expect(restoreFlowWrites).not.toHaveBeenCalled();

    reprojectRouteViews.mockRejectedValueOnce(new RouteViewReadFailedError());
    await expect(app.refreshFlowConflictsForUi()).rejects.toThrow('Device read failed');
    // The list in effect before this scan, not one a later read accepted.
    expect(restoreFlowWrites).toHaveBeenCalledExactlyOnceWith(accepted);
    // Nothing was projected for the failed list, so nothing is re-projected.
    expect(reprojectRouteViews).toHaveBeenCalledTimes(2);
  });

  it('re-projects the restored routes when the rebuild fails after the snapshot took the new ones', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([hoiaxCandidate('hoiax-1')]);
    const restoreFlowWrites = vi.fn(() => new Set<string>());
    app.deviceManager = partialDouble<MyApp['deviceManager']>({
      ...app.deviceManager,
      getSnapshot: () => [hoiaxCandidate('hoiax-1')],
      chargingCurrentControl: partialDouble<MyApp['deviceManager']['chargingCurrentControl']>({
        acceptFlowFacts: () => new Set<string>(), acceptedFlowWrites: new Map(), restoreFlowWrites,
      }),
    });
    rebuildPlanFromCache.mockResolvedValueOnce({ failed: true });

    await expect(app.refreshFlowConflictsForUi()).rejects.toThrow('Plan rebuild failed');
    expect(restoreFlowWrites).toHaveBeenCalledTimes(1);
    expect(app['builtInControlFlowConflicts']['autoDecisions']).toEqual({});
    // Once for the new routes, once more for the restored ones.
    expect(reprojectRouteViews).toHaveBeenCalledTimes(2);
  });

  it('refreshes restored charging holds after a device read failed before commit', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache, requestInventoryRefresh } = stubApp([hoiaxCandidate('hoiax-1')]);
    const charging = app.deviceManager.chargingCurrentControl;
    charging.restoreFlowWrites = () => new Set(['charger']);
    reprojectRouteViews.mockRejectedValueOnce(new RouteViewReadFailedError());
    await expect(app.refreshFlowConflictsForUi()).rejects.toThrow('Device read failed');
    expect(reprojectRouteViews.mock.calls).toEqual([[new Set(['hoiax-1'])], [new Set(['charger'])]]);
    expect(rebuildPlanFromCache).not.toHaveBeenCalled();
    expect(requestInventoryRefresh).not.toHaveBeenCalled();
  });

  it('requests inventory recovery once when an assigned power source may have vanished', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, reprojectRouteViews, requestInventoryRefresh } = stubApp([hoiaxCandidate('hoiax-1')]);
    reprojectRouteViews.mockRejectedValueOnce(new RouteViewReadFailedError(undefined, true));
    await expect(app.refreshFlowConflictsForUi()).rejects.toThrow('Device read failed');
    expect(reprojectRouteViews).toHaveBeenCalledTimes(1);
    expect(requestInventoryRefresh).toHaveBeenCalledTimes(1);
  });

  it('retries pending stepped setup after a precommit read failure', async () => {
    const deviceId = 'heater';
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, reprojectRouteViews } = stubApp([{ ...hoiaxCandidate(deviceId), nativeWriteCapabilities: [] }]);
    mockHomeyInstance.settings.set(DEVICE_CONTROL_PROFILES, {
      [deviceId]: { steps: [{ id: 'low', planningPowerW: 100 }, { id: 'high', planningPowerW: 200 }] },
    });
    app.deviceControlSettings.reload();
    reprojectRouteViews.mockRejectedValueOnce(new RouteViewReadFailedError());
    await expect(app.refreshFlowConflictsForUi()).rejects.toThrow('Device read failed');
    await app.refreshFlowConflictsForUi();
    expect(reprojectRouteViews.mock.calls).toEqual([[new Set([deviceId])], [new Set([deviceId])]]);
  });

  it('restores the routes when a projection throws after it may have committed', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([hoiaxCandidate('hoiax-1')]);
    const routes: boolean[] = [];
    reprojectRouteViews.mockImplementation(async () => {
      routes.push(app.builtInControlFlowConflicts.resolveNativeWiringEnabled('hoiax-1'));
      if (routes.length === 1) throw new Error('subscriber failed after commit');
    });
    await expect(app.refreshFlowConflictsForUi()).rejects.toThrow('subscriber failed after commit');
    expect(routes).toEqual([true, false]);
    expect(rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('requests inventory recovery if the rollback projection fails as well', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache, requestInventoryRefresh } = stubApp([hoiaxCandidate('hoiax-1')]);
    rebuildPlanFromCache.mockResolvedValueOnce({ failed: true });
    reprojectRouteViews.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new RouteViewReadFailedError());
    await expect(app.refreshFlowConflictsForUi()).rejects.toThrow('Plan rebuild failed');
    expect(reprojectRouteViews).toHaveBeenCalledTimes(2);
    expect(requestInventoryRefresh).toHaveBeenCalledTimes(1);
  });

  it('reads the charging page without reading Flows, even with a background scan in flight', async () => {
    let releaseScan: () => void = () => {};
    const scanGate = new Promise<void>((resolve) => { releaseScan = resolve; });
    const get = vi.fn(async () => { await scanGate; return {}; });
    setRestClient({ get, put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([hoiaxCandidate('hoiax-1')]);
    const describeAccepted = vi.fn(() => []);
    const acceptFlowFacts = vi.fn(() => new Set<string>());
    app.deviceManager = partialDouble<MyApp['deviceManager']>({
      ...app.deviceManager,
      getSnapshot: () => [hoiaxCandidate('hoiax-1')],
      chargingCurrentControl: partialDouble<MyApp['deviceManager']['chargingCurrentControl']>({
        describeAccepted, acceptFlowFacts, acceptedFlowWrites: new Map(), restoreFlowWrites: () => new Set(),
      }),
    });

    const scan = app.builtInControlFlowConflicts.applyBackgroundScan('scheduled');
    try {
      await vi.waitFor(() => { expect(get).toHaveBeenCalledTimes(1); });
      for (let i = 0; i < 15; i += 1) {
        expect(app.builtInControlFlowConflicts.readChargingCurrent()).toEqual([]);
      }
      expect(describeAccepted).toHaveBeenCalledTimes(15);
      expect(get).toHaveBeenCalledTimes(1);
      expect(acceptFlowFacts).not.toHaveBeenCalled();
      expect(reprojectRouteViews).not.toHaveBeenCalled();
      expect(rebuildPlanFromCache).not.toHaveBeenCalled();
    } finally {
      releaseScan();
      await scan;
    }
    expect(get).toHaveBeenCalledTimes(2);
    expect(acceptFlowFacts).toHaveBeenCalledTimes(1);
  });

  it('rolls back when the plan rebuild reports failure', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, rebuildPlanFromCache } = stubApp([hoiaxCandidate('hoiax-1')]);
    rebuildPlanFromCache.mockResolvedValueOnce({ failed: true });

    await expect(app.refreshFlowConflictsForUi()).rejects.toThrow('Plan rebuild failed');
    expect(app['builtInControlFlowConflicts']['autoDecisions']).toEqual({});
  });

  it('saves every accepted scan, an unchanged one too, so a failed save heals', async () => {
    setRestClient({
      get: async (path) => (path === ADVANCED_FLOW_API_PATH
        ? { bev: { name: 'PELS BEV', cards: { set: { type: 'action', id: 'homey:device:easee-1:setDynamicChargerCurrent' } } } }
        : {}),
      put: vi.fn(),
    });
    const easee = {
      id: 'easee-1', name: 'Easee', nativeWriteCapabilities: ['target_charger_current', 'setDynamicChargerCurrent'],
    } as unknown as TargetDeviceSnapshot;
    const { app, reprojectRouteViews } = stubApp([easee]);
    const accept = vi.spyOn(app['builtInControlFlowConflicts']['conflicts'], 'accept');
    const conflicts = { 'easee-1': { conflictingCapabilities: ['setDynamicChargerCurrent'], flowName: 'PELS BEV' } };

    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
    expect(accept).toHaveBeenLastCalledWith(conflicts);
    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
    expect(reprojectRouteViews).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenLastCalledWith(conflicts);
  });

  it('drops a concurrent background run while one is in flight', async () => {
    let releaseGet: () => void = () => {};
    const gate = new Promise<void>((resolve) => { releaseGet = resolve; });
    let getCalls = 0;
    setRestClient({
      get: async () => { getCalls += 1; await gate; return {}; },
      put: vi.fn(),
    });
    const { app } = stubApp([hoiaxCandidate('hoiax-1')]);

    const first = app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
    await vi.waitFor(() => { expect(getCalls).toBe(1); });
    const callsDuringFirst = getCalls;

    // Background refreshes are best-effort: another periodic request adds no
    // information and must not queue a second expensive Flow read.
    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
    expect(getCalls).toBe(callsDuringFirst);

    releaseGet();
    await first;
    expect(getCalls).toBe(2);
  });

  it('queues an explicit check behind an older scan and reads the fixed Flow state', async () => {
    let releaseFirstScan: () => void = () => {};
    const firstScanGate = new Promise<void>((resolve) => { releaseFirstScan = resolve; });
    let getCalls = 0;
    setRestClient({
      get: async (path) => {
        const scanIndex = Math.floor(getCalls / 2);
        getCalls += 1;
        if (scanIndex === 0) {
          await firstScanGate;
          return path === 'manager/flow/flow/' ? {
            conflicting: {
              name: 'Old bridge',
              actions: [{ id: 'homey:device:hoiax-1:max_power_3000' }],
            },
          } : {};
        }
        return {};
      },
      put: vi.fn(),
    });
    const { app } = stubApp([hoiaxCandidate('hoiax-1')]);

    const capture = captureLogger('info', []);
    try {
      const background = app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
      await vi.waitFor(() => { expect(getCalls).toBe(1); });
      const explicit = app.refreshFlowConflictsForUi();
      expect(getCalls).toBe(1);

      releaseFirstScan();
      await background;
      await expect(explicit).resolves.toEqual({
        state: 'resolved',
        flowFacts: { writes: new Map(), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {} },
      });
      expect(getCalls).toBe(4);
      expect(app['builtInControlFlowConflicts']['conflicts'].all).toEqual({});
      expect(app['builtInControlFlowConflicts']['autoDecisions']).toEqual({ 'hoiax-1': true });
      expect(capture.findEvents('flow_inventory_read').map((entry) => entry.scanSource)).toEqual([
        'scheduled',
        'settings',
      ]);
    } finally {
      releaseFirstScan();
      capture.restore();
    }
  });

  it('drops the apply when uninit begins while the flow read is in flight', async () => {
    // The probe is fire-and-forget: a read can still be parked when the app
    // tears down. onUninit flips the flag; the continuation must not refresh
    // the snapshot or rebuild the plan against a half-torn-down app.
    let releaseGet: () => void = () => {};
    const gate = new Promise<void>((resolve) => { releaseGet = resolve; });
    let getCalls = 0;
    setRestClient({ get: async () => { getCalls += 1; await gate; return {}; }, put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([hoiaxCandidate('hoiax-1')]);

    const run = app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');
    await vi.waitFor(() => { expect(getCalls).toBe(1); });

    // Simulate onUninit racing the in-flight read.
    app['shutdown'].stop();
    releaseGet();
    await run;

    expect(app['builtInControlFlowConflicts']['autoDecisions']).toEqual({});
    expect(reprojectRouteViews).not.toHaveBeenCalled();
    expect(rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('keeps existing decisions when a re-query snapshot is empty (transient hiccup)', async () => {
    // A periodic re-query whose snapshot is transiently empty must not clear a
    // prior auto decision — an empty snapshot resolves to unknown (no-op), not
    // an empty "ok" verdict that would turn native control off for a tick.
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([]);
    app['builtInControlFlowConflicts']['autoDecisions'] = { 'hoiax-1': true };
    vi.spyOn(app['builtInControlFlowConflicts'], 'delayMs').mockResolvedValue(undefined); // skip retry waits

    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');

    expect(app['builtInControlFlowConflicts']['autoDecisions']).toEqual({ 'hoiax-1': true });
    expect(reprojectRouteViews).not.toHaveBeenCalled();
    expect(rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('keeps the decision for a device missing from the inventory during a scan', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const snapshot = [hoiaxCandidate('charger'), hoiaxCandidate('heater')];
    const { app, rebuildPlanFromCache } = stubApp(snapshot);
    const owner = app.builtInControlFlowConflicts;
    await owner.applyBackgroundScan('scheduled');
    expect(owner.resolveNativeWiringEnabled('charger')).toBe(true);

    snapshot.shift();
    await owner.applyBackgroundScan('scheduled');
    expect(owner.resolveNativeWiringEnabled('charger')).toBe(true);
    expect(rebuildPlanFromCache).toHaveBeenCalledTimes(1);

    // Back in the inventory without native writes: its own answer counts again.
    snapshot.unshift({ ...hoiaxCandidate('charger'), nativeWriteCapabilities: undefined });
    await owner.applyBackgroundScan('scheduled');
    expect(owner.resolveNativeWiringEnabled('charger')).toBe(false);
    expect(owner.resolveNativeWiringEnabled('heater')).toBe(true);
  });

  it('keeps holding a missing device back while a Flow conflicts, and releases it when the Flow goes', async () => {
    let flowWrites = true;
    setRestClient({
      get: async (path) => (path === ADVANCED_FLOW_API_PATH && flowWrites
        ? { f: { name: 'Heat', cards: { set: { type: 'action', id: 'homey:device:charger:max_power_3000' } } } }
        : {}),
      put: vi.fn(),
    });
    const snapshot = [hoiaxCandidate('charger'), hoiaxCandidate('heater')];
    const { app } = stubApp(snapshot);
    const owner = app.builtInControlFlowConflicts;
    await owner.applyBackgroundScan('scheduled');
    expect(owner.getFlowConflict('charger')).toBeDefined();

    snapshot.shift();
    await owner.applyBackgroundScan('scheduled');
    expect(owner.getFlowConflict('charger')).toBeDefined();
    expect(owner.resolveNativeWiringEnabled('charger')).toBe(false);

    flowWrites = false;
    await owner.applyBackgroundScan('scheduled');
    expect(owner.resolveNativeWiringEnabled('charger')).toBe(true);
  });

  it('rolls back the decision when the refresh/rebuild fails (atomic apply)', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const { app, rebuildPlanFromCache, reprojectRouteViews } = stubApp([hoiaxCandidate('hoiax-1')]);
    reprojectRouteViews.mockRejectedValue(new RouteViewReadFailedError('refresh boom'));

    await expect(app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled')).rejects.toThrow('Device read failed');

    // Decision rolled back so a later re-query is not short-circuited.
    expect(app['builtInControlFlowConflicts']['autoDecisions']).toEqual({});
    expect(rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('retries detection when the snapshot is still empty (warm-up timeout), then enables', async () => {
    setRestClient({ get: async () => ({}), put: vi.fn() });
    const app = createApp();
    const reprojectRouteViews = vi.fn().mockResolvedValue(undefined);
    const rebuildPlanFromCache = vi.fn().mockResolvedValue({ failed: false });
    // Empty on the first check (gate released before the snapshot warmed),
    // populated on the retry.
    let call = 0;
    app.snapshotWarmupGate = partialDouble<NonNullable<MyApp['snapshotWarmupGate']>>({ wait: async () => {} });
    app.deviceManager = partialDouble<MyApp['deviceManager']>({
      getSnapshot: () => (++call === 1 ? [] : [hoiaxCandidate('hoiax-1')]),
      refreshRouteViews: reprojectRouteViews, requestInventoryRefresh: vi.fn(),
      chargingCurrentControl: partialDouble<MyApp['deviceManager']['chargingCurrentControl']>({
        acceptFlowFacts: () => new Set(),
        acceptedFlowWrites: new Map(),
        restoreFlowWrites: () => new Set(),
      }),
    });
    app.planService = partialDouble<MyApp['planService']>({ rebuildPlanFromCache });
    const delayMs = vi.spyOn(app['builtInControlFlowConflicts'], 'delayMs').mockResolvedValue(undefined);

    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');

    expect(delayMs).toHaveBeenCalled();
    expect(app['builtInControlFlowConflicts']['autoDecisions']).toEqual({ 'hoiax-1': true });
    expect(rebuildPlanFromCache).toHaveBeenCalledWith('native_wiring_auto_decision');
  });

  it('does not enable or rebuild when the flow read fails closed', async () => {
    setRestClient({ get: async () => { throw new Error('403 Forbidden'); }, put: vi.fn() });
    const { app, reprojectRouteViews, rebuildPlanFromCache } = stubApp([hoiaxCandidate('hoiax-1')]);

    await app['builtInControlFlowConflicts'].applyBackgroundScan('scheduled');

    expect(app['builtInControlFlowConflicts']['autoDecisions']).toEqual({});
    expect(reprojectRouteViews).not.toHaveBeenCalled();
    expect(rebuildPlanFromCache).not.toHaveBeenCalled();
  });

  it('reports an explicit check as unavailable when the flow read fails closed', async () => {
    setRestClient({ get: async () => { throw new Error('403 Forbidden'); }, put: vi.fn() });
    const { app } = stubApp([hoiaxCandidate('hoiax-1')]);

    await expect(app.refreshFlowConflictsForUi()).resolves.toEqual({ state: 'unavailable' });
  });
});
