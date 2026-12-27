import { noModeTargets } from '../helpers/temperatureSetpointsFixture';
import { taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import { ContinuousBatteryEvHold } from '../../lib/battery/continuousBatteryEvHold';
import { scheduledBattery, scheduledBatteryRead, noBatteryEvStrategy } from '../helpers/batteryEvHoldFixture';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { createCommittedTaskPlanning } from '../helpers/committedTaskPlanning';
import { noReservationSuppression } from '../helpers/deferredObjectiveWiringFixtures';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { noDeviceExclusion, noDeliveredEnergy, noStallEvidence } from '../helpers/deferredObjectiveWiringFixtures';
import { DeferredObjectiveDecorationController } from '../../lib/objectives/deferredObjectives';
import { resolveGoalSetpointC } from '../../lib/thermostat/temperatureSetpoints';
import type { PlanInputDevice } from '../../lib/plan/planTypes';
import { withBinaryDiscriminant } from '../../lib/plan/planTypes';
import { buildPlanInputDevice, fixtureControlPosture, withFixtureResidualKw } from '../utils/planTestUtils';
import type { DeferredObjectiveRoster } from '../../packages/contracts/src/deferredObjectiveSettings';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';

const buildDevice = (): PlanInputDevice => withBinaryDiscriminant(withFixtureResidualKw({ available: true, currentDrawKw: 0,
  id: 'dev',
  expectedPowerKw: 1, expectedPowerSource: 'default',
  name: 'Device',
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
  targets: [],
  binaryCapabilityId: 'onoff',
  binaryControl: { on: false },
  control: fixtureControlPosture({ controllable: true }),
})) as PlanInputDevice;

const buildPowerTracker = () => ({ lastTimestamp: Date.now() });

describe('DeferredObjectiveDecorationController', () => {
  it.each([
    { controllable: true, delayMs: 0 },
    { controllable: true, delayMs: 1 },
    { controllable: false, delayMs: 0 },
    { controllable: false, delayMs: 1 },
  ])('drops all task claims at expiry before the clock disarms it (control=$controllable, delay=$delayMs)', ({ controllable, delayMs }) => {
    const deadlineAtMs = Date.UTC(2026, 9, 2, 4);
    const settings: DeferredObjectiveRoster = {
      objectivesByDeviceId: {
        dev: { enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 6, deadlineAtMs },
      },
    };
    const device = { ...buildDevice(), controlModel: 'binary_power' as const, control: fixtureControlPosture({ controllable }) };
    const controller = new DeferredObjectiveDecorationController({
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
      getPowerTracker: buildPowerTracker,
      getPriceOptimizationEnabled: () => true,
      buildPriceHorizon: () => [],
      getGrossBackgroundKwh: () => undefined,
      getCapacitySettings: () => capacityOnlyPowerLimits(10),
      getDeferredObjectiveActivePlans: createEmptyActivePlans,
      resolveDeviceExclusion: noDeviceExclusion,
      getStallClassification: noStallEvidence,
      hasObservedTask: () => false,
      isReservationSuppressed: noReservationSuppression,
      getDeliveredEnergyKWh: noDeliveredEnergy,
    }, () => settings, () => false, resolveGoalSetpointC);

    const bundle = controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(),
      devices: [device], dailyBudgetSnapshot: null, nowTs: deadlineAtMs + delayMs,
    }, noBatteryEvStrategy);

    expect(settings.objectivesByDeviceId.dev.enabled).toBe(true);
    expect(bundle.admittedDevices[0]).toBe(device);
    expect(bundle.decisionsByDeviceId.size).toBe(0);
  });

  it('reads deferred objective settings every decoration cycle so admission can run', () => {
    const getChargingPhaseEnvelopes = vi.fn(() => new Map());
    const getDeferredObjectiveSettings = vi.fn(() => ({
      objectivesByDeviceId: {},
    } as const));
    const controller = new DeferredObjectiveDecorationController({
      evSmartTaskSettings: () => undefined,
      prefersContinuousCharging: () => false,
      ...taskSourceDefaults,
      getChargingPhaseEnvelopes,
      state: {
        allocationRoster: new TaskAllocationRoster(() => new Date()),
        currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
      },
      hasSolarProduction: () => false,
      getThermalDirection: () => 'heating',
      getPrioritiesForDevices: createFixturePriorityQuery(),
      getTimeZone: () => 'UTC',
      getPowerTracker: buildPowerTracker,
      getPriceOptimizationEnabled: () => true,
      buildPriceHorizon: () => [],
      getGrossBackgroundKwh: () => undefined,
      getCapacitySettings: () => capacityOnlyPowerLimits(10),
      getDeferredObjectiveActivePlans: createEmptyActivePlans,
      resolveDeviceExclusion: noDeviceExclusion,
      getStallClassification: noStallEvidence,
      hasObservedTask: () => false,
      isReservationSuppressed: noReservationSuppression,
      getDeliveredEnergyKWh: noDeliveredEnergy,
    }, getDeferredObjectiveSettings, () => false, resolveGoalSetpointC);

    controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(),
      devices: [buildDevice()], dailyBudgetSnapshot: null, nowTs: Date.now(),
    }, noBatteryEvStrategy);

    expect(getChargingPhaseEnvelopes).toHaveBeenCalledOnce();
    expect(getDeferredObjectiveSettings).toHaveBeenCalledTimes(1);
  });

  it('does not consume thermal completion evidence for a SoC task', () => {
    // A stalled higher task reserves nothing against the tasks behind it. The
    // lifecycle emitter commits the lower tasks' schedules against that ledger;
    // if this path allocated without the reader, it would re-apply the stalled
    // task's reservations at the settle and disagree with the committed plan.
    const getStallClassification = vi.fn(() => undefined);
    const controller = new DeferredObjectiveDecorationController({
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
      getPowerTracker: buildPowerTracker,
      getPriceOptimizationEnabled: () => true,
      buildPriceHorizon: () => [],
      getGrossBackgroundKwh: () => undefined,
      getCapacitySettings: () => capacityOnlyPowerLimits(10),
      getStallClassification,
      hasObservedTask: () => false,
      isReservationSuppressed: noReservationSuppression,
      getDeliveredEnergyKWh: noDeliveredEnergy,
      getDeferredObjectiveActivePlans: createEmptyActivePlans,
      resolveDeviceExclusion: noDeviceExclusion,
    }, () => ({
      objectivesByDeviceId: {
        dev: {
          enabled: true,
          kind: 'ev_soc',
          enforcement: 'soft',
          targetPercent: 80,
          deadlineAtMs: Date.now() + 4 * 60 * 60 * 1000,
        },
      },
    }), () => false, resolveGoalSetpointC);

    controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(),
      devices: [buildDevice()], dailyBudgetSnapshot: null, nowTs: Date.now(),
    }, noBatteryEvStrategy);

    expect(getStallClassification).not.toHaveBeenCalled();
  });

  it('returns the identity bundle (devices untouched) when the settings read returns nothing', () => {
    const controller = new DeferredObjectiveDecorationController({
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
      getPowerTracker: buildPowerTracker,
      getPriceOptimizationEnabled: () => true,
      buildPriceHorizon: () => [],
      getGrossBackgroundKwh: () => undefined,
      getCapacitySettings: () => capacityOnlyPowerLimits(10),
      getDeferredObjectiveActivePlans: createEmptyActivePlans,
      getTimeZone: () => 'UTC',
      resolveDeviceExclusion: noDeviceExclusion,
      getStallClassification: noStallEvidence,
      hasObservedTask: () => false,
      isReservationSuppressed: noReservationSuppression,
      getDeliveredEnergyKWh: noDeliveredEnergy,
    }, () => undefined, () => false, resolveGoalSetpointC);
    const devices = [buildDevice()];

    const bundle = controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(), devices, dailyBudgetSnapshot: null, nowTs: Date.now(),
    }, noBatteryEvStrategy);

    expect(bundle.admittedDevices).toHaveLength(1);
    expect(bundle.decisionsByDeviceId.size).toBe(0);
  });
});

