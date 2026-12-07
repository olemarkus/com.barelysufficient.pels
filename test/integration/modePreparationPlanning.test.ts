import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { resolveModePreparationTarget } from '../../lib/objectives/deferredObjectives/modePreparationPlanning';
import {
  ModePreparationDevicePlanner, type ModePreparationPlanningInput,
} from '../../lib/objectives/deferredObjectives/modePreparationDevices';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import type {
  TaskEvaluationReaders, TaskEvaluationSnapshot,
} from '../../lib/objectives/deferredObjectives/taskEvaluationCoordinator';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import type { ModePreparationChainLink, ModePreparationLeg } from '../../lib/ports/modePreparation';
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
const links: readonly ModePreparationChainLink[] = [
  { scheduleId: 'morning', occurrenceKey: '2026-12-07|06:00', at: '06:00', atMs: atHour(6), mode: 'Home', prepare: true },
  { scheduleId: 'work', occurrenceKey: '2026-12-07|07:30', at: '07:30', atMs: atHour(7.5), mode: 'Office', prepare: true },
];
const modes = {
  Night: { preparation: 19 }, Home: { preparation: 21 }, Office: { preparation: 23 },
};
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

const planningInput = (
  snapshot: TaskEvaluationSnapshot, targets: ModePreparationPlanningInput['targets'] = modes,
): ModePreparationPlanningInput => ({
  snapshot, targets, mode: 'Night', links,
  devices: [{ id: 'preparation', targets: [capability] }],
  canSetTemperature: () => true,
});

const plan = (
  planner: ModePreparationDevicePlanner,
  input: TaskEvaluationSnapshot,
  revision = 'before',
  targets: ModePreparationPlanningInput['targets'] = modes,
  acceptedLegs?: ReadonlyMap<string, ModePreparationLeg>,
) => planner.plan(planningInput(input, targets), revision, acceptedLegs);

const warmed = (
  currentTemperature: number, timestampMs: number, mean = 1,
): TaskEvaluationSnapshot => ({
  ...snapshot({ preparation: { ...first, targetTemperatureC: 23 } }),
  nowMs: timestampMs,
  devices: [{ ...heater('preparation'), currentTemperature }],
  powerTracker: {
    objectiveProfiles: {
      preparation: { ...learned, updatedAtMs: timestampMs, kwhPerUnit: { ...learned.kwhPerUnit, mean } },
    },
  },
});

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

  it('retains earned carryover through warm samples, a settle turn, and a restart', () => {
    const source = readers(1, 100);
    const readPrices = vi.fn(source.buildPriceHorizon);
    const planner = new ModePreparationDevicePlanner({ ...source, buildPriceHorizon: readPrices });
    const allocated = plan(planner, snapshot())[0]?.legs[0];
    expect(allocated?.targetC).toBe(23);
    if (!allocated) throw new Error('Missing accepted preparation leg');
    const calls = readPrices.mock.calls.length;
    for (const [index, temperature] of [20, 21, 22, 23].entries()) {
      const input = warmed(temperature, nowMs + 30_000 * (index + 1), 1 + index * 0.025);
      expect(plan(planner, input)[0]?.legs[0]?.targetC).toBe(23);
    }
    expect(readPrices.mock.calls).toHaveLength(calls);
    expect(plan(planner, warmed(23, nowMs + 180_000, 1.25))[0]?.legs[0]?.targetC).toBe(23);
    expect(readPrices.mock.calls.length).toBeGreaterThan(calls);
    const afterRateChange = readPrices.mock.calls.length;
    const afterSettle = warmed(23, atHour(3));
    expect(plan(planner, afterSettle)[0]?.legs[0]?.targetC).toBe(23);
    expect(readPrices.mock.calls.length).toBeGreaterThan(afterRateChange);
    const accepted = new Map([['preparation', allocated]]);
    expect(plan(new ModePreparationDevicePlanner(source), afterSettle, 'before', modes, accepted)[0]?.legs[0]?.targetC)
      .toBe(23);
    const obsolete = new Map([['preparation', { ...allocated, milestoneTargetC: 20 }]]);
    expect(plan(new ModePreparationDevicePlanner(source), afterSettle, 'before', modes, obsolete)[0]?.legs[0]?.targetC)
      .toBe(21);
  });

  it('revises unearned carryover on real price changes and keeps legs before a missing target', () => {
    const before = readers(1, 100);
    const after = readers(100, 1);
    const readPrices = vi.fn(before.buildPriceHorizon);
    const planner = new ModePreparationDevicePlanner({ ...before, buildPriceHorizon: readPrices });
    expect(plan(planner, snapshot())[0]?.legs[0]?.targetC).toBe(23);
    readPrices.mockImplementation(after.buildPriceHorizon);
    expect(plan(planner, warmed(20, nowMs + 30_000), 'new-prices')[0]?.legs[0]?.targetC).toBe(21);
    const [device] = plan(planner, snapshot(), 'new-prices', { Night: modes.Night, Home: modes.Home });
    expect(device?.legs).toMatchObject([{ targetC: 21, link: { scheduleId: 'morning' } }]);
  });

  it('defers an unlearned smart task to the two-hour lead and carries the later target', () => {
    const source = readers(100, 1);
    const readPrices = vi.fn(source.buildPriceHorizon);
    const planner = new ModePreparationDevicePlanner({ ...source, buildPriceHorizon: readPrices });
    const input = { ...snapshot(), powerTracker: { objectiveProfiles: {} } };
    const beforeLead = planningInput({ ...input, nowMs: atHour(4) - 1 });
    expect(planner.preview(beforeLead, links[0]!, new Set())).toEqual([{
      deviceId: 'preparation', name: 'preparation', fromC: 19, targetC: 21, state: 'awaiting_booking',
    }]);
    expect(planner.preview(beforeLead, links[0]!, new Set(['preparation']))).toEqual([]);
    expect(planner.plan(beforeLead, 'before')).toEqual([]);
    expect(readPrices).not.toHaveBeenCalled();
    expect(plan(planner, { ...input, nowMs: atHour(4) })[0]?.legs[0]).toMatchObject({
      targetC: 23, milestoneTargetC: 21, atRisk: true,
    });
  });
});
