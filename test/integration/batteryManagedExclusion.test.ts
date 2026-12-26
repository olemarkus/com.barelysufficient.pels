// Integration test LOCKING that a managed, non-controllable, NON-TEMPERATURE home
// battery is EXCLUDED from every control path while still rising into the planner's
// device set (managed observe-only). It drives the REAL planner prep
// (`buildInitialPlanDevices`), the REAL surplus-absorb eligibility allocator
// (`resolveSurplusEligibility`), the REAL controlled/uncontrolled load-attribution
// split (`sumControlledUsageKw`/`splitControlledUsageKw`), the REAL shed candidate
// builder (`buildSheddingCandidates`), and the REAL starvation eligibility
// (`buildDeviceDiagnosticsObservations`) with a synthetic battery fixture
// (class:'battery', no temperature target, `managed: true`, `controllable: false`).
//
// Nothing internal is mocked — the existing gates (the `supportsTemperature` guard
// in `resolvePlannedTarget`, `controllable === false` in shedding, the
// `supportsTemperatureLift` surplus/boost filter, the starvation
// `controllable === true` + temperature requirement) are exactly what keeps the
// battery inert. These tests prove being managed+non-controllable+non-temperature is
// sufficient; no new control gate is added.
import { buildUnbatchedRestoreState } from '../../lib/plan/restore/batch';
import { buildPlanCycleObject, type PlanCycle, type PlanCycleSpec } from '../utils/planContextPowerFixture';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { describe, expect, it } from 'vitest';
import type { PlanDevicesDeps } from '../../lib/plan/planDevices';
import { sumControlledUsageKw, splitControlledUsageKw } from '../../lib/power/usageAttribution';
import { buildSheddingCandidates } from '../../lib/plan/shedding/candidates';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { buildDeviceDiagnosticsObservations } from '../../lib/plan/planDiagnostics';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import type { RestorePlanResult } from '../../lib/plan/restore';
import type { MeteredPlanInputDevice, PlanInputDevice } from '../../lib/plan/planTypes';
import { isTemperaturePlanDevice } from '../../lib/plan/planTemperatureDevice';
import { buildPlanInputDevice, restoreTimingFixture, NO_STORAGE_SURPLUS, buildInitialPlanDevicesForSpec, resolveSurplusEligibilityForSpec } from '../utils/planTestUtils';
import { PriceLevel } from '../../lib/price/priceLevels';
import { testLogger } from '../utils/testLogger';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';
import { fixtureModeRead } from '../helpers/temperatureSetpointsFixture';

// A plain, unremarkable meter reading: fixtures that only need power to be
// MEASURED say so through the reading, the way production does.
const FIXTURE_TOTAL_KW = 3;

const BATTERY_ID = 'home-battery';
const HEATER_ID = 'heater';

// A managed observe-only home battery, exactly as the producer stamps it: managed,
// NON-controllable, observe-only (device configuration resolves that from class
// 'battery'), and NO temperature target / control capability
// (a battery is not a temperature device). `measure_battery`/`measure_power` are
// device telemetry, not plan inputs, so they don't appear here.
const batteryInputDevice = (overrides: Partial<MeteredPlanInputDevice> = {}): MeteredPlanInputDevice =>
  buildPlanInputDevice({
    id: BATTERY_ID,
    expectedPowerKw: 1,
    name: 'Home Battery',
    isBatteryOrSolar: true,
    deviceType: 'onoff',
    managed: true,
    controllable: false,
    // A battery has no control capability and no temperature target. The control
    // gates that keep it inert key on `controllable: false` + non-temperature, not
    // on the binary-control axis, so the default binary axis here is harmless.
    binaryCapabilityId: undefined,
    targets: [],
    measuredPowerKw: 1.2, // charging at +1.2 kW (background usage)
    ...overrides,
  });

// A normal managed + controllable temperature heater, to prove the same harness
// DOES exercise control for a real device (so the battery exclusion isn't vacuous).
const heaterInputDevice = (): MeteredPlanInputDevice =>
  buildPlanInputDevice({
    id: HEATER_ID,
    name: 'Heater',
    // Resolved from class 'heater' by device configuration.
    deviceType: 'temperature',
    managed: true,
    controllable: true,
    expectedPowerKw: 1.5,
    measuredPowerKw: 1.5,
    currentTemperature: 19,
    targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
  });

