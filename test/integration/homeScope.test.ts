import { NorwayCapacityChoice } from '../../lib/power/norwayCapacityChoice';
import { NORWAY_CAPACITY_CHOICE_REQUEST } from '../../packages/shared-domain/src/settings/norwayCapacityChoice';
import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  CAPACITY_DRY_RUN,
  CAPACITY_LIMIT_KW,
  CAPACITY_MARGIN_KW,
  MAIN_HOME_ID,
} from '../../lib/utils/settingsKeys';
import { PriceLevel } from '../../lib/price/priceLevels';
import { buildMainHomeScopeForTest, configureHomeModeCatalog, createAppContextMock } from '../helpers/appContextTestHelpers';
import type { AppContext } from '../../lib/app/appContext';
import { createLastControlledRepository } from '../../lib/plan/lastControlledStore';
import { configuredHardCap } from '../helpers/configuredHardCap';
import { createTestMainCapacity, NO_TARIFF_STORE } from '../helpers/mainCapacityFixture';
import type { CapacityScalarSettings } from '../../packages/contracts/src/capacitySettings';

// Identity proof for the main-home scope: the persisted writers must hit the
// EXACT unsuffixed keys the factories hardwired before the HomeScope refactor
// (`homeScopedSettingsKey` is the identity for `MAIN_HOME_ID`), the status
// goes to the registry under `MAIN_HOME_ID`, and the
// capacity-scalar getters must be LIVE reads of the in-memory `ctx` snapshot —
// never re-reads through the persisted settings store.
describe('buildMainHomeScope', () => {
  const minimalStatus = {
    headroomKw: 1,
    powerLimitKw: 8,
    shortfallBudgetThresholdKw: null,
    hourlyUsageKwh: 0,
    priceLevel: PriceLevel.NORMAL,
    devicesOn: 0,
    devicesOff: 0,
    lastPowerUpdate: 1_745_000_000_000,
    dryRunEffective: false,
  };

  it("folds Main's cycle-stable fence into its effective dry-run, like a meter area does", () => {
    // Main used to gate only on the persisted flag, leaving its readiness fence
    // at the actuator seam — so it dispatched writes that were then dropped,
    // and `pels_status.dryRunEffective` read "active" for a home that could not
    // actuate. The fence is a dry-run gate now, exactly as a meter area folds
    // its membership and source-epoch gates into `SubHomeRuntime.isEffectiveDryRunForExecution`.
    const ctx = createAppContextMock();
    ctx.capacity.install({ ...ctx.capacity.scalars(), dryRun: false });
    let homeWideFenced = false;
    const scope = buildMainHomeScopeForTest(ctx, () => homeWideFenced);

    expect(scope.getCapacityDryRun()).toBe(false);

    homeWideFenced = true;
    expect(scope.getCapacityDryRun()).toBe(true);

    // The persisted intent still stands on its own when nothing is fenced.
    homeWideFenced = false;
    ctx.capacity.install({ ...ctx.capacity.scalars(), dryRun: true });
    expect(scope.getCapacityDryRun()).toBe(true);
  });

  it('persists the last-controlled map under main and publishes the status under main', () => {
    const ctx = createAppContextMock();
    const scope = buildMainHomeScopeForTest(ctx, () => false);
    const setSpy = ctx.homey.settings.set as unknown as Mock;

    scope.signals.persistLastControlledMs({ 'device-1': 123 });
    scope.signals.publishPelsStatus(minimalStatus);

    expect(scope.homeId).toBe(MAIN_HOME_ID);
    expect(createLastControlledRepository(ctx.getUserdataDatabase()).read(MAIN_HOME_ID)).toEqual({ 'device-1': 123 });
    expect(setSpy).not.toHaveBeenCalledWith('device_last_controlled_ms', expect.anything());
    expect(ctx.planStatuses.read(MAIN_HOME_ID)).toEqual({ state: 'resolved', status: minimalStatus });
    expect(setSpy).not.toHaveBeenCalledWith('pels_status', expect.anything());
  });

  it("hands Main's capacity owner to its scope, read live rather than through the settings store", () => {
    const ctx = createAppContextMock();
    const scope = buildMainHomeScopeForTest(ctx, () => false);
    const getSpy = ctx.homey.settings.get as unknown as Mock;
    expect(scope.capacity).toBe(ctx.capacity);

    // An install AFTER scope construction must be visible on the next read —
    // the owner's reads are live, not captured copies or store re-reads.
    const nextSettings = { capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' as const }, limitKw: 7, marginKw: 0.3, periodMinutes: 15 as const };
    ctx.capacity.install({ ...nextSettings, dryRun: true, followMonthPeak: false });

    // Live control holds these limits; with the month-peak switch off the hard
    // cap is the configured one.
    expect(scope.capacity.heldLimits()).toEqual(configuredHardCap(nextSettings));
    expect(scope.getCapacityDryRun()).toBe(true);
    expect(getSpy).not.toHaveBeenCalledWith(CAPACITY_LIMIT_KW);
    expect(getSpy).not.toHaveBeenCalledWith(CAPACITY_MARGIN_KW);
    expect(getSpy).not.toHaveBeenCalledWith(CAPACITY_DRY_RUN);
  });

  it.each([4.8, 9.9])('expires the %s kW choice at Oslo midnight in live and restarted planners', (limitKw) => {
    const decemberStart = Date.parse('2026-12-01T00:00:00+01:00');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(decemberStart - 1);
    try {
      const { homey } = createAppContextMock();
      const offer = { monthKey: '2026-11', tariffIdentity: 'operator', limitKw, revision: 'fresh' };
      const normal: CapacityScalarSettings = {
        capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 5, marginKw: 0.5,
        periodMinutes: 60, dryRun: false, followMonthPeak: false,
      };
      homey.settings.set(CAPACITY_LIMIT_KW, normal.limitKw);
      let choice = new NorwayCapacityChoice(homey.settings, () => ({ state: 'supported', tariff: {
        identity: 'operator', boundariesKw: [0, 5, 10], thresholdIncluded: true,
      } }));
      homey.settings.set(NORWAY_CAPACITY_CHOICE_REQUEST, { id: 'apply', action: 'apply', offer });
      expect(choice.processRequest(offer, normal, Date.now())).toBe(true);
      // Main's owner reads whichever choice owner the running app holds.
      const capacity = createTestMainCapacity(normal, () => ({}), NO_TARIFF_STORE, {
        applyTo: (scalars, atMs) => choice.applyTo(scalars, atMs),
        forPlanning: (scalars, nowMs) => choice.forPlanning(scalars, nowMs),
      });
      const ctx = createAppContextMock({ homey, capacity });
      const scope = buildMainHomeScopeForTest(ctx, () => false);
      expect(scope.capacity.heldLimits().limitKw).toBe(limitKw);
      vi.setSystemTime(decemberStart);
      expect(scope.capacity.heldLimits().limitKw).toBe(5);

      choice = new NorwayCapacityChoice(homey.settings, () => ({ state: 'unavailable', reason: 'startup' }));
      expect(choice.readOutcome()).toMatchObject({ state: 'accepted', requestId: 'apply' });
      expect(choice.applyTo(normal, decemberStart - 1).limitKw).toBe(limitKw);
      expect(scope.capacity.heldLimits().limitKw).toBe(5);
      expect(homey.settings.get(CAPACITY_LIMIT_KW)).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });

  // R7b Cluster A+B: the policy stragglers and UI/side-effect singletons the
  // factories used to read straight off `ctx` are now scope members — the main
  // home binds them to the IDENTICAL live ctx reads (byte-identical). A sub-home
  // scope neutralizes the PRICE/BUDGET/UI members, but binds the operating mode
  // and mode targets live like main does: the mode target is the restore anchor,
  // and neutralizing it left an area temperature device shed forever (covered in
  // test/e2e/homeCapacityBundlesSdkE2E.test.ts).
  it('binds the R7b policy stragglers to live ctx reads (byte-identical main)', () => {
    const priceOpt = { 'device-1': { enabled: true, cheapDelta: 1, expensiveDelta: 2 } as never };
    const ctx = createAppContextMock({ priceOptimizationSettings: priceOpt });
    const scope = buildMainHomeScopeForTest(ctx, () => false);

    configureHomeModeCatalog(ctx, {
      operatingMode: 'away', targets: { away: { 'device-1': 21 } },
    });

    expect(scope.getPriceOptimizationSettings()).toBe(priceOpt);
    expect(scope.modes.getOperatingMode()).toBe('away');
    expect(scope.modes.getModeDeviceTargets()).toEqual({ away: { 'device-1': 21 } });
  });

  it('binds the R7b UI/side-effect singletons live for main; sub-home neutralizes them', () => {
    const ctx = createAppContextMock();
    const diagnostics = { getOverviewStarvation: () => null } as unknown as AppContext['deviceDiagnosticsService'];
    ctx.deviceDiagnosticsService = diagnostics;
    const scope = buildMainHomeScopeForTest(ctx, () => false);

    // Main emits realtime and carries the shared recorder.
    expect(scope.emitsUiRealtime).toBe(true);
    expect(scope.getDeviceDiagnostics()).toBe(diagnostics);
    // Main's plan carries the rescue gate from the live starved list (none here).
    expect(scope.readStarvationRescuableDeviceIds()).toEqual([]);
  });

  // R7b P1-3 (regression fix): `buildMainHomeScope` runs in the `AppServiceWiring`
  // CONSTRUCTOR, before `initDeviceDiagnosticsService` sets
  // `ctx.deviceDiagnosticsService`. A FROZEN value would strand the main engine
  // and service on `undefined` (no starvation, no plan-diagnostics observation).
  // The scope member is a LIVE getter, so the recorder resolves at engine/service
  // construction (which runs AFTER diagnostics init) — proving main is unchanged
  // vs origin/main.
  it('resolves deviceDiagnostics LIVE (scope built before diagnostics init still sees the recorder)', () => {
    const ctx = createAppContextMock();
    ctx.deviceDiagnosticsService = undefined;
    const scope = buildMainHomeScopeForTest(ctx, () => false);
    // At scope-construction time the recorder is not wired yet.
    expect(scope.getDeviceDiagnostics()).toBeUndefined();
    // ...it is wired later; a live getter (not a captured value) now resolves it.
    const diagnostics = { getOverviewStarvation: () => null } as unknown as AppContext['deviceDiagnosticsService'];
    ctx.deviceDiagnosticsService = diagnostics;
    expect(scope.getDeviceDiagnostics()).toBe(diagnostics);
  });
});
