import { PendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeOwningHomeDeviceEvidence, syncOwningHomeLivePlanState } from '../../setup/appObservedControlStateRuntime';
import type { OwningHomeHooks } from '../../setup/homeRuntime/createHomeCapacityBundle';
import type { AppContext } from '../../lib/app/appContext';
import { createAppContextMock } from '../helpers/appContextTestHelpers';
import { transportSnapshotFixture } from '../utils/deviceSnapshotFixture';
import { createExternalOffHoldPolicy as createSettingsExternalOffHoldPolicy } from '../../lib/observer/externalOffHoldSettings';
import { configuredLastResortFrom } from '../utils/configuredLastResortFixture';
import type { ExternalOffHoldSettingsStore } from '../../lib/observer/externalOffHold';
import { RESPECT_EXTERNAL_OFF_DEVICES } from '../../lib/utils/settingsKeys';
import type { PlanService } from '../../lib/plan/planService';
import {
  canDeviceChangeOwningHomeActionableLoad,
  invalidateOwningHomeRebuildSuppression,
  syncExternalOffHoldForObservation,
} from '../../setup/appObservedControlStateRuntime';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';

const createExternalOffHoldPolicy = (store: ExternalOffHoldSettingsStore) => (
  createSettingsExternalOffHoldPolicy(store, configuredLastResortFrom(store))
);
// Integration coverage for R7b owning-home routing of everything a realtime
// device observation now touches (`HomeRuntimeRegistry.getOwningHomeRouteForDevice`).
// Main's answer to any of these is wrong for a sub-home device in a way that looks
// plausible, so each has to be asked of the home that OWNS the device:
//
//   - the external-off hold (`setup/appObservedControlStateRuntime.ts`) — main's
//     pending-command store never saw the device's commands, so it would report
//     PELS's own write as an outside action and fabricate a hold;
//   - the rebuild-suppression invalidation — each bundle keeps its own
//     rebuild throttle, so clearing main's leaves the owning home
//     holding a "nothing is actionable" verdict about a house that changed.
//
// This lane used to request a plan rebuild too, and most of this file tested
// where that rebuild was routed. It does not any more: a device event is not what
// a whole-home capacity decision is about (root `AGENTS.md` § Control Flow).

const OUTSIDE_OFF = [{ capabilityId: 'onoff', previousValue: 'on', nextValue: 'off' }];

const buildCtx = (): AppContext => {
  const settings = new Map<string, unknown>([[RESPECT_EXTERNAL_OFF_DEVICES, { 'sub-dev': true, 'main-dev': true }]]);
  const ctx = createAppContextMock({
    latestTargetSnapshot: ['sub-dev', 'main-dev'].map((id) => transportSnapshotFixture({
      available: true,
      id,
      expectedPowerKw: 1,
      expectedPowerSource: 'default' as const,
      name: id,
      targets: [],
      binaryCapabilityId: 'onoff',
      binaryControl: { on: false },
      binaryControlObservation: {
        valid: true as const,
        capabilityId: 'onoff',
        observedValue: false,
        observedCapabilityIds: ['onoff'],
        observedAtMs: Date.now(),
        source: 'realtime_capability' as const,
      },
    })),
  });
  ctx.externalOffHold = createExternalOffHoldPolicy({
    get: (key) => settings.get(key) ?? null,
    set: (key, value) => { settings.set(key, value); },
    unset: (key) => { settings.delete(key); },
    getKeys: () => Array.from(settings.keys()),
  });
  return ctx;
};

const routerFor = (
  routesByDeviceId: Record<string, { homeId: string; hooks: OwningHomeHooks }>,
): { getOwningHomeRouteForDevice: (deviceId: string) => { homeId: string; hooks: OwningHomeHooks } | undefined } => ({
  getOwningHomeRouteForDevice: (deviceId) => routesByDeviceId[deviceId],
});

