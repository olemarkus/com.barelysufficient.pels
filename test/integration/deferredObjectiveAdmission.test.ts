import { taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import { noBatteryEvStrategy } from '../helpers/batteryEvHoldFixture';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { noReservationSuppression } from '../helpers/deferredObjectiveWiringFixtures';
import { ModePriorityCatalog } from '../../packages/shared-domain/src/settings/modePriorities';
import { noDeviceExclusion, noDeliveredEnergy, noStallEvidence } from '../helpers/deferredObjectiveWiringFixtures';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import CapacityGuard from '../../lib/power/capacityGuard';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import type { PowerTrackerState } from '../../lib/power/tracker';
import type { PowerLimitSettings } from '../../packages/contracts/src/capacitySettings';
import type { DevicePlanDevice, PlanInputDevice } from '../../lib/plan/planTypes';
import type { DailyBudgetUiPayload, DailyBudgetDayPayload } from '../../lib/dailyBudget/dailyBudgetTypes';
import { priceHorizonFromStore } from '../helpers/priceHorizonFromStore';
import type { CombinedPriceEntry, CombinedPricesV2 } from '../../lib/price/priceTypes';
import {
  DeferredObjectiveDecorationController,
  type DeferredObjectiveRoster,
} from '../../lib/objectives/deferredObjectives';
import { resolveGoalSetpointC } from '../../lib/thermostat/temperatureSetpoints';
import { withBinaryDiscriminant, withTemperatureDiscriminant } from '../../lib/plan/planTypes';
import { fixtureControlPosture, withFixtureResidualKw } from '../utils/planTestUtils';
import { fixtureTemperatureSetpoints } from '../helpers/temperatureSetpointsFixture';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { configuredHardCap } from '../helpers/configuredHardCap';
import { createCommittedTaskPlanning } from '../helpers/committedTaskPlanning';

const HOUR_MS = 60 * 60 * 1000;
const DEVICE_ID = 'dev_water_heater';
const TARGET_C = 53;
// Keep the planner's physics aligned with the test's per-hour heating simulation:
// low step = 1.5 kW × 1 h = 1.5 kWh ÷ 1.5 kWh/°C = 1 °C/hour, matching the +=1 below.
const KWH_PER_DEGREE = 1.5;

// Six alternating cheap/expensive buckets give a clean 'planned in cheap, idle in expensive'
// shape over the deadline horizon.
const HOURLY_PRICES = [10, 50, 10, 50, 10, 50, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30];
const DAY_START_UTC = Date.UTC(2026, 4, 10, 0, 0, 0);

const buildDay = (): DailyBudgetDayPayload => {
  const startUtc: string[] = [];
  const startLocalLabels: string[] = [];
  const plannedKWh: number[] = [];
  const plannedWeight: number[] = [];
  const allowedCumKWh: number[] = [];
  const actualKWh: number[] = [];
  let cum = 0;
  for (let i = 0; i < 24; i += 1) {
    startUtc.push(new Date(DAY_START_UTC + i * HOUR_MS).toISOString());
    startLocalLabels.push(String(i).padStart(2, '0'));
    plannedKWh.push(0);
    plannedWeight.push(1);
    actualKWh.push(0);
    cum += 0;
    allowedCumKWh.push(cum);
  }
  return {
    dateKey: '2026-05-10',
    timeZone: 'UTC',
    nowUtc: new Date(DAY_START_UTC).toISOString(),
    dayStartUtc: new Date(DAY_START_UTC).toISOString(),
    currentBucketIndex: 0,
    budget: { enabled: false, dailyBudgetKWh: 0, priceShapingEnabled: true },
    state: {
      usedNowKWh: 0,
      allowedNowKWh: 0,
      remainingKWh: 0,
      deviationKWh: 0,
      exceeded: false,
      frozen: false,
      confidence: 1,
      priceShapingActive: true,
    },
    buckets: {
      startUtc,
      startLocalLabels,
      plannedWeight,
      plannedKWh,
      plannedUncontrolledKWh: plannedKWh.map(() => 0),
      plannedControlledKWh: plannedKWh.map(() => 0),
      actualKWh,
      actualControlledKWh: actualKWh.map(() => null),
      actualUncontrolledKWh: actualKWh.map(() => null),
      allowedCumKWh,
      price: HOURLY_PRICES,
    },
  };
};

const buildDailyBudgetSnapshot = (): DailyBudgetUiPayload => ({
  todayKey: '2026-05-10',
  days: { '2026-05-10': buildDay() },
});

// Price-layer source for the allocation horizon, built from the SAME
// `HOURLY_PRICES` the snapshot carries (UTC day ⇒ hour-aligned), so the
// cheap/expensive shaping under test flows through the real producer.
const buildCombinedPrices = (): CombinedPricesV2 => {
  const hours: CombinedPriceEntry[] = HOURLY_PRICES.map((total, i) => ({
    startsAt: new Date(DAY_START_UTC + i * HOUR_MS).toISOString(),
    total,
    isCheap: false,
    isExpensive: false,
  }));
  return {
    version: 2,
    days: { '2026-05-10': { hours } },
    avgPrice: 0,
    lowThreshold: 0,
    highThreshold: 0,
    priceScheme: 'norway',
    priceUnit: 'øre/kWh',
  };
};

const buildPowerTracker = (nowMs: number, lastPowerW = 0): PowerTrackerState => ({
  lastTimestamp: nowMs,
  lastPowerW,
  objectiveProfiles: {
    [DEVICE_ID]: {
      updatedAtMs: nowMs,
      lastSample: { observedAtMs: nowMs, value: 50 },
      kwhPerUnit: {
        sampleCount: 50,
        mean: KWH_PER_DEGREE,
        m2: 0,
        min: KWH_PER_DEGREE,
        max: KWH_PER_DEGREE,
        confidence: 'high',
        lastUpdatedMs: nowMs,
      },
      acceptedSamples: 50,
      rejectedSamples: 0,
    },
  },
});

const buildDevice = (params: {
  currentTemperatureC: number;
  nowMs: number;
  currentOn: boolean;
  selectedStepId: string;
  priority?: number;
}): PlanInputDevice => withTemperatureDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({
  available: true,
  id: DEVICE_ID,
  name: 'Water Heater',
  commandableNow: true,
  objectiveSessionInactive: false, waitingForCarAssociation: false,
  boostSupported: false,
  boostRequested: false,
  hasStandingDemand: true,
  surplusTracking: false,
  confirmedNotDrawing: false,
  isEvCharger: false,
  isBatteryOrSolar: false,
  // capacity-based control toggle is OFF for this scenario
  control: fixtureControlPosture({ controllable: false }),
  controlModel: 'stepped_load',
  binaryCapabilityId: 'onoff',
  steppedLoadProfile: {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'low', planningPowerW: 1500 },
    ],
  },
  selectedStepId: params.selectedStepId,
  binaryControl: { on: params.currentOn },
  currentOn: params.currentOn,
  deviceType: 'temperature',
  currentTemperature: params.currentTemperatureC,
  currentTarget: TARGET_C,
  lastFreshDataMs: params.nowMs,
  currentDrawKw: params.currentOn ? 1.5 : 0,
  expectedPowerKw: params.currentOn ? 1.5 : 0, expectedPowerSource: 'default',
  planningPowerKw: params.currentOn ? 1.5 : 0,
  // This fixture models the semantic `HomeScope` producer output. A sole
  // active device is always relative rank 1, regardless of its stored rank.
  priority: params.priority ?? 1,
  targets: [{ id: 'target_temperature', value: TARGET_C, unit: '°C', min: 30, max: 75, step: 1 }],
}))) as PlanInputDevice;

