import { describe, expect, it } from 'vitest';
import {
  HigherRankedLoad, orderDeferredObjectives, resolveTaskPriorityHold,
} from '../../lib/objectives/deferredObjectives/priorityAllocation';
import { DevicePowerReserves, NO_UNBOOKED_POWER } from '../../lib/objectives/deferredObjectives/devicePowerReserve';
import type { DeviceHourlyEnergyRead } from '../../lib/ports/deviceHourlyEnergy';
import { inactiveTaskEvaluation, type TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import type { DeferredObjectiveHorizonPlan } from '../../lib/objectives/deferredObjectives/types';
import { acceptedThermalCompletion } from '../helpers/taskDiagnosticFixture';
import { partialDouble } from '../helpers/partialDouble';
import { resolveHighestObjectiveAdmissionPowerKw } from '../../lib/objectives/deferredObjectives/objectiveSteps';
import type { OrderedDeferredObjective } from '../../lib/objectives/deferredObjectives/priorityAllocation';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';
import { userGoalRoster } from '../../lib/objectives/deferredObjectives/deviceGoals';
import { ModePriorityCatalog } from '../../packages/shared-domain/src/settings/modePriorities';

const device = (id: string, powerKw: number, commandAuthority = true): ObjectiveDeviceInput => ({
  id, name: id, deviceType: 'onoff', isEvCharger: false, energyIdleCapable: false,
  currentDrawKw: 0, expectedPowerKw: powerKw,
  control: { managed: true, commandAuthority },
  objectiveSessionInactive: false, waitingForCarAssociation: false, thermalDirection: 'heating',
  steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'on', planningPowerW: powerKw * 1000 }] },
});

const unknownSteps = (id: string, commandAuthority = true): ObjectiveDeviceInput => ({
  ...device(id, 3, commandAuthority), steppedLoadProfile: undefined, steppedLadderMissing: true,
});

const NOW = Date.parse('2026-12-01T18:20:00Z');
const NEXT_HOUR = Date.parse('2026-12-01T19:00:00Z');

const higherLoadOf = (
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>, reads: Record<string, DeviceHourlyEnergyRead> = {},
) => new HigherRankedLoad(new DevicePowerReserves(
  deviceById, { read: (id) => reads[id] ?? { kind: 'insufficient_history' } }, NOW,
));

/** Without history a device is reserved at its maximum step in every hour. */
const advance = (load: HigherRankedLoad, entry: OrderedDeferredObjective, known: ReadonlySet<string>) => {
  const { higherPriorityUnbookedPower, higherRankedLoadAccountedFor } = load.advance(entry, known);
  return { unbookedPowerKw: higherPriorityUnbookedPower(NEXT_HOUR), higherRankedLoadAccountedFor };
};

const energyGoal: StoredObjectiveEntry = {
  enabled: true, kind: 'energy', enforcement: 'soft', targetEnergyKWh: 2, deadlineAtMs: 32_400_000,
};

const task = (
  deviceId: string,
  higherRankedDeviceIds: readonly string[],
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
): OrderedDeferredObjective => ({
  deviceId,
  device: deviceById.get(deviceId),
  priority: higherRankedDeviceIds.length + 1,
  reservationEligible: true,
  higherRankedDeviceIds,
  lowerRankedDeviceIds: [],
  objective: energyGoal,
  goals: [energyGoal],
});

// The former per-task computation is intentionally kept independent of the
// incremental cursor: exact equality also pins its addition order.
const previousHigherLoad = (
  entry: OrderedDeferredObjective,
  known: ReadonlySet<string>,
  deviceById: ReadonlyMap<string, ObjectiveDeviceInput>,
) => {
  let unbookedPowerKw = 0;
  let higherRankedLoadAccountedFor = true;
  for (const id of entry.higherRankedDeviceIds) {
    if (known.has(id)) continue;
    const higher = deviceById.get(id);
    if (higher?.control.commandAuthority === false) continue;
    const power = higher ? resolveHighestObjectiveAdmissionPowerKw(higher) : null;
    if (power === null) higherRankedLoadAccountedFor = false;
    else unbookedPowerKw += power;
  }
  return { unbookedPowerKw, higherRankedLoadAccountedFor };
};

