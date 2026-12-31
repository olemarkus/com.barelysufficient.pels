import { describe, expect, it, vi } from 'vitest';
import { NO_UNBOOKED_POWER, type UnbookedPower } from '../../lib/objectives/deferredObjectives/devicePowerReserve';
import { resolveHigherPriorityContentionEvaluation } from '../../lib/objectives/deferredObjectives/contentionOverlay';
import { reportHigherPriorityContention } from '../../lib/objectives/deferredObjectives/contentionReporting';
import { inactiveTaskEvaluation, type TaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import type {
  DeferredObjectiveHorizonPlan, DeferredObjectivePriorityReservation,
} from '../../lib/objectives/deferredObjectives/types';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import { partialDouble } from '../helpers/partialDouble';

const evaluation = (
  unplannedUsefulEnergyKWh: number,
  frozenRead = false,
  current: Partial<DeferredObjectiveHorizonPlan> = {},
): TaskEvaluation => ({
  ...inactiveTaskEvaluation('lower-task', 3_600_000, 65),
  progress: { kind: 'known', value: 50, direction: 'increasing' },
  completion: { kind: 'unmet' },
  planning: { kind: 'allocated', plan: partialDouble<DeferredObjectiveHorizonPlan>({
    unplannedUsefulEnergyKWh,
    ...(frozenRead ? { frozenRead: true as const } : {}),
    status: 'at_risk', statusDetail: 'feasible_above_floor',
    currentBucket: null, plannedBuckets: [], currentHourClaim: 'released',
    ...current,
  }) },
});
const reservations = [partialDouble<DeferredObjectivePriorityReservation>({})];

describe('operational task contention', () => {
  it('keeps an idle interval released when the partial price fallback already covers the remainder', () => {
    const partial = evaluation(1, false, {
      horizonStartMs: 0,
      status: 'on_track',
      statusDetail: 'planned_with_margin',
      partialPriceSchedule: {
        fallbackWindows: [{ startsAtMs: 1_800_000, endsAtMs: 3_600_000, plannedKWh: 1 }],
      },
    });
    const buildWithoutReservations = vi.fn(() => evaluation(0));
    expect(resolveHigherPriorityContentionEvaluation(partial, reservations, NO_UNBOOKED_POWER, buildWithoutReservations)).toBe(partial);
    expect(buildWithoutReservations).not.toHaveBeenCalled();
  });

  it('attributes competing claims only after the unconstrained control allocation fits', () => {
    const constrained = evaluation(1, false, { budgetContributedToShortfall: true });
    const result = resolveHigherPriorityContentionEvaluation(constrained, reservations, NO_UNBOOKED_POWER, () => evaluation(0));
    expect(result.planning).toMatchObject({ kind: 'allocated', plan: {
      status: 'at_risk', statusDetail: 'limited_by_higher_priority_task', currentHourClaim: 'claimed',
      floorShortfallCause: 'higher_priority_load', claimReason: 'shortfall', budgetRole: 'none',
    } });
    expect(result.completion).toEqual({ kind: 'unmet' });
    const misleadingReport = partialDouble<DeferredObjectiveDiagnostic>({
      evaluation: constrained, trajectory: { kind: 'resolved', status: 'satisfied' },
      reasonCode: 'objective_stalled_near_target',
    });
    expect(reportHigherPriorityContention(misleadingReport, result)).toMatchObject({
      evaluation: result, trajectory: { kind: 'resolved', status: 'at_risk' },
      reasonCode: 'limited_by_higher_priority_task',
    });
  });

  it('keeps an interim departure hold released when contention needs every hour', () => {
    const constrained = evaluation(1, false, { departureHold: 'interim' });
    const result = resolveHigherPriorityContentionEvaluation(constrained, reservations, NO_UNBOOKED_POWER, () => evaluation(0));
    expect(result.planning).toMatchObject({ kind: 'allocated', plan: {
      floorShortfallCause: 'higher_priority_load', currentHourClaim: 'released', claimReason: 'departure_interim',
    } });
  });

  it('attributes a shortfall to the power reserved for a device above, with no bookings', () => {
    const constrained = evaluation(1);
    const attribute = (higherPriorityUnbookedPower: UnbookedPower) => resolveHigherPriorityContentionEvaluation(
      constrained,
      [],
      higherPriorityUnbookedPower,
      () => evaluation(0),
    );
    expect(attribute(() => 2).planning).toMatchObject({ kind: 'allocated', plan: {
      status: 'at_risk', statusDetail: 'limited_by_higher_priority_task',
    } });
    expect(attribute(NO_UNBOOKED_POWER)).toBe(constrained);
  });

  it('keeps the original allocation when the control still falls short or is inactive', () => {
    const constrained = evaluation(1);
    for (const control of [evaluation(0.5), inactiveTaskEvaluation('lower-task', 3_600_000, 65)]) {
      expect(resolveHigherPriorityContentionEvaluation(
        constrained,
        reservations,
        NO_UNBOOKED_POWER,
        () => control,
      )).toBe(constrained);
    }
  });

  it('keeps frozen commitment truth without running a fresh attribution probe', () => {
    const frozen = evaluation(1, true);
    const buildWithoutReservations = vi.fn(() => evaluation(0));
    expect(resolveHigherPriorityContentionEvaluation(frozen, reservations, NO_UNBOOKED_POWER, buildWithoutReservations)).toBe(frozen);
    expect(buildWithoutReservations).not.toHaveBeenCalled();
  });
});
