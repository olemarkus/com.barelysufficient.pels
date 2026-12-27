// Integration coverage for the surplus-TRACKING ceiling: the rung the allocator
// bought a device becomes a CEILING on its keep step and on its restore climb,
// while capacity shedding, boost and an active smart task all still outrank it.
//
// Driven through the real `resolveSteppedKeepDesiredStepIdFor` / `resolveSurplusHold`
// rather than a mocked planner, so what is pinned is the composition — which
// clamp wins — not a restatement of each helper's own unit contract.
import { describe, expect, it } from 'vitest';
import { resolveSteppedKeepDesiredStepId } from '../../lib/plan/planSteppedLoad';
import { resolveSurplusHold } from '../../lib/plan/shedding/surplusHold';
import { type SurplusTrackingDecision } from '../../lib/plan/planState';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { buildPlanInputDevice, keepDesiredStepIdUnder, steppedProfile } from '../utils/planTestUtils';
import type { PlanInputDevice } from '../../lib/plan/planTypes';

const CHARGER = 'charger';

const keepDevice = (overrides: Record<string, unknown> = {}) => ({
  steppedLoadProfile: steppedProfile,
  selectedStepId: 'max',
  reportedStepId: 'max',
  desiredStepId: 'max',
  currentOn: true,
  plannedState: 'keep',
  ...overrides,
});

const buildTracker = (overrides: Partial<PlanInputDevice> = {}): PlanInputDevice => (
  buildPlanInputDevice({
    id: CHARGER,
    name: CHARGER,
    steppedLoadProfile: steppedProfile,
    selectedStepId: 'max',
    currentOn: true,
    commandableNow: true,
    surplusTracking: true,
    ...overrides,
  } as Parameters<typeof buildPlanInputDevice>[0])
);

describe('surplus tracking ceiling — keep path', () => {
  it('lowers a device sitting above its allocation to the allocated rung', () => {
    expect(keepDesiredStepIdUnder(keepDevice(), false, false, 'low')).toBe('low');
  });

  it('leaves a device already below its allocation alone — the ceiling never raises', () => {
    expect(keepDesiredStepIdUnder(keepDevice({
      selectedStepId: 'low', reportedStepId: 'low', desiredStepId: 'low',
    }), false, false, 'max')).toBe('low');
  });

  it('enforces a hard maximum even with boost, and composes with surplus', () => {
    const capped = keepDevice({ maximumStepId: 'medium' });
    expect(keepDesiredStepIdUnder(capped, false, true, 'low')).toBe('medium');
    expect(keepDesiredStepIdUnder(capped, false, false, 'low')).toBe('low');
    expect(resolveSteppedKeepDesiredStepId(capped)).toBe('medium');
  });

  it('enforces the named maximum when another rung has equal planning power', () => {
    const profile = { steps: [{ id: 'a', planningPowerW: 1000 }, { id: 'b', planningPowerW: 1000 }] };
    const capped = keepDevice({ steppedLoadProfile: profile, maximumStepId: 'a',
      selectedStepId: 'b', desiredStepId: 'b', reportedStepId: 'b' });
    expect(resolveSteppedKeepDesiredStepId(capped)).toBe('a');
  });

  it('is a no-op for a device with no allocation', () => {
    expect(resolveSteppedKeepDesiredStepId(keepDevice())).toBe('max');
  });

  it('yields to boost — a live demand outranks "use only your own sun"', () => {
    expect(keepDesiredStepIdUnder(keepDevice(), false, true, 'low')).toBe('max');
  });

  it('composes with the fairness clamp, and the LOWER of the two wins', () => {
    // Another device is limited, so the fairness clamp wants `low`; the surplus
    // allocation would have allowed `medium`. The device must end up at `low` —
    // capacity pressure is not something a solar allocation can overrule.
    expect(keepDesiredStepIdUnder(keepDevice(), true, false, 'medium')).toBe('low');
  });
});

describe('surplus tracking ceiling — the hold', () => {
  const hold = (device: PlanInputDevice, decision: SurplusTrackingDecision | undefined) => {
    const state = createPlanEngineState();
    if (decision !== undefined) state.surplusTrackingByDevice[device.id] = decision;
    return resolveSurplusHold([device], state, new Set());
  };

  it('holds a device the allocator stopped, and says what it needs', () => {
    const result = hold(buildTracker(), { kind: 'stopped', needKw: 4.14 });
    expect(result.holdIds.has(CHARGER)).toBe(true);
    expect(result.reasonById.get(CHARGER)).toEqual({
      code: PLAN_REASON_CODES.awaitingSolarSurplus,
      needKw: 4.14,
    });
  });

  it('does NOT hold a device holding a rung — it is limited, not waiting', () => {
    expect(hold(buildTracker(), { kind: 'rung', stepId: 'low', funded: true }).holdIds.has(CHARGER)).toBe(false);
  });

  it('does not hold a device with NO decision — absence is not a stop', () => {
    // Absence means the allocator had no answer: not a stepped load, not
    // commandable (an unplugged charger), or no runnable rung. Shedding on that
    // would stop a device for want of sun it was never going to draw.
    expect(hold(buildTracker(), undefined).holdIds.has(CHARGER)).toBe(false);
  });

  it('leaves WHERE a stopped device parks to the shed action, claiming no rung itself', () => {
    // The hold says only THAT the device stops. It deliberately hands the
    // shedding plan no step target, so materialization reaches the configured
    // shed behaviour and a solar stop lands exactly where a capacity stop does.
    const result = hold(buildTracker(), { kind: 'stopped', needKw: 1.25 });
    expect(result).not.toHaveProperty('stepTargetById');
  });

  it.each([undefined, true] as const)('keeps a boosted device running with trial increase=%s', (stepUpSparePowerOnly) => {
    // The keep and restore ceiling paths both bypass on boost, but they run
    // AFTER materialization has read the shed set: a device held here is already
    // `plannedState: 'shed'` and the restore candidates reject it, so those
    // bypasses never execute. The hold itself has to honour the boost, or a
    // low-battery charger stays off until the sun comes back.
    const boosted = buildTracker({ boostRequested: true, stepUpSparePowerOnly });
    const result = hold(boosted, { kind: 'stopped', needKw: 1.25 });
    expect(result.holdIds.has(CHARGER)).toBe(false);
  });

  it('never holds a device an active smart task governs', () => {
    const device = buildTracker();
    const state = createPlanEngineState();
    state.surplusTrackingByDevice[device.id] = { kind: 'stopped', needKw: 1.25 };
    const result = resolveSurplusHold([device], state, new Set([CHARGER]));
    expect(result.holdIds.has(CHARGER)).toBe(false);
  });
});