describe('DeferredObjectiveDecorationController latest cycle', () => {
  const deadlineAtMs = Date.UTC(2026, 9, 2, 4);
  const settings: DeferredObjectiveRoster = {
    objectivesByDeviceId: {
      dev: { enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 6, deadlineAtMs },
    },
  };
  const buildController = () => new DeferredObjectiveDecorationController({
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
    getPowerTracker: buildPowerTracker,
    getPriceOptimizationEnabled: () => true,
    // No prices: the task cannot plan, the case a report has to explain.
    buildPriceHorizon: () => [],
    getGrossBackgroundKwh: () => undefined,
    getCapacitySettings: () => capacityOnlyPowerLimits(10),
    getDeferredObjectiveActivePlans: createEmptyActivePlans,
    resolveDeviceExclusion: noDeviceExclusion,
    getStallClassification: noStallEvidence,
    hasObservedTask: () => false,
    isReservationSuppressed: noReservationSuppression,
    getDeliveredEnergyKWh: noDeliveredEnergy,
  }, () => settings, () => false, resolveGoalSetpointC);
  const device = () => ({ ...buildDevice(), controlModel: 'binary_power' as const });

  it('keeps the decision and its reason for a task that could not plan', () => {
    const controller = buildController();
    const nowTs = deadlineAtMs - 6 * 60 * 60 * 1000;
    controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(),
      devices: [device()], dailyBudgetSnapshot: null, nowTs,
    }, noBatteryEvStrategy);

    expect(controller.readLatestCycle('dev')).toMatchObject({
      atMs: nowTs, decision: 'inactive', reasonCode: 'objective_missing_price_horizon', trajectory: 'unavailable',
    });
    expect(controller.readLatestCycle('other')).toBeUndefined();
  });

  it('drops the record once the task no longer governs the device', () => {
    const controller = buildController();
    controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(),
      devices: [device()], dailyBudgetSnapshot: null, nowTs: deadlineAtMs - 60_000,
    }, noBatteryEvStrategy);
    expect(controller.readLatestCycle('dev')).toBeDefined();

    controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(),
      devices: [device()], dailyBudgetSnapshot: null, nowTs: deadlineAtMs,
    }, noBatteryEvStrategy);
    expect(controller.readLatestCycle('dev')).toBeUndefined();
  });
});


