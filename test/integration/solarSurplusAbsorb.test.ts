import { resolvePriceOptimizationConfig } from '../../lib/price/priceOptimizer';
// Integration test for SURPLUS-ABSORB: raising a willing thermostat's setpoint to
// self-consume exported solar.
//
// WHAT THIS PROBES: the planner prep layer end to end — the real
// `resolveSurplusEligibility` (priority allocator; hoisted to `planBuilder` in
// PR-7 and mirrored here by `buildDevices`) → `buildInitialPlanDevices` →
// `resolvePlannedTarget` → `applySurplusAbsorbDelta` → the real eligibility gate
// (`admission/surplusAbsorb`) → the real expected-draw resolver (`getHighestKnownPowerKw`),
// nothing internal mocked. The layer's outward seams are provided directly (the
// `PlanContext` carrying the signed whole-home net power a P1/HAN meter yields, the
// `PlanDevicesDeps`, and a faked clock); observation is the real output — the
// device's `plannedTarget` the executor would actuate. (A full createApp
// SDK-boundary e2e would additionally drive Homey Energy + the executor write.)
//
// KEY BEHAVIOURS: (1) a willing thermostat's setpoint lifts by `surplusDelta` once
// export persists past the settle window; (2) the overshoot-fit gate refuses to
// lift when export cannot cover the device's expected draw (so a raise never tips
// the home into import); (3) the lift releases back to baseline once export is
// gone past the min dwell; (4) a non-willing device never lifts.
import { buildPlanCycleObject, type PlanCycle, type PlanCycleSpec } from '../utils/planContextPowerFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureDebugTopic } from '../utils/loggerCapture';
import type { PlanDevicesDeps } from '../../lib/plan/planDevices';
import type { StorageSurplus } from '../../lib/plan/planSurplusAbsorb';
import { type PlanEngineState } from '../../lib/plan/planState';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { buildPlanInputDevice, NO_STORAGE_SURPLUS, buildInitialPlanDevicesForSpec, resolveSurplusEligibilityForSpec } from '../utils/planTestUtils';
import { isTemperaturePlanDevice } from '../../lib/plan/planTemperatureDevice';
import {
  SURPLUS_ABSORB_MIN_DWELL_MS,
  SURPLUS_ABSORB_SETTLE_MS,
} from '../../lib/plan/admission/surplusAbsorb';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';
import { fixtureModeRead } from '../helpers/temperatureSetpointsFixture';

const DEVICE_ID = 'tank';
const MODE_C = 20;
const SURPLUS_DELTA_C = 2;
const EXPECTED_DRAW_KW = 1.0; // gate engage bar = 1.0 + 0.25 reserve = 1.25 kW

// Exporting 2 kW (net = -2) clears the 1.25 kW engage bar; exporting 1 kW does not.
const EXPORTING_KW = -2;
const EXPORTING_TOO_LITTLE_KW = -1;
const IMPORTING_KW = 1;

// The device's price-opt entry. Two readers take it, as in production: the
// allocator (is the device a willing absorber) and the setpoint resolver (what
// setpoint the lift commands), so both are handed the same one.
const surplusSettings = (surplusWilling: boolean, surplusDelta = SURPLUS_DELTA_C) => ({
  [DEVICE_ID]: {
    enabled: false,
    cheapDelta: 0,
    expensiveDelta: 0,
    surplusWilling,
    surplusDelta,
  },
});