const randomGenerator = (seed: number) => {
  let value = seed;
  return (upperBound: number): number => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value % upperBound;
  };
};

describe('incremental higher-ranked load', () => {
  it.each([
    { roster: ['low', 'pending', 'middle', 'high'] },
    { roster: ['middle', 'low', 'high', 'pending'] },
  ])('matches a full scan with roster order $roster', ({ roster }) => {
    const devices = [
      device('low', 4), device('background', 5, false), device('middle', 1.25),
      unknownSteps('unknown'), device('ordinary', 0.75), device('high', 3),
    ];
    const deviceById = new Map(devices.map((entry) => [entry.id, entry]));
    const catalog = new ModePriorityCatalog({ Home: {
      high: 1, ordinary: 2, unknown: 3, middle: 4, background: 5, low: 6,
    } });
    const objectivesByDeviceId = Object.fromEntries(roster.map((id) => [id, task(id, [], deviceById).objective]));
    const ordered = orderDeferredObjectives(
      userGoalRoster({ objectivesByDeviceId }), deviceById, () => false, { shouldReserveMissingDevice: () => false },
      { version: 2, plansByDeviceId: {} }, (ids) => catalog.getOrder('Home', ids, () => false),
    );
    expect(ordered.map(({ deviceId, reservationEligible }) => [deviceId, reservationEligible]))
      .toEqual([['high', true], ['middle', true], ['low', true], ['pending', false]]);

    const load = higherLoadOf(deviceById);
    const known = new Set<string>();
    const results = ordered.map((entry) => {
      const incremental = advance(load, entry, known);
      expect(incremental).toEqual(previousHigherLoad(entry, known, deviceById));
      if (entry.deviceId === 'high' || entry.deviceId === 'low') known.add(entry.deviceId);
      return incremental;
    });
    expect(results.map(({ unbookedPowerKw, higherRankedLoadAccountedFor }) => (
      [unbookedPowerKw, higherRankedLoadAccountedFor]
    ))).toEqual([[0, true], [0.75, false], [2, false], [2, false]]);
  });

  it('keeps exact decimal addition order and the last duplicate device observation', () => {
    const devices = [device('a', 9), device('a', 0.1), device('b', 0.2), device('c', 0.3)];
    const deviceById = new Map(devices.map((entry) => [entry.id, entry]));
    const load = higherLoadOf(deviceById);
    const known = new Set<string>();
    for (const prefix of [[], ['a'], ['a', 'b'], ['a', 'b', 'c']]) {
      const entry = task(`task-${prefix.length}`, prefix, deviceById);
      expect(advance(load, entry, known)).toEqual(previousHigherLoad(entry, known, deviceById));
    }
    expect(advance(load, task('inactive', ['a', 'b', 'c'], deviceById), known)).toEqual({
      unbookedPowerKw: 0.1 + 0.2 + 0.3,
      higherRankedLoadAccountedFor: true,
    });
  });

  it('uses the current known set when each higher task first enters the prefix', () => {
    const devices = [unknownSteps('suppressed'), unknownSteps('background', false), device('ordinary', 2)];
    const deviceById = new Map(devices.map((entry) => [entry.id, entry]));
    const load = higherLoadOf(deviceById);
    const known = new Set<string>();
    expect(advance(load, task('suppressed', [], deviceById), known)).toEqual({
      unbookedPowerKw: 0, higherRankedLoadAccountedFor: true,
    });
    known.add('suppressed');
    expect(advance(load, task('background', ['suppressed'], deviceById), known)).toEqual({
      unbookedPowerKw: 0, higherRankedLoadAccountedFor: true,
    });
    expect(advance(load, task('ordinary', ['suppressed', 'background'], deviceById), known)).toEqual({
      unbookedPowerKw: 0, higherRankedLoadAccountedFor: true,
    });
    expect(advance(load, task('missing', ['suppressed', 'background', 'ordinary'], deviceById), known)).toEqual({
      unbookedPowerKw: 2, higherRankedLoadAccountedFor: true,
    });
    expect(advance(load, task('lower', ['suppressed', 'background', 'ordinary', 'missing'], deviceById), known)).toEqual({
      unbookedPowerKw: 2, higherRankedLoadAccountedFor: false,
    });
  });

  it('matches the full scan for randomized task subsets, duplicate devices and evolving known load', () => {
    for (let seed = 1; seed <= 250; seed += 1) {
      const random = randomGenerator(seed);
      const rankedIds = Array.from({ length: 1 + random(40) }, (_, index) => `device-${index}`);
      const devices = rankedIds.flatMap((id): ObjectiveDeviceInput[] => {
        const kind = random(6);
        if (kind === 0) return [];
        if (kind === 1) return [unknownSteps(id)];
        if (kind === 2) return [unknownSteps(id, false)];
        const powerKw = (1 + random(99)) / 10;
        if (kind === 3) return [device(id, powerKw, false)];
        if (kind === 4) return [device(id, 99), device(id, powerKw)];
        return [{ ...device(id, powerKw), steppedLoadProfile: undefined }];
      });
      const deviceById = new Map(devices.map((entry) => [entry.id, entry]));
      const known = new Set<string>();
      const load = higherLoadOf(deviceById);
      for (const [index, id] of rankedIds.entries()) {
        // Ordinary devices have no task but still enter the higher prefix.
        if (random(3) === 0) continue;
        const entry = task(id, rankedIds.slice(0, index), deviceById);
        expect(advance(load, entry, known), `seed ${seed}, rank ${index}`)
          .toEqual(previousHigherLoad(entry, known, deviceById));
        if (random(2) === 0) known.add(id);
      }
      // Missing tasks outside the reserving roster all have the same full
      // active prefix, even as each task's own known-load outcome is recorded.
      for (const id of ['inactive-a', 'inactive-b', 'inactive-c']) {
        const entry = { ...task(id, rankedIds, deviceById), reservationEligible: false };
        expect(advance(load, entry, known), `seed ${seed}, ${id}`)
          .toEqual(previousHigherLoad(entry, known, deviceById));
        known.add(id);
      }
    }
  });
});

