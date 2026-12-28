import { taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { captureDebugTopic } from '../utils/loggerCapture';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import {
  createInertEnergyDelivery,
  createMemoryEnergyDeliveryStore,
  everyReadingLive,
  noReservationSuppression,
  noDeviceExclusion,
  noStallEvidence,
  inertTaskDeliveryStore,
  noMeteredDraw,
} from '../helpers/deferredObjectiveWiringFixtures';
import { EnergyTaskDeliveryTracker } from '../../lib/objectives/deferredObjectives/energyDelivery';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import { describe, it, expect, vi } from 'vitest';
import {
  DeferredObjectiveLifecycleEmitter,
  type DeferredObjectiveLifecycleEmitterDeps,
} from '../../lib/objectives/deferredObjectives/lifecycleEmitter';
import type { TaskEvaluationSource } from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import type { PowerTrackerState } from '../../lib/power/tracker';
import type { DeferredObjectiveRoster } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { DeferredObjectiveActivePlansV2 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { createDeferredObjectiveHoursRemainingBus } from '../../lib/objectives/deferredObjectives/hoursRemainingBus';
import {
  createDeferredObjectiveHoursRemainingTracker,
} from '../../lib/objectives/deferredObjectives/hoursRemainingCrossings';
import type { TaskDeviceSource } from '../../lib/objectives/types';
import { withMaterializedEvPlugState } from '../utils/planTestUtils';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.UTC(2026, 0, 1, 17, 0, 0);

// A plugged-in EV the controller can run: stepped profile + fresh, below-target
// SoC so the diagnostic resolves to a real (non-`unknown`) trajectory status
// rather than short-circuiting on missing data.
const buildEvDevice = (
  overrides: Partial<TaskDeviceSource> & { evChargingState?: string } = {},
): TaskDeviceSource => withMaterializedEvPlugState({
  id: 'ev-1',
  name: 'Driveway EV',
  thermalDirection: 'heating',
  isEvCharger: true,
  expectedPowerSource: 'default',
  deviceType: 'onoff',
  evChargingState: 'plugged_in_paused',
  stateOfCharge: stateOfChargeFixture({ percent: 40, observedAtMs: NOW_MS }),
  steppedLoadProfile: {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'on', planningPowerW: 2000 },
    ],
  },
  lastFreshDataMs: NOW_MS,
  // A smart task plans energy, so its device has a power reading (paused: 0 kW).
  currentDrawKw: 0,
  ...overrides,
}) as TaskDeviceSource;

const buildEvSettings = (deadlineAtMs: number): DeferredObjectiveRoster => ({
  objectivesByDeviceId: {
    'ev-1': {
      enabled: true,
      kind: 'ev_soc',
      enforcement: 'soft',
      targetPercent: 80,
      deadlineAtMs,
    },
  },
});

// The flat shape these specs override: the emitter's own deps and its
// evaluation source's members side by side.
type LifecycleFixture = Partial<Omit<DeferredObjectiveLifecycleEmitterDeps, 'source'> & TaskEvaluationSource>;

const buildDeps = (overrides: LifecycleFixture = {}): DeferredObjectiveLifecycleEmitterDeps => {
  const {
    state = {
      allocationRoster: new TaskAllocationRoster(() => new Date(NOW_MS)),
      currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
    },
    hasSolarProduction = () => false,
    getTimeZone = () => 'UTC',
    getThermalDirection = () => 'heating',
    getPowerTracker = () => ({ lastTimestamp: Date.now() } as PowerTrackerState),
    buildPriceHorizon = () => [],
    getPriceOptimizationEnabled = () => false,
    getDeferredObjectiveActivePlans = createEmptyActivePlans,
    getCapacitySettings = () => capacityOnlyPowerLimits(10),
    getGrossBackgroundKwh = () => undefined,
    getPrioritiesForDevices = createFixturePriorityQuery(),
    resolveDeviceExclusion = noDeviceExclusion,
    getStallClassification = noStallEvidence,
    hasObservedTask = () => false,
    isReservationSuppressed = noReservationSuppression,
    energyDelivery = createInertEnergyDelivery(),
    // The lifecycle clock books the count it reads.
    getDeliveredEnergyKWh = energyDelivery.getDeliveredKWh,
    ...deps
  } = overrides;
  return {
    source: {
      evSmartTaskSettings: () => undefined,
      prefersContinuousCharging: () => false,
      ...taskSourceDefaults,
      getChargingPhaseEnvelopes: () => new Map(),
      state,
      hasSolarProduction,
      getTimeZone,
      getThermalDirection,
      getPowerTracker,
      buildPriceHorizon,
      getPriceOptimizationEnabled,
      getDeferredObjectiveActivePlans,
      getCapacitySettings,
      getGrossBackgroundKwh,
      getPrioritiesForDevices,
      resolveDeviceExclusion,
      getStallClassification,
      hasObservedTask,
      isReservationSuppressed,
      getDeliveredEnergyKWh,
    },
    energyDelivery,
    getDeferredObjectiveSettings: () => ({ objectivesByDeviceId: {} } as DeferredObjectiveRoster),
    getDevices: () => [],
    getDailyBudgetSnapshot: () => null,
    getDeviceConstraint: () => ({ kind: 'none' }),
    getDeliveryControl: () => ({ kind: 'permitted' }),
    isLiveMeasuredDraw: everyReadingLive,
    observeDeferredObjectivePlanHistory: () => undefined,
    observeDeferredObjectiveActivePlans: () => undefined,
    deferredObjectiveHoursRemainingBus: createDeferredObjectiveHoursRemainingBus(),
    deferredObjectiveHoursRemainingTracker: createDeferredObjectiveHoursRemainingTracker({ load: () => undefined, save: () => {} }),
    ...deps,
  };
};

