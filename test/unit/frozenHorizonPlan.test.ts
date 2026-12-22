import { describe, expect, it } from 'vitest';
import { buildFrozenHorizonPlan } from '../../lib/objectives/deferredObjectives/frozenHorizonPlan';
import type { DeferredObjectiveActivePlanFloorShortfallCause, DeferredObjectivePlanInterval } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type { FrozenDrawWindow } from '../../lib/objectives/deferredObjectives/frozenHorizonPlan';
import type { DeferredObjectiveStep } from '../../lib/objectives/deferredObjectives/types';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import { partialDouble } from '../helpers/partialDouble';

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.UTC(2026, 0, 1, 12, 0, 0); // hour-aligned
const STEPS: DeferredObjectiveStep[] = [
  { id: 'low', usefulPowerKw: 2, admissionPowerKw: 2 },
  { id: 'high', usefulPowerKw: 4, admissionPowerKw: 4 },
];

const build = (overrides: {
  committedHours: DeferredObjectivePlanInterval[];
  objectiveKind?: 'temperature' | 'ev_soc';
  planStatus?: 'on_track' | 'at_risk' | 'cannot_meet';
  // The settle's verdict the frozen read replays. `'none'` (no floor shortfall) is
  // the covered case, so an hour the commitment skipped is one the task can give up.
  floorShortfallCause?: DeferredObjectiveActivePlanFloorShortfallCause;
  // The saved segments; by default one full-hour window per booked hour, the shape
  // a revision saved before exact segments resolves to.
  drawWindows?: FrozenDrawWindow[];
  nowMs?: number;
}) => buildFrozenHorizonPlan(
  overrides.nowMs ?? NOW_MS,
  { deviceId: 'dev', chargingContinuity: { kind: 'off' }, continuousHeating: 'off', objective: partialDouble<DeferredObjectiveSettingsEntry>({
    kind: overrides.objectiveKind ?? 'temperature',
    enforcement: 'soft',
    deadlineAtMs: NOW_MS + 6 * HOUR_MS,
  }) },
  {
    hours: overrides.committedHours,
    floorShortfallCause: overrides.floorShortfallCause ?? 'none',
    budgetContributedToShortfall: false,
    planStatus: overrides.planStatus ?? 'on_track',
    drawWindows: overrides.drawWindows ?? overrides.committedHours
      .filter((hour) => hour.plannedKWh > 0)
      .map((hour) => ({ startMs: hour.startsAtMs, endMs: hour.startsAtMs + HOUR_MS, plannedKWh: hour.plannedKWh })),
  },
  { energyNeededKWh: 3, energyExpectedKWh: 3 },
  STEPS,
);