describe('owning-home routing of a realtime device observation (R7b P1#1)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks the OWNING sub-home whether the off was PELS or an outsider', () => {
    const ctx = buildCtx();
    const subPending = vi.fn(() => false);
    const mainPending = vi.fn(() => true);
    ctx.planEngine = {
      hasAttributablePendingBinaryCommand: mainPending,
      clearRecentBinaryOffCommand: vi.fn(),
    } as unknown as AppContext['planEngine'];
    const hooks: OwningHomeHooks = {
      pendingBinaryCommandStore: new PendingBinaryCommandStore({}, fixedConfirmationWindows),
      observeDeviceEvidence: vi.fn(),
      syncLivePlanState: vi.fn().mockResolvedValue(false),
      hasPendingBinaryCommand: subPending,
      clearRecentBinaryOffCommand: vi.fn(),
      rebuildPlan: () => Promise.resolve(),
      invalidateRebuildSuppression: vi.fn(),
          isDeviceLimited: () => false,
      canDeviceChangeActionableLoad: () => false,
    };

    syncExternalOffHoldForObservation(
      ctx,
      { pelsEcho: false, deviceId: 'sub-dev', capabilityId: 'onoff', changes: OUTSIDE_OFF },
      routerFor({ 'sub-dev': { homeId: 'h_sub', hooks } }),
    );

    // Main's engine would have called this PELS's own write and held nothing.
    expect(subPending).toHaveBeenCalledWith('sub-dev');
    expect(mainPending).not.toHaveBeenCalled();
    expect(ctx.externalOffHold?.isHeld('sub-dev')).toBe(true);
  });

  it('falls back to main for a device no sub-home owns', () => {
    const ctx = buildCtx();
    const mainPending = vi.fn(() => false);
    ctx.planEngine = {
      hasAttributablePendingBinaryCommand: mainPending,
      clearRecentBinaryOffCommand: vi.fn(),
    } as unknown as AppContext['planEngine'];

    syncExternalOffHoldForObservation(
      ctx,
      { pelsEcho: false, deviceId: 'main-dev', capabilityId: 'onoff', changes: OUTSIDE_OFF },
      routerFor({}),
    );

    expect(mainPending).toHaveBeenCalledWith('main-dev');
    expect(ctx.externalOffHold?.isHeld('main-dev')).toBe(true);
  });

  // Ported from the deleted reconcile-routing spec. The property is still live
  // and is now only STRUCTURALLY enforced — the hooks bag no longer carries a plan
  // snapshot, so the hold decision cannot read plan state even by accident. This
  // fails if someone puts one back.
  it.each(['keep', 'shed', 'inactive'])(
    'starts an outside-off hold regardless of the current %s plan state',
    (plannedState) => {
      const ctx = buildCtx();
      ctx.planService = {
        getLatestPlanSnapshot: () => ({ devices: [{ id: 'main-dev', plannedState }] }),
      } as unknown as AppContext['planService'];
      ctx.planEngine = {
        hasAttributablePendingBinaryCommand: () => false,
        clearRecentBinaryOffCommand: vi.fn(),
      } as unknown as AppContext['planEngine'];

      syncExternalOffHoldForObservation(
        ctx,
        { pelsEcho: false, deviceId: 'main-dev', capabilityId: 'onoff', changes: OUTSIDE_OFF },
        routerFor({}),
      );

      expect(ctx.externalOffHold?.isHeld('main-dev')).toBe(true);
    },
  );

  it('requests no plan rebuild — the hold is state the next reading plans with', () => {
    const ctx = buildCtx();
    const rebuildPlanFromCache = vi.fn();
    ctx.planService = { rebuildPlanFromCache } as unknown as AppContext['planService'];
    ctx.planEngine = {
      hasAttributablePendingBinaryCommand: () => false,
      clearRecentBinaryOffCommand: vi.fn(),
    } as unknown as AppContext['planEngine'];
    const rebuildPlan = vi.fn(() => Promise.resolve());

    syncExternalOffHoldForObservation(
      ctx,
      { pelsEcho: false, deviceId: 'sub-dev', capabilityId: 'onoff', changes: OUTSIDE_OFF },
      routerFor({
        'sub-dev': {
          homeId: 'h_sub',
          hooks: {
            pendingBinaryCommandStore: new PendingBinaryCommandStore({}, fixedConfirmationWindows),
            observeDeviceEvidence: vi.fn(),
            syncLivePlanState: vi.fn().mockResolvedValue(false),
      hasPendingBinaryCommand: () => false,
            clearRecentBinaryOffCommand: vi.fn(),
            rebuildPlan,
            invalidateRebuildSuppression: vi.fn(),
          isDeviceLimited: () => false,
      canDeviceChangeActionableLoad: () => false,
          },
        },
      }),
    );

    expect(ctx.externalOffHold?.isHeld('sub-dev')).toBe(true);
    expect(rebuildPlan).not.toHaveBeenCalled();
    expect(rebuildPlanFromCache).not.toHaveBeenCalled();
  });
});