const DEADLINE_AT_MS = Date.UTC(2026, 4, 10, 6, 0, 0);

const buildSettings = (): DeferredObjectiveRoster => ({
  objectivesByDeviceId: {
    [DEVICE_ID]: {
      enabled: true,
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: TARGET_C,
      deadlineAtMs: DEADLINE_AT_MS,
    },
  },
});

type BuilderOverrides = {
  modeRef?: { current: string };
  priorityByModeRef?: { current: Record<string, Record<string, number>> };
  capacityGuard?: CapacityGuard;
  capacitySettings?: PowerLimitSettings;
};

const buildBuilder = (
  powerTrackerRef: { current: PowerTrackerState },
  overrides: BuilderOverrides = {},
) => {
  const capacityGuard = overrides.capacityGuard ?? createTestCapacityGuard({ homeId: 'main' });
  const capacitySettings = overrides.capacitySettings ?? { capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 100, marginKw: 0, periodMinutes: 60 };
  const committedPlanning = createCommittedTaskPlanning({
    evSmartTaskSettings: () => undefined,
    prefersContinuousCharging: () => false,
    ...taskSourceDefaults,
    getChargingPhaseEnvelopes: () => new Map(),
    state: {
      allocationRoster: new TaskAllocationRoster(() => new Date()),
      currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
    },
    hasSolarProduction: () => false,
    getThermalDirection: () => 'heating',
    getPrioritiesForDevices: (deviceIds) => new ModePriorityCatalog(overrides.priorityByModeRef?.current)
      .getOrder(overrides.modeRef?.current ?? 'Home', deviceIds, () => false),
    getTimeZone: () => 'UTC',
    getPowerTracker: () => powerTrackerRef.current,
    getPriceOptimizationEnabled: () => true,
    buildPriceHorizon: (nowMs, deadlineAtMs) => priceHorizonFromStore(buildCombinedPrices(), nowMs, deadlineAtMs),
    getGrossBackgroundKwh: () => undefined,
    getCapacitySettings: () => capacitySettings,
    getDeferredObjectiveActivePlans: createEmptyActivePlans,
    resolveDeviceExclusion: noDeviceExclusion,
    getStallClassification: noStallEvidence,
    hasObservedTask: () => false,
    isReservationSuppressed: noReservationSuppression,
    getDeliveredEnergyKWh: noDeliveredEnergy,
  });
  const deferredController = new DeferredObjectiveDecorationController(committedPlanning.source, buildSettings, () => false, resolveGoalSetpointC);
  return new PlanBuilder({
    ...planBuilderWiring(),
    capacityGuard: capacityGuard,
    getCapacitySettings: () => configuredHardCap(capacitySettings),
    prepareTemperatureSetpoints: fixtureTemperatureSetpoints({
      modes: {
        getOperatingMode: () => overrides.modeRef?.current ?? 'Home',
        getModeDeviceTargets: () => ({}),
      },
      getPriceOptimizationEnabled: () => true,
    }),
    getPowerTracker: () => powerTrackerRef.current,
    getDailyBudgetSnapshot: () => buildDailyBudgetSnapshot(),
    decorateDeferredObjectives: (input) => {
      committedPlanning.settle(input, buildSettings());
      return deferredController.decorate(input, noBatteryEvStrategy);
    },
  }, createPlanEngineState());
};

