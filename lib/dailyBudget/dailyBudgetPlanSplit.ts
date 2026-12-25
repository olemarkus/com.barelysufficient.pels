import type { DailyBudgetState } from './dailyBudgetTypes';

type SplitShares = {
  uncontrolled: number[];
  controlled: number[];
};

export const buildPlannedSplit = (
  plannedKWh: number[],
  splitShares: SplitShares,
  controlledMinFloors: number[],
  uncontrolledReserveFloors: number[],
  previous: Pick<DailyBudgetState, 'plannedUncontrolledKWh' | 'plannedControlledKWh'> | null,
  currentBucketIndex: number,
  shouldLockCurrent: boolean,
): Array<{ plannedUncontrolled: number; plannedControlled: number }> => {
  const previousUncontrolled = previous?.plannedUncontrolledKWh;
  const previousControlled = previous?.plannedControlledKWh;
  const hasPreviousSplit = previousUncontrolled?.length === plannedKWh.length
    && previousControlled?.length === plannedKWh.length;

  return splitShares.uncontrolled.map((_share, index) => {
    const planned = plannedKWh[index] ?? 0;
    const shouldPreservePreviousSplit = hasPreviousSplit
      && (index < currentBucketIndex || (shouldLockCurrent && index === currentBucketIndex));
    const preservedSplit = shouldPreservePreviousSplit
      ? resolvePreservedSplit(planned, previousUncontrolled?.[index], previousControlled?.[index])
      : null;
    if (preservedSplit) return preservedSplit;
    return resolveComputedSplit(
      planned,
      splitShares.controlled[index] ?? 0,
      controlledMinFloors[index] ?? 0,
      uncontrolledReserveFloors[index] ?? 0,
    );
  });
};

function resolvePreservedSplit(
  planned: number,
  previousUncontrolled: number | undefined,
  previousControlled: number | undefined,
): { plannedUncontrolled: number; plannedControlled: number } | null {
  if (!Number.isFinite(previousUncontrolled) || !Number.isFinite(previousControlled)) return null;
  const preservedUncontrolled = Math.max(0, previousUncontrolled as number);
  const preservedControlled = Math.max(0, previousControlled as number);
  const preservedTotal = preservedUncontrolled + preservedControlled;
  if (planned <= 0) {
    return {
      plannedUncontrolled: 0,
      plannedControlled: 0,
    };
  }
  if (preservedTotal <= 0) return null;
  const scale = planned / preservedTotal;
  return {
    plannedUncontrolled: preservedUncontrolled * scale,
    plannedControlled: preservedControlled * scale,
  };
}

function resolveComputedSplit(
  planned: number,
  shareControlled: number,
  controlledFloor: number,
  uncontrolledReserve: number,
): { plannedUncontrolled: number; plannedControlled: number } {
  const plannedUncontrolledFloor = Math.min(planned, Math.max(0, uncontrolledReserve));
  const maxControlled = planned - plannedUncontrolledFloor;
  const plannedControlled = Math.min(
    maxControlled,
    Math.max(planned * shareControlled, controlledFloor),
  );
  return {
    plannedUncontrolled: Math.max(0, planned - plannedControlled),
    plannedControlled,
  };
}
