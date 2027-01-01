import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import { noPlanServiceObservedReads } from '../helpers/observedDeviceReadsDouble';
import { buildSettingsOverviewReadModel as buildPlan } from '../../lib/plan/settingsOverviewReadModel';
import { buildPelsStatus } from '../../lib/plan/pelsStatus';
import { PriceLevel } from '../../lib/price/priceLevels';
import { buildOverviewDeviceCard, overviewReadModelWiring } from '../utils/settingsOverviewFixture';
import { CAR_DRAWS_BELOW_OFFER_REASON_TEXT, CAR_NOT_TAKING_POWER_REASON_TEXT } from '../../lib/plan/deviceStatusReasonOffers';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { buildPlanDevice, buildPlanMeta, steppedPlanDevice } from '../utils/planTestUtils';
import { executionStateFixture } from '../utils/deviceStatusFixture';
import { buildDeviceLogEntry } from '../../lib/plan/deviceOverviewLog';
import { insufficientHeadroomFixtureReason } from '../utils/deviceReasonTestUtils';
import type { SettingsOverviewReadModelDeps } from '../../lib/plan/settingsOverviewReadModel';
import type { DevicePlan, DevicePlanDevice } from '../../lib/plan/planTypes';
import type {
  AdapterUnavailableStatus, DeviceControlAdapterSnapshot, SteppedLoadProfile,
} from '../../packages/contracts/src/types';
import type { HomeBatteryCardControl } from '../../lib/observer/observedDeviceStateProjection';
import type { HomeBatteryDelivery } from '../../lib/ports/batteryControlOwner';
import { formatStepDisplayLabel } from '../../packages/shared-domain/src/steppedStepLabel';
import { formatStarvationDurationLabel } from '../../packages/shared-domain/src/planStarvation';
import {
  CAR_ASSOCIATION_SELECTED_CARS_UNPLUGGED, CAR_ASSOCIATION_TIMED_OUT,
} from '../../packages/shared-domain/src/smartTaskCopy/pendingReasons';


type SpecDeps = Omit<SettingsOverviewReadModelDeps,
  'getDeviceExecutionState' | 'dryRun' | 'nowMs' | keyof ReturnType<typeof overviewReadModelWiring>>
  & Partial<ReturnType<typeof overviewReadModelWiring>>;

const buildDeviceCard = (
  device: DevicePlanDevice,
  deps: SpecDeps,
  profile?: SteppedLoadProfile,
) => buildOverviewDeviceCard(device, { ...overviewReadModelWiring(), ...deps,
  getDeviceExecutionState: () => executionStateFixture(device), dryRun: false, nowMs: 0 }, profile);
const buildSettingsOverviewReadModel = (
  plan: Parameters<typeof buildPlan>[0],
  deps: SpecDeps,
) => buildPlan(plan, { ...overviewReadModelWiring(), ...deps, getDeviceExecutionState: (id) => {
  const device = plan?.devices.find((candidate) => candidate.id === id);
  if (!device) throw new Error('missing fixture device');
  return executionStateFixture(device);
}, dryRun: false, nowMs: plan?.generatedAtMs ?? 0 });

// The observer reads and the battery card are REQUIRED deps, so every double
// states them all. A test that cares about only one still has to say the others
// are absent — which is the point: an un-wired accessor stopped being a third way
// of saying "no reading".
const absentTemperature = {
  observed: noPlanServiceObservedReads,
  getDeviceControlAdapter: () => undefined,
  getUnusedBuiltInControl: () => 'none' as const,
  isTargetPowerControlRefused: () => false,
  isLastResortAvailable: () => false,
  getHomeBatteryCard: () => ({ kind: 'none' } as const),
};

const observedTemperature = (currentTarget: number, currentTemperature: number) => ({
  ...absentTemperature,
  observed: {
    ...noPlanServiceObservedReads,
    getObservedTemperature: () => ({
      kind: 'observed' as const,
      value: { currentTarget, currentTemperature },
    }),
  },
});

const adapterWithStatus = (status: AdapterUnavailableStatus): DeviceControlAdapterSnapshot => ({
  activationEnabled: true, unavailableStatus: status,
});