describe('higher-ranked load with learned history', () => {
  /** The most used by hour, learned in every hour but the one at 21:00 UTC unless the whole day is. */
  const uses = (highestAt: (hour: number) => number, kind: 'learned_hours' | 'learned_day' = 'learned_hours') => {
    const learned = (atMs: number) => kind === 'learned_day' || new Date(atMs).getUTCHours() !== 21;
    const hours = {
      meteredDays: [], measuredHoursAt: () => [],
      hourAt: (atMs: number) => (learned(atMs) ? { meanKWh: 0.1, observedHours: 14 } : undefined),
      highestKWhAt: (atMs: number) => (learned(atMs) ? highestAt(new Date(atMs).getUTCHours()) : undefined),
    };
    return kind === 'learned_day'
      ? { kind, ...hours, day: { expectedKWh: () => 2.4, todayKWh: 0 } } : { kind, ...hours };
  };

  it('reserves the most each device has used in the hour, and its maximum step where that is not learned', () => {
    const deviceById = new Map([
      ['heater', { ...device('heater', 2), currentDrawKw: 1.5 }], ['tank', device('tank', 3)],
    ]);
    const load = higherLoadOf(deviceById, { heater: uses((hour) => (hour === 20 ? 5 : 0.5)), tank: uses(() => 0.25) });
    const { higherPriorityUnbookedPower: power, higherRankedLoadAccountedFor } = load.advance(
      task('car', ['heater', 'tank'], deviceById), new Set(),
    );
    expect(higherRankedLoadAccountedFor).toBe(true);
    // The heater draws 1.5 kW now.
    expect(power(NOW)).toBeCloseTo(1.75, 12);
    expect(power(NEXT_HOUR)).toBeCloseTo(0.75, 12);
    // 5 kW is above the heater's 2 kW maximum step.
    expect(power(NEXT_HOUR + 3_600_000)).toBeCloseTo(2.25, 12);
    expect(power(NEXT_HOUR + 2 * 3_600_000)).toBe(5);
  });

  it('reserves the maximum step of a device whose own task has no plan, for the tasks after it', () => {
    const deviceById = new Map([['tank', device('tank', 3)]]);
    const reserves = new DevicePowerReserves(deviceById, { read: () => uses(() => 0.25) }, NOW);
    const [before] = reserves.of(['tank']);
    reserves.holdMaximum('tank');
    expect(reserves.of(['tank']).map(({ powerKwAt }) => powerKwAt(NEXT_HOUR))).toEqual([3]);
    expect(before?.powerKwAt(NEXT_HOUR)).toBe(0.25);
  });

  it('keeps each task the devices above it, also after the walk has passed on', () => {
    const deviceById = new Map([['first', device('first', 1)], ['second', device('second', 2)]]);
    const load = higherLoadOf(deviceById);
    const powers = [[], ['first'], ['first', 'second']].map((prefix) => (
      load.advance(task(`task-${prefix.length}`, prefix, deviceById), new Set()).higherPriorityUnbookedPower
    ));
    expect(powers[0]).toBe(NO_UNBOOKED_POWER);
    expect(powers.map((power) => power(NEXT_HOUR))).toEqual([0, 1, 3]);
  });

  it('accounts for a device with no known maximum step only when every hour is learned', () => {
    const deviceById = new Map([['unknown', unknownSteps('unknown')]]);
    const advanceWith = (reads: Record<string, DeviceHourlyEnergyRead>) => (
      higherLoadOf(deviceById, reads).advance(task('car', ['unknown'], deviceById), new Set())
    );
    const day = advanceWith({ unknown: uses(() => 0.4, 'learned_day') });
    expect(day.higherRankedLoadAccountedFor).toBe(true);
    expect(day.higherPriorityUnbookedPower(NEXT_HOUR)).toBe(0.4);
    const hours = advanceWith({ unknown: uses(() => 0.4) });
    expect(hours.higherRankedLoadAccountedFor).toBe(false);
    expect(hours.higherPriorityUnbookedPower(NEXT_HOUR)).toBe(0.4);
    // Nothing is known of it, so there is no load to attribute a shortfall to.
    const unlearned = advanceWith({});
    expect(unlearned.higherRankedLoadAccountedFor).toBe(false);
    expect(unlearned.higherPriorityUnbookedPower).toBe(NO_UNBOOKED_POWER);
  });
});