describe('DeferredObjectiveDecorationController measured budget exemption', () => {
  const startMs = Date.UTC(2026, 9, 2, 0);
  const quarterMs = 15 * 60_000;
  const deadlineAtMs = startMs + 4 * quarterMs;
  const laterDeadlineAtMs = deadlineAtMs + 4 * quarterMs;
  const buildExemptController = (
    pauseOnBatteryDischarge = false,
    batteries: readonly PlanInputDevice[] = [],
    surplusOnly = false,
    taskDeadlineAtMs = deadlineAtMs,
    pricedUntilMs = taskDeadlineAtMs,
  ) => {
    const settings: DeferredObjectiveRoster = {
      objectivesByDeviceId: {
        dev: {
          enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: surplusOnly ? 0.4 : 6,
          deadlineAtMs: taskDeadlineAtMs,
          rescue: { exemptFromBudget: 'always' },
        },
      },
    };
    const buildPriceHorizon = vi.fn(() => Array.from({ length: (pricedUntilMs - startMs) / quarterMs }, (_, index) => ({
      startMs: startMs + index * quarterMs,
      endMs: startMs + (index + 1) * quarterMs,
      price: surplusOnly && index === 0 ? 2 : 1,
      moneyPrice: surplusOnly && index === 0 ? 2 : 1,
    })));
    const planning = createCommittedTaskPlanning({
      evSmartTaskSettings: () => pauseOnBatteryDischarge ? { pauseOnBatteryDischarge: true } : undefined,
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
      getPowerTracker: buildPowerTracker,
      getPriceOptimizationEnabled: () => true,
      buildPriceHorizon,
      getGrossBackgroundKwh: () => undefined,
      getCapacitySettings: () => capacityOnlyPowerLimits(10),
      getDeferredObjectiveActivePlans: createEmptyActivePlans,
      resolveDeviceExclusion: noDeviceExclusion,
      getStallClassification: noStallEvidence,
      hasObservedTask: () => false,
      isReservationSuppressed: noReservationSuppression,
      getDeliveredEnergyKWh: noDeliveredEnergy,
    });
    const device = {
      ...buildDevice(), controlModel: 'binary_power' as const,
      ...(surplusOnly ? { surplusOnly: true as const } : {}),
      ...(pauseOnBatteryDischarge ? { isEvCharger: true, evChargingState: 'plugged_in' as const } : {}),
      control: fixtureControlPosture({ controllable: false }),
    };
    planning.settle({ devices: [device, ...batteries], dailyBudgetSnapshot: null, nowTs: startMs }, settings);
    buildPriceHorizon.mockClear();
    const readRoster = vi.fn(() => settings);
    const hasTemperatureHold = vi.fn(() => false);
    const controller = new DeferredObjectiveDecorationController(planning.source, readRoster, hasTemperatureHold, resolveGoalSetpointC);
    return { controller, settings, device, buildPriceHorizon, readRoster, hasTemperatureHold, planning };
  };

  it('does not pause an identical replacement for the previous goal’s battery discharge', () => {
    const { controller, settings, device, planning } = buildExemptController(true);
    const input = { devices: [device], dailyBudgetSnapshot: null, temperature: noModeTargets };
    const replace = (id: string, nowTs: number) => {
      const replacement = {
        ...settings.objectivesByDeviceId.dev!,
        goalIdentity: { version: 1 as const, id, revision: 1, startsAtMs: startMs },
      };
      settings.objectivesByDeviceId.dev = replacement;
      planning.settle({ ...input, nowTs }, settings);
    };
    const at = (nowTs: number, dischargeW: number) => controller.decorate({
      ...input, nowTs, storageDischargeObservations: new Map([
        ['battery', { dischargeW, heldDischarge: 'releasable' }],
      ]),
    }, noBatteryEvStrategy).decisionsByDeviceId.get('dev');

    replace('first', startMs);
    expect(at(startMs, 600)?.holdCause).toBe('battery_discharging');
    expect(at(startMs + 1, 0)?.holdCause).toBe('battery_discharging');
    replace('second', startMs + 2);
    expect(at(startMs + 2, 0)?.control).toBe('planned');
    expect(controller.readBudgetExemptions(startMs + 2).has('dev')).toBe(true);
    replace('third', startMs + 3);
    expect(controller.readBudgetExemptions(startMs + 3).has('dev')).toBe(false);
  });

  it.each([
    ['preparation', 'revision'], ['preparation', 'hold'], ['user goal', 'revision'], ['user goal', 'hold'],
  ] as const)('withdraws a %s claim after a %s between builds', (origin, change) => {
    const { controller, settings, hasTemperatureHold, planning } = buildExemptController();
    // The fixture's energy goal keeps its own device, so the user goal starts on a fresh one.
    const id = origin === 'preparation' ? 'dev' : 'room';
    const device = buildPlanInputDevice({
      id, deviceType: 'temperature', controlModel: 'binary_power', currentTemperature: 19, currentTarget: 19,
      currentDrawKw: 0, expectedPowerKw: 1, controllable: true, currentOn: true,
    });
    const goal = {
      enabled: true, kind: 'temperature' as const, enforcement: 'soft' as const, targetTemperatureC: 22, deadlineAtMs,
      goalIdentity: { version: 1 as const, id: 'goal', revision: 1, startsAtMs: startMs },
    };
    // A user goal and a mode preparation claim the setpoint through the same read.
    delete settings.objectivesByDeviceId.dev;
    if (origin === 'preparation') {
      const preparation = { scheduleId: 'schedule', occurrenceKey: '2026-10-02|01:00', atMs: deadlineAtMs, mode: 'Home' };
      planning.source.readPreparationGoals = () => new Map([[id, [{ ...goal, preparation }]]]);
    } else {
      settings.objectivesByDeviceId[id] = goal;
    }
    const input = { devices: [device], dailyBudgetSnapshot: null, nowTs: startMs };
    planning.settle(input, settings);
    const result = controller.decorate({
      ...input, temperature: noModeTargets, storageDischargeObservations: new Map(),
    }, noBatteryEvStrategy);
    expect(result.authorityValidUntilMs).toBe(startMs + quarterMs);
    expect(controller.readTaskTemperatureC(id, startMs)).toBe(22);
    expect(controller.readBudgetExemptions(startMs).size).toBe(0);
    if (change === 'revision') goal.goalIdentity.revision += 1;
    else hasTemperatureHold.mockReturnValue(true);
    expect(controller.readTaskTemperatureC(id, startMs + 1)).toBeNull();
  });

  // The rule, not the goal's origin, decides: a released user goal still hands its floor to the
  // thermostat owner, while a paused preparation leaves the device at its mode target.
  it.each([
    ['user goal', 22], ['preparation', null],
  ] as const)('claims the setpoint of a %s in a released interval only through its floor', (origin, expected) => {
    const taskDeadlineAtMs = startMs + 16 * quarterMs;
    const { controller, settings, planning, buildPriceHorizon } = buildExemptController(
      false, [], false, taskDeadlineAtMs,
    );
    const device = buildPlanInputDevice({
      id: 'room', deviceType: 'temperature', controlModel: 'binary_power', currentTemperature: 21, currentTarget: 21,
      currentDrawKw: 0, expectedPowerKw: 1, controllable: true, currentOn: true,
    });
    const goal = {
      enabled: true, kind: 'temperature' as const, enforcement: 'soft' as const, targetTemperatureC: 22,
      deadlineAtMs: taskDeadlineAtMs,
      goalIdentity: { version: 1 as const, id: 'goal', revision: 1, startsAtMs: startMs },
    };
    delete settings.objectivesByDeviceId.dev;
    if (origin === 'preparation') {
      const preparation = { scheduleId: 'schedule', occurrenceKey: '2026-10-02|04:00', atMs: taskDeadlineAtMs, mode: 'Home' };
      planning.source.readPreparationGoals = () => new Map([['room', [{ ...goal, preparation }]]]);
    } else {
      settings.objectivesByDeviceId.room = goal;
    }
    // A learned rate and a dear first quarter: the rest fits the cheaper quarters, so this one is released.
    planning.source.getPowerTracker = () => ({
      lastTimestamp: Date.now(),
      objectiveProfiles: {
        room: {
          updatedAtMs: startMs, lastSample: { observedAtMs: startMs, value: 21 },
          kwhPerUnit: { sampleCount: 8, mean: 0.3, m2: 0, min: 0.3, max: 0.3, confidence: 'high', lastUpdatedMs: startMs },
          acceptedSamples: 8, rejectedSamples: 0,
        },
      },
    });
    buildPriceHorizon.mockImplementation(() => Array.from({ length: 16 }, (_, index) => ({
      startMs: startMs + index * quarterMs, endMs: startMs + (index + 1) * quarterMs,
      price: index === 0 ? 10 : 1, moneyPrice: index === 0 ? 10 : 1,
    })));
    const input = { devices: [device], dailyBudgetSnapshot: null, nowTs: startMs };
    planning.settle(input, settings);
    controller.decorate({
      ...input, temperature: noModeTargets, storageDischargeObservations: new Map(),
    }, noBatteryEvStrategy);
    if (origin === 'user goal') expect(controller.readLatestCycle('room')).toMatchObject({ decision: 'idle' });
    expect(controller.readTaskTemperatureC('room', startMs)).toBe(expected);
    // Both are planned: in the cheaper quarter that follows, each claims its target.
    const cheapMs = startMs + quarterMs;
    controller.decorate({
      ...input, nowTs: cheapMs, temperature: noModeTargets, storageDischargeObservations: new Map(),
    }, noBatteryEvStrategy);
    expect(controller.readTaskTemperatureC('room', cheapMs)).toBe(22);
  });

  it('reads back a user goal claim in Main price-only mode while the goal stores rescue grants', () => {
    const { controller, settings, planning } = buildExemptController();
    const device = buildPlanInputDevice({
      id: 'room', deviceType: 'temperature', controlModel: 'binary_power', currentTemperature: 19, currentTarget: 19,
      currentDrawKw: 0, expectedPowerKw: 1, controllable: true, currentOn: true,
    });
    delete settings.objectivesByDeviceId.dev;
    const goal = {
      enabled: true, kind: 'temperature' as const, enforcement: 'soft' as const, targetTemperatureC: 22, deadlineAtMs,
      goalIdentity: { version: 1 as const, id: 'goal', revision: 1, startsAtMs: startMs },
      rescue: { exemptFromBudget: 'always' as const },
    };
    settings.objectivesByDeviceId.room = goal;
    // Price-only planning evaluates the goal without its rescue grants.
    planning.source.getOperatingMode = () => ({ mode: 'price_only', generation: 0 });
    const input = { devices: [device], dailyBudgetSnapshot: null, nowTs: startMs };
    planning.settle(input, settings);
    controller.decorate({
      ...input, temperature: noModeTargets, storageDischargeObservations: new Map(),
    }, noBatteryEvStrategy);
    expect(controller.readTaskTemperatureC('room', startMs)).toBe(22);
  });

  it('pauses a charger through the booked quarter, then retries when discharge clears', () => {
    let dischargeW = 500;
    const { controller, device } = buildExemptController(true);
    const at = (nowTs: number) => controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map([
        ['unmanaged-battery', { dischargeW, heldDischarge: 'releasable' }],
        ['unavailable-battery', { dischargeW: 2000, heldDischarge: 'reserved' }],
      ]),
      devices: [device], dailyBudgetSnapshot: null, nowTs,
    }, noBatteryEvStrategy);
    expect(at(startMs).decisionsByDeviceId.get('dev')?.control).toBe('planned');

    dischargeW = 600;
    const paused = at(startMs + 1);
    expect(paused.admittedDevices[0].deferredHold).toBe('battery_pause');
    expect(paused.decisionsByDeviceId.get('dev')?.control).not.toBe('planned');
    expect(paused.evTaskBooking).toBe('booked');
    expect(paused.decisionsByDeviceId.get('dev')?.releaseIntent).toBe('binary_release');
    expect(paused.decisionsByDeviceId.get('dev')?.holdCause).toBe('battery_discharging');

    dischargeW = 0;
    expect(at(startMs + quarterMs - 1).decisionsByDeviceId.get('dev')?.control).not.toBe('planned');
    expect(at(startMs + quarterMs).decisionsByDeviceId.get('dev')?.control).toBe('planned');
  });

  it('ignores discharge from a battery that holds its scheduled discharge for the booked task', () => {
    const storage = scheduledBattery('battery', {
      reason: 'supply_house', setpointW: -2000, validUntilMs: startMs + quarterMs, storesSurplus: true,
    });
    const decorate = (holds: boolean, nowTs: number) => {
      const owner = new ContinuousBatteryEvHold(() => scheduledBatteryRead(holds));
      const { controller, device } = buildExemptController(true, [storage]);
      return controller.decorate({
        temperature: noModeTargets, storageDischargeObservations: new Map([['battery', { dischargeW: 2000, heldDischarge: 'releasable' }]]),
        devices: [device, storage], dailyBudgetSnapshot: null, nowTs,
      }, (devices, booking) => owner.resolve(devices, booking, 'quiet', nowTs));
    };

    const held = decorate(true, startMs);
    expect(held.decisionsByDeviceId.get('dev')?.control).toBe('planned');
    expect(held.admittedDevices[0].deferredHold).toBeUndefined();
    expect(held.admittedDevices[1]).toMatchObject({
      storage: { continuousPlan: { reason: 'hold_for_ev', setpointW: 0 } },
    });

    expect(decorate(false, startMs).admittedDevices[0].deferredHold).toBe('battery_pause');
  });

  it('leaves an unbooked surplus follower alone while an opted-in battery discharges', () => {
    const storage = scheduledBattery('battery', {
      reason: 'supply_house', setpointW: -2000, validUntilMs: startMs + quarterMs, storesSurplus: true,
    });
    const owner = new ContinuousBatteryEvHold(() => scheduledBatteryRead(true));
    const { controller, device } = buildExemptController(true, [storage], true, laterDeadlineAtMs);
    const result = controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map([['battery', { dischargeW: 2000, heldDischarge: 'releasable' }]]),
      devices: [device, storage], dailyBudgetSnapshot: null, nowTs: startMs,
    }, (devices, booking) => owner.resolve(devices, booking, 'quiet', startMs));

    expect(result.evTaskBooking).toBe('not_booked');
    expect(result.admittedDevices[1]).toBe(storage);
    expect(result.admittedDevices[0].deferredHold).toBeUndefined();
    expect(result.decisionsByDeviceId.get(device.id)?.control).toBeUndefined();
    expect(result.decisionsByDeviceId.get(device.id)?.forceShed).toBe(false);
  });

  it.each(['final-hour recovery', 'partial-price fallback'] as const)(
    'keeps %s unbooked for the home battery while honoring the charger pause',
    (run) => {
      const fallback = run === 'partial-price fallback';
      const nowTs = fallback ? startMs + quarterMs : startMs;
      const storage = scheduledBattery('battery', {
        reason: 'supply_house', setpointW: -2000, validUntilMs: deadlineAtMs, storesSurplus: true,
      });
      const { controller, device } = buildExemptController(
        true, [storage], !fallback, fallback ? laterDeadlineAtMs : deadlineAtMs,
        fallback ? nowTs : deadlineAtMs,
      );
      const decorate = (holds: boolean) => {
        const owner = new ContinuousBatteryEvHold(() => scheduledBatteryRead(holds));
        return controller.decorate({
          temperature: noModeTargets, storageDischargeObservations: new Map([['battery', { dischargeW: 2000, heldDischarge: 'releasable' }]]),
          devices: [device, storage], dailyBudgetSnapshot: null, nowTs,
        }, (devices, booking) => owner.resolve(devices, booking, 'quiet', nowTs));
      };

      const running = decorate(true);
      expect(running.evTaskBooking).toBe('not_booked');
      expect(running.admittedDevices[1]).toBe(storage);
      expect(running.decisionsByDeviceId.get(device.id)?.control).toBe('planned');
      expect(running.decisionsByDeviceId.get(device.id)?.bookedPowerKw).toBeUndefined();

      const paused = decorate(false);
      expect(paused.admittedDevices[0].deferredHold).toBe('battery_pause');
      expect(paused.decisionsByDeviceId.get(device.id)?.control).not.toBe('planned');
    },
  );

  /*
   * "Pause when the home battery supplies power", across what the task is doing
   * and what each battery is set to do. A battery set to pause its scheduled
   * discharge for EV charging, with a discharge planned now, stops for the car
   * instead, so its discharge never pauses the task, whether the task has booked
   * the hour or is following surplus in a released one. Every other discharge
   * over 500 W pauses both.
   */
  describe('battery discharge pause', () => {
    type TaskPosture = 'booked' | 'released_surplus_follower';
    type BatterySetup = 'pauses_discharge_for_ev' | 'pause_setting_off' | 'pauses_but_nothing_planned';
    type Outcome = 'paused' | 'not_paused';
    const plannedDischarge = {
      reason: 'supply_house' as const, setpointW: -2000, validUntilMs: startMs + quarterMs, storesSurplus: true,
    };
    const nothingPlanned = {
      reason: 'hold_energy' as const, setpointW: 0, validUntilMs: startMs + quarterMs, storesSurplus: false,
    };
    const run = (posture: TaskPosture, setup: BatterySetup, dischargeW: number) => {
      const battery = scheduledBattery('battery', setup === 'pauses_but_nothing_planned' ? nothingPlanned : plannedDischarge);
      const owner = new ContinuousBatteryEvHold(() => scheduledBatteryRead(setup !== 'pause_setting_off'));
      const released = posture === 'released_surplus_follower';
      const { controller, device } = buildExemptController(
        true, [battery], released, released ? laterDeadlineAtMs : deadlineAtMs,
      );
      const result = controller.decorate({
        temperature: noModeTargets, storageDischargeObservations: new Map([['battery', { dischargeW, heldDischarge: 'releasable' }]]),
        devices: [device, battery], dailyBudgetSnapshot: null, nowTs: startMs,
      }, (devices, booking) => owner.resolve(devices, booking, 'quiet', startMs));
      const outcome: Outcome = result.admittedDevices[0].deferredHold === 'battery_pause' ? 'paused' : 'not_paused';
      return outcome;
    };

    it.each<[TaskPosture, BatterySetup, Outcome]>([
      ['booked', 'pauses_discharge_for_ev', 'not_paused'],
      ['booked', 'pause_setting_off', 'paused'],
      ['booked', 'pauses_but_nothing_planned', 'paused'],
      ['released_surplus_follower', 'pauses_discharge_for_ev', 'not_paused'],
      ['released_surplus_follower', 'pause_setting_off', 'paused'],
      ['released_surplus_follower', 'pauses_but_nothing_planned', 'paused'],
    ])('a %s task next to a battery that %s, discharging 2 kW: %s', (posture, setup, expected) => {
      expect(run(posture, setup, 2000)).toBe(expected);
    });

    it.each<TaskPosture>(['booked', 'released_surplus_follower'])(
      'a %s task is not paused by discharge within the 500 W deadband', (posture) => {
        expect(run(posture, 'pause_setting_off', 500)).toBe('not_paused');
      },
    );
  });

  it('serves a capacity-off task claim without reevaluating or publishing a plan', () => {
    const { controller, device, buildPriceHorizon, readRoster } = buildExemptController();
    expect(controller.readBudgetExemptions(startMs)).toEqual(new Map());
    expect(readRoster).not.toHaveBeenCalled();
    const result = controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(),
      devices: [device], dailyBudgetSnapshot: null, nowTs: startMs,
    }, noBatteryEvStrategy);
    expect(result.admittedDevices[0].budgetExempt).toBe(true);
    const evaluations = buildPriceHorizon.mock.calls.length;
    readRoster.mockClear();

    expect(controller.readBudgetExemptions(startMs + quarterMs - 1).get('dev')).toEqual({
      startsAtMs: startMs, endsAtMs: startMs + quarterMs,
    });
    expect(buildPriceHorizon).toHaveBeenCalledTimes(evaluations);
    expect(controller.readBudgetExemptions(startMs - 1).get('dev')?.startsAtMs).toBe(startMs);
    expect(controller.readBudgetExemptions(startMs + quarterMs)).toEqual(new Map());
    expect(readRoster).toHaveBeenCalledTimes(2);
  });

  it.each(['clear', 'disable', 'replace', 'permission'] as const)(
    'invalidates the cached exemption after a task %s before another decoration', (change) => {
      const { controller, settings, device } = buildExemptController();
      controller.decorate({
        temperature: noModeTargets, storageDischargeObservations: new Map(),
        devices: [device], dailyBudgetSnapshot: null, nowTs: startMs,
      }, noBatteryEvStrategy);
      expect(controller.readBudgetExemptions(startMs + 1).has('dev')).toBe(true);
      if (change === 'clear') delete settings.objectivesByDeviceId.dev;
      if (change === 'disable') settings.objectivesByDeviceId.dev.enabled = false;
      if (change === 'replace') settings.objectivesByDeviceId.dev.deadlineAtMs += quarterMs;
      if (change === 'permission') settings.objectivesByDeviceId.dev.rescue = {};
      expect(controller.readBudgetExemptions(startMs + 2)).toEqual(new Map());
    },
  );

  it.each([
    { kind: 'override', targetC: 22 },
    { kind: 'manual_temperature_hold', manual: { targetC: 22, releasesOnPriceLevelChange: false } },
  ] as const)('withdraws admission during a $kind', (hold) => {
    // An accepted hold outranks the task: no claim, hold or lent
    // authority reaches the device, and the task itself is left as it was.
    const { controller, device, settings, hasTemperatureHold } = buildExemptController();
    controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(),
      devices: [device], dailyBudgetSnapshot: null, nowTs: startMs,
    }, noBatteryEvStrategy);
    expect(controller.readBudgetExemptions(startMs + 1).has(device.id)).toBe(true);
    hasTemperatureHold.mockReturnValue(true);
    expect(controller.readBudgetExemptions(startMs + 1)).toEqual(new Map());
    const result = controller.decorate({
      temperature: { ...noModeTargets, holds: new Map([[device.id, hold]]) }, storageDischargeObservations: new Map(),
      devices: [device], dailyBudgetSnapshot: null, nowTs: startMs,
    }, noBatteryEvStrategy);

    expect(result.admittedDevices[0]).toBe(device);
    expect(result.decisionsByDeviceId.size).toBe(0);
    expect(controller.readBudgetExemptions(startMs + 1)).toEqual(new Map());
    expect(settings.objectivesByDeviceId.dev.enabled).toBe(true);
  });

  it('never carries the last interval claim beyond the task deadline', () => {
    const { controller, device } = buildExemptController();
    controller.decorate({
      temperature: noModeTargets, storageDischargeObservations: new Map(),
      devices: [device], dailyBudgetSnapshot: null, nowTs: deadlineAtMs - 60_000,
    }, noBatteryEvStrategy);
    expect(controller.readBudgetExemptions(deadlineAtMs - 1).get('dev')?.endsAtMs).toBe(deadlineAtMs);
    expect(controller.readBudgetExemptions(deadlineAtMs)).toEqual(new Map());
  });
});
