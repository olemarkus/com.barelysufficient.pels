import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { resolveModePreparationTarget } from '../../lib/objectives/deferredObjectives/modePreparationPlanning';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import type {
  TaskEvaluationReaders, TaskEvaluationSnapshot,
} from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import type { DailyBudgetDayPayload, DailyBudgetUiPayload } from '../../packages/contracts/src/dailyBudgetTypes';
import type { DeferredObjectiveTemperatureSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import {
  noDeliveredEnergy, noDeviceExclusion, noReservationSuppression, noStallEvidence,
} from '../helpers/deferredObjectiveWiringFixtures';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { partialDouble } from '../helpers/partialDouble';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';

const DAY = Date.UTC(2026, 11, 7);
const HOUR_MS = 3_600_000;
const atHour = (hour: number): number => DAY + hour * HOUR_MS;
const nowMs = atHour(2);
const capability = { id: 'target_temperature', unit: 'C', min: 5, max: 35, step: 0.01 };
const first: DeferredObjectiveTemperatureSettingsEntry = {
  kind: 'temperature', enforcement: 'soft', enabled: true, targetTemperatureC: 21, deadlineAtMs: atHour(6),
  preparation: {
    scheduleId: 'morning', occurrenceKey: '2026-12-07|06:00', atMs: atHour(6), mode: 'Home',
  },
};
const later = [{ deadlineAtMs: atHour(7.5), targetTemperatureC: 23 }];
const higherTask: DeferredObjectiveTemperatureSettingsEntry = {
  kind: 'temperature', enforcement: 'soft', enabled: true, targetTemperatureC: 25, deadlineAtMs: atHour(8.5),
};

const heater = (id: string): ObjectiveDeviceInput => ({
  id, name: id, isEvCharger: false, deviceType: 'temperature', energyIdleCapable: false,
  objectiveSessionInactive: false, waitingForCarAssociation: false, thermalDirection: 'heating',
  expectedPowerKw: 4, currentDrawKw: 0, currentTemperature: 19,
  control: { managed: true, commandAuthority: true },
});

const learned = {
  updatedAtMs: nowMs,
  lastSample: { observedAtMs: nowMs, value: 19 },
  acceptedSamples: 8,
  rejectedSamples: 0,
  kwhPerUnit: { sampleCount: 8, mean: 1, m2: 0, min: 1, max: 1, confidence: 'high' as const, lastUpdatedMs: nowMs },
};

const budget = (gapKWh: number): DailyBudgetUiPayload => partialDouble<DailyBudgetUiPayload>({
  todayKey: '2026-12-07', tomorrowKey: null,
  days: { '2026-12-07': partialDouble<DailyBudgetDayPayload>({
    budget: { enabled: true, dailyBudgetKWh: 100, priceShapingEnabled: true },
    buckets: partialDouble<DailyBudgetDayPayload['buckets']>({
      startUtc: Array.from({ length: 7 }, (_, index) => new Date(atHour(index + 2)).toISOString()),
      plannedControlledKWh: [4, 4, 4, 4, gapKWh, gapKWh, 4],
      plannedUncontrolledKWh: [0, 0, 0, 0, 0, 0, 0],
      plannedGrossUncontrolledKWh: [0, 0, 0, 0, 0, 0, 0],
    }),
  }) },
});

const snapshot = (
  objectivesByDeviceId: TaskEvaluationSnapshot['settings']['objectivesByDeviceId'] = {},
  dailyBudgetSnapshot = budget(4),
): TaskEvaluationSnapshot => ({
  nowMs, timeZone: 'UTC', priceBasis: 'planning', priceOptimizationEnabled: true, hasSolarProduction: false,
  devices: Object.hasOwn(objectivesByDeviceId, 'higher')
    ? [heater('higher'), heater('preparation')] : [heater('preparation')],
  settings: { objectivesByDeviceId },
  activePlans: createEmptyActivePlans(),
  allocationRoster: new TaskAllocationRoster(() => new Date(nowMs)).read(nowMs),
  powerTracker: { objectiveProfiles: { preparation: learned, higher: learned } },
  dailyBudgetSnapshot, powerLimits: capacityOnlyPowerLimits(4),
});

const readers = (night: number, gap: number): TaskEvaluationReaders => ({
  evSmartTaskSettings: () => undefined,
  prefersContinuousCharging: () => false,
  buildPriceHorizon: () => [
    { startMs: atHour(2), endMs: atHour(6), price: night, moneyPrice: night },
    { startMs: atHour(6), endMs: atHour(7.5), price: gap, moneyPrice: gap },
    { startMs: atHour(7.5), endMs: atHour(8.5), price: 200, moneyPrice: 200 },
  ],
  getPrioritiesForDevices: createFixturePriorityQuery([
    { id: 'higher', priority: 1 }, { id: 'preparation', priority: 2 },
  ]),
  getStallClassification: noStallEvidence,
  hasObservedTask: () => false,
  resolveDeviceExclusion: noDeviceExclusion,
  getDeliveredEnergyKWh: noDeliveredEnergy,
  isReservationSuppressed: noReservationSuppression,
});

const size = (input: TaskEvaluationSnapshot, source: TaskEvaluationReaders) => (
  resolveModePreparationTarget(input, source, 'preparation', first, later, capability)
);

describe('price-aware mode preparation', () => {
  it('uses cheaper earlier capacity and leaves cheaper available capacity for later', () => {
    expect(size(snapshot(), readers(1, 100))).toEqual({ kind: 'planned', targetTemperatureC: 23, atRisk: false });
    expect(size(snapshot(), readers(100, 1))).toEqual({ kind: 'planned', targetTemperatureC: 21, atRisk: false });
  });

  it('brings later heat forward when a higher task or the daily budget takes the cheap gap', () => {
    const source = readers(100, 1);
    expect(size(snapshot({ higher: higherTask }), source)).toEqual({
      kind: 'planned', targetTemperatureC: 23, atRisk: false,
    });
    expect(size(snapshot({}, budget(0)), source)).toEqual({
      kind: 'planned', targetTemperatureC: 23, atRisk: false,
    });
  });

  it('keeps the earlier reserve classification when comparing it with later regular time', () => {
    const source = {
      ...readers(100, 10),
      buildPriceHorizon: () => [
        { startMs: atHour(2), endMs: atHour(5), price: 100, moneyPrice: 100 },
        { startMs: atHour(5), endMs: atHour(6), price: 1, moneyPrice: 1 },
        { startMs: atHour(6), endMs: atHour(7.5), price: 10, moneyPrice: 10 },
      ],
    };
    expect(size(snapshot(), source)).toEqual({ kind: 'planned', targetTemperatureC: 21, atRisk: false });
  });

  it('distinguishes missing future prices from missing heating data', () => {
    const source = readers(100, 1);
    expect(size(snapshot(), {
      ...source, buildPriceHorizon: () => source.buildPriceHorizon(nowMs, atHour(7.5), 'planning').slice(0, 1),
    })).toEqual({ kind: 'unavailable' });
    expect(size({ ...snapshot(), powerTracker: { objectiveProfiles: {} } }, source)).toEqual({
      kind: 'planned', targetTemperatureC: 23, atRisk: true,
    });
  });

  it('honors the supported setpoint step and reports a later deadline shortfall', () => {
    const source = readers(100, 1);
    expect(resolveModePreparationTarget(
      snapshot({}, budget(1)), source, 'preparation', first, later, { ...capability, step: 1 },
    )).toEqual({ kind: 'planned', targetTemperatureC: 23, atRisk: false });
    expect(size({ ...snapshot({}, budget(0)), nowMs: atHour(5.5) }, source)).toEqual({
      kind: 'planned', targetTemperatureC: 21, atRisk: true,
    });
  });
});
