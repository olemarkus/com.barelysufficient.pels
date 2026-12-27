import { describe, expect, it, vi } from 'vitest';
import type { NormalizedBucket } from '../../lib/objectives/deferredObjectives/bucketAllocation';
import {
  CurrentPeriodNeedChecks, decideCurrentPeriod, type CurrentPeriodAnswer,
} from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import type { StoredObjectiveEntry } from '../../lib/objectives/deferredObjectives/goalIdentity';

const objective = {
  enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 22,
  deadlineAtMs: 3600_000, goalIdentity: { version: 1, id: 'heat', revision: 1, startsAtMs: 0 },
} as const satisfies StoredObjectiveEntry;

const COVERED = { kind: 'covered_later' } as const;
const AS_NEEDED = { kind: 'as_needed' } as const;

describe('current period release latch', () => {
  it('keeps an unavailable answer until the exact commitment span changes', () => {
    const owner = new CurrentPeriodNeedChecks();
    const check = vi.fn<() => CurrentPeriodAnswer | null>().mockReturnValueOnce(null).mockReturnValue(COVERED);
    const obligation = { objective, revisionKey: 'rev:4,window:[0,300)' };
    expect(owner.hold('heater', obligation, 1000, check)).toEqual(AS_NEEDED);
    expect(owner.hold('heater', obligation, 2000, check)).toEqual(AS_NEEDED);
    expect(check).toHaveBeenCalledOnce();
    expect(owner.hold('heater', { ...obligation, revisionKey: 'rev:4,window:[300,900)' }, 300_000, check)).toEqual(COVERED);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('separates identical replacements and revisions inside the same quarter', () => {
    const owner = new CurrentPeriodNeedChecks();
    const check = vi.fn<() => CurrentPeriodAnswer | null>().mockReturnValueOnce(COVERED).mockReturnValue(AS_NEEDED);
    const revisionKey = 'revision';
    expect(owner.hold('heater', { objective, revisionKey }, 1000, check)).toEqual(COVERED);
    const replacement = { ...objective, goalIdentity: { ...objective.goalIdentity, id: 'replacement' } };
    expect(owner.hold('heater', { objective: replacement, revisionKey }, 2000, check)).toEqual(AS_NEEDED);
    const changed = { ...replacement, goalIdentity: { ...replacement.goalIdentity, revision: 2 } };
    expect(owner.hold('heater', { objective: changed, revisionKey }, 3000, check)).toEqual(AS_NEEDED);
    expect(check).toHaveBeenCalledTimes(3);
  });
});

const HOUR_MS = 3_600_000;
const STEPS = [
  { id: 'low', usefulPowerKw: 1.25, admissionPowerKw: 1.25 },
  { id: 'medium', usefulPowerKw: 3.75, admissionPowerKw: 3.75 },
  { id: 'max', usefulPowerKw: 5, admissionPowerKw: 5 },
] as const;

const hour = (index: number, current = false): NormalizedBucket => ({
  id: `h${index}`, sourceBucketId: `h${index}`, startMs: index * HOUR_MS, endMs: (index + 1) * HOUR_MS,
  durationHours: 1, price: null, reserve: false, current, dailyBudgetCapKWh: Number.POSITIVE_INFINITY,
  higherPriorityReservedKWh: 0, higherPriorityAdmissionPowerKw: undefined, room: { kind: 'unbounded' },
});

describe('the current period answer', () => {
  // Three cheaper hours that hold 15 kWh at the 5 kW top step, after a dear hour booked at 1.25 kW.
  const decide = (
    needKWh: number, cheaper = [hour(2), hour(3), hour(4)], booked: string | null = 'low', dearBookedKWh = 0,
    reserve: NormalizedBucket[] = [],
  ) => decideCurrentPeriod(needKWh, hour(0, true), cheaper, dearBookedKWh, reserve, [...STEPS], booked);

  it('gives the period up when the cheaper booked periods hold the rest', () => {
    expect(decide(15)).toEqual({ kind: 'covered_later' });
  });

  it('keeps a dear period to its booked step when that step and the cheaper periods hold the rest', () => {
    expect(decide(16)).toEqual({ kind: 'up_to_step', step: STEPS[0] });
  });

  it('keeps to the booked step when a later dear booking covers what the cheaper periods leave', () => {
    // 1.25 kWh here and 1.25 kWh booked in a later dear hour hold the 17 kWh with the cheaper 15.
    expect(decide(17, undefined, 'low', 1.25)).toEqual({ kind: 'up_to_step', step: STEPS[0] });
  });

  it('keeps to the booked step when the reserve hour covers what the bookings leave', () => {
    // The last hour before ready-by holds 5 kWh at the top step, booked or not, but never lets
    // the period be given up.
    const reserve = [{ ...hour(5), reserve: true }];
    expect(decide(19, undefined, 'low', 0, reserve)).toEqual({ kind: 'up_to_step', step: STEPS[0] });
    expect(decide(15.5, undefined, 'low', 0, reserve)).toEqual({ kind: 'up_to_step', step: STEPS[0] });
  });

  it('raises the limit only to the step the need asks for', () => {
    expect(decide(17)).toEqual({ kind: 'up_to_step', step: STEPS[1] });
    // Even the top step cannot finish here, so the period runs as the task needs.
    expect(decide(25)).toEqual({ kind: 'as_needed' });
    expect(decide(19.5)).toEqual({ kind: 'as_needed' });
  });

  it('takes what it needs where no cheaper period is booked after it', () => {
    expect(decide(16, [])).toEqual({ kind: 'as_needed' });
  });

  it('has no step to keep to in a period booked without energy', () => {
    expect(decide(16, undefined, null)).toEqual({ kind: 'as_needed' });
  });
});