// The suppression invalidation is the seam this file exists to guard: unlike the
// hold, it writes a field that main and every sub-home hold SEPARATELY, so an
// unrouted write is silent — main's state changes (a house that saw nothing) and
// the owning home's does not (the one whose "nothing is actionable" verdict the
// moved device just falsified, worth up to 120 s of tight-noop backoff).
// What the invalidation does to a throttle is the throttle's own spec
// (`planRebuildThrottle.test.ts`); here the question is only whose throttle hears it.
describe('rebuild-suppression invalidation routing (R7b P1#1)', () => {
  it('clears the OWNING sub-home\'s suppressions and leaves main\'s alone', () => {
    const ctx = createAppContextMock({});
    const mainObservation = vi.spyOn(ctx.planRebuildThrottle, 'onObservation');
    const invalidateSubHome = vi.fn();

    invalidateOwningHomeRebuildSuppression(
      ctx.planRebuildThrottle,
      'sub-dev',
      routerFor({
        'sub-dev': {
          homeId: 'h_sub',
          hooks: {
            pendingBinaryCommandStore: new PendingBinaryCommandStore({}, fixedConfirmationWindows),
            observeDeviceEvidence: vi.fn(),
            syncLivePlanState: vi.fn().mockResolvedValue(false),
      hasPendingBinaryCommand: () => false,
            clearRecentBinaryOffCommand: vi.fn(),
            rebuildPlan: () => Promise.resolve(),
            invalidateRebuildSuppression: invalidateSubHome,
          isDeviceLimited: () => false,
      canDeviceChangeActionableLoad: () => false,
          },
        },
      }),
    );

    expect(invalidateSubHome).toHaveBeenCalledTimes(1);
    // Main's state is a different house and must not move.
    expect(mainObservation).not.toHaveBeenCalled();
  });

  it('clears main\'s suppressions when no sub-home owns the device', () => {
    const ctx = createAppContextMock({});
    const mainObservation = vi.spyOn(ctx.planRebuildThrottle, 'onObservation');

    invalidateOwningHomeRebuildSuppression(ctx.planRebuildThrottle, 'main-dev', routerFor({}));

    expect(mainObservation).toHaveBeenCalledTimes(1);
  });
});

// The question that gates an observation's invalidation is the OWNING home's
// plan's: main's plan does not contain a sub-home device, so main would answer
// "no" and the sub-home's verdict would never be cleared.
describe('actionable-load routing', () => {
  it('asks the owning sub-home\'s plan and leaves main\'s alone', () => {
    const mainAuthority = vi.fn(() => false);
    const ctx = createAppContextMock({
      planService: { canDeviceChangeActionableLoad: mainAuthority } as unknown as PlanService,
    });
    const subAuthority = vi.fn(() => true);

    const answer = canDeviceChangeOwningHomeActionableLoad(ctx, 'sub-dev', routerFor({
      'sub-dev': {
        homeId: 'h_sub',
        hooks: {
            pendingBinaryCommandStore: new PendingBinaryCommandStore({}, fixedConfirmationWindows),
          observeDeviceEvidence: vi.fn(),
          syncLivePlanState: vi.fn().mockResolvedValue(false),
          hasPendingBinaryCommand: () => false,
          clearRecentBinaryOffCommand: vi.fn(),
          rebuildPlan: () => Promise.resolve(),
          invalidateRebuildSuppression: vi.fn(),
          isDeviceLimited: () => false,
          canDeviceChangeActionableLoad: subAuthority,
        },
      },
    }));

    expect(answer).toBe(true);
    expect(subAuthority).toHaveBeenCalledWith('sub-dev');
    expect(mainAuthority).not.toHaveBeenCalled();
  });

  it('asks main\'s plan when no sub-home owns the device', () => {
    const mainAuthority = vi.fn(() => true);
    const ctx = createAppContextMock({
      planService: { canDeviceChangeActionableLoad: mainAuthority } as unknown as PlanService,
    });

    expect(canDeviceChangeOwningHomeActionableLoad(ctx, 'main-dev', routerFor({}))).toBe(true);
    expect(mainAuthority).toHaveBeenCalledWith('main-dev');
  });
});

