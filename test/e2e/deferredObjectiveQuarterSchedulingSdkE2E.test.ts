import { readDiagnosticPlan } from '../helpers/taskDiagnosticFixture';
// SDK-boundary inputs (stored source prices, measured device state and clock)
// drive the real price owner, task bridge, allocator, recorder and admission.
// Like deferredObjectiveColdStartSdkE2E, the device fixture is the projection of
// those readings into the planning lane; no allocator or frozen-read result is
// mocked. Unchanged progress readings deliberately leave work outstanding so
// the test observes the schedule gate rather than early target satisfaction.
import type Homey from 'homey';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PriceService from '../../lib/price/priceService';
import { createPriceDataStore } from '../../lib/price/priceDataStore';
import { FLOW_PRICES_TODAY, PRICE_SCHEME } from '../../lib/utils/settingsKeys';
import { objectiveRosterFor } from '../utils/objectiveRoster';
import type { DeferredObjectiveSettingsKind, EvDepartureMode } from '../../packages/contracts/src/deferredObjectiveSettings';
import { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import { createActivePlanStore } from '../../lib/objectives/deferredObjectives/activePlanStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import { EnergyTaskDeliveryTracker } from '../../lib/objectives/deferredObjectives/energyDelivery';
import { applyDeferredAdmissionToInput } from '../../lib/objectives/deferredObjectives/admission';
import { applyDeferredObjectiveAdmission } from '../helpers/taskAdmission';
import type { PowerTrackerState } from '../../lib/power/tracker';
import { type MeteredPlanInputDevice, withBinaryDiscriminant } from '../../lib/plan/planTypes';
import { TaskPlanningTurns } from '../../lib/objectives/deferredObjectives/taskPlanningTurns';
import { buildFixtureDiagnostics } from '../helpers/taskEvaluationFixture';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';
import { buildHouseLoadForecastSnapshot } from '../helpers/houseLoadForecastSnapshot';
import { createInMemoryPriceCache } from '../helpers/priceCacheForTests';
import { noHomeyEnergyPrices, noHomeyWebApi } from '../helpers/homeyWebApiStub';
import {
  createMemoryEnergyDeliveryStore,
  everyReadingLive,
  noDeviceExclusion,
  noStallEvidence,
  inertTaskDeliveryStore,
  noMeteredDraw,
} from '../helpers/deferredObjectiveWiringFixtures';
import {
  fixtureControlPosture,
  withFixtureResidualKw,
  withMaterializedEvPlugState,
} from '../utils/planTestUtils';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';
import { testLogger } from '../utils/testLogger';

const MINUTE_MS = 60_000;
const QUARTER_MS = 15 * MINUTE_MS;
const START_MS = Date.parse('2026-10-25T10:00:00Z');
const DEADLINE_MS = START_MS + 3 * 60 * MINUTE_MS;
const DEVICE_ID = 'quarter-task-device';
type ChargerControl = 'normal' | 'binary' | 'preheat' | 'adapter_gap' | 'ladder_gap';
type ChargerFixture = { control: ChargerControl; surplusTracking?: boolean; automaticPhases?: boolean };
const TASK_KINDS: DeferredObjectiveSettingsKind[] = ['energy', 'temperature', 'ev_soc'];

const buildDevice = (
  kind: DeferredObjectiveSettingsKind,
  nowMs: number,
  isEvCharger: boolean,
  percent: number,
  carChargeLimitPercent?: number,
  charger: ChargerFixture = { control: 'normal' },
): MeteredPlanInputDevice & { thermalDirection: 'heating' } => (
  withBinaryDiscriminant(withMaterializedEvPlugState(withFixtureResidualKw({
    id: DEVICE_ID,
    name: 'Quarter-hour device',
    available: true,
    isBatteryOrSolar: false, surplusTracking: charger.surplusTracking ?? false,
    currentDrawKw: 0,
    expectedPowerKw: 2,
    expectedPowerSource: 'measured-peak',
    targets: kind === 'temperature'
      ? [{ id: 'target_temperature', value: 42, unit: 'C', min: 0, max: 95, step: 0.5 }]
      : [],
    binaryCapabilityId: isEvCharger ? 'evcharger_charging' : 'onoff',
    binaryControl: { on: false },
    currentOn: false,
    control: fixtureControlPosture({ controllable: false }),
    deviceType: kind === 'temperature' ? 'temperature' : 'onoff',
    thermalDirection: 'heating',
    controlModel: charger.control === 'binary' ? 'binary_power' : 'stepped_load',
    ...(charger.control === 'binary' || charger.control === 'ladder_gap' ? {} : {
      steppedLoadProfile: { steps: charger.control === 'preheat' || charger.control === 'adapter_gap'
        ? [
          { id: 'off', planningPowerW: 0, planningCurrentA: 0 },
          { id: '6a', planningPowerW: 1380, planningCurrentA: 6 },
          { id: '16a', planningPowerW: 3680, planningCurrentA: 16 },
        ]
        : [{ id: 'off', planningPowerW: 0 }, { id: 'run', planningPowerW: 2000 }],
      },
    }),
    ...(charger.control === 'preheat' || charger.control === 'ladder_gap' ? {
      controlAdapter: { currentControl: 'built_in',
        activationEnabled: true },
    } : {}),
    ...(charger.control === 'ladder_gap' ? { steppedLadderMissing: true as const } : {}),
    ...(charger.automaticPhases ? { chargingPhaseControl: {
      kind: 'supported', deviceId: DEVICE_ID, mode: 'automatic', installationConfirmed: true,
      status: { kind: 'ready', phases: 1 },
    } } : {}),
    isEvCharger,
    evChargingState: 'plugged_in_paused',
    lastFreshDataMs: nowMs,
    ...(kind === 'temperature' ? { currentTemperature: 40 } : {}),
    ...(kind === 'ev_soc' ? { stateOfCharge: stateOfChargeFixture({
      percent, observedAtMs: nowMs,
      ...(carChargeLimitPercent === undefined ? {} : { carId: 'car', carChargeLimitPercent }),
    }) } : {}),
  }))) as MeteredPlanInputDevice & { thermalDirection: 'heating' }
);

// A persisted learned rate of 0.5 kWh per degree/percent makes each kind ask
// for the same 1 kWh: two degrees, two percent, or an explicit 1 kWh target.
const learnedProfile = (nowMs: number, rate = 0.5): PowerTrackerState => ({
  objectiveProfiles: {
    [DEVICE_ID]: {
      updatedAtMs: nowMs,
      lastSample: { observedAtMs: nowMs, value: 40 },
      kwhPerUnit: {
        sampleCount: 8, mean: rate, m2: 0, min: rate, max: rate,
        confidence: 'high', lastUpdatedMs: nowMs,
      },
      acceptedSamples: 8,
      rejectedSamples: 0,
    },
  },
});

const createScenario = (
  kind: DeferredObjectiveSettingsKind,
  isEvCharger = kind === 'ev_soc',
  targetUnits = 2,
  departureMode?: EvDepartureMode,
  initialChargerControl: ChargerControl = 'normal',
) => {
  let chargerControl = initialChargerControl;
  let surplusTracking = false;
  let rate = 0.5;
  let automaticPhases = false;
  let preferContinuousCharging = false;
  let percent = 40;
  let carChargeLimitPercent: number | undefined;
  const cache = createInMemoryPriceCache();
  const service = new PriceService(
    mockHomeyInstance as unknown as Homey.App['homey'],
    { structuredLog: testLogger },
    () => 'UTC',
    noHomeyEnergyPrices,
    createPriceDataStore(cache),
    () => ({}),
    noHomeyWebApi,
    () => true,
  );
  const publishPrices = (cheapQuarters: readonly number[], otherPrice = 100, quarterCount = 12): void => {
    cache.write(FLOW_PRICES_TODAY, {
      dateKey: '2026-10-25',
      pricesByHour: {},
      pricesByPeriod: Array.from({ length: quarterCount }, (_, index) => ({
        startsAt: new Date(START_MS + index * QUARTER_MS).toISOString(),
        durationMinutes: 15,
        totalPrice: cheapQuarters.includes(index) ? 1 : otherPrice,
      })),
      updatedAt: new Date().toISOString(),
    });
  };
  publishPrices([0, 2]);
  const targets = {
    energy: { targetEnergyKWh: targetUnits / 2 },
    temperature: { targetTemperatureC: 40 + targetUnits },
    ev_soc: { targetPercent: 40 + targetUnits },
  };
  const target = targets[kind];
  const settings = objectiveRosterFor({
    objectivesByDeviceId: {
      [DEVICE_ID]: { enabled: true, kind, enforcement: 'soft', deadlineAtMs: DEADLINE_MS, ...target,
        ...(departureMode === undefined ? {} : { departureMode }) },
    },
  });
  const energyStore = createMemoryEnergyDeliveryStore();
  let energyTracker = new EnergyTaskDeliveryTracker(energyStore, everyReadingLive, noMeteredDraw, inertTaskDeliveryStore);
  const store = createActivePlanStore(openUserdataDatabase(IN_MEMORY_DATABASE));
  const createRecorder = () => new DeferredObjectiveActivePlanRecorder({ load: store.read, save: store.write });
  let turns = new TaskPlanningTurns();
  let recorder = createRecorder();

  const cycle = (minutes: number) => {
    const nowMs = START_MS + minutes * MINUTE_MS;
    vi.setSystemTime(nowMs);
    const device = buildDevice(
      kind, nowMs, isEvCharger, percent, carChargeLimitPercent,
      { control: chargerControl, surplusTracking, automaticPhases },
    );
    energyTracker.observe([device], settings, nowMs);
    const diagnostics = buildFixtureDiagnostics({
      prefersContinuousCharging: () => preferContinuousCharging,
      hasSolarProduction: false,
      resolveDeviceExclusion: noDeviceExclusion,
      getStallClassification: noStallEvidence,
      hasObservedTask: () => false,
      isReservationSuppressed: () => false,
      getDeliveredEnergyKWh: energyTracker.getDeliveredKWh,
      getPrioritiesForDevices: createFixturePriorityQuery([device]),
      powerLimits: capacityOnlyPowerLimits(100),
      nowMs,
      timeZone: 'UTC',
      devices: [device],
      settings,
      powerTracker: learnedProfile(nowMs, rate),
      dailyBudgetSnapshot: buildHouseLoadForecastSnapshot(Date.parse('2026-10-25T00:00:00Z'), 0),
      buildPriceHorizon: (startMs, endMs) => service.buildPriceHorizon(startMs, endMs),
      priceOptimizationEnabled: true,
      activePlans: recorder.getPlanningSnapshot(),
    }, { kind: 'scheduled', turns });
    recorder.observe(diagnostics, nowMs);
    recorder.flushIfDirty();
    const [diagnostic] = diagnostics;
    const decision = diagnostic
      ? applyDeferredObjectiveAdmission([diagnostic.evaluation], [device]).get(DEVICE_ID)
      : undefined;
    const decorated = applyDeferredAdmissionToInput([device],
      decision === undefined ? new Map() : new Map([[DEVICE_ID, decision]]));
    return { diagnostic, decision, decorated, saved: recorder.getActivePlansSnapshot().plansByDeviceId[DEVICE_ID] };
  };

  return {
    cycle,
    setSmoothing: (enabled: boolean) => { preferContinuousCharging = enabled; },
    setPercent: (value: number) => { percent = value; },
    setChargerControl: (value: typeof chargerControl) => { chargerControl = value; },
    setSurplusTracking: (value: boolean) => { surplusTracking = value; },
    setRate: (value: number) => { rate = value; },
    setAutomaticPhases: (value: boolean) => { automaticPhases = value; },
    setCarChargeLimit: (limit: number | undefined) => { carChargeLimitPercent = limit; },
    publishPrices,
    clearPrices: () => { cache.write(FLOW_PRICES_TODAY, null); },
    restart: () => {
      recorder.flushIfDirty();
      energyTracker.flushIfDirty();
      recorder = createRecorder();
      turns = new TaskPlanningTurns();
      energyTracker = new EnergyTaskDeliveryTracker(energyStore, everyReadingLive, noMeteredDraw, inertTaskDeliveryStore);
    },
  };
};

describe('native-quarter Smart tasks through the SDK inputs', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance'] });
    vi.setSystemTime(START_MS);
    resetMockHomey();
    mockHomeyInstance.settings.set(PRICE_SCHEME, 'flow');
  });

  afterEach(() => { vi.useRealTimers(); });

  it('leaves short price gaps unchanged while the charger has not opted in', () => {
    const scenario = createScenario('ev_soc');
    scenario.publishPrices([0, 2], 1.08);
    const first = scenario.cycle(0);
    expect(first.saved?.latest?.hours.map((hour) => hour.startsAtMs))
      .toEqual([START_MS, START_MS + 2 * QUARTER_MS]);
    expect(scenario.cycle(15).decision?.kind).toBe('idle');
  });

  it.each(['ev_soc', 'energy'] as const)('%s on an opted-in charger keeps its selected charging run across restart', (kind) => {
    const scenario = createScenario(kind, true, 3);
    scenario.setSmoothing(true);
    scenario.publishPrices([0, 2, 3], 1.08);
    const first = scenario.cycle(0);
    const hours = first.saved?.latest?.hours ?? [];
    expect(hours.map((hour) => hour.startsAtMs)).toEqual([START_MS, START_MS + QUARTER_MS, START_MS + 2 * QUARTER_MS]);
    expect(hours.reduce((sum, hour) => sum + hour.plannedKWh, 0)).toBeCloseTo(1.5);
    expect(hours.every((hour) => hour.keepCharging === true)).toBe(true);
    expect(first.decision?.kind).toBe('planned');
    scenario.restart();
    scenario.publishPrices([4, 5, 6]);
    const bridge = scenario.cycle(15);
    expect(readDiagnosticPlan(bridge.diagnostic)?.frozenRead).toBe(true);
    expect(bridge.decision?.kind).toBe('planned');
    expect(bridge.saved?.latest?.hours).toEqual(hours);
    expect(scenario.cycle(30).decision?.kind).toBe('planned');
    expect(scenario.cycle(45).decision?.kind).toBe('idle');
  });

  it('keeps an opted-in run ahead of its milestone, and allows price deferral again when opted out', () => {
    const scenario = createScenario('ev_soc', true, 3);
    scenario.setSmoothing(true);
    scenario.publishPrices([0, 2, 3], 1.08);
    scenario.cycle(0);
    scenario.setPercent(42);
    const ahead = scenario.cycle(15);
    expect(ahead.decision?.kind).toBe('planned');
    scenario.setSmoothing(false);
    expect(scenario.cycle(16).decision?.kind).toBe('idle');
    scenario.setSmoothing(true);
    expect(scenario.cycle(17).decision?.kind).toBe('planned');
  });

  it('keeps non-EV energy tasks price-led even if the preference is present', () => {
    const scenario = createScenario('energy', false);
    scenario.setSmoothing(true);
    scenario.publishPrices([0, 2], 1.08);
    scenario.cycle(0);
    expect(scenario.cycle(15).decision?.kind).toBe('idle');
  });

  it.each(TASK_KINDS)('%s follows separated cheap quarters, survives restart and settles only at :58', (kind) => {
    const scenario = createScenario(kind);
    const first = scenario.cycle(0);
    expect(readDiagnosticPlan(first.diagnostic)?.status).toBe('on_track');
    expect(first.decision?.kind).toBe('planned');
    const original = first.saved?.latest;
    expect(original?.hours.map(({ startsAtMs, endsAtMs, plannedKWh }) => ({ startsAtMs, endsAtMs, plannedKWh })))
      .toEqual([
        { startsAtMs: START_MS, endsAtMs: START_MS + QUARTER_MS, plannedKWh: 0.5 },
        { startsAtMs: START_MS + 2 * QUARTER_MS, endsAtMs: START_MS + 3 * QUARTER_MS, plannedKWh: 0.5 },
      ]);

    // New prices prefer different quarters, but an ordinary refresh does not
    // replace a commitment between hourly settles.
    scenario.publishPrices([1, 3, 4]);
    expect(scenario.cycle(14.999).decision?.kind).toBe('planned');
    const gap = scenario.cycle(15);
    expect(gap.decision?.kind).toBe('idle');
    expect(readDiagnosticPlan(gap.diagnostic)?.frozenRead).toBe(true);
    expect(scenario.cycle(29.999).decision?.kind).toBe('idle');
    expect(scenario.cycle(30).decision?.kind).toBe('planned');
    scenario.cycle(35);
    scenario.restart();
    const restarted = scenario.cycle(36);
    expect(restarted.decision?.kind).toBe('planned');
    expect(readDiagnosticPlan(restarted.diagnostic)?.frozenRead).toBe(true);
    expect(restarted.saved?.latest?.hours).toEqual(original?.hours);

    // The last booked quarter ending does not create a new quarter-hour settle.
    const afterLastBooking = scenario.cycle(45);
    expect(afterLastBooking.decision?.kind).toBe('idle');
    expect(readDiagnosticPlan(afterLastBooking.diagnostic)?.frozenRead).toBe(true);
    expect(afterLastBooking.saved?.latest?.revision).toBe(original?.revision);
    expect(scenario.cycle(57).saved?.latest?.revision).toBe(original?.revision);
    const settled = scenario.cycle(58);
    expect(readDiagnosticPlan(settled.diagnostic)?.frozenRead).not.toBe(true);
    expect(settled.saved?.latest?.revision).toBeGreaterThan(original?.revision ?? 0);
    expect(settled.saved?.latest?.revisedAtMs).toBe(START_MS + 58 * MINUTE_MS);
    expect(scenario.cycle(59).saved?.latest?.revision).toBe(settled.saved?.latest?.revision);
  });

  it('recovers an unfinished task in the final hour using spare power through a price gap and restart', () => {
    const scenario = createScenario('energy');
    const first = scenario.cycle(0);
    expect(first.saved?.latest?.hours.every((hour) => hour.endsAtMs < DEADLINE_MS - 60 * MINUTE_MS)).toBe(true);
    scenario.clearPrices();
    scenario.restart();
    expect(scenario.cycle(119.99).decision?.kind).not.toBe('planned');
    const recovery = scenario.cycle(120);
    expect(readDiagnosticPlan(recovery.diagnostic)).toMatchObject({
      frozenRead: true, currentHourClaim: 'claimed', runsOnAvailablePower: true,
    });
    expect(recovery.decision).toMatchObject({
      kind: 'planned', usesAvailablePower: true, budgetExempt: false,
      engageBoost: false, reservesStartupPower: false,
    });
    expect(recovery.saved?.latest?.hours).toEqual(first.saved?.latest?.hours);
    expect(scenario.cycle(180).decision?.kind).not.toBe('planned');
  });

  it.each([
    { limit: undefined, percent: 42, completion: 'target_reached' },
    { limit: 80, percent: 42, completion: 'target_reached' },
    { limit: 42, percent: 42, completion: 'target_reached' },
    { limit: 41, percent: 41, completion: 'device_stopped' },
  ])('keeps the EV task held at its target or car limit through its final hour with car limit $limit', ({ limit, percent, completion }) => {
    const scenario = createScenario('ev_soc');
    scenario.cycle(0);
    scenario.setPercent(percent);
    scenario.setCarChargeLimit(limit);
    for (const minute of [119.99, 120, 150, 179.99]) {
      const result = scenario.cycle(minute);
      expect(result.diagnostic?.evaluation.completion.kind).toBe(completion);
      expect(result.decision).toMatchObject({
        kind: 'hold_charge_target',
        // A car stopped short of the goal is held at its own limit, never at a reached target.
        hold: completion === 'device_stopped'
          ? { kind: 'car_limit_reached', limitPercent: 41, targetPercent: 42 }
          : { kind: 'target_reached', targetPercent: percent },
      });
    }
  });


  it('books the latest primary quarters for binary charging without continuity moving them earlier', () => {
    const scenario = createScenario('ev_soc', true, 2, 'latest', 'binary');
    scenario.setSmoothing(true);
    const initial = scenario.cycle(0);
    expect(initial.saved?.latest?.hours.map((hour) => hour.startsAtMs))
      .toEqual([START_MS + 6 * QUARTER_MS, START_MS + 7 * QUARTER_MS]);
    expect(initial.decision).toMatchObject({ kind: 'idle', holdCause: 'departure_wait', releaseIntent: 'binary_release' });
    expect(initial.decorated.decisionsByDeviceId.get(DEVICE_ID)?.forceShed).toBe(true);
    scenario.setSurplusTracking(true);
    const solarWaiting = scenario.cycle(15);
    expect(solarWaiting.decision).toMatchObject({ kind: 'idle', holdCause: 'departure_wait' });
    expect(solarWaiting.decision).not.toHaveProperty('releaseIntent');
    expect(solarWaiting.decorated.decisionsByDeviceId.get(DEVICE_ID)?.forceShed).toBe(false);
    scenario.setSurplusTracking(false);
    scenario.restart();
    expect(scenario.cycle(58).decision?.kind).toBe('idle');
    expect(scenario.cycle(90).decision).toMatchObject({ kind: 'planned', releaseIntent: 'binary_restore' });
  });

  it('preserves a terminal low-current commitment at :58 and on restart, even on surplus', () => {
    const scenario = createScenario('ev_soc', true, 4, 'preheat', 'preheat');
    scenario.setSmoothing(true);
    scenario.setSurplusTracking(true);
    const first = scenario.cycle(0);
    const tail = { kind: 'scheduled', startsAtMs: START_MS + 9 * QUARTER_MS, targetBeforePercent: 42 };
    expect(first.saved?.departureTail).toEqual(tail);
    expect(first.saved?.latest?.planStatus).toBe('on_track');
    const finalBookings = first.saved?.latest?.hours.filter((hour) => hour.startsAtMs >= tail.startsAtMs) ?? [];
    expect(finalBookings.reduce((sum, hour) => sum + hour.plannedKWh, 0)).toBeCloseTo(1);
    expect(finalBookings.every((hour) => hour.plannedAdmissionPowerKw === 1.38)).toBe(true);

    scenario.setPercent(42);
    for (const minute of [20, 58, 120]) {
      const result = scenario.cycle(minute);
      expect(result.saved?.departureTail).toEqual(tail);
      expect(result.diagnostic?.evaluation.completion.kind).toBe('unmet');
      expect(result.decision).toMatchObject({ kind: 'idle', holdCause: 'departure_interim' });
      expect(result.decorated.decisionsByDeviceId.get(DEVICE_ID)?.forceShed).toBe(true);
    }
    scenario.restart();
    expect(scenario.cycle(134).decision).toMatchObject({ kind: 'idle', holdCause: 'departure_interim' });
    const final = scenario.cycle(135);
    expect(final.saved?.departureTail).toEqual(tail);
    expect(final.decision).toMatchObject({ kind: 'planned', maximumStepId: '6a' });
    expect(final.decorated.admittedDevices[0]?.maximumStepId).toBe('6a');
    scenario.setPercent(44);
    expect(scenario.cycle(140).decision).toMatchObject({
      kind: 'hold_charge_target', hold: { kind: 'target_reached', targetPercent: 44 },
    });
    expect(scenario.cycle(140).saved?.departureTail).toEqual(tail);
  });

  it('persists a preheat fallback and does not re-arm when a compatible ladder becomes available', () => {
    const scenario = createScenario('ev_soc', true, 4, 'preheat', 'binary');
    expect(scenario.cycle(0).saved?.departureTail).toEqual({ kind: 'fallback' });
    scenario.setChargerControl('preheat');
    scenario.restart();
    expect(scenario.cycle(58).saved?.departureTail).toEqual({ kind: 'fallback' });
    expect(scenario.cycle(135).decision).not.toHaveProperty('maximumStepId');
  });


  it('schedules the terminal window once published prices reach it', () => {
    const scenario = createScenario('ev_soc', true, 4, 'preheat', 'preheat');
    scenario.publishPrices([0, 2], 100, 8);
    const early = scenario.cycle(0);
    expect(early.saved?.departureTail).toBeUndefined();
    scenario.publishPrices([0, 2]);
    const published = scenario.cycle(15);
    expect(published.saved?.departureTail).toEqual({
      kind: 'scheduled', startsAtMs: START_MS + 9 * QUARTER_MS, targetBeforePercent: 42,
    });
  });

  it('keeps the same tail across temporary adapter and ladder gaps', () => {
    const scenario = createScenario('ev_soc', true, 4, 'preheat', 'preheat');
    const tail = scenario.cycle(0).saved?.departureTail;
    expect(tail?.kind).toBe('scheduled');
    scenario.setChargerControl('adapter_gap');
    const early = scenario.cycle(1);
    expect(early.decision?.kind).toBe('planned');
    expect(early.saved?.departureTail).toEqual(tail);

    scenario.setPercent(42);
    const settle = scenario.cycle(58);
    expect(readDiagnosticPlan(settle.diagnostic)?.frozenRead).toBe(true);
    expect(settle.decision).toMatchObject({ kind: 'idle', holdCause: 'departure_interim' });
    expect(settle.saved?.departureTail).toEqual(tail);
    scenario.restart();
    scenario.setChargerControl('ladder_gap');
    const noLadder = scenario.cycle(135);
    expect(noLadder.decision?.kind).toBe('planned');
    expect(noLadder.saved?.departureTail).toEqual(tail);
    scenario.setChargerControl('adapter_gap');
    expect(scenario.cycle(136).decision).toMatchObject({ kind: 'planned', maximumStepId: '6a' });
    scenario.setChargerControl('preheat');
    expect(scenario.cycle(137).decision).toMatchObject({ kind: 'planned', maximumStepId: '6a' });
  });

  it('keeps the accepted span and ceiling when the estimated terminal energy changes before departure', () => {
    const scenario = createScenario('ev_soc', true, 4, 'preheat', 'preheat');
    const tail = scenario.cycle(0).saved?.departureTail;
    expect(tail?.kind).toBe('scheduled');
    scenario.setPercent(42);
    scenario.setRate(0.65);
    const settle = scenario.cycle(58);
    expect(settle.saved?.departureTail).toEqual(tail);
    expect(settle.decision).toMatchObject({ kind: 'idle', holdCause: 'departure_interim' });
    scenario.restart();
    expect(scenario.cycle(135).decision).toMatchObject({ kind: 'planned', maximumStepId: '6a' });
  });

  it('does not promise a minimum-current tail for a charger with phase switching configured', () => {
    const scenario = createScenario('ev_soc', true, 4, 'preheat', 'preheat');
    scenario.setAutomaticPhases(true);
    expect(scenario.cycle(0).saved?.departureTail).toEqual({ kind: 'fallback' });
  });

  it('records loss of a missed terminal window and permits the ordinary deadline recovery', () => {
    const scenario = createScenario('ev_soc', true, 4, 'preheat', 'preheat');
    const first = scenario.cycle(0);
    expect(first.saved?.departureTail?.kind).toBe('scheduled');
    const lost = scenario.cycle(135);
    expect(lost.saved?.departureTail?.kind).toBe('lost');
    expect(lost.decision?.kind).toBe('planned');
    expect(lost.decision).not.toHaveProperty('maximumStepId');
    scenario.restart();
    expect(scenario.cycle(136).saved?.departureTail?.kind).toBe('lost');
    expect(scenario.cycle(136).decision).not.toHaveProperty('maximumStepId');
  });

  it('keeps the saved quarter boundaries when the native source temporarily disappears', () => {
    const scenario = createScenario('energy');
    const original = scenario.cycle(0).saved?.latest;
    scenario.clearPrices();
    expect(scenario.cycle(15).decision?.kind).toBe('idle');
    const cheap = scenario.cycle(30);
    expect(cheap.decision?.kind).toBe('planned');
    expect(readDiagnosticPlan(cheap.diagnostic)?.frozenRead).toBe(true);
    expect(scenario.cycle(45).decision?.kind).toBe('idle');
    const missedSettle = scenario.cycle(58);
    expect(readDiagnosticPlan(missedSettle.diagnostic)?.frozenRead).toBe(true);
    expect(missedSettle.saved?.latest?.hours).toEqual(original?.hours);
    expect(missedSettle.saved?.latest?.revision).toBe(original?.revision);
  });
});
