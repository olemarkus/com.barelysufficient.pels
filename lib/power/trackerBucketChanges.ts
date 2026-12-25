/**
 * Applies one sample's hourly increments or budget replacements to history.
 *
 * The store retains previous states as its diff base. Copy a changed dictionary
 * once and never edit its predecessor; an unchanged family keeps its identity.
 * Only the touched hours are enumerated, without history-sized entry arrays or
 * Maps. A changed flat dictionary still needs a shallow copy of its own keys.
 */
/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export function addToHourlyBuckets(
  previous: Record<string, number> | undefined,
  increments: ReadonlyMap<string, number>,
): Record<string, number> {
  let next = previous ?? {};
  for (const [hour, increment] of increments) {
    const value = (previous?.[hour] || 0) + increment;
    if (previous?.[hour] === value) continue;
    // eslint-disable-next-line no-restricted-syntax -- Copy once on the first change, never on later iterations.
    if (next === previous) next = { ...previous };
    next[hour] = value;
  }
  return next;
}
/* eslint-enable functional/immutable-data */

/* eslint-disable functional/immutable-data -- Local accumulator avoids per-iteration copies. */
export function updateHourlyBuckets(
  previous: Record<string, number> | undefined,
  replacements: ReadonlyMap<string, number>,
): Record<string, number> {
  let next = previous ?? {};
  for (const [hour, value] of replacements) {
    if (previous?.[hour] === value) continue;
    // eslint-disable-next-line no-restricted-syntax -- Copy once on the first change, never on later iterations.
    if (next === previous) next = { ...previous };
    next[hour] = value;
  }
  return next;
}
/* eslint-enable functional/immutable-data */

/**
 * One sample's bucket changes: this sample's increments only, except
 * `hourlyBudgets`, which holds replacement values. The retained histories stay in
 * state; materialization copies a dictionary only when a value changes,
 * preserving the snapshots held by the SQLite diff base.
 */
export type SampleBucketChanges = ReturnType<typeof createSampleBucketChanges>;

export function createSampleBucketChanges() {
  return {
    buckets: new Map<string, number>(),
    hourlySampleCounts: new Map<string, number>(),
    hourlyBudgets: new Map<string, number>(),
    controlledBuckets: new Map<string, number>(),
    uncontrolledBuckets: new Map<string, number>(),
    exemptBuckets: new Map<string, number>(),
    uncontrolledExemptBuckets: new Map<string, number>(),
    generationBuckets: new Map<string, number>(),
    exportBuckets: new Map<string, number>(),
    deviceBuckets: new Map<string, Map<string, number>>(),
  };
}