describe('owning-home idle evidence', () => {
  it('withdraws evidence synchronously in the device owner without scheduling a refresh or rebuild', () => {
    const mainObserve = vi.fn();
    const subObserve = vi.fn();
    const syncLivePlanState = vi.fn();
    const rebuildPlan = vi.fn();
    const ctx = createAppContextMock({ planService: { observeDeviceEvidence: mainObserve,
      syncLivePlanState, rebuildPlanFromCache: rebuildPlan } as unknown as PlanService });
    const router = routerFor({ 'sub-device': { homeId: 'sub-home', hooks: {
      pendingBinaryCommandStore: new PendingBinaryCommandStore({}, fixedConfirmationWindows),
      observeDeviceEvidence: subObserve, syncLivePlanState, rebuildPlan,
      hasPendingBinaryCommand: () => false, clearRecentBinaryOffCommand: () => undefined,
      invalidateRebuildSuppression: () => undefined, isDeviceLimited: () => false,
      canDeviceChangeActionableLoad: () => false,
    } } });
    observeOwningHomeDeviceEvidence(ctx, 'sub-device', router);
    expect(subObserve).toHaveBeenCalledWith('sub-device');
    expect(mainObserve).not.toHaveBeenCalled();
    observeOwningHomeDeviceEvidence(ctx, 'main-device', router);
    expect(mainObserve).toHaveBeenCalledWith('main-device');
    expect(subObserve).toHaveBeenCalledTimes(1);
    expect(syncLivePlanState).not.toHaveBeenCalled();
    expect(rebuildPlan).not.toHaveBeenCalled();
  });
});

describe('owning-home live-status refresh', () => {
  it('refreshes the sub-home owner and falls back to main for its own device', async () => {
    const mainRefresh = vi.fn().mockResolvedValue(true);
    const subRefresh = vi.fn().mockResolvedValue(true);
    const ctx = createAppContextMock({ planService: { syncLivePlanState: mainRefresh } as unknown as PlanService });
    const hooks: OwningHomeHooks = {
      pendingBinaryCommandStore: new PendingBinaryCommandStore({}, fixedConfirmationWindows),
      observeDeviceEvidence: vi.fn(),
      syncLivePlanState: subRefresh,
      hasPendingBinaryCommand: () => false, clearRecentBinaryOffCommand: () => undefined,
      rebuildPlan: async () => undefined, invalidateRebuildSuppression: () => undefined,
      isDeviceLimited: () => false,
      canDeviceChangeActionableLoad: () => false,
    };
    const router = { getOwningHomeRouteForDevice: (id: string) => (
      id === 'sub-device' ? { homeId: 'sub-home', hooks } : undefined
    ) };
    await syncOwningHomeLivePlanState(ctx, { deviceId: 'sub-device', source: 'realtime_capability' }, router);
    expect(subRefresh).toHaveBeenCalledWith('realtime_capability');
    expect(mainRefresh).not.toHaveBeenCalled();
    await syncOwningHomeLivePlanState(ctx, { deviceId: 'main-device', source: 'device_update' }, router);
    expect(mainRefresh).toHaveBeenCalledWith('device_update');
    expect(subRefresh).toHaveBeenCalledTimes(1);
  });
});
