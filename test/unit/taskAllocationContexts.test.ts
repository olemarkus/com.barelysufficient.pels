import { buildObjectiveSignatureForEntry } from '../../lib/objectives/deferredObjectives/activePlanSignature';
import { planningGoalKey } from '../../lib/objectives/deferredObjectives/deviceCommitment';
import {
  withTaskAllocationContexts, type OrderedDeferredObjective,
} from '../../lib/objectives/deferredObjectives/priorityAllocation';
import { readStoredTaskAllocationContext } from '../../lib/objectives/deferredObjectives/storedTaskAllocationContext';
import {
  matchesTaskCapacityContext, sameTaskAllocationContext, taskCapacityContext, taskPlanningPowerLimits,
} from '../../lib/objectives/deferredObjectives/taskCapacityContext';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import type { DeferredObjectiveActivePlansV2 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';
import { partialDouble } from '../helpers/partialDouble';

const noPlans: DeferredObjectiveActivePlansV2 = { version: 2, plansByDeviceId: {} };
// Limits with no capacity policy, as price-only control plans with.
const noCapacity = taskPlanningPowerLimits(capacityOnlyPowerLimits(9), true);
const tariff = {
  ...capacityOnlyPowerLimits(9),
  monthlyCapacityChoice: { startsAtMs: 1_800_000_000_000, endsAtMs: 1_810_000_000_000, limitKw: 7 },
  tariffSchedule: { at: () => 3, transitions: () => [], fingerprint: 'tariff"\\calendar' },
};
const task: OrderedDeferredObjective = {
  deviceId: 'ev"\\line', priority: 1, reservationEligible: true, higherRankedDeviceIds: [], lowerRankedDeviceIds: [],
  objective: { enabled: true, kind: 'ev_soc', enforcement: 'soft', targetPercent: 70, deadlineAtMs: 1_800_000_000_000 },
};

it('preserves empty allocation contexts', () => {
  expect(withTaskAllocationContexts([], noPlans, 0, undefined, noCapacity)).toEqual([]);
});

it('hydrates each optional legacy slot to the exact current context', () => {
  for (const operating of [[], [[2, 'price"']]]) {
    for (const capacity of [[], [['tariff_capacity', JSON.stringify([
      true, 9, tariff.marginKw, tariff.periodMinutes, null,
      tariff.monthlyCapacityChoice.startsAtMs, tariff.monthlyCapacityChoice.endsAtMs,
      tariff.monthlyCapacityChoice.limitKw, tariff.tariffSchedule.fingerprint,
    ])]]]) {
      for (const grouped of [false, true]) {
        for (const battery of [undefined, 74]) {
          const contextual = {
            ...task,
            groupedGoals: grouped ? [task.objective] : undefined,
            device: partialDouble<ObjectiveDeviceInput>({ id: task.deviceId, usableEvBatteryKWh: battery }),
          };
          const current = withTaskAllocationContexts([contextual], noPlans,
            operating.length ? 2 : 0, 'price"', capacity.length ? tariff : noCapacity)[0]!.allocationContext;
          const legacy = JSON.stringify([JSON.stringify([
            ...operating, ...capacity, [
              task.deviceId, task.priority, buildObjectiveSignatureForEntry(task.objective, 'increasing'),
              ...(grouped ? [[planningGoalKey(task.objective)]] : []),
              ...(battery === undefined ? [] : [battery]),
            ],
          ]), []]);
          const restored = readStoredTaskAllocationContext(legacy);
          expect(sameTaskAllocationContext(restored, current)).toBe(true);
          const reviewed = readStoredTaskAllocationContext(JSON.stringify(['reviewed', legacy]));
          expect(reviewed).toEqual({ kind: 'reviewed', capacity: current.capacity });
          expect(sameTaskAllocationContext(reviewed, current)).toBe(false);
        }
      }
    }
  }
});

it('retains the lower-priority identity of a revision that used spare room', () => {
  const lower = { ...task, deviceId: 'lower', priority: 2 };
  const make = (revision: number, lowerPriorityContext?: { revision: number; revisedAtMs: number }) => (
    withTaskAllocationContexts([task, lower], { version: 2, plansByDeviceId: {
      [task.deviceId]: partialDouble<DeferredObjectiveActivePlansV2['plansByDeviceId'][string]>({
        objectiveSignature: 'held',
        latest: partialDouble<NonNullable<DeferredObjectiveActivePlansV2['plansByDeviceId'][string]['latest']>>({
          revision, revisedAtMs: revision * 1_000, lowerPriorityContext,
        }),
      }),
    } }, 0, undefined, noCapacity)[1]!.allocationContext
  );
  expect(make(1).higherClaims).toEqual([[task.deviceId, 'held', 1, 1_000]]);
  expect(sameTaskAllocationContext(make(1), make(2, { revision: 1, revisedAtMs: 1_000 }))).toBe(true);
  expect(sameTaskAllocationContext(make(1), make(2))).toBe(false);
});

it('uses dated capacity policy and keeps a measured peak outside the context', () => {
  const limits = capacityOnlyPowerLimits(9);
  const contextual = withTaskAllocationContexts([task], noPlans, 0, undefined, tariff)[0]!.allocationContext;
  expect(matchesTaskCapacityContext(contextual, tariff)).toBe(true);
  expect(matchesTaskCapacityContext(contextual, limits)).toBe(false);
  expect(matchesTaskCapacityContext(undefined, limits)).toBe(false);
  const base = taskCapacityContext(limits);
  expect(taskCapacityContext({ ...limits, limitKw: 8 })).not.toEqual(base);
  expect(taskCapacityContext({ ...limits, marginKw: 0.75 })).not.toEqual(base);
  expect(taskCapacityContext({ ...limits, monthPeak: { limitKw: 11, endsAtMs: 2000 } })).toEqual(base);
});

// The context keeps the key saved plans already carry: gridImportLimitKw holds
// the whole-home ceiling, so a fuse-bound home's saved plan still matches, and a
// fuse change revises it as a ceiling change would.
it('fingerprints the whole-home ceiling under the saved grid import key', () => {
  const fuseBound = {
    ...capacityOnlyPowerLimits(9),
    gridImportCeiling: { kind: 'on', limitKw: 17.25, source: 'main_fuse' },
  } as const;
  const saved = { ...taskCapacityContext(capacityOnlyPowerLimits(9))!, gridImportLimitKw: 17.25 };
  expect(taskCapacityContext(fuseBound)).toEqual(saved);
  expect(matchesTaskCapacityContext({ kind: 'reviewed', capacity: saved }, fuseBound)).toBe(true);
  const smallerFuse = { ...fuseBound, gridImportCeiling: { ...fuseBound.gridImportCeiling, limitKw: 13.8 } };
  expect(matchesTaskCapacityContext({ kind: 'reviewed', capacity: saved }, smallerFuse)).toBe(false);
  const configured = {
    ...fuseBound,
    gridImportLimitKw: 17.25,
    gridImportCeiling: { kind: 'on', limitKw: 17.25, source: 'grid_import_limit' },
  } as const;
  expect(taskCapacityContext(configured)).toEqual(saved);
});

it('rejects ambiguous legacy membership rather than guessing an authority', () => {
  const roster = JSON.stringify([['heater', 1, 'goal', 1, ['other']]]);
  expect(readStoredTaskAllocationContext(JSON.stringify([roster, []]))).toBeUndefined();
  const validRoster = JSON.stringify([['heater', 1, 'goal']]);
  expect(readStoredTaskAllocationContext(JSON.stringify([validRoster, [['other', 'main']]]))?.kind).toBe('topology');
  expect(readStoredTaskAllocationContext(JSON.stringify([validRoster, [['other', 'goal', 1]]]))).toBeUndefined();
});
