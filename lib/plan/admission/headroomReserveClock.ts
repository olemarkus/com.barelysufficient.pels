/**
 * A startup reservation's clock. The bound is on time spent HOLDING (cycles in which a restore
 * lane runs, so a lower-priority device could have been admitted into the block), not on
 * wall-clock since arming: a capacity-tight hour spends much of its time in shortfall, overshoot or
 * a cooldown, when nothing is restored and the reserve holds nobody back, and a wall-clock bound
 * let those cycles use up the window before a real block appeared. The budget-exempt lane counts
 * too, whoever holds the reserve: it admits against the same reduced headroom, so a home pinned
 * under its daily budget for hours still lapses the reserve in its window.
 *
 *  - `holding`: armed in `hourBucketKey`, with the held time so far, when it was last ticked, and
 *    whether that cycle held. The time up to the next cycle is the plan of THAT cycle at work, so
 *    it counts as held by that cycle's answer, not the next one's. A clock from an earlier hour
 *    starts over, as an expired one does, since smart tasks book by the hour.
 *  - `expired`: held past the bound in `hourBucketKey`. It stays expired for the rest of that hour
 *    and arms afresh in a later one; a wall-clock stamp could never re-arm once lapsed, even after
 *    the blocking load had gone.
 *  - `released`: the device started under this grant. A one-shot: get it going, then stay out of
 *    the way. Without the latch, a device whose only start evidence is instantaneous draw (a
 *    target-only thermostat has no binary handle and no step axis) alternates between satisfied and
 *    waiting as its element duty cycles, holding lower-priority devices out indefinitely. Dropped
 *    when the permission goes away, since the record is rebuilt from the flagged devices.
 */
export type HeadroomReserveClock =
  | { kind: 'holding'; heldMs: number; lastTickMs: number; heldLastCycle: boolean; hourBucketKey: string }
  | { kind: 'expired'; hourBucketKey: string }
  | { kind: 'released' };