const buildContext = (
  signedNetKw: number,
  measuredDrawKw = 0,
  settings = surplusSettings(true),
): PlanCycle => buildPlanCycleObject({
  devices: [
    buildPlanInputDevice({
      id: DEVICE_ID,
      name: 'Water tank',
      deviceType: 'temperature',
      currentTemperature: 50,
      expectedPowerKw: EXPECTED_DRAW_KW,
      measuredPowerKw: measuredDrawKw,
      targets: [{ id: 'target_temperature', value: MODE_C, unit: 'C', min: 0, max: 95, step: 0.5 }],
    }),
  ],
  intent: {
    modes: fixtureModeRead({ Home: { [DEVICE_ID]: MODE_C } }),
    getPriceOptimizationSettings: () => settings,
  },
  total: signedNetKw,
  softLimit: 10,
  capacitySoftLimit: 10,
  dailySoftLimit: null,
  budgetPaceKw: null,
  projectedExemptKw: null,
  softLimitSource: 'capacity',
  capacityHeadroomKw: 1,
  budgetHeadroomKw: null,
  hourBucketKey: '2026-01-15T12',
  budgetKWh: 0,
  usedKWh: 0,
  minutesRemaining: 60,
  headroomRaw: 12,
  headroom: 12,
});

const withoutSetpoints = ({
  temperatureSetpoints: _resolvedForOtherDevices, headroom, ...rest
}: PlanCycle): PlanCycleSpec => ({
  ...rest,
  headroomKw: headroom.kind === 'on' ? headroom.kw : null,
});

const deps = (surplusWilling: boolean, surplusDelta = SURPLUS_DELTA_C): PlanDevicesDeps => ({
  getInferredSurplusKw: () => 0,
  getShedBehavior: () => ({ action: 'turn_off' }),
  getPriceOptimizationSettings: () => surplusSettings(surplusWilling, surplusDelta),
  pendingBinaryCommandStore: createPendingBinaryCommandStore({}, fixedConfirmationWindows),
});

// Mirror the PR-7 hoist: `planBuilder.buildPlanSnapshotWithTimings` resolves
// surplus eligibility (the producer pass) right after the plan context exists,
// BEFORE materialization; `buildInitialPlanDevices` only READS the resulting
// state. This helper reproduces that exact ordering for the prep layer.
const buildDevices = (params: {
  context: PlanCycle;
  state: PlanEngineState;
  deps: PlanDevicesDeps;
  storage?: StorageSurplus;
}) => {
  resolveSurplusEligibilityForSpec({
    devices: params.context.devices,
    state: params.state,
    signedNetKw: params.context.drawKw,
    inferredSurplusKw: 0,
    storage: params.storage ?? NO_STORAGE_SURPLUS,
    excludeIds: new Set(),
    getConfig: (deviceId) => resolvePriceOptimizationConfig(params.deps.getPriceOptimizationSettings(), deviceId),
    nowTs: Date.now(),
  });
  return buildInitialPlanDevicesForSpec({
    context: params.context,
    state: params.state,
    deps: params.deps,
  });
};

// One plan cycle at the current (faked) wall clock; returns the device's planned
// setpoint the executor would actuate.
const cycle = (
  state: PlanEngineState,
  signedNetKw: number,
  surplusWilling = true,
  measuredDrawKw = 0,
): number | undefined => {
  const device = buildDevices({
    context: buildContext(signedNetKw, measuredDrawKw, surplusSettings(surplusWilling)),
    state,
    deps: deps(surplusWilling),
  })[0];
  return device && isTemperaturePlanDevice(device) ? device.plannedTarget : undefined;
};

// Same single cycle, but returns the whole plan device so the producer-resolved
// `surplusAbsorbActive` reason flag can be asserted alongside the planned target.
const cycleDevice = (
  state: PlanEngineState,
  signedNetKw: number,
  surplusWilling = true,
  measuredDrawKw = 0,
  surplusDelta = SURPLUS_DELTA_C,
) => buildDevices({
  context: buildContext(signedNetKw, measuredDrawKw, surplusSettings(surplusWilling, surplusDelta)),
  state,
  deps: deps(surplusWilling, surplusDelta),
})[0];

// `plannedTarget` lives on the temperature variant, so narrow before reading it.
const targetOf = (device: ReturnType<typeof cycleDevice>): number | undefined => (
  device && isTemperaturePlanDevice(device) ? device.plannedTarget : undefined
);