describe('DeferredObjectiveLifecycleEmitter', () => {
  it('evaluates and forwards each tick to the plan-history recorder', () => {
    const observeDeferredObjectivePlanHistory = vi.fn();
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      observeDeferredObjectivePlanHistory,
    }));

    emitter.tick(1_000_000_000_000);

    expect(observeDeferredObjectivePlanHistory).toHaveBeenCalledTimes(1);
    const [diagnostics, nowMs] = observeDeferredObjectivePlanHistory.mock.calls[0]!;
    expect(Array.isArray(diagnostics)).toBe(true);
    expect(nowMs).toBe(1_000_000_000_000);
  });

  it('forwards the same stable run through history and plan reporting across authority edits', () => {
    let revision = 1;
    const history = vi.fn();
    const plans = vi.fn();
    const entry = buildEvSettings(NOW_MS + HOUR_MS).objectivesByDeviceId['ev-1'];
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => ({ objectivesByDeviceId: {
        'ev-1': {
          ...entry, goalIdentity: { version: 1, id: 'one', startsAtMs: NOW_MS, revision },
          rescue: revision > 1 ? { exemptFromBudget: 'always' as const } : undefined,
        },
      } }),
      observeDeferredObjectivePlanHistory: history,
      observeDeferredObjectiveActivePlans: plans,
    }));
    emitter.tick(NOW_MS);
    revision += 1;
    emitter.tick(NOW_MS + 30_000);
    const run = history.mock.calls[0][0][0].run;
    expect(run).toMatchObject({ goalId: 'one', targetValue: 80 });
    expect(history.mock.calls[1][0][0].run).toEqual(run);
    expect(plans.mock.calls[1][0][0].run).toEqual(run);
  });

  it('reads the active-plan snapshot once per tick and forwards that same instance to observe', () => {
    const activePlans: DeferredObjectiveActivePlansV2 = { version: 2, plansByDeviceId: {} };
    const getDeferredObjectiveActivePlans = vi.fn(() => activePlans);
    const observeDeferredObjectivePlanHistory = vi.fn();
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveActivePlans,
      observeDeferredObjectivePlanHistory,
    }));

    emitter.tick(1_000_000_000_000);

    // Exactly one recorder read per tick (shared by the diagnostics build and observe).
    expect(getDeferredObjectiveActivePlans).toHaveBeenCalledTimes(1);
    // The same snapshot instance reaches the observe callback (third positional arg).
    const observedActivePlans = observeDeferredObjectivePlanHistory.mock.calls[0]![2];
    expect(observedActivePlans).toBe(activePlans);
  });

  it("counts an energy task's delivered energy before building the diagnostics that read it", () => {
    const deadlineAtMs = NOW_MS + 8 * HOUR_MS;
    const energyDelivery = new EnergyTaskDeliveryTracker(createMemoryEnergyDeliveryStore(), everyReadingLive, noMeteredDraw, inertTaskDeliveryStore);
    const observeDeferredObjectivePlanHistory = vi.fn();
    // A relay drawing 2 kW: an on/off device with a live power reading.
    const relay = {
      id: 'relay',
      name: 'Water heater relay',
      isEvCharger: false,
      deviceType: 'onoff',
      controlModel: 'binary_power',
      control: { managed: true, commandAuthority: true },
      currentDrawKw: 2,
      expectedPowerKw: 2,
      expectedPowerSource: 'manual',
      objectiveSessionInactive: false, waitingForCarAssociation: false, targets: [],
      startPolicyInForce: 'unrestricted', chargeTargetHold: { kind: 'none' }, surplusTracking: false,
    } satisfies TaskDeviceSource & { currentDrawKw: number };
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => ({
        objectivesByDeviceId: {
          relay: { enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 6, deadlineAtMs },
        },
      }),
      getDevices: () => [relay],
      energyDelivery,
      observeDeferredObjectivePlanHistory,
    }));

    emitter.tick(NOW_MS);
    emitter.tick(NOW_MS + HOUR_MS);

    // The second tick books the hour at 2 kW, then builds the diagnostics: the
    // task's progress is that hour's energy, not the count as of the tick before.
    const [diagnostics] = observeDeferredObjectivePlanHistory.mock.calls[1]!;
    expect(diagnostics[0]).toMatchObject({ deviceId: 'relay', objectiveKind: 'energy', targetValue: 6 });
    expect(diagnostics[0].currentValue).toBeCloseTo(2);
  });

  it('does not apply thermostat idle completion to an EV task', () => {
    // The status chip, notifications and Flows read this lane's diagnostics, so
    // it is the one lane that resolves a stall to `satisfied` (the decoration
    // lane reads the same stall evidence for the reservation ledger only).
    const deadlineAtMs = NOW_MS + 4 * HOUR_MS;
    const activePlans: DeferredObjectiveActivePlansV2 = {
      version: 2,
      plansByDeviceId: {
        'ev-1': {
          liveCompletion: { kind: 'unavailable' as const },
          deviceId: 'ev-1',
          deviceName: 'Driveway EV',
          objectiveKind: 'ev_soc',
          targetValue: 80,
          deadlineAtMs,
          startedAtMs: NOW_MS - HOUR_MS,
          pending: false,
          objectiveSignature: JSON.stringify(['ev_soc', null, 80, deadlineAtMs, 'soft']),
          original: null,
          latest: {
            revision: 1,
            revisedAtMs: NOW_MS - HOUR_MS,
            computedFromPricesUpTo: deadlineAtMs,
            reason: 'flow_card',
            hours: [],
            energyNeededKWh: 20,
            planStatus: 'on_track',
          },
        },
      },
    };
    const observeDeferredObjectivePlanHistory = vi.fn();
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => buildEvSettings(deadlineAtMs),
      getDevices: () => [buildEvDevice()],
      getPriceOptimizationEnabled: () => true,
      buildPriceHorizon: (nowMs, endMs) => Array.from(
        { length: Math.ceil((endMs - nowMs) / HOUR_MS) + 1 },
        (_, index) => ({ startMs: Math.floor(nowMs / HOUR_MS) * HOUR_MS + index * HOUR_MS, endMs: (Math.floor(nowMs / HOUR_MS) * HOUR_MS + index * HOUR_MS) + 3_600_000, moneyPrice: 5, price: 5 }),
      ).filter((entry) => entry.startMs < endMs),
      getDeferredObjectiveActivePlans: () => activePlans,
      getStallClassification: () => ({ classification: 'near_target_idle', classifiedAgainstTargetValue: 80, temperatureGapC: 0 }),
      observeDeferredObjectivePlanHistory,
    }));

    emitter.tick(NOW_MS);

    const [diagnostics] = observeDeferredObjectivePlanHistory.mock.calls[0]!;
    expect(diagnostics[0].trajectory).not.toEqual({ kind: 'resolved', status: 'satisfied' });
    expect(diagnostics[0].reasonCode).not.toBe('objective_stalled_near_target');
  });

  it('no-ops when no settings provider returns settings', () => {
    const observeDeferredObjectivePlanHistory = vi.fn();
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => undefined,
      observeDeferredObjectivePlanHistory,
    }));

    emitter.tick(Date.now());

    expect(observeDeferredObjectivePlanHistory).not.toHaveBeenCalled();
  });

  it('forwards each tick to the active-plan recorder (the write rides the clock)', () => {
    const observeDeferredObjectiveActivePlans = vi.fn();
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      observeDeferredObjectiveActivePlans,
    }));

    emitter.tick(1_000_000_000_000);

    expect(observeDeferredObjectiveActivePlans).toHaveBeenCalledTimes(1);
    const [diagnostics, nowMs] = observeDeferredObjectiveActivePlans.mock.calls[0]!;
    expect(Array.isArray(diagnostics)).toBe(true);
    expect(nowMs).toBe(1_000_000_000_000);
  });

  it('does not write active plans when no settings are returned', () => {
    const observeDeferredObjectiveActivePlans = vi.fn();
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => undefined,
      observeDeferredObjectiveActivePlans,
    }));

    emitter.tick(Date.now());

    expect(observeDeferredObjectiveActivePlans).not.toHaveBeenCalled();
  });

  it('observes plan history before writing the active-plan commitment', () => {
    // The emitter reads the active-plan snapshot ONCE per tick and forwards it to
    // plan-history; the active-plan WRITE then mutates the recorder afterwards.
    // So history runs first and intentionally correlates against the pre-write
    // (previous-tick) commitment — a ≤30 s lag, immaterial for the history record.
    const order: string[] = [];
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      observeDeferredObjectiveActivePlans: () => { order.push('active-plan'); },
      observeDeferredObjectivePlanHistory: () => { order.push('history'); },
    }));

    emitter.tick(1_000_000_000_000);

    expect(order).toEqual(['history', 'active-plan']);
  });

  // Emit-side contract (PR-C): the emitter is the clock-driven owner of the
  // hours-remaining crossing, and terminal fallback /
  // deadline ending. These drive the SDK boundary only via the real buses and
  // the wired lifecycle hooks — no PELS internals are mocked.

  it('on a passed deadline, ends the task without publishing a stale live status', () => {
    const onDeadlineReached = vi.fn();
    const objectiveDebug = captureDebugTopic('deferred_objectives');

    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      // Deadline an hour in the past → the device cannot meet it, and the
      // deadline-passed disable must fire.
      getDeferredObjectiveSettings: () => buildEvSettings(NOW_MS - HOUR_MS),
      getDevices: () => [buildEvDevice()],
      getPriceOptimizationEnabled: () => true,
      onDeadlineReached,
    }));

    emitter.tick(NOW_MS);

    // Deadline ending is independent of live status publication and still
    // carries the device and clock facts needed for terminal fallback.
    expect(onDeadlineReached).toHaveBeenCalledTimes(1);
    expect(onDeadlineReached).toHaveBeenCalledWith('ev-1', expect.objectContaining({ deadlineAtMs: NOW_MS - HOUR_MS }), NOW_MS);

    expect(objectiveDebug.events()).toHaveLength(0);
  });

  it('stops live diagnostics at expiry while retrying terminal fallback on later ticks', () => {
    const deadlineAtMs = NOW_MS + 30_000;
    const onDeadlineReached = vi.fn();
    const objectiveDebug = captureDebugTopic('deferred_objectives');
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => buildEvSettings(deadlineAtMs),
      getDevices: () => [buildEvDevice()],
      getPriceOptimizationEnabled: () => true,
      onDeadlineReached,
    }));

    emitter.tick(NOW_MS);
    expect(objectiveDebug.events().length).toBeGreaterThan(0);
    objectiveDebug.clear();

    emitter.tick(deadlineAtMs);
    emitter.tick(deadlineAtMs + 30_000);

    expect(onDeadlineReached).toHaveBeenCalledTimes(2);
    expect(objectiveDebug.events()).toHaveLength(0);
  });

  it('fires deadline ending', () => {
    const onDeadlineReached = vi.fn();
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => buildEvSettings(NOW_MS - HOUR_MS),
      getDevices: () => [buildEvDevice()],
      getPriceOptimizationEnabled: () => true,
      onDeadlineReached,
    }));

    emitter.tick(NOW_MS);

    expect(onDeadlineReached).toHaveBeenCalledWith(
      'ev-1', expect.objectContaining({ deadlineAtMs: NOW_MS - HOUR_MS }), NOW_MS,
    );
  });

  it('does not fire terminal fallback while an unfinished deadline is still in the future', () => {
    const onDeadlineReached = vi.fn();

    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => buildEvSettings(NOW_MS + 3 * HOUR_MS),
      getDevices: () => [buildEvDevice()],
      getPriceOptimizationEnabled: () => true,
      onDeadlineReached,
    }));

    emitter.tick(NOW_MS);

    expect(onDeadlineReached).not.toHaveBeenCalled();
  });

  // A satisfied task keeps governing its device through admission until the
  // deadline (owner ruling 2026-10-17), so only the deadline drives a fallback.
  it('owns no fallback before the deadline, satisfied or not, and releases it when the task disappears', () => {
    const onFallbackInactive = vi.fn();
    const onDeadlineReached = vi.fn();
    let devices: TaskDeviceSource[] = [buildEvDevice({
      stateOfCharge: stateOfChargeFixture({ percent: 80, observedAtMs: NOW_MS }),
      evChargingState: 'plugged_in_charging',
    })];
    let settings = buildEvSettings(NOW_MS + 3 * HOUR_MS);
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => settings,
      getDevices: () => devices,
      onFallbackInactive,
      onDeadlineReached,
    }));

    emitter.tick(NOW_MS);
    expect(onFallbackInactive).toHaveBeenCalledWith('ev-1');

    devices = [buildEvDevice({
      stateOfCharge: stateOfChargeFixture({ percent: 70, observedAtMs: NOW_MS + 30_000 }),
    })];
    emitter.tick(NOW_MS + 30_000);
    expect(onFallbackInactive).toHaveBeenCalledTimes(2);

    settings = { objectivesByDeviceId: {} };
    devices = [];
    emitter.tick(NOW_MS + 60_000);
    expect(onFallbackInactive).toHaveBeenCalledTimes(3);
    expect(onDeadlineReached).not.toHaveBeenCalled();
  });

  it('publishes an hours-remaining crossing for a future deadline', () => {
    const hoursRemainingBus = createDeferredObjectiveHoursRemainingBus();
    const crossings: { deviceId: string; hoursRemaining: number; previousHoursRemaining: number | null }[] = [];
    hoursRemainingBus.onCrossing((event) => crossings.push(event));
    // Real tracker with no persistence backend (in-memory latch), so the first
    // observation of a freshly-armed deadline counts as a crossing.
    const hoursRemainingTracker = createDeferredObjectiveHoursRemainingTracker({ load: () => undefined, save: () => {} });

    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => buildEvSettings(NOW_MS + 3 * HOUR_MS),
      getDevices: () => [buildEvDevice()],
      getPriceOptimizationEnabled: () => true,
      deferredObjectiveHoursRemainingBus: hoursRemainingBus,
      deferredObjectiveHoursRemainingTracker: hoursRemainingTracker,
    }));

    emitter.tick(NOW_MS);

    expect(crossings).toEqual([
      {
        deviceId: 'ev-1',
        deviceName: 'Driveway EV',
        hoursRemaining: 3,
        previousHoursRemaining: null,
      },
    ]);
  });

  it('keeps preparation off the hours-remaining bus and publishes for its same-deadline successor', () => {
    const deadlineAtMs = NOW_MS + 3 * HOUR_MS;
    const task = { enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 21, deadlineAtMs } as const;
    const preparation = {
      scheduleId: 'evening', occurrenceKey: '2026-01-01|20:00', atMs: deadlineAtMs, mode: 'Home',
    };
    const heater = {
      id: 'heater', name: 'Office heater', deviceType: 'temperature', isEvCharger: false,
      controlModel: 'temperature_target', control: { managed: true, commandAuthority: true },
      currentDrawKw: 2, expectedPowerKw: 2, expectedPowerSource: 'manual',
      currentTemperature: 17, objectiveSessionInactive: false, waitingForCarAssociation: false, targets: [],
      startPolicyInForce: 'unrestricted', chargeTargetHold: { kind: 'none' }, surplusTracking: false,
    } satisfies TaskDeviceSource & { currentDrawKw: number };
    let settings: DeferredObjectiveRoster = { objectivesByDeviceId: { heater: { ...task, preparation } } };
    const hoursRemainingBus = createDeferredObjectiveHoursRemainingBus();
    const crossing = vi.fn();
    const observeDeferredObjectivePlanHistory = vi.fn();
    hoursRemainingBus.onCrossing(crossing);
    const emitter = new DeferredObjectiveLifecycleEmitter(buildDeps({
      getDeferredObjectiveSettings: () => settings,
      getDevices: () => [heater],
      deferredObjectiveHoursRemainingBus: hoursRemainingBus,
      observeDeferredObjectivePlanHistory,
    }));

    emitter.tick(NOW_MS);
    expect(observeDeferredObjectivePlanHistory.mock.calls[0]?.[0]).toMatchObject([{ deviceId: 'heater', preparation }]);
    expect(crossing).not.toHaveBeenCalled();

    settings = { objectivesByDeviceId: { heater: task } };
    emitter.tick(NOW_MS + 30_000);
    expect(crossing).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: 'heater', previousHoursRemaining: null,
    }));
  });
});