const buildContext = (devices: PlanInputDevice[], overrides: PlanCycleSpec = {}): PlanCycle => buildPlanCycleObject({
  gridImportLimitKw: null,
  gridImportTargetKw: null,
  devices,
  intent: { modes: fixtureModeRead({ Home: { [HEATER_ID]: 21 } }) },
  total: FIXTURE_TOTAL_KW,
  hourBucketKey: '2025-01-01T00',
  softLimit: 2,
  capacitySoftLimit: 2,
  dailySoftLimit: null,
  budgetPaceKw: null,
  projectedExemptKw: null,
  softLimitSource: 'capacity',
  capacityHeadroomKw: 1,
  budgetHeadroomKw: null,
  budgetKWh: 0,
  usedKWh: 0,
  minutesRemaining: 60,
  headroomRaw: -1, // overshooting, so shedding WOULD fire for an eligible device
  headroom: -1,
  ...overrides,
});

// Minimal empty restore result — no device restored, no cooldown — sufficient for
// the starvation-eligibility probe (which never reads these fields for a battery).
// A real epoch, not 0: `nowTs` is `Date.now()` in production and now dates the
// ceiling shortfall's recent-shed window.
const FIXTURE_NOW_MS = Date.UTC(2026, 0, 1, 12, 0, 0);

const emptyRestoreResult: RestorePlanResult = {
  headroomAxes: { phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: { kind: 'on', kw: 1 }, budget: { kind: 'off' } },
  planDevices: [],
  restoredThisCycle: new Set<string>(),
  rankedSetpointDecisions: new Set<string>(),
  batchState: buildUnbatchedRestoreState(),
  storageHandedBack: new Set<string>(),
  headroomReserves: [],
  lastResortPriorityHold: null,
  applianceVerdicts: [],
  availableHeadroom: 1,
  restoredOneThisCycle: false,
  timing: restoreTimingFixture({ nowTs: FIXTURE_NOW_MS, restoreCooldownMs: 60 * 1000 }),
};

const defaultDeps: PlanDevicesDeps = {
  getInferredSurplusKw: () => 0,
  getShedBehavior: () => ({ action: 'turn_off' }),
  getPriceOptimizationSettings: () => ({}),
  pendingBinaryCommandStore: createPendingBinaryCommandStore({}, fixedConfirmationWindows),
};