describe('surplus-absorb setpoint raise (planner prep integration)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lifts a willing thermostat by surplusDelta once export persists past the settle window', () => {
    const state = createPlanEngineState();
    // First cycle opens the settle window but must not lift yet.
    expect(cycle(state, EXPORTING_KW)).toBe(MODE_C);
    // After the settle window, with export sustained, the setpoint lifts.
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, EXPORTING_KW)).toBe(MODE_C + SURPLUS_DELTA_C);
  });

  it('flags surplusAbsorbActive only while the lift is the binding cause', () => {
    // `surplusAbsorbActive` is a base field readable directly; `targetOf` narrows the target.
    const state = createPlanEngineState();
    // Importing: no lift, not active.
    const importing = cycleDevice(state, IMPORTING_KW);
    expect(targetOf(importing)).toBe(MODE_C);
    expect(importing?.surplusAbsorbActive).toBe(false);
    // First export cycle opens the settle window — still no lift, still not active.
    expect(cycleDevice(state, EXPORTING_KW)?.surplusAbsorbActive).toBe(false);
    // After the settle window the lift binds — the flag follows the actuated target.
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    const lifted = cycleDevice(state, EXPORTING_KW);
    expect(targetOf(lifted)).toBe(MODE_C + SURPLUS_DELTA_C);
    expect(lifted?.surplusAbsorbActive).toBe(true);
  });

  it('does NOT flag surplus when a sub-step delta rounds back to the original setpoint', () => {
    // The device target has step 0.5°C; a 0.2°C surplus lift normalizes back to MODE_C, so
    // the commanded target is identical to the no-solar target — surplus is not the binding
    // cause and the card must not claim "Raised to use your solar power".
    const SUB_STEP_DELTA = 0.2;
    const state = createPlanEngineState();
    cycleDevice(state, EXPORTING_KW, true, 0, SUB_STEP_DELTA); // open settle window
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    const rounded = cycleDevice(state, EXPORTING_KW, true, 0, SUB_STEP_DELTA);
    expect(targetOf(rounded)).toBe(MODE_C); // 20.2 → snapped to the 0.5 step → 20.0
    expect(rounded?.surplusAbsorbActive).toBe(false);
  });

  it('refuses to lift when export cannot cover the expected draw (overshoot-fit gate)', () => {
    const state = createPlanEngineState();
    expect(cycle(state, EXPORTING_TOO_LITTLE_KW)).toBe(MODE_C);
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, EXPORTING_TOO_LITTLE_KW)).toBe(MODE_C);
  });

  it('releases the lift back to baseline once export is gone past the min dwell', () => {
    const state = createPlanEngineState();
    cycle(state, EXPORTING_KW);
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, EXPORTING_KW)).toBe(MODE_C + SURPLUS_DELTA_C);

    // Cloud passes: now importing. The release condition has only just been
    // observed (its settle window has not elapsed, and the min dwell since engage
    // has not passed), so the lift holds.
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS + SURPLUS_ABSORB_MIN_DWELL_MS - 1);
    expect(cycle(state, IMPORTING_KW)).toBe(MODE_C + SURPLUS_DELTA_C);
    // ...then, past the dwell and once the release settles, it drops back.
    vi.setSystemTime(2 * SURPLUS_ABSORB_SETTLE_MS + SURPLUS_ABSORB_MIN_DWELL_MS);
    expect(cycle(state, IMPORTING_KW)).toBe(MODE_C);
  });

  it('releases early on sustained import beyond the hard-off bar, without waiting out the min dwell', () => {
    const state = createPlanEngineState();
    cycle(state, EXPORTING_KW);
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, EXPORTING_KW)).toBe(MODE_C + SURPLUS_DELTA_C);

    // Sun sets: sustained 1 kW import — unambiguously beyond the 0.35 kW hard-off bar.
    const importStart = SURPLUS_ABSORB_SETTLE_MS + 10_000;
    vi.setSystemTime(importStart);
    expect(cycle(state, IMPORTING_KW)).toBe(MODE_C + SURPLUS_DELTA_C); // settle still applies
    // One settle window into the import — far inside the 5-min dwell — the lift releases.
    const releaseAt = importStart + SURPLUS_ABSORB_SETTLE_MS;
    // Sanity: well before the dwell (engage at SETTLE + 5-min dwell) would allow it.
    expect(releaseAt).toBeLessThan(SURPLUS_ABSORB_SETTLE_MS + SURPLUS_ABSORB_MIN_DWELL_MS);
    vi.setSystemTime(releaseAt);
    expect(cycle(state, IMPORTING_KW)).toBe(MODE_C);
  });

  it('holds the dwell for a genuine dip: import below the hard-off bar releases only after the dwell', () => {
    const DIP_IMPORT_KW = 0.2; // below the 0.35 kW hard-off bar — a passing cloud
    const state = createPlanEngineState();
    cycle(state, EXPORTING_KW);
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, EXPORTING_KW)).toBe(MODE_C + SURPLUS_DELTA_C);

    const dipStart = SURPLUS_ABSORB_SETTLE_MS + 10_000;
    vi.setSystemTime(dipStart);
    expect(cycle(state, DIP_IMPORT_KW)).toBe(MODE_C + SURPLUS_DELTA_C);
    // One settle window into the dip — where a hard-off would already have
    // released — the min dwell still holds the lift (the passing-cloud pin).
    vi.setSystemTime(dipStart + SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, DIP_IMPORT_KW)).toBe(MODE_C + SURPLUS_DELTA_C);
    // Past the dwell (and the release settle) it drops back on the normal path.
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS + SURPLUS_ABSORB_MIN_DWELL_MS + SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, DIP_IMPORT_KW)).toBe(MODE_C);
  });

  it('holds the lift via own-draw add-back when the device consumes its own surplus', () => {
    const state = createPlanEngineState();
    cycle(state, EXPORTING_KW);
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, EXPORTING_KW)).toBe(MODE_C + SURPLUS_DELTA_C);

    // The thermostat now draws its ~1 kW element, pulling the home to net zero
    // export. Raw export is 0, but the device's own measured draw is added back
    // (and feeds getHighestKnownPowerKw), so the underlying surplus still covers the
    // expected draw → the lift holds rather than self-cancelling.
    vi.setSystemTime(2 * SURPLUS_ABSORB_SETTLE_MS + SURPLUS_ABSORB_MIN_DWELL_MS);
    expect(cycle(state, 0, true, EXPECTED_DRAW_KW)).toBe(MODE_C + SURPLUS_DELTA_C);
  });

  it('byte-identity: lifts and releases exactly the same beside an idle battery anywhere in the order', () => {
    // A battery PELS may claim that stores nothing: neither the lift nor its
    // release may tell whether it is there, or where it ranks.
    const run = (storage: StorageSurplus): string => {
      vi.setSystemTime(0);
      const state = createPlanEngineState();
      const steps: Array<[number, number]> = [
        [0, EXPORTING_KW],
        [SURPLUS_ABSORB_SETTLE_MS, EXPORTING_KW],
        [SURPLUS_ABSORB_SETTLE_MS + 10_000, IMPORTING_KW],
        [SURPLUS_ABSORB_SETTLE_MS + SURPLUS_ABSORB_MIN_DWELL_MS + 20_000, IMPORTING_KW],
      ];
      const plans = steps.map(([atMs, signedNetKw]) => {
        vi.setSystemTime(atMs);
        return buildDevices({ context: buildContext(signedNetKw), state, deps: deps(true), storage });
      });
      return JSON.stringify({ plans, state });
    };
    const idle = (priority: number): StorageSurplus => ({
      claimants: [{ deviceId: 'battery', priority, chargeW: 0, reservedW: 0, dischargeW: 0 }], sampledAtMs: 0, dischargeW: 0,
    });
    const without = run(NO_STORAGE_SURPLUS);
    expect(without).toContain(String(MODE_C + SURPLUS_DELTA_C));
    expect(run(idle(1))).toBe(without);
    expect(run(idle(100))).toBe(without);
  });

  it('never lifts a non-willing device, even with ample export', () => {
    const state = createPlanEngineState();
    expect(cycle(state, EXPORTING_KW, false)).toBe(MODE_C);
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, EXPORTING_KW, false)).toBe(MODE_C);
  });

  it('clears stale eligibility when a device stops being a willing candidate', () => {
    const state = createPlanEngineState();
    cycle(state, EXPORTING_KW); // prime the settle window
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    expect(cycle(state, EXPORTING_KW)).toBe(MODE_C + SURPLUS_DELTA_C);
    expect(state.surplusEligibilityByDevice[DEVICE_ID]).toBeDefined();

    // The device stops being willing — its latched eligibility must be dropped,
    // not held until the release window, so it cannot re-engage with no surplus.
    cycle(state, EXPORTING_KW, false);
    expect(state.surplusEligibilityByDevice[DEVICE_ID]).toBeUndefined();
  });

  it('prunes the lift-active flag for a device that departed the snapshot', () => {
    const state = createPlanEngineState();
    // A device that engaged a lift and then left the snapshot would leave a stale
    // `surplusAbsorbActiveByDevice` flag (its per-cycle setter no longer runs), so
    // the curtailment estimator's `Object.values(...).some()` engaged-lift check
    // would report it forever. The eligibility cleanup must prune it too.
    state.surplusAbsorbActiveByDevice['ghost-device'] = true;
    cycle(state, EXPORTING_KW); // ghost-device is absent from this cycle's snapshot
    expect(state.surplusAbsorbActiveByDevice['ghost-device']).toBeUndefined();
  });

  describe('curtailment-inferred surplus (zero-export homes)', () => {
    // One plan cycle with the producer-resolved inferred term injected through
    // the same `PlanDevicesDeps` seam the app wires (`getInferredSurplusKw`).
    const cycleInferred = (
      state: PlanEngineState,
      signedNetKw: number,
      inferredSurplusKw: number,
    ): number | undefined => {
      const context = buildContext(signedNetKw);
      // Mirror the PR-7 hoist: the builder resolves surplus eligibility (with the
      // producer-injected inferred term) BEFORE materialization;
      // `buildInitialPlanDevices` only reads the resulting state.
      resolveSurplusEligibilityForSpec({
        devices: context.devices,
        state,
        signedNetKw: context.drawKw,
        inferredSurplusKw,
        storage: NO_STORAGE_SURPLUS,
        excludeIds: new Set(),
        getConfig: (deviceId) => resolvePriceOptimizationConfig(deps(true).getPriceOptimizationSettings(), deviceId),
        nowTs: Date.now(),
      });
      const device = buildInitialPlanDevicesForSpec({
        context,
        state,
        deps: deps(true),
      })[0];
      return device && isTemperaturePlanDevice(device) ? device.plannedTarget : undefined;
    };

    it('engages a willing thermostat at net~0 purely on the inferred term (the zero-export case)', () => {
      const state = createPlanEngineState();
      // Net pins ~0 (the inverter throttles); the producer infers 1.5 kW curtailed.
      expect(cycleInferred(state, 0, 1.5)).toBe(MODE_C); // settle window opens
      vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
      expect(cycleInferred(state, 0, 1.5)).toBe(MODE_C + SURPLUS_DELTA_C);
    });

    it('sustained import releases the inferred lift without waiting out the dwell once the term zeroes', () => {
      const state = createPlanEngineState();
      cycleInferred(state, 0, 1.5);
      vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
      expect(cycleInferred(state, 0, 1.5)).toBe(MODE_C + SURPLUS_DELTA_C);
      // The inference was wrong: the lift forces real grid import. The producer's
      // import latch takes the term to 0 (this stub mirrors that — the producer gate
      // fires at 0.30, before the plan gate's 0.35 hard-off), the pool collapses,
      // and the sustained import hard-offs the release past the settle window,
      // far inside the 5-min dwell.
      const importAt = SURPLUS_ABSORB_SETTLE_MS + 10_000;
      vi.setSystemTime(importAt);
      expect(cycleInferred(state, IMPORTING_KW, 0)).toBe(MODE_C + SURPLUS_DELTA_C); // settle applies
      vi.setSystemTime(importAt + SURPLUS_ABSORB_SETTLE_MS);
      expect(cycleInferred(state, IMPORTING_KW, 0)).toBe(MODE_C);
      expect(importAt + SURPLUS_ABSORB_SETTLE_MS)
        .toBeLessThan(SURPLUS_ABSORB_SETTLE_MS + SURPLUS_ABSORB_MIN_DWELL_MS);
    });

    it('emits the surplus_pool composition record on the plan debug topic', () => {
      const state = createPlanEngineState();
      const planDebug = captureDebugTopic('plan');
      cycleInferred(state, -0.5, 1.2);
      const pool = planDebug.findEvents('surplus_pool');
      expect(pool).toHaveLength(1);
      expect(pool[0]).toMatchObject({
        component: 'plan',
        debugTopic: 'plan',
        measuredExportKw: 0.5,
        addBackKw: 0,
        inferredSurplusKw: 1.2,
      });
      expect(pool[0]!.poolKw as number).toBeCloseTo(1.7, 6);
    });
  });

  it('reserves the surplus across devices: only the higher-priority one lifts when export covers one', () => {
    // Two willing ~1 kW heaters, exporting 1.5 kW — enough for one (1.0 + 0.25 reserve),
    // not two. Without cross-device reservation both would engage and oscillate.
    const HI = 'tank-hi';
    const LO = 'tank-lo';
    const makeDevice = (id: string) => buildPlanInputDevice({
      id,
      name: id,
      deviceType: 'temperature',
      currentTemperature: 50,
      expectedPowerKw: EXPECTED_DRAW_KW,
      targets: [{ id: 'target_temperature', value: MODE_C, unit: 'C', min: 0, max: 95, step: 0.5 }],
    });
    const surplusConfig = {
      enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: SURPLUS_DELTA_C,
    };
    const multiDeps: PlanDevicesDeps = {
      ...deps(true),
      // PELS priority `1` is top, so HI (1) outranks LO (100).
      getPriceOptimizationSettings: () => ({ [HI]: surplusConfig, [LO]: surplusConfig }),
    };
    const ctx = (): PlanCycle => buildPlanCycleObject({
      // Everything but the single tank's resolved setpoints, which the fixture
      // resolves again for these two devices.
      ...withoutSetpoints(buildContext(-1.5)),
      devices: [makeDevice(HI), makeDevice(LO)],
      intent: {
        modes: fixtureModeRead({ Home: { [HI]: MODE_C, [LO]: MODE_C } }),
        getPriceOptimizationSettings: () => ({ [HI]: surplusConfig, [LO]: surplusConfig }),
      },
    });
    const state = createPlanEngineState();
    const run = () => {
      const built = buildDevices({
        context: ctx(),
        state,
        deps: multiDeps,
      });
      const targetOf = (id: string) => {
        const device = built.find((entry) => entry.id === id);
        return device && isTemperaturePlanDevice(device) ? device.plannedTarget : undefined;
      };
      return { hi: targetOf(HI), lo: targetOf(LO) };
    };

    run(); // prime the settle window
    vi.setSystemTime(SURPLUS_ABSORB_SETTLE_MS);
    const after = run();
    expect(after.hi).toBe(MODE_C + SURPLUS_DELTA_C); // higher priority claims the surplus
    expect(after.lo).toBe(MODE_C); // lower priority left out — the pool is exhausted
  });
});