describe('orderDeferredObjectives lower-ranked roster', () => {
  it('lists the devices ranked below each task, excluding the task itself', () => {
    const deviceById = new Map([
      ['first', device('first', 1)], ['second', device('second', 1)], ['third', device('third', 1)],
    ]);
    const catalog = new ModePriorityCatalog({ Home: { first: 1, second: 2, third: 3 } });
    const objective = {
      enabled: true as const, kind: 'energy' as const, enforcement: 'soft' as const,
      targetEnergyKWh: 2, deadlineAtMs: 32_400_000,
    };
    const ordered = orderDeferredObjectives(
      userGoalRoster({ objectivesByDeviceId: { second: objective } }),
      deviceById,
      () => false,
      { shouldReserveMissingDevice: () => false },
      { version: 2, plansByDeviceId: {} },
      (ids) => catalog.getOrder('Home', ids, () => false),
    );
    expect(ordered.map((entry) => [entry.higherRankedDeviceIds, entry.lowerRankedDeviceIds]))
      .toEqual([[['first'], ['third']]]);
  });
});

describe('resolveTaskPriorityHold', () => {
  const NOW_MS = 3_600_000;
  const deviceById = new Map([['heater', device('heater', 2.5)], ['unknown', unknownSteps('unknown')]]);
  const allocated: TaskEvaluation['planning'] = {
    kind: 'allocated', plan: partialDouble<DeferredObjectiveHorizonPlan>({ plannedBuckets: [] }),
  };
  const evaluationFor = (
    completion: TaskEvaluation['completion'], planning: TaskEvaluation['planning'] = allocated,
  ): TaskEvaluation => ({ ...inactiveTaskEvaluation('heater', 32_400_000, 2), completion, planning });
  const notSuppressed = { isReservationSuppressed: () => false };
  const heater = task('heater', [], deviceById);

  it.each([
    [{ kind: 'target_reached' } as const, false],
    [{ kind: 'device_stopped', stop: { kind: 'reported_limit', limit: 70 } } as const, false],
    [{ kind: 'device_stopped', stop: { kind: 'limit_reached' } } as const, true],
    [acceptedThermalCompletion, true],
    [{ kind: 'unmet' } as const, true],
    [{ kind: 'device_idle' } as const, true],
    [{ kind: 'inactive' } as const, true],
  ])('governs a planned %j task until its deadline; holds its bookings: %s', (completion, holdsBookings) => {
    expect(resolveTaskPriorityHold(heater, evaluationFor(completion), notSuppressed, NOW_MS))
      .toEqual({ holdsBookings, governs: true, suppressed: false });
  });

  it('does not govern before it has a plan, nor after its deadline', () => {
    for (const completion of [{ kind: 'target_reached' } as const, acceptedThermalCompletion, { kind: 'unmet' } as const]) {
      expect(resolveTaskPriorityHold(heater, evaluationFor(completion, { kind: 'awaiting_plan', device: 'unchanged' }),
        notSuppressed, NOW_MS)).toEqual({ holdsBookings: false, governs: false, suppressed: false });
      expect(resolveTaskPriorityHold(heater, evaluationFor(completion), notSuppressed, 32_400_000))
        .toEqual({ holdsBookings: false, governs: false, suppressed: false });
    }
  });

  it('keeps the bookings of a task that does not govern only on a device with no known maximum', () => {
    const inactive = evaluationFor(acceptedThermalCompletion, { kind: 'inactive' });
    for (const id of ['unknown', 'missing']) {
      expect(resolveTaskPriorityHold(task(id, [], deviceById), inactive, notSuppressed, NOW_MS))
        .toEqual({ holdsBookings: true, governs: false, suppressed: false });
    }
    expect(resolveTaskPriorityHold(task('unknown', [], deviceById), evaluationFor({ kind: 'target_reached' }, {
      kind: 'inactive',
    }), notSuppressed, NOW_MS)).toEqual({ holdsBookings: false, governs: false, suppressed: false });
  });

  it('withdraws a suppressed, ineligible or available-power task', () => {
    const unmet = evaluationFor({ kind: 'unmet' });
    expect(resolveTaskPriorityHold(heater, unmet, { isReservationSuppressed: () => true }, NOW_MS))
      .toEqual({ holdsBookings: false, governs: false, suppressed: true });
    expect(resolveTaskPriorityHold(heater, { ...unmet, usesAvailablePower: true }, notSuppressed, NOW_MS))
      .toEqual({ holdsBookings: false, governs: false, suppressed: true });
    expect(resolveTaskPriorityHold({ ...heater, reservationEligible: false }, unmet, notSuppressed, NOW_MS))
      .toEqual({ holdsBookings: false, governs: false, suppressed: false });
  });
});