describe('home battery as managed observe-only — control-path exclusion lock', () => {
  it('rides the planner device set but plans only "keep" with NO target (resolvePlannedTarget undefined)', () => {
    const planDevices = buildInitialPlanDevicesForSpec({
      context: buildContext([batteryInputDevice()]),
      deps: defaultDeps,
    });

    const battery = planDevices.find((d) => d.id === BATTERY_ID);
    // Tracked: it IS in the built plan-device list (not dropped).
    expect(battery).toBeDefined();
    // Inert: keep, never shed; controllable:false carried through.
    expect(battery?.plannedState).toBe('keep');
    expect(battery?.control.commandAuthority).toBe(false);
    // Non-temperature → no planned target the executor could actuate.
    expect(isTemperaturePlanDevice(battery!)).toBe(false);
  });

  it('receives no price-optimization write across cheap AND expensive hours (non-temperature)', () => {
    // Price optimization only ever writes a temperature setpoint; a battery has no
    // temperature target, so `resolvePlannedTarget` returns undefined regardless of
    // the price hour. Drive the REAL builder with price-opt ENABLED and a (nonsensical)
    // price-opt config for the battery, in BOTH a cheap and an expensive hour.
    const priceDeps: PlanDevicesDeps = {
      ...defaultDeps,
      getPriceOptimizationSettings: () => ({
        [BATTERY_ID]: {
          enabled: true, cheapDelta: 3, expensiveDelta: 3, surplusWilling: false, surplusDelta: 0,
        },
      }),
    };
    for (const currentHourPriceLevel of [PriceLevel.CHEAP, PriceLevel.EXPENSIVE] as const) {
      const [battery] = buildInitialPlanDevicesForSpec({
        context: buildContext([batteryInputDevice()], {
          intent: {
            getPriceOptimizationEnabled: () => true,
            getPriceOptimizationSettings: () => ({
              [BATTERY_ID]: {
                enabled: true, cheapDelta: 3, expensiveDelta: 3, surplusWilling: false, surplusDelta: 0,
              },
            }),
            getCurrentHourPriceLevel: () => currentHourPriceLevel,
          },
        }),
        deps: priceDeps,
      });
      expect(battery.plannedState).toBe('keep');
      expect(isTemperaturePlanDevice(battery)).toBe(false);
      // No temperature target was resolved, so the executor has nothing to write.
      expect((battery as { plannedTarget?: number }).plannedTarget).toBeUndefined();
    }
  });

  it('is never a load shed candidate even under capacity overshoot (controllable:false filtered out)', () => {
    // A battery is offered only as its own storage candidate, from a storage
    // cluster this fixture does not carry; as a load it never is.
    const context = buildContext([batteryInputDevice(), heaterInputDevice()]);
    const { candidates } = buildSheddingCandidates({
      nowTs: context.nowTs,
      bypassRecentRestore: false,
      devices: context.devices,
      temperatureSetpoints: context.temperatureSetpoints,
      needed: 5, // ask for a large reduction so any eligible device is offered
      deficitKw: 5,
      limitSource: 'capacity',
      physicalLimitBreached: context.physicalLimitBreached,
      storageLimit: { kind: 'measured' as const, drawKw: 5, levers: {}, surplusOffers: new Map() },
      state: createPlanEngineState(),
      deps: {
        structuredLog: testLogger,
        capacityGuard: createTestCapacityGuard({ homeId: 'main' }),
        powerTracker: { lastTimestamp: 100 } as PowerTrackerState,
        getShedBehavior: () => ({ action: 'turn_off' }),
        pendingBinaryCommandStore: createPendingBinaryCommandStore({}, fixedConfirmationWindows),
      },
    });
    const candidateIds = candidates.map((c) => c.id);
    expect(candidateIds).not.toContain(BATTERY_ID);
    // The controllable heater IS a candidate — the exclusion isn't vacuous.
    expect(candidateIds).toContain(HEATER_ID);
  });

  it('is never surplus-absorb eligible (no temperature-boost target) even with export available', () => {
    const state = createPlanEngineState();
    resolveSurplusEligibilityForSpec({
      devices: [batteryInputDevice()],
      state,
      signedNetKw: -3, // 3 kW export available
      inferredSurplusKw: 0,
      storage: NO_STORAGE_SURPLUS,
      excludeIds: new Set(),
      // Even if a (nonsensical) surplus config were present, the temperature-boost
      // filter drops the battery before allocation.
      getConfig: () => ({ enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusLiftC: 2 }),
      nowTs: Date.UTC(2025, 0, 1, 12, 0, 0),
    });
    expect(state.surplusEligibilityByDevice[BATTERY_ID]).toBeUndefined();
  });

  it('is excluded from controlled (managed) load accounting — counts only as background usage', () => {
    const devices = [
      { id: BATTERY_ID, countsAsManagedUsage: false, budgetExempt: false, plannedState: 'keep' as const, currentDrawKw: 1.2, expectedPowerKw: 1 },
      { id: HEATER_ID, countsAsManagedUsage: true, budgetExempt: false, plannedState: 'keep' as const, currentDrawKw: 1.5, expectedPowerKw: 1 },
    ];
    // Only the heater's 1.5 kW is controlled usage; the battery's 1.2 kW is NOT.
    const controlledKw = sumControlledUsageKw(devices as Parameters<typeof sumControlledUsageKw>[0]);
    expect(controlledKw).toBeCloseTo(1.5, 5);

    // In the controlled/uncontrolled split the battery lands in the uncontrolled
    // (background) bucket — never double-counted as a managed/sheddable load.
    const { controlledKw: split, uncontrolledKw } = splitControlledUsageKw({
      devices: devices as Parameters<typeof splitControlledUsageKw>[0]['devices'],
      totalKw: 2.7, // 1.5 controlled + 1.2 background
    });
    expect(split).toBeCloseTo(1.5, 5);
    expect(uncontrolledKw).toBeCloseTo(1.2, 5);
  });

  it('is never starvation-eligible (fails the controllable:true + temperature requirement)', () => {
    const context = buildContext([batteryInputDevice({ currentDrawKw: 0 })]);
    const planDevices = buildInitialPlanDevicesForSpec({
      context,
      deps: defaultDeps,
    });
    const observations = buildDeviceDiagnosticsObservations(
      context,
      context,
      planDevices,
      emptyRestoreResult,
      false,
      new Map(),
      new Set<string>(),
    );
    const batteryObservation = observations.find((o) => o.deviceId === BATTERY_ID);
    expect(batteryObservation?.starvation.eligibleForStarvation).toBe(false);
    expect(batteryObservation?.starvation.countingCause).toBeNull();
  });
});