describe('buildFrozenHorizonPlan', () => {
  it('builds currentBucket + plannedBuckets from the frozen commitment and carries the persisted status', () => {
    const plan = build({
      planStatus: 'at_risk',
      committedHours: [
        { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 2, plannedAdmissionPowerKw: 2.4 },
        { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1 },
      ],
    });
    expect(plan.status).toBe('at_risk');
    expect(plan.currentBucket?.plannedUsefulEnergyKWh).toBe(2);
    // 2 kWh in one hour ⇒ the lowest step that delivers it is 'low' (2 kW).
    expect(plan.currentBucket?.expectedStepId).toBe('low');
    // Source ids match the allocator's hour-aligned ISO convention.
    expect(plan.plannedBuckets.map((b) => b.sourceBucketId)).toEqual([
      new Date(NOW_MS).toISOString(),
      new Date(NOW_MS + 2 * HOUR_MS).toISOString(),
    ]);
    expect(plan.plannedBuckets.find((b) => b.current)?.startMs).toBe(NOW_MS);
    expect(plan.plannedBuckets.find((b) => b.current)?.plannedAdmissionPowerKw).toBe(2.4);
    expect(plan.plannedUsefulEnergyKWh).toBe(3);
  });

  // Regression, prod 2026-10-06: a lower task booked only the part of an hour a
  // higher-priority water heater left free. Its frozen read must promise that
  // energy in its own window only, so admission does not boost it while the
  // heater draws (`admission.resolveDecision`).
  it('promises a shared hour\'s energy only inside the task\'s own saved window', () => {
    const committedHours = [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1.2 }];
    const ownWindow = { startMs: NOW_MS + 24 * 60 * 1000, endMs: NOW_MS + 48 * 60 * 1000, plannedKWh: 0.8 };
    const beforeWindow = build({ committedHours, drawWindows: [ownWindow], nowMs: NOW_MS + 10 * 60 * 1000 });
    expect(beforeWindow.currentBucket?.plannedUsefulEnergyKWh).toBe(0);
    expect(beforeWindow.currentBucket?.expectedStepId).toBeNull();
    // Booked at 0 kWh here: still claimed, running on whatever is free.
    expect(beforeWindow.currentHourClaim).toBe('claimed');

    const insideWindow = build({ committedHours, drawWindows: [ownWindow], nowMs: NOW_MS + 30 * 60 * 1000 });
    expect(insideWindow.currentBucket?.plannedUsefulEnergyKWh).toBe(0.8);
    expect(insideWindow.currentBucket?.authorityEndsAtMs).toBe(ownWindow.endMs);
    // 0.8 kWh over the window's 24 minutes is 2 kW: the 'low' step.
    expect(insideWindow.currentBucket?.expectedStepId).toBe('low');
    const afterWindow = build({ committedHours, drawWindows: [ownWindow], nowMs: ownWindow.endMs });
    expect(afterWindow.currentBucket?.plannedUsefulEnergyKWh).toBe(0);
  });

  it('keeps exact source identity and cannot raise the requested rung beyond a saved power bound', () => {
    const startsAtMs = NOW_MS + HOUR_MS / 4;
    const endsAtMs = NOW_MS + HOUR_MS / 2;
    const plan = build({
      nowMs: startsAtMs + 1,
      committedHours: [{ startsAtMs, endsAtMs, plannedKWh: 0.6, plannedAdmissionPowerKw: 2 }],
      drawWindows: [{
        startMs: startsAtMs, endMs: endsAtMs, sourceBucketId: 'original', physicalSpanStartMs: NOW_MS,
        stepId: 'low', plannedAdmissionPowerKw: 2, plannedKWh: 0.6,
      }],
    });
    expect(plan.currentBucket).toMatchObject({ sourceBucketId: 'original', expectedStepId: 'low' });
    expect(plan.plannedBuckets[0]).toMatchObject({
      sourceBucketId: 'original', physicalSpanStartMs: NOW_MS, availableStepId: 'low',
    });
  });

  it('reads the step off the saved window, not the whole hour', () => {
    const committedHours = [{ startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 1.5 }];
    // 1.5 kWh in a 30-minute window needs 3 kW: 'high' (4 kW), where the whole hour
    // would read 1.5 kW and pick 'low'.
    const plan = build({
      committedHours,
      drawWindows: [{ startMs: NOW_MS + 30 * 60 * 1000, endMs: NOW_MS + HOUR_MS, plannedKWh: 1.5 }],
      nowMs: NOW_MS + 40 * 60 * 1000,
    });
    expect(plan.currentBucket?.expectedStepId).toBe('high');
  });

  it('releases (currentBucket null) when the current hour is not in the commitment', () => {
    const plan = build({ committedHours: [{ startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 1 }] });
    expect(plan.currentBucket).toBeNull();
    expect(plan.currentHourClaim).toBe('released');
  });

  it('uses the settled budget cause even when the frozen status detail is a placeholder', () => {
    const plan = build({ planStatus: 'at_risk', committedHours: [], floorShortfallCause: 'budget' });
    expect(plan).toMatchObject({
      statusDetail: 'planned_using_deadline_reserve', floorShortfallCause: 'budget', budgetRole: 'sole',
      currentHourClaim: 'claimed', claimReason: 'shortfall',
    });
  });

  it('claims a saved hour booked at 0 kWh, with nothing promised', () => {
    // Every saved hour is a booking. One the forecast left no room for carries 0 kWh:
    // the task claims it and runs on capacity that turns out to be free.
    const plan = build({
      committedHours: [
        { startsAtMs: NOW_MS, endsAtMs: (NOW_MS) + 3_600_000, plannedKWh: 0 },
        { startsAtMs: NOW_MS + 2 * HOUR_MS, endsAtMs: (NOW_MS + 2 * HOUR_MS) + 3_600_000, plannedKWh: 2 },
      ],
    });
    expect(plan.currentBucket).toMatchObject({ plannedUsefulEnergyKWh: 0, booked: true, expectedStepId: null });
    expect(plan.currentHourClaim).toBe('claimed');
  });
});
