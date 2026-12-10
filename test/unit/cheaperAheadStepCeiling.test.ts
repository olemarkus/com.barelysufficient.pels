import { describe, expect, it } from 'vitest';
import { withCheaperAheadStepCeiling } from '../../lib/objectives/deferredObjectives/cheaperAheadStepCeiling';
import type { DeferredObjectiveHorizonPlan, DeferredObjectiveStep } from '../../lib/objectives/deferredObjectives/types';
import type { ObjectiveDeviceInput } from '../../lib/objectives/types';
import { partialDouble } from '../helpers/partialDouble';

const steps: DeferredObjectiveStep[] = [
  { id: '6a', usefulPowerKw: 3.8, admissionPowerKw: 4.14 },
  { id: '10a', usefulPowerKw: 6.4, admissionPowerKw: 6.9 },
  { id: '16a', usefulPowerKw: 10.2, admissionPowerKw: 11.04 },
];

const charger = partialDouble<ObjectiveDeviceInput>({
  deviceClass: 'evcharger',
  isEvCharger: true,
  steppedLoadProfile: {
    steps: [{ id: 'off', planningPowerW: 0 }, ...steps.map((step) => ({
      id: step.id, planningPowerW: step.admissionPowerKw * 1000,
    }))],
  },
} as Partial<ObjectiveDeviceInput>);

const HOUR_MS = 3_600_000;
const NOW_MS = 10 * HOUR_MS;

const bucket = (startHour: number, plannedUsefulEnergyKWh: number) => ({
  startMs: startHour * HOUR_MS, endMs: (startHour + 1) * HOUR_MS, plannedUsefulEnergyKWh,
});

const plan = (overrides: Partial<DeferredObjectiveHorizonPlan> = {}) => partialDouble<DeferredObjectiveHorizonPlan>({
  horizonStartMs: NOW_MS,
  energyNeededKWh: 10,
  unplannedUsefulEnergyKWh: 0,
  plannedBuckets: [bucket(10, 4), bucket(11, 3), bucket(12, 3)] as DeferredObjectiveHorizonPlan['plannedBuckets'],
  currentBucket: {
    keepCharging: false, bucketId: 'b', sourceBucketId: 'b', plannedUsefulEnergyKWh: 1, booked: true,
    expectedStepId: '10a',
  },
  // Ahead of the period's milestone with a cheaper period ahead: price deferral released it.
  currentHourFacts: { aheadOfHourMilestone: true, cheaperHourAhead: true, coldStartFeasible: false },
  currentHourClaim: 'released',
  ...overrides,
});

describe('withCheaperAheadStepCeiling', () => {
  it('keeps a charger that is ahead charging at its lowest step instead of releasing it', () => {
    expect(withCheaperAheadStepCeiling(plan(), charger, steps))
      .toMatchObject({ currentHourClaim: 'claimed', maximumStepId: '6a' });
  });

  it('keeps an "Avoid charging breaks" run at its lowest step once ahead', () => {
    const run = plan({
      currentHourClaim: 'claimed',
      currentBucket: {
        keepCharging: true, bucketId: 'b', sourceBucketId: 'b', plannedUsefulEnergyKWh: 1, booked: true,
        expectedStepId: '10a',
      },
    });
    expect(withCheaperAheadStepCeiling(run, charger, steps))
      .toMatchObject({ currentHourClaim: 'claimed', maximumStepId: '6a' });
  });

  it.each([
    // Behind the period's milestone the charger may climb above its booked step to catch up.
    ['the car is behind the period milestone', plan({
      currentHourClaim: 'claimed',
      currentHourFacts: { aheadOfHourMilestone: false, cheaperHourAhead: true, coldStartFeasible: false },
    })],
    ['nothing cheaper ahead', plan({
      currentHourClaim: 'claimed',
      currentHourFacts: { aheadOfHourMilestone: true, cheaperHourAhead: false, coldStartFeasible: false },
    })],
    ['the task needs nothing more', plan({ energyNeededKWh: 0, currentHourClaim: 'released' })],
    ['the bookings need the charger to climb', plan({ energyNeededKWh: 12 })],
    // Half the current period has gone without delivery: its booking can still deliver only 2 of its 4 kWh.
    ['a saved plan read mid-period is behind', plan({ horizonStartMs: NOW_MS + HOUR_MS / 2 })],
    ['the period is not booked', plan({ currentBucket: null, currentHourClaim: 'released' })],
    ['a departure ceiling applies', plan({ maximumStepId: '16a' })],
  ])('leaves the plan unchanged when %s', (_case, input) => {
    expect(withCheaperAheadStepCeiling(input, charger, steps)).toBe(input);
  });
});