const findDevice = (devices: DevicePlanDevice[], id: string = DEVICE_ID): DevicePlanDevice => {
  const device = devices.find((d) => d.id === id);
  if (!device) throw new Error(`expected device ${id} in plan snapshot`);
  return device;
};

const CONTENDER_ID = 'dev_contender';

const buildContender = (params: {
  currentOn: boolean;
  nowMs: number;
  controllable?: boolean;
  priority?: number;
}): PlanInputDevice => withBinaryDiscriminant(withFixtureResidualKw({ available: true, currentDrawKw: 0,
  id: CONTENDER_ID,
  name: 'Contender',
  commandableNow: true,
  objectiveSessionInactive: false, waitingForCarAssociation: false,
  boostSupported: false,
  boostRequested: false,
  hasStandingDemand: true,
  surplusTracking: false,
  confirmedNotDrawing: false,
  isEvCharger: false,
  isBatteryOrSolar: false,
  deviceType: 'onoff',
  control: fixtureControlPosture(params),
  binaryCapabilityId: 'onoff',
  binaryControl: { on: params.currentOn },
  currentOn: params.currentOn,
  measuredPowerKw: params.currentOn ? 1.5 : 0,
  expectedPowerKw: 1.5, expectedPowerSource: 'default',
  planningPowerKw: 1.5,
  priority: params.priority ?? 2,
  lastFreshDataMs: params.nowMs,
  targets: [],
})) as PlanInputDevice;

