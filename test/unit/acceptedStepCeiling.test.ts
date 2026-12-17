import { describe, expect, it } from 'vitest';
import {
  clampStepToMaximum, getSteppedLoadNextRestoreStep, resolveHighestPermittedStep,
} from '../../lib/plan/planSteppedLoad';

const off = { id: 'off', planningPowerW: 0 };
const medium = { id: 'medium', planningPowerW: 800 };
const high = { id: 'high', planningPowerW: 1800 };
const profile = { steps: [off, medium, high] };

describe('accepted step ceiling', () => {
  it('does not raise the step when a legacy ceiling ID disappears', () => {
    const device = { steppedLoadProfile: profile, maximumStepId: 'stale' };
    expect(resolveHighestPermittedStep(device)).toEqual(off);
    expect(clampStepToMaximum(device, high)).toEqual(off);
    expect(getSteppedLoadNextRestoreStep({ ...device, currentOn: false })).toBeNull();
  });

  it('does not enlarge the power bound when the same ID is assigned greater watts', () => {
    const device = { steppedLoadProfile: profile, maximumStepId: 'high', maximumStepPowerW: 1000 };
    expect(resolveHighestPermittedStep(device)).toEqual(medium);
    expect(clampStepToMaximum(device, high)).toEqual(medium);
    expect(getSteppedLoadNextRestoreStep({ ...device, currentOn: false })?.id).toBe('medium');
  });
});
