import { describe, expect, it } from 'vitest';
import { buildEmptyCapacityStateSummary } from '../../lib/power/capacityStateSummary';
import { OvershootIncident } from '../../lib/plan/overshootIncident';
import { resolvePlanRebuildPosture } from '../../lib/plan/planRebuildPosture';
import type { StorageLeverState } from '../../lib/plan/planState';

/** A state with nothing pending and no overshoot. */
const idleState = () => ({
  actuation: { hasInFlight: () => false },
  pendingTargetCommands: {},
  pendingBinaryCommands: {},
  storageLeverByDevice: {},
  overshoot: new OvershootIncident(),
});

/** A battery hold: the continuous policy on a battery read this cycle unless overridden. */
const lever = (overrides: Partial<StorageLeverState> = {}): StorageLeverState => ({
  setpointW: -1000, purpose: 'continuous', baseline: true, continuousReason: 'supply_house',
  increaseDecidedAtMs: 0, creditBaseW: 0, lastDecreaseAtMs: 0, chargeRaisedAtMs: 0, chargeIncreasedAtMs: 0, dischargeRaisedAtMs: 0, lastNeedAtMs: 0,
  limitedChargeW: 0, stepW: 5, reading: { kind: 'read' },
  ...overrides,
});

/** A state whose overshoot incident is open. */
const activeIncident = (): OvershootIncident => {
  const incident = new OvershootIncident();
  incident.enter(Date.now());
  return incident;
};

// The one producer of what the throttle gates on. The shortfall half is pinned
// on the single field it reads: the summary's blocker counters and in-flight
// flag say why load is not actionable, not whether any is.
const summaryWith = (overrides: Partial<ReturnType<typeof buildEmptyCapacityStateSummary>>) => ({
  ...buildEmptyCapacityStateSummary(),
  summarySource: 'plan_snapshot' as const,
  summarySourceAtMs: 0,
  ...overrides,
});

describe('resolvePlanRebuildPosture', () => {
  it('bypasses suppression for a failed relay only on meter evidence newer than the previous verdict', () => {
    const pending = { ...idleState(), relayShedVerdictAfterMs: 100 };
    for (const atMs of [undefined, 90, 100]) {
      expect(resolvePlanRebuildPosture(null, pending, false, atMs).relayShedVerdictPending).toBeUndefined();
    }
    expect(resolvePlanRebuildPosture(null, pending, false, 101).relayShedVerdictPending).toBe(true);
  });

  it('reads shortfall unrecoverability off remainingActionableControlledLoad alone', () => {
    for (const extra of [
      { blockedByCooldownDevices: 1 },
      { blockedByPenaltyDevices: 1 },
      { actuationInFlight: true },
      {},
    ]) {
      const posture = resolvePlanRebuildPosture(
        summaryWith({ remainingActionableControlledLoad: false, ...extra }),
        idleState(),
        false,
      );
      expect(posture.shortfallUnrecoverable).toBe(true);
    }
  });

  it('is not unrecoverable when there is no plan yet, or load remains', () => {
    expect(resolvePlanRebuildPosture(null, idleState(), false).shortfallUnrecoverable).toBe(false);
    expect(resolvePlanRebuildPosture(summaryWith({ remainingActionableControlledLoad: true }), idleState(), false)
      .shortfallUnrecoverable).toBe(false);
  });

  it('never counts an unactionable overshoot as converging', () => {
    // An unwinnable overshoot with nothing in flight: convergence would bypass
    // the throttle's anti-storm gates on a plan that cannot change anything.
    const posture = resolvePlanRebuildPosture(
      summaryWith({ remainingActionableControlledLoad: false, remainingReducibleControlledLoad: false }),
      { ...idleState(), overshoot: activeIncident() },
      false,
    );
    expect(posture.unactionable).toBe(true);
    expect(posture.planConvergenceActive).toBe(false);
  });

  it('counts a held battery that follows the meter as converging, so each meter change reaches it', () => {
    const holding = (held: StorageLeverState) => resolvePlanRebuildPosture(
      null, { ...idleState(), storageLeverByDevice: { battery: held } }, false,
    ).planConvergenceActive;
    expect(holding(lever())).toBe(true);
    expect(holding(lever({ setpointW: 800, continuousReason: 'store_solar' }))).toBe(true);
    // A capacity limit hold is a limit's own work; an unread battery cannot follow anything.
    expect(holding(lever({ purpose: 'limit', baseline: undefined }))).toBe(false);
    expect(holding(lever({ reading: { kind: 'unread', sinceMs: 0 } }))).toBe(false);
    expect(resolvePlanRebuildPosture(null, idleState(), false).planConvergenceActive).toBe(false);
    // No managed load left to shed: the battery still follows an unmanaged load.
    const nothingToShed = summaryWith({ remainingActionableControlledLoad: false, remainingReducibleControlledLoad: false });
    const withBattery = { ...idleState(), storageLeverByDevice: { battery: lever() } };
    expect(resolvePlanRebuildPosture(nothingToShed, withBattery, false).planConvergenceActive).toBe(true);
    // An unwinnable overshoot keeps its anti-storm guards, battery or not.
    expect(resolvePlanRebuildPosture(nothingToShed, { ...withBattery, overshoot: activeIncident() }, false)
      .planConvergenceActive).toBe(false);
  });
});
