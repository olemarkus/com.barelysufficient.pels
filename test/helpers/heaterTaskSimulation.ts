import type { TaskDeliveryFacts } from '../../lib/objectives/deferredObjectives/deliveryEvidence';
import type { RecordedDevicePlans } from '../../lib/objectives/deferredObjectives/deviceCommitment';
import { readDiagnosticPlan } from './taskDiagnosticFixture';
import {
  TaskDeliveryTracker, type TaskDeliveryCheckpoint,
} from '../../lib/objectives/deferredObjectives/taskDeliveryTracker';
import { TaskPlanningTurns } from '../../lib/objectives/deferredObjectives/taskPlanningTurns';
import { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import { applyDeferredObjectiveAdmission } from '../../lib/objectives/deferredObjectives/admission';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import { type MeteredPlanInputDevice, withBinaryDiscriminant } from '../../lib/plan/planTypes';
import { createFixturePriorityQuery } from './modePriorityFixtures';
import { noDeliveredEnergy, noDeviceExclusion, noReservationSuppression, noStallEvidence } from './deferredObjectiveWiringFixtures';
import { capacityOnlyPowerLimits } from './powerLimitSettings';
import { buildFixtureDiagnostics } from './taskEvaluationFixture';
import { objectiveRosterFor } from '../utils/objectiveRoster';
import { fixtureControlPosture, withFixtureResidualKw } from '../utils/planTestUtils';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const STEP_MINUTES = 1;
const BASE_MS = Date.UTC(2026, 0, 1);
const DEVICE_ID = 'water-heater';
const TANK_TARGET_C = 65;
const KWH_PER_DEGREE = 1.5;
const DELIVERY_FACTS: TaskDeliveryFacts = {
  obligation: 'claimed', control: { kind: 'permitted' }, observation: { kind: 'unavailable' },
  progress: { kind: 'unavailable' }, deviceConstraint: { kind: 'none' }, schedule: 'fits',
};

export type HeaterCycle = {
  minute: number;
  price: number;
  kind: string;
  coveredLater: boolean;
  deliveredKWh: number;
  remainingKWh: number;
};

/**
 * One water heater task from 00:00 until its ready-by at the end of `prices`
 * (one per hour), at one-minute cycles,
 * so the hourly settle runs as it does in production. Only the Homey boundary is simulated:
 * tank temperature, prices and the clock. A heater the task drives runs its
 * highest step, as a tank thermostat does; `steps` lists the steps in kW, so one
 * entry is an on/off heater. A lower `targetC` makes it a room.
 */
export const runHeaterTask = (scenario: {
  prices: readonly number[];
  steps: readonly number[];
  needKWh: number;
  untilMinute?: number;
  /** Delivered power when running, where the element gives less than its highest step. */
  deliveredKw?: number;
  /** The energy left at this minute, for a shower or a warm refill. */
  remainingKWhAtMinute?: Readonly<Record<number, number>>;
  targetC?: number;
  /** The app starts again at this minute, with what it had saved. */
  restartAtMinute?: number;
}): { cycles: HeaterCycle[]; remainingKWh: number } => {
  const { prices, steps, targetC: TARGET_C = TANK_TARGET_C } = scenario;
  const deadlineAtMs = BASE_MS + prices.length * HOUR_MS;
  const ratedKw = Math.max(...steps);
  const settings = objectiveRosterFor({ objectivesByDeviceId: { [DEVICE_ID]: {
    enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: TARGET_C, deadlineAtMs,
  } } });
  let turns = new TaskPlanningTurns();
  let delivery = new TaskDeliveryTracker(() => undefined);
  let recorder = new DeferredObjectiveActivePlanRecorder({ load: () => null, save: () => true });
  let currentPeriodNeedChecks = new CurrentPeriodNeedChecks();
  const cycles: HeaterCycle[] = [];
  let remainingKWh = scenario.needKWh;
  for (let minute = 0; minute < (scenario.untilMinute ?? prices.length * 60); minute += STEP_MINUTES) {
    remainingKWh = scenario.remainingKWhAtMinute?.[minute] ?? remainingKWh;
    const nowMs = BASE_MS + minute * MINUTE_MS;
    if (minute === scenario.restartAtMinute) {
      const savedPlans = JSON.parse(JSON.stringify(recorder.getPlanningSnapshot())) as RecordedDevicePlans;
      const savedDelivery = JSON.parse(JSON.stringify(delivery.snapshot())) as TaskDeliveryCheckpoint[];
      turns = new TaskPlanningTurns();
      currentPeriodNeedChecks = new CurrentPeriodNeedChecks();
      recorder = new DeferredObjectiveActivePlanRecorder({ load: () => savedPlans, save: () => true });
      delivery = new TaskDeliveryTracker(() => undefined);
      delivery.restore(savedDelivery);
    }
    const temperatureC = TARGET_C - remainingKWh / KWH_PER_DEGREE;
    const device = withBinaryDiscriminant(withFixtureResidualKw({
      id: DEVICE_ID, name: 'Water heater', available: true, currentDrawKw: 0,
      expectedPowerKw: ratedKw, expectedPowerSource: 'default',
      commandableNow: true, objectiveSessionInactive: false, waitingForCarAssociation: false,
      boostSupported: false, boostRequested: false, hasStandingDemand: true, surplusTracking: false,
      confirmedNotDrawing: false,
      targets: [{ id: 'target_temperature', value: TARGET_C, unit: 'C', min: 0, max: 95, step: 0.5 }],
      binaryCapabilityId: 'onoff' as const,
      binaryControl: { on: false },
      // Power-limit control off: the smart task is the only reason PELS drives it.
      control: fixtureControlPosture({ controllable: false }),
      deviceType: 'temperature', thermalDirection: 'heating',
      currentTemperature: temperatureC, lastFreshDataMs: nowMs,
      ...(steps.length > 1 ? {
        controlModel: 'stepped_load',
        steppedLoadProfile: { steps: [
          { id: 'off', planningPowerW: 0 },
          ...steps.map((kw) => ({ id: `${kw}kw`, planningPowerW: kw * 1000 })),
        ] },
      } : {}),
    })) as unknown as MeteredPlanInputDevice & { thermalDirection: 'heating' };
    const diagnostics = buildFixtureDiagnostics({
      nowMs, timeZone: 'UTC', devices: [device], settings, currentPeriodNeedChecks,
      hasSolarProduction: false, hasObservedTask: () => false, hasClaimedPeriod: delivery.hasClaimedPeriod,
      resolveDeviceExclusion: noDeviceExclusion, getStallClassification: noStallEvidence,
      isReservationSuppressed: noReservationSuppression, getDeliveredEnergyKWh: noDeliveredEnergy,
      getPrioritiesForDevices: createFixturePriorityQuery([device]),
      powerLimits: capacityOnlyPowerLimits(100),
      powerTracker: { objectiveProfiles: { [DEVICE_ID]: {
        updatedAtMs: nowMs, lastSample: { observedAtMs: nowMs, value: temperatureC },
        kwhPerUnit: {
          sampleCount: 8, mean: KWH_PER_DEGREE, m2: 0, min: KWH_PER_DEGREE, max: KWH_PER_DEGREE,
          confidence: 'high', lastUpdatedMs: nowMs,
        },
        acceptedSamples: 8, rejectedSamples: 0,
      } } },
      dailyBudgetSnapshot: null, priceOptimizationEnabled: true,
      activePlans: recorder.getPlanningSnapshot(),
      buildPriceHorizon: (startMs, endMs) => prices.flatMap((price, hour) => {
        const period = {
          startMs: Math.max(startMs, BASE_MS + hour * HOUR_MS),
          endMs: Math.min(endMs, BASE_MS + (hour + 1) * HOUR_MS),
          price, moneyPrice: price,
        };
        return period.endMs > period.startMs ? [period] : [];
      }),
    }, { kind: 'scheduled', turns });
    recorder.observe(diagnostics, nowMs);
    const [diagnostic] = diagnostics;
    if (diagnostic) delivery.observe(diagnostic, DELIVERY_FACTS, nowMs);
    const kind = diagnostic
      ? applyDeferredObjectiveAdmission([diagnostic.evaluation], [device]).get(DEVICE_ID)?.kind ?? 'none' : 'none';
    const deliveredKWh = kind === 'planned'
      ? Math.min(remainingKWh, (scenario.deliveredKw ?? ratedKw) * STEP_MINUTES / 60) : 0;
    cycles.push({
      minute, price: prices[Math.floor(minute / 60)]!, kind, deliveredKWh, remainingKWh,
      coveredLater: readDiagnosticPlan(diagnostic)?.coveredByCheaperPeriods === true,
    });
    remainingKWh -= deliveredKWh;
  }
  return { cycles, remainingKWh };
};
