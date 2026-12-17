import type { DailyBudgetDayPayload, DailyBudgetUiPayload } from '../../../packages/contracts/src/dailyBudgetTypes';

// One forecast hour. An absent allowance leaves planning uncapped. Zero
// means the hour has no daily budget room for managed devices.
export type BudgetOverlay = Readonly<{
  startMs: number;
  backgroundKWh: number | null;
  grossBackgroundKWh: number | null;
  controlledShareKWh: number | null;
}>;

// Capture the hourly values once. The horizon prorates them over native price intervals.
export const collectBudgetOverlays = (
  snapshot: DailyBudgetUiPayload | null,
): readonly BudgetOverlay[] => {
  if (!snapshot) return [];
  const byStart = new Map<number, BudgetOverlay>();
  for (const dateKey of [snapshot.todayKey, snapshot.tomorrowKey]) {
    const day = dateKey ? snapshot.days[dateKey] : undefined;
    if (!day) continue;
    for (const overlay of collectDayBudgetOverlays(day)) {
      if (!byStart.has(overlay.startMs)) byStart.set(overlay.startMs, overlay);
    }
  }
  return [...byStart.values()];
};

const collectDayBudgetOverlays = (
  day: DailyBudgetDayPayload,
): readonly BudgetOverlay[] => {
  const starts = day.buckets.startUtc;
  if (!Array.isArray(starts)) return [];
  // A DISABLED daily budget imposes no soft cap. The disabled-state snapshot
  // still carries an all-zero `plannedControlledKWh` array, which would read as a
  // controlled share of 0 — clamping every smart task's allocation to zero useful
  // energy (`cannot_meet`) whenever the user has daily budget off. Only the
  // learned house-load forecast, which does not depend on the budget, is read,
  // so the per-hour planning ceiling less that load is the only constraint.
  if (!day.budget.enabled) {
    const houseLoadKWh = day.buckets.plannedGrossUncontrolledKWh;
    if (!Array.isArray(houseLoadKWh)) return [];
    return starts.flatMap((startIso, index) => {
      const startMs = new Date(startIso).getTime();
      if (!Number.isFinite(startMs)) return [];
      return [{
        startMs,
        backgroundKWh: 0,
        grossBackgroundKWh: finiteOrNull(houseLoadKWh[index]),
        controlledShareKWh: null,
      }];
    });
  }
  const plannedControlledKWh = Array.isArray(day.buckets.plannedControlledKWh)
    ? day.buckets.plannedControlledKWh
    : [];
  const plannedUncontrolledKWh = Array.isArray(day.buckets.plannedUncontrolledKWh)
    ? day.buckets.plannedUncontrolledKWh
    : [];
  const plannedGrossUncontrolledKWh = day.buckets.plannedGrossUncontrolledKWh;
  return starts.flatMap((startIso, index) => {
    const startMs = new Date(startIso).getTime();
    if (!Number.isFinite(startMs)) return [];
    const backgroundKWh = finiteOrNull(plannedUncontrolledKWh[index]);
    return [{
      startMs,
      backgroundKWh,
      grossBackgroundKWh: finiteOrNull(plannedGrossUncontrolledKWh?.[index]) ?? backgroundKWh,
      controlledShareKWh: nonNegativeOrNull(plannedControlledKWh[index]),
    }];
  });
};

const finiteOrNull = (value: number | undefined): number | null => (
  typeof value === 'number' && Number.isFinite(value) ? value : null
);

// A controlled share is an energy quantity: negative is malformed, not a valid
// "no room this hour" decision. Resolve it to `null` (no daily-budget cap for
// this bucket) rather than letting it read as a 0 cap, which would silently
// make the hour unbookable on junk data — the same failure this PR fixes, from
// a different direction. Mirrors `normalizeReservedHeadroomKw` in
// `bucketAllocation.ts`, which resolves a negative headroom forecast to
// "unavailable" at the same boundary. A genuine zero share is preserved: it is
// the budget layer's real answer that this hour has nothing for managed load.
const nonNegativeOrNull = (value: number | undefined): number | null => {
  const finite = finiteOrNull(value);
  return finite === null || finite < 0 ? null : finite;
};
