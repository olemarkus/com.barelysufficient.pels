import { describe, expect, it } from 'vitest';
import { resolveCurrentHourClaim } from '../../lib/objectives/deferredObjectives/currentHourClaim';
import type {
  DeferredObjectiveActivePlanFloorShortfallCause,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';

describe('resolveCurrentHourClaim', () => {
  it('claims a booked hour, also one booked at 0 kWh', () => {
    expect(resolveCurrentHourClaim('booked_with_energy', 'none')).toEqual({
      currentHourClaim: 'claimed', claimReason: 'booked_with_energy',
    });
    expect(resolveCurrentHourClaim('booked_continuous', 'none')).toEqual({
      currentHourClaim: 'claimed', claimReason: 'booked_continuous',
    });
    expect(resolveCurrentHourClaim('booked_without_energy', 'none')).toEqual({
      currentHourClaim: 'claimed', claimReason: 'booked_without_energy',
    });
  });

  // An hour the plan did not book is one the task can finish without, unless the task
  // falls short: then it needs every hour, booked or not (e.g. a commitment saved
  // before the allocator booked every hour of a short task).
  const unbookedByCause: Array<[DeferredObjectiveActivePlanFloorShortfallCause, string]> = [
    ['budget', 'claimed'],
    ['time_capacity', 'claimed'],
    ['higher_priority_load', 'claimed'],
    ['step_power', 'released'],
    ['estimate', 'released'],
    ['none', 'released'],
  ];
  it.each(unbookedByCause)('resolves an unbooked hour with cause %s to %s', (cause, expected) => {
    expect(resolveCurrentHourClaim('unbooked', cause)).toEqual({
      currentHourClaim: expected, claimReason: expected === 'claimed' ? 'shortfall' : 'unbooked',
    });
  });
});