describe('PlanBuilder deferred-objective admission walkthrough', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // Single priority-1 stepped device, capacity-based control toggle OFF.
  // Target +3 °C with kWh/°C=1.5 needs 4.5 kWh; at the low step (1.5 kW) that is
  // three full charging hours. With prices [10,50,10,50,10,50] the planner picks the
  // three cheapest current-or-future buckets each cycle; the expensive buckets in
  // between become idle hours where the device must be held off.
  it('charges in the planned cheap hours and stays off in the expensive ones until the target is met', async () => {
    let temperatureC = 50;
    const powerTrackerRef = { current: buildPowerTracker(DAY_START_UTC) };
    const builder = buildBuilder(powerTrackerRef);

    // Simulate the executor + device-feedback loop: this iteration's plannedState becomes the
    // next iteration's currentOn / selectedStepId so the device input reflects the executor's
    // last command instead of being stuck in the off state forever.
    let currentOn = false;
    let selectedStepId = 'off';
    const observed: Array<{ hour: number; plannedState: string; ran: boolean }> = [];

    for (let hour = 0; hour < 6; hour += 1) {
      const nowMs = DAY_START_UTC + hour * HOUR_MS;
      vi.setSystemTime(new Date(nowMs));
      powerTrackerRef.current = buildPowerTracker(nowMs, powerTrackerRef.current.lastPowerW);

      const snapshot = await builder.buildDevicePlanSnapshot([
        buildDevice({ currentTemperatureC: temperatureC, nowMs, currentOn, selectedStepId }),
      ]);
      const device = findDevice(snapshot.devices);
      const ran = device.plannedState !== 'shed';
      observed.push({ hour, plannedState: device.plannedState, ran });

      // Simulate the executor reflecting plannedState back into actuator state for the next cycle.
      if (ran) {
        currentOn = true;
        selectedStepId = 'low';
        // Simulate that the device actually heated by 1°C while it was running on plan.
        temperatureC += 1;
      } else {
        currentOn = false;
        selectedStepId = 'off';
      }
    }

    // Cap-off device, +3 °C target, 1.5 kWh per °C, 1.5 kW low step. The planner physics
    // gives 1 °C of useful heating per hour at low (1.5 kWh ÷ 1.5 kWh/°C), so meeting the
    // +3 °C target needs three full cheap hours; the planner picks buckets 0, 2, 4 (cheap)
    // and keeps the device shed in 1 and 3 (expensive) between them. After hour 4 the target
    // is met and the deferred objective is satisfied at hour 5. The task still governs the
    // device until its deadline, and it booked nothing at hour 5, so the device stays held
    // off there (owner ruling 2026-10-17: a satisfied task does not heat in an hour it skipped).
    expect(observed).toEqual([
      { hour: 0, plannedState: 'keep', ran: true },
      { hour: 1, plannedState: 'shed', ran: false },
      { hour: 2, plannedState: 'keep', ran: true },
      { hour: 3, plannedState: 'shed', ran: false },
      { hour: 4, plannedState: 'keep', ran: true },
      { hour: 5, plannedState: 'shed', ran: false },
    ]);
    expect(temperatureC).toBeGreaterThanOrEqual(TARGET_C);
  });

  // Regression: the planner must lift the device's commanded setpoint to the deadline
  // target whenever the active operating mode's target is lower. Without this, the
  // executor would write the mode target to the device, the heater's own thermostat
  // would stop at the mode target, and the deferred objective could never reach its
  // goal even with admission and shed-set wiring fully in place.
  it('commands the deadline target when the operating mode target is below it', async () => {
    const powerTrackerRef = { current: buildPowerTracker(DAY_START_UTC) };
    const modeRef = { current: 'Home' };
    const committedPlanning = createCommittedTaskPlanning({
      evSmartTaskSettings: () => undefined,
      prefersContinuousCharging: () => false,
      ...taskSourceDefaults,
      getChargingPhaseEnvelopes: () => new Map(),
      state: {
        allocationRoster: new TaskAllocationRoster(() => new Date()),
        currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
      },
      hasSolarProduction: () => false,
      getThermalDirection: () => 'heating',
      getPrioritiesForDevices: createFixturePriorityQuery(),
      getTimeZone: () => 'UTC',
      getPowerTracker: () => powerTrackerRef.current,
      getPriceOptimizationEnabled: () => true,
      buildPriceHorizon: (nowMs, deadlineAtMs) => priceHorizonFromStore(buildCombinedPrices(), nowMs, deadlineAtMs),
      getGrossBackgroundKwh: () => undefined,
      getCapacitySettings: () => ({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 100, marginKw: 0, periodMinutes: 60 }),
      getDeferredObjectiveActivePlans: createEmptyActivePlans,
      resolveDeviceExclusion: noDeviceExclusion,
      getStallClassification: noStallEvidence,
      hasObservedTask: () => false,
      isReservationSuppressed: noReservationSuppression,
      getDeliveredEnergyKWh: noDeliveredEnergy,
    });
    const deferredController = new DeferredObjectiveDecorationController(committedPlanning.source, buildSettings, () => false, resolveGoalSetpointC);
    const builder = new PlanBuilder({
      ...planBuilderWiring(),
      capacityGuard: createTestCapacityGuard({ homeId: 'main' }),
      getCapacitySettings: () => configuredHardCap({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 100, marginKw: 0, periodMinutes: 60 }),
      prepareTemperatureSetpoints: fixtureTemperatureSetpoints({
        modes: {
          getOperatingMode: () => modeRef.current,
          getModeDeviceTargets: () => ({ [modeRef.current]: { [DEVICE_ID]: TARGET_C - 3 } }),
        },
        getPriceOptimizationEnabled: () => true,
      }),
      // Mode target sits 3 °C below the deadline target — exactly the bug this test pins.
      getPriceOptimizationSettings: () => ({}),
      getPowerTracker: () => powerTrackerRef.current,
      getDailyBudgetSnapshot: () => buildDailyBudgetSnapshot(),
      decorateDeferredObjectives: (input) => {
        committedPlanning.settle(input, buildSettings());
        return deferredController.decorate(input, noBatteryEvStrategy);
      },
    }, createPlanEngineState());

    vi.setSystemTime(new Date(DAY_START_UTC));
    powerTrackerRef.current = buildPowerTracker(DAY_START_UTC);

    const snapshot = await builder.buildDevicePlanSnapshot([
      buildDevice({ currentTemperatureC: 50, nowMs: DAY_START_UTC, currentOn: false, selectedStepId: 'off' }),
    ]);
    const device = findDevice(snapshot.devices);

    // Cycle 0 is a planned hour (cheap-bucket selection from the test fixture's price series).
    expect(device.plannedState).toBe('keep');
    // The override raises plannedTarget to the deadline target; without the fix it would be 50.
    // This device carries a temperature setpoint alongside its stepped/onoff control, so
    // `deviceType` is not 'temperature' and `isTemperaturePlanDevice` does not narrow it.
    // Read the planner-output `plannedTarget` directly (its runtime home on `TemperatureKind`).
    expect((device as { plannedTarget?: number }).plannedTarget).toBe(TARGET_C);
  });

  // The deferred horizon planner and admission decision do not read operating mode, and
  // priority is resolved fresh per cycle from `capacityPriorities[mode][deviceId]`. So a
  // mid-horizon mode flip should be transparent for a single deferred device with no
  // contending managed devices: the per-hour shape is unchanged, and the plan
  // keeps the sole active device at relative priority 1 in either mode.
  it('mid-horizon mode flip Home → Away is transparent for a single deferred device', async () => {
    let temperatureC = 50;
    const powerTrackerRef = { current: buildPowerTracker(DAY_START_UTC) };
    const modeRef = { current: 'Home' };
    const priorityByModeRef = {
      current: {
        Home: { [DEVICE_ID]: 1 },
        Away: { [DEVICE_ID]: 5 },
      },
    };
    const builder = buildBuilder(powerTrackerRef, { modeRef, priorityByModeRef });

    let currentOn = false;
    let selectedStepId = 'off';
    const observed: Array<{ hour: number; mode: string; plannedState: string; priority: number }> = [];

    for (let hour = 0; hour < 6; hour += 1) {
      const nowMs = DAY_START_UTC + hour * HOUR_MS;
      vi.setSystemTime(new Date(nowMs));
      powerTrackerRef.current = buildPowerTracker(nowMs, powerTrackerRef.current.lastPowerW);
      // Flip to Away starting at hour 3 (mid-horizon, between deferred-active windows).
      if (hour === 3) modeRef.current = 'Away';

      const snapshot = await builder.buildDevicePlanSnapshot([
        buildDevice({ currentTemperatureC: temperatureC, nowMs, currentOn, selectedStepId }),
      ]);
      const device = findDevice(snapshot.devices);
      observed.push({
        hour,
        mode: modeRef.current,
        plannedState: device.plannedState,
        priority: device.priority!,
      });

      if (device.plannedState !== 'shed') {
        currentOn = true;
        selectedStepId = 'low';
        temperatureC += 1;
      } else {
        currentOn = false;
        selectedStepId = 'off';
      }
    }

    expect(observed).toEqual([
      { hour: 0, mode: 'Home', plannedState: 'keep', priority: 1 },
      { hour: 1, mode: 'Home', plannedState: 'shed', priority: 1 },
      { hour: 2, mode: 'Home', plannedState: 'keep', priority: 1 },
      { hour: 3, mode: 'Away', plannedState: 'shed', priority: 1 },
      { hour: 4, mode: 'Away', plannedState: 'keep', priority: 1 },
      // Satisfied after hour 4 and unbooked: held off until the deadline.
      { hour: 5, mode: 'Away', plannedState: 'shed', priority: 1 },
    ]);
    expect(temperatureC).toBeGreaterThanOrEqual(TARGET_C);
  });

  // Two managed devices share a 2.5 kW budget that fits exactly one at low. In Home the
  // deferred device is priority 1 and wins the head-to-head; the contender stays shed. After
  // the mode flips to Away at hour 3 the priorities invert: the contender becomes priority 1
  // and the deferred device relative priority 2, so when both compete in hour 4 (a planned hour for
  // the deferred objective) restore admits the contender first and the deferred device misses
  // its planned hour. The horizon allocator then re-plans on the next cycle and falls back to
  // bucket 5 (originally an "avoid" bucket) as a backup hour. Once the contender finishes
  // externally before bucket 5 runs, the deferred device is admitted again and meets its
  // target via the backup.
  it('falls back to a backup bucket when capacity contention costs the deferred device a planned hour', async () => {
    const powerTrackerRef = { current: buildPowerTracker(DAY_START_UTC) };
    const modeRef = { current: 'Home' };
    const priorityByModeRef = {
      current: {
        Home: { [DEVICE_ID]: 1, [CONTENDER_ID]: 5 },
        Away: { [DEVICE_ID]: 5, [CONTENDER_ID]: 1 },
      },
    };
    const builder = buildBuilder(powerTrackerRef, {
      modeRef,
      priorityByModeRef,
      capacitySettings: { capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 2.5, marginKw: 0, periodMinutes: 60 },
    });

    let deferTemp = 50;
    let deferOn = false;
    let deferStep = 'off';
    let contendOn = false;
    let contendFinished = false;
    const observed: Array<{
      hour: number;
      mode: string;
      defer: string;
      contend: string;
      deferPriority: number;
    }> = [];

    for (let hour = 0; hour < 6; hour += 1) {
      const nowMs = DAY_START_UTC + hour * HOUR_MS;
      vi.setSystemTime(new Date(nowMs));
      powerTrackerRef.current = buildPowerTracker(nowMs, powerTrackerRef.current.lastPowerW);
      if (hour === 3) modeRef.current = 'Away';
      // Contender finishes externally before bucket 5 runs, freeing capacity for the backup.
      if (hour === 5) {
        contendFinished = true;
        contendOn = false;
      }

      powerTrackerRef.current = {
        ...powerTrackerRef.current,
        lastPowerW: ((deferOn ? 1.5 : 0) + (contendOn ? 1.5 : 0)) * 1000,
      };

      const snapshot = await builder.buildDevicePlanSnapshot([
        buildDevice({
          currentTemperatureC: deferTemp,
          nowMs,
          currentOn: deferOn,
          selectedStepId: deferStep,
          priority: modeRef.current === 'Home' ? 1 : 2,
        }),
        // After the contender finishes externally we drop it out of PELS management so the
        // freed capacity is available to the deferred device's backup hour. In real PELS this
        // would be e.g. an EV switching to `plugged_in_fully_charged` (its restore lane block
        // reason kicks in) or the user toggling capacity-based control off; for the test we
        // model "no longer managed" with controllable=false.
        buildContender({
          currentOn: contendOn,
          nowMs,
          controllable: !contendFinished,
          priority: modeRef.current === 'Home' ? 2 : 1,
        }),
      ]);
      const defer = findDevice(snapshot.devices, DEVICE_ID);
      const contend = findDevice(snapshot.devices, CONTENDER_ID);
      observed.push({
        hour,
        mode: modeRef.current,
        defer: defer.plannedState,
        contend: contend.plannedState,
        deferPriority: defer.priority!,
      });

      if (defer.plannedState !== 'shed') {
        deferOn = true;
        deferStep = 'low';
        deferTemp += 1;
      } else {
        deferOn = false;
        deferStep = 'off';
      }
      if (!contendFinished) {
        contendOn = contend.plannedState !== 'shed';
      }
    }

    expect(observed).toEqual([
      // Home, defer pri 1, contend pri 5: defer wins restore admission, contender insufficient headroom.
      { hour: 0, mode: 'Home', defer: 'keep', contend: 'shed', deferPriority: 1 },
      // Idle hour for defer: force-shed; contender can't fit the residual headroom either.
      { hour: 1, mode: 'Home', defer: 'shed', contend: 'shed', deferPriority: 1 },
      { hour: 2, mode: 'Home', defer: 'keep', contend: 'shed', deferPriority: 1 },
      // Mode flips. Idle hour for defer; defer force-shed; contender still can't fit.
      { hour: 3, mode: 'Away', defer: 'shed', contend: 'shed', deferPriority: 2 },
      // Planned hour for defer, but in Away the contender is pri 1 and wins restore first;
      // defer misses this planned hour.
      { hour: 4, mode: 'Away', defer: 'shed', contend: 'keep', deferPriority: 2 },
      // Contender finished externally before bucket 5 — the horizon allocator falls back to
      // bucket 5 (originally an "avoid" / expensive bucket) and the deferred device is
      // admitted there. The contender shows plannedState='keep' because cap-off devices are
      // left alone; PELS isn't actively managing it any more.
      { hour: 5, mode: 'Away', defer: 'keep', contend: 'keep', deferPriority: 2 },
    ]);
    expect(deferTemp).toBeGreaterThanOrEqual(TARGET_C);
  });

  it('routes the planned-hour stepped device toward its lowest active step so the executor will turn it on', async () => {
    const nowMs = DAY_START_UTC; // hour 0, cheap bucket
    vi.setSystemTime(new Date(nowMs));
    const builder = buildBuilder({ current: buildPowerTracker(nowMs) });

    const snapshot = await builder.buildDevicePlanSnapshot([
      buildDevice({ currentTemperatureC: 50, nowMs, currentOn: false, selectedStepId: 'off' }),
    ]);
    const device = findDevice(snapshot.devices);

    expect(device.plannedState).toBe('keep');
    // Off-current + planned-keep should target the lowest active step so the executor turns it on.
    expect(device.desiredStepId).toBe('low');
    // The deferred objective contributes the authority term the cap-off setting
    // withheld, so restore can drive it.
    expect(device.control.commandAuthority).toBe(true);
  });

  it('falls back to capacity-control-off behavior when the deferred objective is disabled', async () => {
    const nowMs = DAY_START_UTC;
    vi.setSystemTime(new Date(nowMs));
    const powerTracker = buildPowerTracker(nowMs);

    const capacityGuard = createTestCapacityGuard({ homeId: 'main' });
    const deferredController = new DeferredObjectiveDecorationController({
      evSmartTaskSettings: () => undefined,
      prefersContinuousCharging: () => false,
      ...taskSourceDefaults,
      getChargingPhaseEnvelopes: () => new Map(),
      state: {
        allocationRoster: new TaskAllocationRoster(() => new Date()),
        currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
      },
      hasSolarProduction: () => false,
      getThermalDirection: () => 'heating',
      getPrioritiesForDevices: createFixturePriorityQuery(),
      getTimeZone: () => 'UTC',
      getPowerTracker: () => powerTracker,
      getPriceOptimizationEnabled: () => true,
      buildPriceHorizon: (nowMs, deadlineAtMs) => priceHorizonFromStore(buildCombinedPrices(), nowMs, deadlineAtMs),
      getGrossBackgroundKwh: () => undefined,
      getCapacitySettings: () => ({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 100, marginKw: 0, periodMinutes: 60 }),
      getDeferredObjectiveActivePlans: createEmptyActivePlans,
      resolveDeviceExclusion: noDeviceExclusion,
      getStallClassification: noStallEvidence,
      hasObservedTask: () => false,
      isReservationSuppressed: noReservationSuppression,
      getDeliveredEnergyKWh: noDeliveredEnergy,
    }, () => ({
      objectivesByDeviceId: {
        [DEVICE_ID]: {
          enabled: false,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: TARGET_C,
          deadlineAtMs: DEADLINE_AT_MS,
        },
      },
    }), () => false, resolveGoalSetpointC);
    const builder = new PlanBuilder({
      ...planBuilderWiring(),
      capacityGuard: capacityGuard,
      getCapacitySettings: () => configuredHardCap({ capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 100, marginKw: 0, periodMinutes: 60 }),
      prepareTemperatureSetpoints: fixtureTemperatureSetpoints({ getPriceOptimizationEnabled: () => true }),
      getPowerTracker: () => powerTracker,
      getDailyBudgetSnapshot: () => buildDailyBudgetSnapshot(),
      decorateDeferredObjectives: (input) => deferredController.decorate(input, noBatteryEvStrategy),
    }, createPlanEngineState());

    const snapshot = await builder.buildDevicePlanSnapshot([
      buildDevice({ currentTemperatureC: 50, nowMs, currentOn: false, selectedStepId: 'off' }),
    ]);
    const device = findDevice(snapshot.devices);
    expect(device.plannedState).toBe('keep');
    expect(device.reason.code).toBe('capacity_control_off');
    expect(device.control.commandAuthority).toBe(false);
  });
});