describe('settingsOverviewReadModel', () => {
  it('shows only the observed target after the final price-only instruction ends', () => {
    const device = buildPlanDevice({ deviceType: 'temperature', plannedTarget: 21, currentTarget: 27,
      currentTemperature: 20, controllable: false, currentState: 'off', currentDrawKw: 0 });
    const plan = buildSettingsOverviewReadModel({
      meta: { operatingMode: 'price_only', generation: 2, powerIsMeasured: false },
      devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [],
    }, observedTemperature(28, 20));
    const status = plan?.devices?.[0]?.status;
    expect(status).toMatchObject({
      kind: 'manual', label: 'Manual', factText: '20.0 °C · target 28 °C',
      reading: { kind: 'temperature', targetC: 28 }, reason: null,
    });
    expect(status?.targetDetail).toBeUndefined();
  });

  it('says a device only PELS may start waits for a smart task in a price-only home', () => {
    const device = buildPlanDevice({ controllable: false, commandAuthority: true, currentState: 'off',
      currentDrawKw: 0, plannedState: 'shed', shedAction: 'turn_off', startPolicyHoldActive: true,
      priceOnlyControl: 'start_policy', reason: { code: PLAN_REASON_CODES.awaitingPelsStart } });
    const plan = buildSettingsOverviewReadModel({
      meta: { operatingMode: 'price_only', generation: 2, powerIsMeasured: false },
      devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [],
    }, absentTemperature);
    expect(plan?.devices?.[0]).toMatchObject({ status: { reason: { text: 'Waiting for a smart task' } } });
    expect(plan?.devices?.[0]?.priceOnlyJob).toBeUndefined();
  });

  it('explains the recorded EV power check for both charger card variants', () => {
    const observed = { ...noPlanServiceObservedReads,
      getObservedEvChargingState: () => ({ kind: 'observed' as const, value: 'plugged_in_paused' as const }),
    };
    for (const build of [buildPlanDevice, steppedPlanDevice]) {
      const device = build({ isEvCharger: true, currentState: 'off',
        plannedState: 'shed', commandableNow: true,
        reason: insufficientHeadroomFixtureReason({ needKw: 1.4, availableKw: 0.9 }),
      });
      const checks = buildDeviceCard(device, { ...absentTemperature, observed }).status.reason?.chargingStartChecks;
      expect(checks).toMatchObject([
        { label: 'Car connected', state: 'met' },
        { label: 'Charging allowed by PELS', state: 'met' },
        { label: 'Enough power to start', state: 'waiting',
          detail: 'Needed 1.4 kW, with 0.9 kW available at the last check.' },
      ]);
    }
  });

  it.each([
    [{ code: PLAN_REASON_CODES.deferredObjectiveAvoid }, 'not_checked'],
    [{ code: PLAN_REASON_CODES.meterSilent }, 'unverified'],
  ] as const)('handles unavailable power-check evidence for %j', (reason, state) => {
    const device = buildPlanDevice({ isEvCharger: true, currentState: 'off',
      plannedState: 'shed', commandableNow: true, reason,
    });
    const checks = buildDeviceCard(device, absentTemperature).status.reason?.chargingStartChecks;
    expect(checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Car connected', state: 'unverified' }),
      expect.objectContaining({ label: 'Enough power to start', state }),
    ]));
    expect(checks).not.toContainEqual({ label: 'Charging allowed by PELS', state: 'met' });
  });

  it('keeps a recorded power comparison distinct from an unchecked start', () => {
    const build = (reason: NonNullable<Parameters<typeof buildPlanDevice>[0]>['reason']) => buildDeviceCard(buildPlanDevice({
      isEvCharger: true, currentState: 'off', plannedState: 'shed', commandableNow: true, reason,
    }), absentTemperature).status.reason?.chargingStartChecks;
    expect(build(insufficientHeadroomFixtureReason({ needKw: 1.4, availableKw: 1.395 })))
      .toContainEqual({ label: 'Enough power to start', state: 'waiting' });
    const reserved = build({ code: PLAN_REASON_CODES.reservedForStart, targetName: 'Water heater' });
    expect(reserved).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: 'Power free of other reservations', state: 'waiting' }),
    ]));
    expect(reserved).not.toContainEqual({ label: 'Enough power to start', state: 'not_checked' });
  });

  it('publishes the simulated mode target without claiming power-control authority', () => {
    const device = buildPlanDevice({ id: 'mode-heater', deviceType: 'temperature', controllable: false,
      binaryCapabilityId: undefined, currentState: 'not_applicable', plannedState: 'keep',
      currentTarget: 55, currentTemperature: 50, plannedTarget: 60, currentDrawKw: 2,
      reason: { code: PLAN_REASON_CODES.capacityControlOff },
    });
    const card = buildOverviewDeviceCard(device, {
      ...overviewReadModelWiring(), ...observedTemperature(55, 50), dryRun: true, nowMs: 0,
      getDeviceExecutionState: () => ({ ...executionStateFixture(device), targetProgress: 'unmet' }),
    });
    expect(card.controllable).toBe(false);
    expect(card.status).toMatchObject({ label: 'Running', limited: false, wouldLimit: false, canEaseOff: false,
      factText: '50.0 °C · set to 55 °C → planned 60 °C',
      reason: { text: 'Would set target to 60 °C (simulation)' },
    });
  });

  it.each([
    ['unplugged', 'Unplugged'], ['complete', 'Not charging'],
  ] as const)('presents a denied %s session as idle without a stale hold or expected draw', (_session, fact) => {
    for (const stepped of [false, true]) {
      for (const dryRun of [false, true]) {
        const createDevice = stepped ? steppedPlanDevice : buildPlanDevice;
        const device = createDevice({ id: 'ev-1', isEvCharger: true, available: false, controllable: false,
          currentState: 'off', plannedState: 'inactive',
          reason: { code: PLAN_REASON_CODES.inactive, detail: 'device unavailable' } });
        const card = buildOverviewDeviceCard(device, { ...overviewReadModelWiring(), ...absentTemperature,
          dryRun, nowMs: 0, getDeviceExecutionState: () => executionStateFixture(device),
          hasStandingCommandGrant: () => true,
          getDeviceControlAdapter: () => adapterWithStatus({ kind: 'idle', factText: fact, reasonText: null }),
        });
        expect(card.available).toBe(false);
        expect(card.status).toMatchObject({ kind: 'idle', tone: 'idle', label: 'Idle', factText: fact,
          reason: null, powerText: null, rail: null, limited: false, wouldLimit: false,
          canEaseOff: false, holdCause: null });
        expect(buildDeviceLogEntry(card, 1_000)).toMatchObject({
          stateMsg: 'Idle', stateKind: 'idle', usageMsg: fact, statusMsg: '',
        });
      }
    }
  });

  const LADDER = { steps: [{ id: 'off', planningPowerW: 0 }, { id: '6a', planningPowerW: 1_380 },
    { id: '16a', planningPowerW: 3_680 }] };

  it('says a started charger’s car takes no power, unless PELS is limiting it', () => {
    const build = (plan: Parameters<typeof buildPlanDevice>[0], carNotTakingPower: boolean,
      deps: Partial<SpecDeps> = {}) => buildDeviceCard(
      buildPlanDevice({ isEvCharger: true, currentState: 'on', plannedState: 'keep', ...plan }),
      { ...absentTemperature, isCarNotTakingPower: () => carNotTakingPower, ...deps },
    ).status.reason?.text;
    expect(build({}, true)).toBe(CAR_NOT_TAKING_POWER_REASON_TEXT);
    expect(build({}, true, { getCarIdentificationState: () => 'timed_out' })).toBe(CAR_ASSOCIATION_TIMED_OUT);
    expect(build({}, false)).not.toBe(CAR_NOT_TAKING_POWER_REASON_TEXT);
    // The wait to raise a current the car does not take gives way to what the owner can do.
    const waitingToIncrease = { reason: { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 193 },
      controlModel: 'stepped_load', steppedLoadProfile: LADDER, reportedStepId: '6a', selectedStepId: '6a',
      desiredStepId: '6a', steppedStepUpHold: true } as Parameters<typeof buildPlanDevice>[0];
    expect(build(waitingToIncrease, false)).toContain('Waiting to increase');
    expect(build(waitingToIncrease, true)).toBe(CAR_NOT_TAKING_POWER_REASON_TEXT);
    expect(build(waitingToIncrease, true, { getCarIdentificationState: () => 'timed_out' })).toBe(CAR_ASSOCIATION_TIMED_OUT);
    expect(build({ currentState: 'off', plannedState: 'shed',
      reason: { code: PLAN_REASON_CODES.capacity } }, true)).not.toBe(CAR_NOT_TAKING_POWER_REASON_TEXT);
  });

  it('says a charging car draws less than it is offered, when the card has nothing else to say', () => {
    const build = (plan: Parameters<typeof buildPlanDevice>[0], isCarNotTakingPower = false) => buildDeviceCard(
      buildPlanDevice({ isEvCharger: true, currentState: 'on', plannedState: 'keep', ...plan }),
      { ...absentTemperature, isCarDrawingBelowOffer: () => true, isCarNotTakingPower: () => isCarNotTakingPower },
    ).status.reason?.text;
    expect(build({})).toBe(CAR_DRAWS_BELOW_OFFER_REASON_TEXT);
    expect(build({}, true)).toBe(CAR_NOT_TAKING_POWER_REASON_TEXT);
    expect(build({ reason: { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 193 },
      controlModel: 'stepped_load', steppedLoadProfile: LADDER, reportedStepId: '6a', selectedStepId: '6a',
      desiredStepId: '6a', steppedStepUpHold: true } as Parameters<typeof buildPlanDevice>[0])).toContain('Waiting to increase');
  });

  it('explains the owner’s control setting when there is no authority or standing grant', () => {
    const device = buildPlanDevice({ isEvCharger: true, available: false, controllable: false, currentState: 'off' });
    const card = buildDeviceCard(device, { ...absentTemperature,
      hasStandingCommandGrant: () => false,
      getDeviceControlAdapter: () => adapterWithStatus({ kind: 'idle', factText: null,
        reasonText: 'The car is unplugged' }),
    });
    expect(card.status).toMatchObject({ kind: 'manual', reason: { text: 'Power-limit control is off' } });
  });

  it('does not turn a session that ended into a hold through a latched starvation or plan reason', () => {
    const device = steppedPlanDevice({ isEvCharger: true, available: false,
      currentState: 'off', plannedState: 'shed', reason: { code: PLAN_REASON_CODES.capacity } });
    const card = buildDeviceCard(device, { ...absentTemperature,
      getOverviewStarvation: () => ({ isStarved: true, accumulatedMs: 60_000 }),
      getDeviceControlAdapter: () => adapterWithStatus({ kind: 'idle', factText: 'Unplugged', reasonText: null }),
    });
    expect(card.status).toMatchObject({ kind: 'idle', limited: false, reason: null });
  });

  it('names a no-power session without a retained unplugged fact or an invented cause', () => {
    const device = steppedPlanDevice({ isEvCharger: true, available: false, currentState: 'off' });
    const card = buildDeviceCard(device, { ...absentTemperature,
      observed: { ...noPlanServiceObservedReads,
        getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_out' }),
      },
      getDeviceControlAdapter: () => adapterWithStatus({ kind: 'unavailable', factText: null,
        reasonText: 'The charger is not supplying power' }),
    });
    expect(card.status).toMatchObject({ kind: 'unavailable', tone: 'warning', factText: null,
      reason: { text: 'The charger is not supplying power' }, limited: false });
  });

  it('names the switch a car needs instead of calling a charging car unavailable', () => {
    const device = steppedPlanDevice({ isEvCharger: true, available: false, currentState: 'on' });
    const reasonText = 'Turn on “Control charging through this car” to let PELS control charging';
    const card = buildDeviceCard(device, { ...absentTemperature,
      observed: { ...noPlanServiceObservedReads,
        getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_in_charging' }),
      },
      getDeviceControlAdapter: () => adapterWithStatus({ kind: 'manual', factText: null, reasonText }),
    });
    expect(card.status).toMatchObject({ kind: 'manual', label: 'Manual', factText: null,
      reason: { text: reasonText }, limited: false });
  });

  it('uses the live adapter status instead of an idle status retained by the plan', () => {
    const device = steppedPlanDevice({ isEvCharger: true, available: false, currentState: 'off' });
    device.controlAdapter = adapterWithStatus({ kind: 'idle', factText: 'Unplugged', reasonText: null });
    const card = buildDeviceCard(device, { ...absentTemperature,
      observed: { ...noPlanServiceObservedReads,
        getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_out' }),
      },
      getDeviceControlAdapter: () => adapterWithStatus({ kind: 'unavailable', factText: null, reasonText: null }),
    });
    expect(card.status).toMatchObject({ kind: 'unavailable', tone: 'warning', reason: null, factText: null });
  });

  it('projects capacity and effective hour budgets for settings overview', () => {
    const device = buildPlanDevice({
      reason: { code: PLAN_REASON_CODES.keep, detail: null },
    });

    const readModel = buildSettingsOverviewReadModel({
      meta: buildPlanMeta({
        totalKw: 0.6,
        softLimitKw: 4.54,
        dailySoftLimitKw: 4.54,
        budgetPaceKw: 1.46,
        projectedExemptKw: 3.08,
        headroomKw: 3.94,
        usedKWh: 0.02,
        budgetKWh: 9.5,
        capacityLimitKw: 5,
        dailyBudgetHourKWh: 12}),
      devices: [device],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }, absentTemperature);

    // Only what the wire still carries. The inputs above are planner-meta
    // fields; most of them stopped crossing to the settings UI once the wire
    // shape dropped everything no consumer read.
    expect(readModel?.meta).toMatchObject({
      softLimitKw: 4.5,
      budgetPaceKw: 1.4,
      projectedExemptKw: 3.1,
      // The subject of this test: the effective hour budget is the tighter of
      // the capacity budget (9.5) and the daily allocation (12). Its two inputs
      // stay local to the read model and are deliberately not on the wire.
      hourBudgetKWh: 9.5,
    });
  });

  it('publishes the planner\'s one over-cap verdict, the same the status blob carries, near the boundary', () => {
    // 2.50 kWh + 5.04 kW × 30 min = 5.02 kWh, past a 5 kWh hour. The wire rounds
    // the draw to 5.0 kW, from which a projection would land at exactly 5.00 kWh
    // and hold the step; the verdict is decided on the unrounded figures, once,
    // and both the headroom widget's status and the hero's snapshot read it.
    const meta = buildPlanMeta({ totalKw: 5.04, usedKWh: 2.5, minutesRemaining: 30, hardCapLimitKw: 5 });
    const plan = { meta, devices: [], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] };
    const status = buildPelsStatus(plan, PriceLevel.NORMAL, 0, false);
    const wire = buildSettingsOverviewReadModel(plan, absentTemperature)?.meta;

    expect(status.projectedOverHardCap).toBe(true);
    expect(wire).toMatchObject({
      totalKw: 5,
      capacityPeriodProjection: { kind: 'projected', projectedKWh: expect.closeTo(5.02, 9), overHardCap: true },
    });
  });

  it('publishes no trajectory, and the status no verdict, while the period is only partly observed', () => {
    const meta = buildPlanMeta({ capacityPeriodCoverageComplete: false });
    const plan = { meta, devices: [], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] };
    expect(buildPelsStatus(plan, PriceLevel.NORMAL, 0, false).projectedOverHardCap).toBeUndefined();
    expect(buildSettingsOverviewReadModel(plan, absentTemperature)?.meta)
      .toMatchObject({ capacityPeriodProjection: { kind: 'none' } });
  });

  it('does not ship meta fields nothing renders', () => {
    // Pins the wire shape itself. The read model used to `...spread` the whole
    // planner meta, so half the payload was fields no consumer read — and
    // deleting one from the DTO did not stop it being emitted, because a spread
    // bypasses excess-property checking. The producer lists fields explicitly
    // now; this is the runtime half of that guarantee.
    const readModel = buildSettingsOverviewReadModel({
      meta: buildPlanMeta({
        totalKw: 0.6,
        softLimitKw: 4.54,
        dailySoftLimitKw: 4.54,
        headroomKw: 3.94,
        usedKWh: 0.02,
        budgetKWh: 9.5,
        capacityLimitKw: 5,
        dailyBudgetHourKWh: 12,
        capacityShortfall: false,
        dailyBudgetExceeded: false}),
      devices: [buildPlanDevice({ reason: { code: PLAN_REASON_CODES.keep, detail: null } })],
    } as never, absentTemperature);

    for (const dead of [
      'dailySoftLimitKw', 'powerNowKw', 'hasLivePowerSample', 'powerSampleAgeMs',
      'capacityShortfall', 'shortfallBudgetThresholdKw', 'shortfallBudgetHeadroomKw',
      'hardCapHeadroomKw', 'hourlyBudgetExhausted', 'budgetKWh', 'capacityHourBudgetKWh',
      'capacityLimitKw', 'dailyBudgetRemainingKWh', 'dailyBudgetExceeded', 'dailyBudgetHourKWh',
    ]) {
      expect(readModel?.meta).not.toHaveProperty(dead);
    }
  });

  it('excludes auto-tracked observe-only role devices (battery / solar) from the overview devices', () => {
    const keepReason = { code: PLAN_REASON_CODES.keep, detail: null } as const;
    const heater = buildPlanDevice({ id: 'heater', reason: keepReason });
    const battery = buildPlanDevice({ id: 'home-battery', isBatteryOrSolar: true, reason: keepReason });
    const solar = buildPlanDevice({ id: 'solar', isBatteryOrSolar: true, reason: keepReason });

    const readModel = buildSettingsOverviewReadModel({
      meta: buildPlanMeta({
        totalKw: 0.6,
        softLimitKw: 4.5,
        headroomKw: 3.9,
        usedKWh: 0.02,
        budgetKWh: 9.5,
        capacityLimitKw: 5,
        dailyBudgetHourKWh: 12}),
      devices: [heater, battery, solar],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }, absentTemperature);

    const ids = (readModel?.devices ?? []).map((d) => d.id);
    expect(ids).toContain('heater');
    expect(ids).not.toContain('home-battery');
    expect(ids).not.toContain('solar');
    expect(readModel?.devices).toHaveLength(1);
  });

  it('uses daily budget allocation as the effective hour budget when tighter', () => {
    const device = buildPlanDevice({
      reason: { code: PLAN_REASON_CODES.keep, detail: null },
    });

    const readModel = buildSettingsOverviewReadModel({
      meta: buildPlanMeta({
        totalKw: 0.6,
        softLimitKw: 4.54,
        headroomKw: 3.94,
        usedKWh: 0.02,
        budgetKWh: 9.5,
        capacityLimitKw: 5,
        dailyBudgetHourKWh: 4.25}),
      devices: [device],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }, absentTemperature);

    // The daily allocation (4.25) is tighter than the capacity budget (9.5), so
    // it wins. Both inputs stay local to the read model — only the resolved
    // effective budget crosses to the settings UI.
    expect(readModel?.meta?.hourBudgetKWh).toBe(4.25);
  });

  it('exposes resolved presentation without control axes, targets or plan reasons', () => {
    const device = steppedPlanDevice({ reportedStepId: 'low', desiredStepId: 'max', stepCommandStatus: 'pending' });
    const wire = buildDeviceCard(device, absentTemperature);
    expect(wire.status.cardKind).toBe('stepped');
    expect(wire.status.rail?.activeIndex).toBe(1);
    for (const key of ['currentState', 'plannedState', 'reason', 'stateKind', 'stateTone',
      'binaryCommandPending', 'pendingTargetCommand', 'steppedLoad', 'temperature',
      'reportedStepId', 'selectedStepId', 'desiredStepId', 'targetStepId', 'steppedLoadProfile',
      'shedAction', 'shedTemperature', 'evChargingState', 'carChargingState', 'idleClassification', 'execution']) {
      expect(wire).not.toHaveProperty(key);
    }
  });

  it('does not expose a selected fallback as observed rail position', () => {
    const device = steppedPlanDevice({ reportedStepId: undefined, selectedStepId: 'medium', desiredStepId: 'max' });
    expect(buildDeviceCard(device, absentTemperature).status.rail?.activeIndex).toBeNull();
  });

  it.each([
    { code: PLAN_REASON_CODES.capacity, dryRun: false },
    { code: PLAN_REASON_CODES.dailyBudget, dryRun: false },
    { code: PLAN_REASON_CODES.capacity, dryRun: true },
    { code: PLAN_REASON_CODES.dailyBudget, dryRun: true },
  ])('explains a settled $code step hold in simulation=$dryRun', ({ code, dryRun }) => {
    const device = steppedPlanDevice({
      plannedState: 'shed', currentState: 'on', currentDrawKw: 1.25,
      reportedStepId: 'low', selectedStepId: 'low', desiredStepId: 'low',
      reason: { code, shortfallKw: 0.9 },
    });
    const wire = buildOverviewDeviceCard(device, {
      ...overviewReadModelWiring(),
      ...absentTemperature, dryRun, nowMs: 0,
      getDeviceExecutionState: () => executionStateFixture(device),
    });

    expect(wire.status.kind).toBe(dryRun ? 'active' : 'held');
    expect(wire.status.reason?.text).toBe(dryRun
      ? 'Would be waiting to increase (simulation)'
      : 'Waiting to increase');
  });

  // Report 2026-10-28-diag-niro-charge-not-starting: the fairness rule cut a charger
  // to its lowest step while a heater was limited. The card said "6.0 kW more
  // needed" at the cut (its way back to the top step, not the house's overshoot),
  // then "Waiting after limiting a device" or nothing, and named the rule only on
  // a cycle where a restore was tried. It now states the rule for as long as it holds.
  it.each([
    {
      when: 'on the cut cycle, once the charger reports the low step',
      fields: { plannedState: 'shed', reportedStepId: 'low', selectedStepId: 'low',
        reason: { code: PLAN_REASON_CODES.capacity, shortfallKw: 6 } },
    },
    {
      when: 'during the shed cooldown',
      fields: { plannedState: 'shed', reportedStepId: 'low', selectedStepId: 'low',
        reason: { code: PLAN_REASON_CODES.cooldownShedding, remainingSec: 42 } },
    },
    {
      when: 'running at the low step',
      fields: { plannedState: 'keep', reportedStepId: 'low', selectedStepId: 'low',
        reason: { code: PLAN_REASON_CODES.keep, detail: null } },
    },
  ] as const)('states the stepped fairness hold $when', ({ fields }) => {
    const device = steppedPlanDevice({
      isEvCharger: true, currentState: 'on', currentDrawKw: 1.25, desiredStepId: 'low',
      ...fields,
      steppedFairnessHold: { limitedDeviceCount: 2 },
    });
    const wire = buildDeviceCard(device, absentTemperature);

    expect(wire.status.reason?.text).toBe(
      `Holding at ${formatStepDisplayLabel('low')} — cannot increase while 2 devices are limited`,
    );
    expect(wire.status.reason?.countdown).toBeUndefined();
  });

  describe('a running stepped device PELS keeps below its top step for lack of room', () => {
    const heldHeater = (overrides: Partial<DevicePlanDevice> = {}) => steppedPlanDevice({
      currentState: 'on', currentDrawKw: 1.3, plannedState: 'keep',
      reportedStepId: 'low', selectedStepId: 'low', desiredStepId: 'low', lastDesiredStepId: 'low',
      reason: { code: PLAN_REASON_CODES.keep, detail: null },
      steppedStepUpHold: true,
      ...overrides,
    });

    it.each([
      { code: 'keep', reason: { code: PLAN_REASON_CODES.keep, detail: null } as const },
      { code: 'insufficientHeadroom', reason: insufficientHeadroomFixtureReason({ needKw: 0.7, availableKw: 0.2 }) },
    ])('reads held and waiting to increase under $code', ({ reason }) => {
      const { status } = buildDeviceCard(heldHeater({ reason }), absentTemperature);

      expect(status.label).toBe(`Limited · ${formatStepDisplayLabel('low')}`);
      expect(status.limited).toBe(true);
      expect(status.reason?.text).toBe('Waiting to increase');
      expect(status.reason?.countdown).toBeUndefined();
    });

    it('states the elapsed hold once the device is held back', () => {
      const wire = buildDeviceCard(heldHeater(), {
        ...absentTemperature,
        getOverviewStarvation: () => ({ isStarved: true, accumulatedMs: 2 * 60 * 60 * 1000 }),
      });

      expect(wire.status.reason?.text).toBe(`Held ${formatStarvationDurationLabel(2 * 60 * 60 * 1000)}`);
    });

    it('reads running with no line without the stamp', () => {
      const { status } = buildDeviceCard(heldHeater({ steppedStepUpHold: undefined }), absentTemperature);

      expect(status.label).toBe('Running');
      expect(status.limited).toBe(false);
      expect(status.reason).toBeNull();
    });
  });

  it('says the charger is reducing while it moves down to the held step', () => {
    const device = steppedPlanDevice({
      isEvCharger: true, currentState: 'on', currentDrawKw: 3, plannedState: 'shed',
      reportedStepId: 'max', selectedStepId: 'max', desiredStepId: 'low', stepCommandStatus: 'pending',
      reason: { code: PLAN_REASON_CODES.capacity, shortfallKw: 6 },
      steppedFairnessHold: { limitedDeviceCount: 2 },
    });

    expect(buildDeviceCard(device, absentTemperature).status.reason?.text)
      .toBe(`Reducing to ${formatStepDisplayLabel('low')}`);
  });

  it('reads a device settled at the step the fairness rule keeps it on as limited there', () => {
    const device = steppedPlanDevice({
      currentState: 'on', currentDrawKw: 1.25, plannedState: 'keep',
      reportedStepId: 'low', selectedStepId: 'low', desiredStepId: 'low', lastDesiredStepId: 'low',
      reason: { code: PLAN_REASON_CODES.keep, detail: null },
      steppedFairnessHold: { limitedDeviceCount: 1 },
      steppedStepUpHold: true,
    });
    const { status } = buildDeviceCard(device, absentTemperature);

    expect(status.label).toBe(`Limited · ${formatStepDisplayLabel('low')}`);
    expect(status.reason?.text).toBe(
      `Holding at ${formatStepDisplayLabel('low')} — cannot increase while 1 device is limited`,
    );
  });

  it('keeps the elapsed hold on a held-back device the fairness rule holds', () => {
    const device = steppedPlanDevice({
      currentState: 'on', currentDrawKw: 1.25, plannedState: 'keep',
      reportedStepId: 'low', selectedStepId: 'low', desiredStepId: 'low',
      reason: { code: PLAN_REASON_CODES.keep, detail: null },
      steppedFairnessHold: { limitedDeviceCount: 2 },
    });
    const wire = buildDeviceCard(device, {
      ...absentTemperature,
      getOverviewStarvation: () => ({ isStarved: true, accumulatedMs: 2 * 60 * 60 * 1000 }),
    });

    expect(wire.status.reason?.text).toBe(
      `Held ${formatStarvationDurationLabel(2 * 60 * 60 * 1000)} — cannot increase while 2 devices are limited`,
    );
  });

  it('keeps a settled stepped hold ahead of the car waiting explanation', () => {
    const device = steppedPlanDevice({
      isEvCharger: true, plannedState: 'shed', currentState: 'on',
      reportedStepId: 'low', selectedStepId: 'low', desiredStepId: 'low',
      reason: { code: PLAN_REASON_CODES.capacity },
    });
    const wire = buildDeviceCard(device, {
      ...absentTemperature,
      observed: { ...noPlanServiceObservedReads, getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_in' }) },
    });

    expect(wire.status.reason?.text).toBe('Waiting to resume');
  });

  it('uses executor-owned step-only restoration and pending movement in presentation', () => {
    const device = steppedPlanDevice({ binaryCapabilityId: undefined, currentState: 'off',
      reportedStepId: 'off', selectedStepId: 'off', desiredStepId: 'low', plannedState: 'keep' });
    const wire = buildOverviewDeviceCard(device, {
      ...overviewReadModelWiring(),
      ...absentTemperature, dryRun: false, nowMs: 0,
      getDeviceExecutionState: () => ({ ...executionStateFixture(device), desiredBinary: null,
        resumeExpected: true, steppedTransitionPending: true }),
    });
    expect(wire.status).toMatchObject({ kind: 'resuming', label: 'Resuming',
      reason: { text: 'Turning on to Low' } });
  });

  it('does not present a pending EV probe rung outside the confirmed ladder as turning off', () => {
    // A probe asks for the rung above the confirmed ladder; the card is given the
    // confirmed ladder, so the probe target is not one of its steps. Show where
    // the charger is, not a turn-off it never received.
    const device = steppedPlanDevice({ isEvCharger: true, currentState: 'on', plannedState: 'keep',
      reportedStepId: 'medium', selectedStepId: 'max', desiredStepId: 'max', stepCommandStatus: 'pending' });
    const confirmed = { steps: device.steppedLoadProfile.steps.filter((step) => step.id !== 'max') };
    const wire = buildOverviewDeviceCard(device, {
      ...overviewReadModelWiring(),
      ...absentTemperature, dryRun: false, nowMs: 0,
      getDeviceExecutionState: () => executionStateFixture(device),
    }, confirmed);

    expect(wire.status.kind).toBe('active');
    expect(wire.status.reason).toBeNull();
    expect(wire.status.rail).toEqual({
      labels: confirmed.steps.map((step) => formatStepDisplayLabel(step.id)),
      activeIndex: confirmed.steps.findIndex((step) => step.id === 'medium'),
    });
  });

  it('names what carries the level back when step commands keep going unconfirmed', () => {
    // A Flow that never reports the level back leaves the card saying "Increasing
    // to Max" for as long as PELS keeps asking. Say what to check instead.
    const flowBacked = steppedPlanDevice({ currentState: 'on', plannedState: 'keep',
      reportedStepId: 'low', selectedStepId: 'low', desiredStepId: 'max', stepCommandStatus: 'pending' });
    const unanswered = (device: DevicePlanDevice, dryRun = false, unused: 'none' | 'held_by_flow' | 'not_set_up' = 'none') => buildOverviewDeviceCard(device, {
      ...overviewReadModelWiring(),
      ...absentTemperature, dryRun, nowMs: 0,
      getUnusedBuiltInControl: () => unused,
      isTargetPowerControlRefused: () => false,
      isLastResortAvailable: () => false,
      getDeviceExecutionState: () => ({ ...executionStateFixture(device), stepProgress: 'pending',
        steppedTransitionPending: true, stepCommandUnanswered: true }),
    }).status.reason?.text;
    expect(unanswered(flowBacked)).toBe('Level change not confirmed — check the Flows that set and report the level');

    const builtIn = { ...flowBacked, controlAdapter: {
      activationEnabled: false,
      currentControl: 'built_in' as const,
    } };
    expect(unanswered(builtIn)).toBe('Level change not confirmed by the device');
    // A Flow holding built-in control back routes the levels through Flows; built-in
    // control reads the level from the device, so point there, not at a report-back Flow.
    expect(unanswered(flowBacked, false, 'held_by_flow'))
      .toBe('Level change not confirmed — disable your Flow to use built-in control');
    // A charger with neither built-in control nor a current-setting Flow has no
    // Flow to check: nothing applies the level until its setup is finished.
    expect(unanswered(flowBacked, false, 'not_set_up'))
      .toBe('Level change not applied — finish Charging current setup');
    // Simulation sends no commands, so there is nothing for it to say.
    expect(unanswered(flowBacked, true)).not.toContain('Level change not confirmed');
  });

  it('shows binary restore movement even when a stepped device already reports its desired step', () => {
    const device = steppedPlanDevice({ currentState: 'off', reportedStepId: 'low',
      selectedStepId: 'low', desiredStepId: 'low', plannedState: 'keep' });
    const wire = buildOverviewDeviceCard(device, {
      ...overviewReadModelWiring(),
      ...absentTemperature, dryRun: false, nowMs: 0,
      getDeviceExecutionState: () => ({ ...executionStateFixture(device), binaryProgress: 'pending',
        stepProgress: 'settled', resumeExpected: true, steppedTransitionPending: true }),
    });
    expect(wire.status).toMatchObject({ kind: 'resuming', reason: { text: 'Turning on to Low' } });
  });

  it.each(['unavailable', 'manual'] as const)('suppresses stale idle guidance when %s', (kind) => {
    const device = buildPlanDevice({ available: kind !== 'unavailable', controllable: kind !== 'manual' });
    const wire = buildDeviceCard(device, {
      ...absentTemperature,
      getIdleClassification: () => 'unresponsive',
    });
    expect(wire.status.kind).toBe(kind);
    expect(wire.status.reason).toEqual({ text: kind === 'manual' ? 'Power-limit control is off' : 'Homey reports this device unavailable' });
  });

  it('says a Manual card has no power reading when the owner granted Power-limit control', () => {
    // Authority also takes a power reading, so this card is Manual with the toggle on.
    const device = buildPlanDevice({ controllable: false, unmetered: true });
    const card = (granted: boolean) => buildDeviceCard(device, {
      ...absentTemperature, hasStandingCommandGrant: () => granted,
    }).status;
    expect(card(true)).toMatchObject({ kind: 'manual', reason: { text: 'No power reading from this device' } });
    expect(card(false)).toMatchObject({ kind: 'manual', reason: { text: 'Power-limit control is off' } });
  });

  it('warns when a driven thermostat needs a reading for enabled Power-limit control', () => {
    const thermostat = {
      id: 'mode-heater', deviceType: 'temperature', controllable: false,
      binaryCapabilityId: undefined, currentState: 'not_applicable', plannedState: 'keep',
      currentTarget: 22, currentTemperature: 20, plannedTarget: 22,
      reason: { code: PLAN_REASON_CODES.capacityControlOff },
    } as const;
    const unmetered = buildPlanDevice({ ...thermostat, unmetered: true });
    const deps = { ...observedTemperature(22, 20), hasStandingCommandGrant: () => true,
      isCapacityControlEnabled: () => true };
    expect(buildDeviceCard(unmetered, deps).status).toMatchObject({
      label: 'Running', powerText: null, reason: null, powerLimitingNeedsReading: true,
    });
    const taskWithAuthority = buildPlanDevice({ ...thermostat, unmetered: true, controllable: true });
    expect(buildDeviceCard(taskWithAuthority, deps).status.powerLimitingNeedsReading).toBe(true);

    const zeroWatts = buildPlanDevice({ ...thermostat, controllable: true, currentDrawKw: 0 });
    expect(buildDeviceCard(zeroWatts, deps).status.powerLimitingNeedsReading).toBeUndefined();
    expect(buildDeviceCard(unmetered, { ...deps, isCapacityControlEnabled: () => false })
      .status.powerLimitingNeedsReading).toBeUndefined();
    expect(buildDeviceCard(unmetered, {
      ...deps, getDevicePowerSetupRequirement: () => ({ kind: 'homey_energy' }),
    })
      .status.powerLimitingNeedsReading).toBeUndefined();
    expect(buildDeviceCard({ ...unmetered, available: false }, deps)
      .status.powerLimitingNeedsReading).toBeUndefined();
  });

  it('asks an unmetered device for a reading only while Power-limit control is on', () => {
    const device = buildPlanDevice({ controllable: false, unmetered: true });
    const homeyEnergy = { ...absentTemperature, getDevicePowerSetupRequirement: () => ({ kind: 'homey_energy' as const }) };
    expect(buildDeviceCard(device, homeyEnergy).status).toMatchObject({
      kind: 'manual', powerText: null, reason: { text: 'Power-limit control is off' },
    });
    const granted = { ...homeyEnergy, hasStandingCommandGrant: () => true, isCapacityControlEnabled: () => true };
    expect(buildDeviceCard(device, granted).status).toMatchObject({
      kind: 'manual', powerText: null, reason: { tone: 'warning', offersHomeyEnergySetup: true },
    });
    expect(buildDeviceCard(device, { ...granted, isLastResortAvailable: () => true }).status.reason).toEqual({
      text: 'No power reading. Set a Maximum power under Power to limit it as a last resort.', tone: 'warning',
    });
  });

  it.each([
    [{ kind: 'metering_socket', socketName: ' Metering socket ' },
      'Waiting for a power reading from Metering socket. Check the socket in Homey.'],
    [{ kind: 'metering_socket', socketName: ' ' },
      'Waiting for a power reading from the assigned metering socket. Check the socket in Homey.'],
    [{ kind: 'metering_socket_unavailable' },
      'Metering socket unavailable. Choose another power source under Power.'],
  ] as const)('guides a Manual card to its assigned socket (%o)', (requirement, text) => {
    const device = buildPlanDevice({ controllable: false, unmetered: true });
    const { status } = buildDeviceCard(device, {
      ...absentTemperature, getDevicePowerSetupRequirement: () => requirement,
    });
    expect(status).toMatchObject({ kind: 'manual', powerText: null });
    expect(status.reason).toEqual({ text, tone: 'warning' });
  });

  it('calls a charger a charger before it has reported any plug-state', () => {
    const device = buildPlanDevice({
      id: 'ev-1',
      isEvCharger: true,
      binaryCapabilityId: 'evcharger_charging',
    });

    const read = buildDeviceCard(device, absentTemperature);
    expect(read.isEvCharger).toBe(true);
    // …and still reports no plug-state, which is the honest half of the answer.
    expect(read).not.toHaveProperty('evChargingState');
  });

  it('does not call a non-charger a charger just because it reported something', () => {
    const device = buildPlanDevice({ id: 'heater-1' });
    expect(buildDeviceCard(device, {
      ...absentTemperature,
      observed: { ...noPlanServiceObservedReads, getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_in' } as const) },
    }).isEvCharger).toBe(false);
  });

  it('surfaces the EV battery reading so the card can show it beside the level', () => {
    const device = buildPlanDevice({ id: 'ev-1', binaryCapabilityId: 'evcharger_charging' });

    // Sourced from the OBSERVER, which owns the reading — the plan device carries
    // the boost decision, never the level it was made from. The observer has
    // already projected away its own session bookkeeping, so the read model
    // re-shapes nothing (`notes/ev-soc-layering.md`). The level still comes from
    // the producer's fixture so this cannot drift from a shape it can emit.
    expect(buildDeviceCard(device, {
      ...absentTemperature,
      observed: {
        ...noPlanServiceObservedReads,
        getObservedStateOfCharge: () => ({
          kind: 'observed' as const,
          value: {
            level: stateOfChargeFixture({
              percent: 64, observedAtMs: 1_000, sessionStartedAtMs: 500,
            }).level,
          },
        }),
      },
    }).stateOfCharge).toEqual({ level: { kind: 'known', percent: 64, observedAtMs: 1_000, carId: null } });

    // An ABSENT read shows nothing. Distinct from a present read whose `level`
    // says there is none: that one is a statement about a charger that does
    // report, and it reaches the card as `stateOfCharge` with an unavailable
    // level rather than as no reading at all.
    expect(buildDeviceCard(device, absentTemperature).stateOfCharge).toBeUndefined();
  });

  it('emits no battery reading for a device that has none', () => {
    const device = buildPlanDevice({ id: 'heater-1' });
    expect(buildDeviceCard(device, absentTemperature).stateOfCharge).toBeUndefined();
  });

  it('includes the observer battery percentage in the complete stepped charger fact', () => {
    const device = steppedPlanDevice({ id: 'ev-1', isEvCharger: true,
      binaryCapabilityId: 'evcharger_charging', currentState: 'on', reportedStepId: 'low' });
    const getObservedStateOfCharge = vi.fn(() => ({ kind: 'observed' as const,
      value: { level: stateOfChargeFixture({ percent: 64, observedAtMs: 1_000 }).level } }));
    const wire = buildDeviceCard(device, {
      ...absentTemperature,
      observed: {
        ...noPlanServiceObservedReads, getObservedStateOfCharge,
        getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_in_charging' } as const),
      },
    });
    expect(wire.status.factText).toBe('Charging · 64 % · level Low');
    expect(getObservedStateOfCharge).toHaveBeenCalledTimes(1);
    expect(buildDeviceCard(device, absentTemperature).status.factText).toBe('Level Low');
  });

  it.each([
    ['a charger with power-limit control off', { controllable: false }, 'Unplugged · Level Low', 'Power-limit control is off'],
    // The held charger's state word names its level ("Limited · Low"), so its
    // fact line keeps only the exception.
    ['a charger PELS holds at a lower level', { plannedState: 'shed' as const,
      reason: { code: PLAN_REASON_CODES.capacity } }, 'Unplugged', 'Waiting to resume'],
  ])('keeps the charger exception in the fact line for %s', (_case, overrides, factText, reasonText) => {
    const device = steppedPlanDevice({ id: 'ev-1', isEvCharger: true, currentState: 'on',
      reportedStepId: 'low', selectedStepId: 'low', desiredStepId: 'low', ...overrides });
    const wire = buildDeviceCard(device, {
      ...absentTemperature,
      observed: { ...noPlanServiceObservedReads, getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_out' } as const) },
    });
    expect(wire.status.factText).toBe(factText);
    expect(wire.status.reason?.text ?? null).toBe(reasonText);
  });

  it.each([
    // `Off` already says it; the idle "Not charging" would only restate it.
    ['an off charger', {}, 'off', null],
    // Under `Manual` nothing else names the plug state, so the fact stays.
    ['a manual charger', { controllable: false }, 'manual', 'Not charging'],
  ])('words a plugged-in, idle %s', (_case, overrides, kind, factText) => {
    // Switched off and nothing will start it: the plan does not resume it.
    const device = steppedPlanDevice({ id: 'ev-1', isEvCharger: true, currentState: 'off',
      plannedState: 'inactive', reportedStepId: 'off', selectedStepId: 'off', desiredStepId: 'off', ...overrides });
    const wire = buildDeviceCard(device, {
      ...absentTemperature,
      observed: { ...noPlanServiceObservedReads, getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_in' } as const) },
    });
    expect(wire.status.kind).toBe(kind);
    expect(wire.status.factText).toBe(factText);
  });

  it.each([
    ['charging', 'plugged_in_charging', 'on', 'Charging · no battery level · level Low'],
    ['connected but not charging', 'plugged_in', 'on', 'Waiting for car · no battery level · Level Low'],
    ['switched off', 'plugged_in', 'off', 'No battery level'],
  ] as const)('says a %s charger identifying its car has no battery level, in its place', (
    _case, evChargingState, currentState, factText,
  ) => {
    const off = currentState === 'off';
    const device = steppedPlanDevice({ id: 'ev-1', isEvCharger: true, currentState,
      binaryCapabilityId: 'evcharger_charging', reportedStepId: off ? 'off' : 'low',
      ...(off ? { plannedState: 'inactive' as const, selectedStepId: 'off', desiredStepId: 'off' } : {}) });
    const wire = buildDeviceCard(device, {
      ...absentTemperature,
      observed: { ...noPlanServiceObservedReads, getObservedEvChargingState: () => ({ kind: 'observed', value: evChargingState } as const) },
      getCarIdentificationState: () => 'waiting',
    });
    expect(wire.status.factText).toBe(factText);
  });

  it.each([
    ['waiting', true, 'Waiting for battery level', true, undefined],
    ['selected_cars_unplugged', true, CAR_ASSOCIATION_SELECTED_CARS_UNPLUGGED, true, undefined],
    ['timed_out', true, CAR_ASSOCIATION_TIMED_OUT, true, 'warning'],
    ['not_waiting', true, 'Waiting for battery level. Check the car’s battery reading in Homey.', undefined, undefined],
    ['not_waiting', false, 'Waiting for battery level. Use the Report battery level for charger Flow card.', undefined, undefined],
  ] as const)('explains an unknown battery level (%s, selected cars: %s)', (
    carIdentificationState, hasSelectedCars, text, offersCarConfirmation, tone,
  ) => {
    const device = steppedPlanDevice({ id: 'ev-1', isEvCharger: true, currentState: 'off',
      plannedState: 'shed', reason: { code: PLAN_REASON_CODES.awaitingBatteryLevel } });
    const wire = buildDeviceCard(device, {
      ...absentTemperature,
      observed: { ...noPlanServiceObservedReads, getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_in' } as const) },
      getCarIdentificationState: () => carIdentificationState,
      getCarAssociationCarIds: () => hasSelectedCars ? ['car-1'] : [],
    });
    expect(wire.status.reason?.text).toBe(text);
    expect(wire.status.reason?.offersCarConfirmation).toBe(offersCarConfirmation);
    expect(wire.status.reason?.tone).toBe(tone);
  });

  it('offers an Overview warning when the device power predates its switch-off', () => {
    const heldOff = (currentDrawKw: number) => buildPlanDevice({
      id: 'heater', currentState: 'off', plannedState: 'shed', currentDrawKw,
      reason: { code: PLAN_REASON_CODES.capacity, shortfallKw: 1 },
    });
    const device = heldOff(2.817);
    const observed = { ...noPlanServiceObservedReads,
      getPowerBeforeSwitchOffKw: (id: string) => id === device.id ? 2.817 : undefined };
    const stale = buildDeviceCard(device, { ...absentTemperature, observed });
    expect(stale.status).toMatchObject({
      label: 'Limited · Off', powerText: 'Last reported 2.8 kW', powerVariant: 'before_switch_off',
      reason: { text: 'Waiting to resume — 1.0 kW more needed' }, canEaseOff: false,
    });

    const fresh = buildDeviceCard(device, absentTemperature);
    expect(fresh.status.reason?.text).toBe('Still drawing 2.8 kW — this still counts toward your usage');
    expect(fresh.status).toMatchObject({ powerVariant: 'reported', canEaseOff: true });

    const stopped = buildDeviceCard(heldOff(0), absentTemperature);
    expect(stopped.status.reason?.text).not.toMatch(/^Still drawing|Power reading is from/u);
  });

  it('states the restore wait on a device Homey reports off, keeping its reported power', () => {
    const device = buildPlanDevice({
      id: 'socket', currentState: 'off', plannedState: 'shed', currentDrawKw: 0.213,
      reason: { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 120, countdownStartedAtMs: 0,
        countdownTotalSec: 300 },
    });
    const wire = buildDeviceCard(device, absentTemperature);
    expect(wire.status.reason?.text).not.toMatch(/^Still drawing/u);
    expect(wire.status.reason?.countdown).toMatchObject({ kind: 'in_text', endsAtMs: 300_000, totalSec: 300 });
    expect(wire.status).toMatchObject({ powerText: 'Reported 0.2 kW', powerVariant: 'reported' });
  });

  it.each([false, true])('keeps the cooldown ring on a reported-load line (reading predates switch-off: %s)',
    (powerPredatesSwitchOff) => {
      const device = buildPlanDevice({ id: 'heater', currentState: powerPredatesSwitchOff ? 'off' : 'on',
        plannedState: 'shed', currentDrawKw: 1.2,
        reason: { code: PLAN_REASON_CODES.cooldownShedding, remainingSec: 30, countdownStartedAtMs: 0,
          countdownTotalSec: 60 } });
      const observed = { ...noPlanServiceObservedReads,
        getPowerBeforeSwitchOffKw: () => powerPredatesSwitchOff ? 1.2 : undefined };
      const wire = buildDeviceCard(device, { ...absentTemperature, observed });
      expect(wire.status.reason?.countdown).toMatchObject({
        kind: powerPredatesSwitchOff ? 'in_text' : 'beside_text', endsAtMs: 60_000, totalSec: 60,
      });
    });

  it('reads an off device the plan would resume, held by a hold reason, as limited', () => {
    const device = buildPlanDevice({ id: 'heater', currentState: 'off', plannedState: 'keep',
      reason: { code: PLAN_REASON_CODES.restoreThrottled } });
    const wire = buildOverviewDeviceCard(device, {
      ...overviewReadModelWiring(),
      ...absentTemperature, dryRun: false, nowMs: 0,
      getDeviceExecutionState: () => ({ ...executionStateFixture(device), resumeExpected: true }),
    });
    expect(wire.status).toMatchObject({ kind: 'held', label: 'Limited · Off' });
    // With the command in flight it is resuming, whatever the reason.
    const inFlight = buildOverviewDeviceCard(device, {
      ...overviewReadModelWiring(),
      ...absentTemperature, dryRun: false, nowMs: 0,
      getDeviceExecutionState: () => ({ ...executionStateFixture(device), resumeExpected: true,
        binaryProgress: 'pending' }),
    });
    expect(inFlight.status).toMatchObject({ kind: 'resuming', label: 'Resuming' });
  });

  it('names a held stepped charger\'s level once, in its state word', () => {
    const device = steppedPlanDevice({ id: 'ev-1', isEvCharger: true, currentState: 'on',
      plannedState: 'shed', reportedStepId: 'low', selectedStepId: 'low', desiredStepId: 'low',
      reason: { code: PLAN_REASON_CODES.capacity } });
    const wire = buildDeviceCard(device, {
      ...absentTemperature,
      observed: { ...noPlanServiceObservedReads, getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_out' } as const) },
    });
    expect(wire.status.label).toBe('Limited · Low');
    expect(wire.status.factText).toBe('Unplugged');
  });

  it('resolves card kind in the backend', () => {
    // The UI selects the supplied card kind without receiving raw device facets.
    const binary = buildPlanDevice({ id: 'bin-1' });
    const binaryRead = buildDeviceCard(binary, absentTemperature);
    expect(binaryRead.status.cardKind).toBe('binary');
    expect(binaryRead.status.factText).toBeNull();

    // Stepped-ness comes from the device's own ladder, not from any label.
    const stepped = steppedPlanDevice({ id: 'step-1' });
    expect(buildDeviceCard(stepped, absentTemperature).status.cardKind).toBe('stepped');
  });

  it('keeps a stored-profile stepped device stepped', () => {
    // The read model used to reconstruct a `controlModel` setting and consult
    // the producer map FIRST, which made its stepped rung unreachable: that map
    // is built from the RAW snapshot, whose control model is only ever set for
    // NATIVE stepped devices, so a device whose ladder comes from
    // `deviceControlProfiles` arrived marked `binary_power` and was demoted.
    //
    // Not a label-only concern: the card COMPONENT and the activity log both
    // follow the resolved card kind. The device once rendered as a generic card
    // while the overview log seam recorded it as stepped. The device's own
    // ladder is now the discriminant, so there is no producer setting left to
    // disagree with it.
    const stepped = steppedPlanDevice({ id: 'stored-profile-step' });
    expect(buildDeviceCard(stepped, absentTemperature).status.cardKind).toBe('stepped');
  });

  it('names the device\u2019s own target and the planned one, also while PELS holds it off for power', () => {
    // Owner ruling 2026-11-17: the card shows the device's setpoint and the one
    // PELS will write next, whether or not a write is going out. The one hold that
    // shows the setpoint alone, a finished Smart task, is pinned in
    // `deviceStatusReadModel.test.ts`.
    const device = {
      ...buildPlanDevice({
        id: 'held-heater', deviceType: 'temperature', binaryCapabilityId: 'onoff', currentState: 'off',
        plannedState: 'shed', shedAction: 'turn_off', currentTarget: 18, currentTemperature: 20.7,
      }),
      plannedTarget: 20,
    };
    const held = buildOverviewDeviceCard(device, { ...overviewReadModelWiring(), ...observedTemperature(18, 20.7),
      getDeviceExecutionState: () => ({ ...executionStateFixture(device), desiredBinary: 'off', targetProgress: 'undriven' }),
      dryRun: false, nowMs: 0 });
    expect(held.status.factText).toBe('20.7 °C · set to 18 °C → planned 20 °C');
    expect(held.status.reading).toEqual({ kind: 'temperature', currentC: 20.7, targetC: 20 });
    const driven = buildOverviewDeviceCard({ ...device, plannedState: 'keep', currentState: 'on' }, {
      ...overviewReadModelWiring(), ...observedTemperature(18, 20.7),
      getDeviceExecutionState: () => ({ ...executionStateFixture(device), targetProgress: 'pending' }),
      dryRun: false, nowMs: 0 });
    expect(driven.status.factText).toBe('20.7 °C · set to 18 °C → planned 20 °C');
  });

  it('keeps observed temperature presentation when effective control is binary', () => {
    const device = buildPlanDevice({
      id: 'externally-controlled-thermostat',
      deviceType: 'onoff',
      binaryCapabilityId: 'onoff',
      shedAction: 'turn_off',
    });
    const readModel = buildSettingsOverviewReadModel(
      { generatedAtMs: 0, meta: buildPlanMeta({}), devices: [device] } as never,
      observedTemperature(22, 20.3),
    );

    expect(readModel?.devices?.[0]).toMatchObject({
      // The facet is complete even for a binary-commanded temperature device:
      // "no commanded setpoint" materializes as planned === current, never as
      // a partial facet. Its presence is also what gives this device the
      // temperature card — the observed pair is the whole reason the owner
      // still sees a temperature for a thermostat PELS only switches on and off.
      status: { cardKind: 'temperature', factText: '20.3 °C · target 22 °C' },
    });
  });

  it('publishes a stable countdown without the planner reason', () => {
    const device = buildPlanDevice({ reason: { code: PLAN_REASON_CODES.cooldownRestore,
      remainingSec: 42, countdownStartedAtMs: 10 } });
    const wire = buildDeviceCard(device, absentTemperature);
    expect(wire.status.reason?.countdown?.endsAtMs).toBe(42_010);
    expect(wire).not.toHaveProperty('reason');
  });

  it('anchors a countdown to the decision when refreshing presentation later', () => {
    const device = buildPlanDevice({ reason: { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 42 } });
    const wire = buildPlan({ generatedAtMs: 1_000, meta: buildPlanMeta({}), devices: [device], chargingPhaseDecisions: [], inverterDecisions: [], storageReleases: [] }, {
      ...overviewReadModelWiring(),
      ...absentTemperature, dryRun: false, nowMs: 11_000,
      getDeviceExecutionState: () => executionStateFixture(device),
    });
    expect(wire?.devices?.[0].status.reason?.countdown?.endsAtMs).toBe(43_000);
    expect(wire?.devices?.[0].status.reason?.text).toContain('32s');
  });
  it('does not label a drawing target-only device as idle', () => {
    // `isSatisfiedTemperatureDevice` (shared-domain) decides "idle" partly on
    // `currentDrawKw <= 0.05`. The shared shape used to name that field
    // `measuredPowerKw` and make it optional, so a carrier that did not adapt
    // compiled clean, read `undefined`, and labelled every at-target thermostat
    // idle even while it was drawing. Both halves are fixed at the type — same
    // producer-resolved name, required — and this pins the behaviour.
    // `currentState: 'not_applicable'` is what makes a device target-ONLY: no
    // on/off handle, so its state word cannot be read from a binary axis.
    const drawing = buildPlanDevice({
      id: 'thermo',
      deviceType: 'temperature',
      binaryCapabilityId: undefined,
      currentState: 'not_applicable',
      currentTarget: 21,
      currentTemperature: 22,
      currentDrawKw: 1.4,
      reason: { code: PLAN_REASON_CODES.keep, detail: null },
    });
    expect(buildDeviceCard(drawing, observedTemperature(21, 22)).status.kind).not.toBe('idle');

    const settled = buildPlanDevice({
      id: 'thermo',
      deviceType: 'temperature',
      binaryCapabilityId: undefined,
      currentState: 'not_applicable',
      currentTarget: 21,
      currentTemperature: 22,
      currentDrawKw: 0,
      reason: { code: PLAN_REASON_CODES.keep, detail: null },
    });
    expect(buildDeviceCard(settled, observedTemperature(21, 22)).status.kind).toBe('idle');
  });
  describe('boost on the wire', () => {
    // One bit, carried through as the planner decided it. The read model used to
    // ship two per-axis flags and re-derive WHICH axis was boosting by
    // presence-sniffing the observer and the config seams — a discrimination the
    // planner does not make and the snapshot has no way to make correctly. The
    // card's hover wording is the view's job now (`PlanDeviceCards.tsx`).
    const boosting = (overrides: Parameters<typeof buildPlanDevice>[0] = {}) => buildPlanDevice({
      id: 'dev',
      boostActive: true,
      reason: { code: PLAN_REASON_CODES.keep, detail: null },
      ...overrides,
    });

    it('carries the boost decision through for a charger', () => {
      const deps = {
        ...absentTemperature,
        observed: { ...noPlanServiceObservedReads, getObservedEvChargingState: () => ({ kind: 'observed', value: 'plugged_in_charging' } as const) },
      };
      expect(buildDeviceCard(boosting(), deps).boostActive).toBe(true);
    });

    it('carries the same bit for a temperature device, with no second answer beside it', () => {
      const device = buildDeviceCard(
        boosting({ deviceType: 'temperature', currentTarget: 21, currentTemperature: 20 }),
        absentTemperature,
      );
      expect(device.boostActive).toBe(true);
      // The retired pair must not come back: a snapshot carrying a per-axis flag
      // is a snapshot answering a question the plan never asked.
      expect('evBoostActive' in device).toBe(false);
      expect('temperatureBoostActive' in device).toBe(false);
    });

    it('does not courier the device\'s identity or ordering onto the wire', () => {
      const device = buildDeviceCard(boosting(), absentTemperature);
      // `priority` and `zone` are settings/registry facts about the DEVICE. The
      // Overview reads them from the device list it already renders from — the
      // list owns membership and order — so a copy here is a second source for
      // one fact, and since that surface moved, nothing read this one.
      expect('priority' in device).toBe(false);
      expect('zone' in device).toBe(false);
    });

    it('does not courier the configured boost thresholds onto the wire', () => {
      const device = buildDeviceCard(boosting(), absentTemperature);
      // The THRESHOLDS are settings. The settings UI reads them from the settings
      // store it already owns (`state.{temperature,ev}BoostSettings`), so a copy
      // on the plan wire is a second source for one fact and nothing ever read
      // it. Only the DECISION (`boostActive`, asserted above) belongs here.
      expect('temperatureBoost' in device).toBe(false);
      expect('evBoost' in device).toBe(false);
    });

    it('reports not boosting when the device is not boosting', () => {
      const device = buildDeviceCard(buildPlanDevice({
        id: 'dev',
        reason: { code: PLAN_REASON_CODES.keep, detail: null },
      }), absentTemperature);
      expect(device.boostActive).toBe(false);
    });
  });
});

describe('settingsOverviewReadModel home battery card', () => {
  const battery = (overrides: {
    signedW?: number | null; percent?: number; control?: HomeBatteryCardControl; delivery?: HomeBatteryDelivery;
  } = {}) => ({
    ...absentTemperature,
    getHomeBatteryCard: (deviceId: string) => (deviceId === 'battery-1'
      ? {
        kind: 'battery' as const,
        control: overrides.control ?? 'drivable',
        delivery: overrides.delivery ?? { kind: 'following' as const },
        power: overrides.signedW === null
          ? { kind: 'absent' as const }
          : { kind: 'observed' as const, signedW: overrides.signedW ?? -2400 },
        level: { kind: 'observed' as const, percent: overrides.percent ?? 64 },
      }
      : { kind: 'none' as const }),
  });
  const batteryDevice = (storageHold: DevicePlanDevice['storageHold'] = { kind: 'none' }) => buildPlanDevice({
    id: 'battery-1',
    name: 'Sessy battery',
    isBatteryOrSolar: true,
    storageHold,
  });

  it('says a battery PELS holds for the limit is supplying, without a sign', () => {
    const card = buildDeviceCard(batteryDevice({ kind: 'relief', supplyKw: 2.4 }), battery());
    expect(card.status).toMatchObject({
      label: 'Supplying',
      kind: 'active',
      powerText: '2.4 kW',
      factText: '64 % charged',
      reason: { text: 'Holding your limit so your devices keep running' },
      limited: false,
    });
    expect(card.homeBattery).toEqual({ activity: 'supplying', power: { kind: 'observed', kw: 2.4 }, holdsLimit: true });
  });

  it('never says an unavailable battery holds the limit, so the hero does not name it supplying', () => {
    const device = { ...batteryDevice({ kind: 'relief', supplyKw: 2.4 }), available: false };
    const card = buildDeviceCard(device, battery());
    expect(card.status).toMatchObject({ kind: 'unavailable', powerText: null });
    expect(card.homeBattery).toEqual({ activity: 'supplying', power: { kind: 'observed', kw: 2.4 }, holdsLimit: false });
  });

  it('names what a battery held for the limit still does, not what the plan asked', () => {
    const card = buildDeviceCard(batteryDevice({ kind: 'relief', supplyKw: 2.4 }), battery({ signedW: 1500 }));
    expect(card.status).toMatchObject({
      label: 'Charging',
      powerText: '1.5 kW',
      reason: { text: 'Holding your limit so your devices keep running' },
    });
    // The hero names only a battery that is supplying.
    expect(card.homeBattery).toEqual({ activity: 'charging', power: { kind: 'observed', kw: 1.5 }, holdsLimit: false });
  });

  it.each([
    { name: 'too little to name', signedW: -30 },
    { name: 'no power reading', signedW: null },
  ])('gives a held battery reporting $name no power, so the hero has no figure', ({ signedW }) => {
    const card = buildDeviceCard(batteryDevice({ kind: 'relief', supplyKw: 2.4 }), battery({ signedW }));
    expect(card.status).toMatchObject({ label: 'Supplying', powerText: null });
    expect(card.homeBattery).toEqual({ activity: 'supplying', power: { kind: 'absent' }, holdsLimit: false });
  });

  it('says a battery PELS holds to store solar is charging from solar', () => {
    const card = buildDeviceCard(batteryDevice({ kind: 'plan_solar' }), battery({ signedW: 1800, percent: 41 }));
    expect(card.status).toMatchObject({
      label: 'Charging',
      powerText: '1.8 kW',
      reason: { text: 'Storing solar for later household use' },
    });
  });

  it('says a battery whose charge PELS caps is Limited · Charging, with the charge it waits for', () => {
    const card = buildDeviceCard(
      batteryDevice({ kind: 'charge_limit', heldBackKw: 2.4 }),
      battery({ signedW: 600, percent: 52 }),
    );
    expect(card.status).toMatchObject({
      label: 'Limited · Charging',
      kind: 'held',
      powerText: '0.6 kW',
      factText: '52 % charged',
      reason: { text: 'Waiting to charge faster · 2.4 kW more needed' },
      limited: true,
    });
    // A capped charge holds nothing up: the hero names only a battery supplying for the limit.
    expect(card.homeBattery).toEqual({ activity: 'charging', power: { kind: 'observed', kw: 0.6 }, holdsLimit: false });
  });

  it('says a battery capped at its full charge waits to charge faster, without a figure', () => {
    const card = buildDeviceCard(
      batteryDevice({ kind: 'charge_limit', heldBackKw: 0 }),
      battery({ signedW: 0 }),
    );
    expect(card.status).toMatchObject({
      label: 'Limited · Charging', powerText: null, reason: { text: 'Waiting to charge faster' },
    });
  });

  it('says a battery in its own mode is in its own mode, with what it is doing', () => {
    const card = buildDeviceCard(batteryDevice(), battery({ signedW: -400, percent: 78 }));
    expect(card.status).toMatchObject({
      label: 'Own mode',
      kind: 'idle',
      powerText: '0.4 kW',
      factText: '78 % charged · supplying',
      reason: { text: 'Waiting for PELS to take control' },
    });
    expect(card.homeBattery).toEqual({ activity: 'own_mode', power: { kind: 'observed', kw: 0.4 }, holdsLimit: false });
  });

  it('asks for its own mode on a battery whose Power-limit control is off', () => {
    const card = buildDeviceCard(
      batteryDevice({ kind: 'power_limit_off' }), battery({ signedW: -400, percent: 78 }),
    );
    expect(card.status).toMatchObject({
      label: 'Own mode',
      kind: 'idle',
      factText: '78 % charged · supplying',
      reason: { text: 'PELS control is off: set its mode in its own app' },
    });
    expect(card.homeBattery).toEqual({ activity: 'own_mode', power: { kind: 'observed', kw: 0.4 }, holdsLimit: false });
  });

  it.each([{ kind: 'none' }, { kind: 'power_limit_off' }] as const)(
    'says PELS can only watch a battery whose app gives Homey no power setting ($kind hold)',
    (hold) => {
      const card = buildDeviceCard(batteryDevice(hold), battery({ control: 'observe_only' }));
      expect(card.status).toMatchObject({
        label: 'Own mode',
        kind: 'idle',
        reason: { text: 'PELS can only watch it: its app does not give Homey control' },
      });
    },
  );

  it.each([{ kind: 'none' }, { kind: 'power_limit_off' }] as const)(
    'says PELS can only watch a battery whose app refused its claim ($kind hold)',
    (hold) => {
      const card = buildDeviceCard(batteryDevice(hold), battery({ control: 'watch_only' }));
      expect(card.status).toMatchObject({
        label: 'Own mode',
        kind: 'idle',
        reason: { text: 'PELS can only watch it: its app does not accept control' },
      });
    },
  );

  it('says a battery that left PELS\'s setpoint unanswered did not follow, through the back-off', () => {
    const card = buildDeviceCard(batteryDevice({ kind: 'none' }), battery({
      signedW: 0, delivery: { kind: 'not_following', controlMode: { kind: 'unreported' } },
    }));
    expect(card.status).toMatchObject({
      label: 'Own mode',
      reason: { text: "Did not follow PELS's request: trying again later" },
    });
  });

  it('names the mode its app runs while a re-probed battery still does not follow', () => {
    const card = buildDeviceCard(batteryDevice({ kind: 'relief', supplyKw: 2.4 }), battery({
      signedW: 0, delivery: { kind: 'not_following', controlMode: { kind: 'own', mode: 'AI mode' } },
    }));
    expect(card.status).toMatchObject({ reason: { text: "Did not follow PELS's request: its app runs AI mode" } });
  });

  it('keeps the Power-limit-off line over a not-following one', () => {
    const card = buildDeviceCard(batteryDevice({ kind: 'power_limit_off' }), battery({
      delivery: { kind: 'not_following', controlMode: { kind: 'own', mode: 'AI mode' } },
    }));
    expect(card.status).toMatchObject({ reason: { text: 'PELS control is off: set its mode in its own app' } });
  });

  it('keeps the watch-only line over a not-following one', () => {
    const card = buildDeviceCard(batteryDevice({ kind: 'none' }), battery({
      control: 'watch_only', delivery: { kind: 'not_following', controlMode: { kind: 'unreported' } },
    }));
    expect(card.status).toMatchObject({ reason: { text: 'PELS can only watch it: its app does not accept control' } });
  });

  it('shows a managed battery on the overview and never a solar device', () => {
    const readModel = buildSettingsOverviewReadModel({
      meta: buildPlanMeta({}),
      devices: [
        batteryDevice({ kind: 'relief', supplyKw: 2.4 }),
        buildPlanDevice({ id: 'pv-1', name: 'Roof', isBatteryOrSolar: true }),
      ],
      chargingPhaseDecisions: [],
      inverterDecisions: [],
      storageReleases: [],
    }, battery());
    expect(readModel?.devices?.map((device) => device.id)).toEqual(['battery-1']);
  });

  it('says export is eased only when a battery or an inverter was asked to', () => {
    const publish = (hold: DevicePlanDevice['storageHold'], inverterDecisions: DevicePlan['inverterDecisions'] = []) => (
      buildSettingsOverviewReadModel({
        meta: buildPlanMeta({ exportPhase: 'L1' }), devices: [batteryDevice(hold)],
        chargingPhaseDecisions: [], inverterDecisions, storageReleases: [],
      }, battery())?.meta
    );
    const eased = { exportPhase: 'L1', easingExport: true };
    expect(publish({ kind: 'relief', supplyKw: 1, exportPhase: 'L1' })).toMatchObject(eased);
    expect(publish({ kind: 'none' }, [{ kind: 'zero_export', deviceId: 'pv-1' }])).toMatchObject(eased);
    expect(publish({ kind: 'none' }, [{ kind: 'release', deviceId: 'pv-1' }])).not.toHaveProperty('easingExport');
    expect(publish({ kind: 'relief', supplyKw: 1 })).not.toHaveProperty('easingExport');
  });
});
