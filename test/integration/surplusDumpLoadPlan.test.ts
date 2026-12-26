import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { withDeviceConfiguration } from '../utils/planTestUtils';
import { SwapLedger } from '../../lib/plan/swap';
import { hasBinaryCommand } from '../../lib/executor/executablePlan';
// Integration tests for the binary "Run on solar surplus" dump-load rung (PR-7).
//
// WHAT THIS PROBES: the planner layer end to end through the REAL PlanBuilder —
// deferred decoration (identity) → context → shedding → the hoisted surplus
// allocator (`resolveSurplusEligibility`) → the standing hold
// (`resolveSurplusHold`) → materialization → restore → reason normalization →
// the executable projection — plus the release lane
// (`applyUncontrolledBinaryRestore`), which refuses a surplus hold because the
// planner never records it as a shed PELS undoes, and the producer
// stamp wiring in `toPlanDevice`. Nothing internal mocked; the layer's outward
// seams (capacity guard totals, power tracker, deps, a faked clock) are provided
// directly.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import CapacityGuard from '../../lib/power/capacityGuard';
import { buildPelsStatus } from '../../lib/plan/pelsStatus';
import { PriceLevel } from '../../lib/price/priceLevels';
import { PlanBuilder } from '../../lib/plan/planBuilder';
import { decorateWithoutDeferredObjectives } from '../../lib/plan/planBuilderDecoration';
import { type PlanEngineState } from '../../lib/plan/planState';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import {
  type BinaryControlDiscriminantProbe,
  type DevicePlan,
  type MeteredKind,
  type MeteredPlanInputDevice,
  type PlanInputDevice,
  withBinaryDiscriminant,
} from '../../lib/plan/planTypes';
import { resolveFixtureCurrentOn, withFixtureResidualKw } from '../utils/planTestUtils';
import { SURPLUS_ABSORB_SETTLE_MS } from '../../lib/plan/admission/surplusAbsorb';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { buildExecutablePlan, hasExecutableShedDevices } from '../utils/executionDecisionFixture';
import {
  applyBinarySheddingToDevice,
  applyUncontrolledBinaryRestore,
} from '../../lib/executor/binaryExecutor';
import { createDeviceActuator } from '../../lib/actuator/deviceActuator';
import { createTestExecutorCommandContext } from '../helpers/executorCommandContext';
import type { TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import { buildSwapCandidates } from '../../lib/plan/swap/candidates';
import { buildPlanDevice, buildPlanInputDevice } from '../utils/planTestUtils';
import { toPlanDevice } from '../../setup/appInit';
import { createAppContextMock } from '../helpers/appContextTestHelpers';
import { POWER_SOURCE } from '../../lib/utils/settingsKeys';
import type { DeferredDecorationBundle } from '../../packages/planner-types/src/deferredDecoration';
import type { StoragePlanInputKind } from '../../packages/planner-types/src/planInputDevice';
import { fixtureTemperatureSetpoints } from '../helpers/temperatureSetpointsFixture';
import type { ReleaseHoldOutcome } from '../../lib/observer/externalOffHold';
import { noStorageTransport } from '../helpers/storageTransportStub';
import { planBuilderWiring } from '../helpers/planBuilderWiring';
import { withCapacityPace } from '../helpers/capacityPaceFixture';
import { configuredHardCap } from '../helpers/configuredHardCap';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';
import { POWER_SAMPLE_STALE_SHED_TIMEOUT_MS } from '../../packages/shared-domain/src/powerFreshness';

const PUMP = 'pool-pump';
const PUMP_DRAW_KW = 1;

const buildInputDevice = (
  loose: Partial<PlanInputDevice> & BinaryControlDiscriminantProbe & MeteredKind & {
    id: string; name: string; controllable?: boolean;
  },
): MeteredPlanInputDevice => {
  const merged = {
    targets: [] as PlanInputDevice['targets'],
    binaryCapabilityId: 'onoff' as const,
    binaryControl: { on: true },
    controllable: true,
    managed: true,
    commandableNow: true,
    ...loose,
  };
  return withBinaryDiscriminant(withFixtureResidualKw({
    ...merged,
    currentOn: resolveFixtureCurrentOn(merged),
  })) as MeteredPlanInputDevice;
};

const buildPump = (params: {
  on: boolean; measuredKw?: number; surplusOnly?: boolean; powerLimitControl?: boolean;
} = { on: false }): MeteredPlanInputDevice => (
  buildInputDevice({
    id: PUMP,
    name: 'Pool pump',
    // Same physical device WITHOUT the posture (`surplusOnly: false`) models the
    // user having toggled "Run on solar surplus" off — the producer stops
    // stamping the flat bit.
    ...((params.surplusOnly ?? true) ? { surplusOnly: true } : {}),
    controllable: params.powerLimitControl ?? true,
    binaryControl: { on: params.on },
    currentDrawKw: params.measuredKw ?? (params.on ? PUMP_DRAW_KW : 0),
    expectedPowerKw: PUMP_DRAW_KW,
  })
);

type Harness = {
  builder: PlanBuilder;
  guard: CapacityGuard;
  state: PlanEngineState;
  setTotalKw: (kw: number) => void;
};

const makeHarness = (params: {
  limitKw?: number;
  totalKw: number;
  /** A capacity pace below the roomy default, reached through the real tracker (`withCapacityPace`). */
  capacityPaceKw?: number;
  priceOptSettings?: Record<string, { enabled: boolean; cheapDelta: number; expensiveDelta: number;
    surplusWilling: boolean; surplusDelta: number; }>;
  powerSampleAgeMs?: number;
  decorate?: (devices: PlanInputDevice[]) => DeferredDecorationBundle;
  // The "Leave off until turned on again" port; defaults to a device no one opted in.
  leaveOffOnRelease?: (deviceId: string) => ReleaseHoldOutcome;
}): Harness => {
  const limitKw = params.limitKw ?? 10;
  const capacitySettings = {
    capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw, marginKw: 0.2, periodMinutes: 60,
  } as const;
  const guard = createTestCapacityGuard({ homeId: 'main' });
  let lastPowerW = params.totalKw * 1000;
  const state = createPlanEngineState();
  const decorate = params.decorate;
  const builder = new PlanBuilder({
      ...planBuilderWiring(),
      pendingBinaryCommandStore: createPendingBinaryCommandStore(state.pendingBinaryCommands, fixedConfirmationWindows),
      leaveOffOnRelease: params.leaveOffOnRelease ?? ((): ReleaseHoldOutcome => 'released'),
    capacityGuard: guard,
    getCapacitySettings: () => configuredHardCap(capacitySettings),
    prepareTemperatureSetpoints: fixtureTemperatureSetpoints({
      getPriceOptimizationSettings: () => params.priceOptSettings ?? {},
    }),
    getPriceOptimizationSettings: () => params.priceOptSettings ?? {},
    getPowerTracker: () => {
      const tracker = { buckets: {}, lastTimestamp: Date.now() - (params.powerSampleAgeMs ?? 0), lastPowerW };
      return params.capacityPaceKw === undefined ? tracker : withCapacityPace(tracker, capacitySettings, params.capacityPaceKw);
    },
    decorateDeferredObjectives: decorate
      ? (input) => decorate(input.devices)
      : decorateWithoutDeferredObjectives,
  }, state);
  return { builder, guard, state, setTotalKw: (kw: number) => { lastPowerW = kw * 1000; } };
};

const deviceOf = (plan: DevicePlan, id: string) => plan.devices.find((device) => device.id === id);

const intentOf = (plan: DevicePlan, id: string) => (
  ((d) => (d && hasBinaryCommand(d) ? d.binary : null))(
    buildExecutablePlan(plan).devices.find((device) => device.id === id),
  )
);

// Two builds separated by the settle window: the allocator needs the export to
// PERSIST across a settle window before eligibility flips.
const engagePump = async (h: Harness, devices: () => PlanInputDevice[]): Promise<DevicePlan> => {
  await h.builder.buildDevicePlanSnapshot(devices());
  await vi.advanceTimersByTimeAsync(SURPLUS_ABSORB_SETTLE_MS);
  return h.builder.buildDevicePlanSnapshot(devices());
};

describe('surplus dump-load standing hold (PlanBuilder integration)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval'] });
    // A realistic wall clock: epoch-adjacent timestamps force stale_fail_closed.
    vi.setSystemTime(new Date('2026-07-01T10:30:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('holds the pump OFF with the stable awaitingSolarSurplus reason while there is no surplus', async () => {
    const h = makeHarness({ totalKw: 0.5 });
    const plan = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    const pump = deviceOf(plan, PUMP);
    expect(pump?.plannedState).toBe('shed');
    expect(pump?.reason).toEqual({ code: PLAN_REASON_CODES.awaitingSolarSurplus });
    // The hold is a standing decision: the posture stamp is written, and it is
    // never a shed PELS would undo by turning the pump on.
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: true, startPolicy: false });
    expect(h.state.shedDecisions.lastPlannedShedIds.has(PUMP)).toBe(true);
    expect(h.state.shedDecisions.standingShedIds.has(PUMP)).toBe(false);
  });

  it('clears the surplus shed bookkeeping when the posture is toggled off while held', async () => {
    // opt-in → held (stamp written) → toggle "Run on solar surplus" off while
    // held. `releaseAbandonedSurplusPosture` clears the stale posture stamp so
    // the device is no longer RECORDED as a dump-load device. The device is no
    // longer surplus-held.
    const h = makeHarness({ totalKw: 0.5 });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: true, startPolicy: false });

    await vi.advanceTimersByTimeAsync(10_000);
    const after = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false, surplusOnly: false })]);
    // The stale posture stamp is gone: no lingering dump-load record.
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toBeUndefined();
    // And the device is no longer surplus-held (posture gone).
    expect(deviceOf(after, PUMP)?.reason.code).not.toBe(PLAN_REASON_CODES.awaitingSolarSurplus);
    // What happens to the device next is its owner's switches' call — see the
    // "Leave off until turned on again" specs below.
  });

  it('keeps a de-opted dump load off when its owner asked to leave it off until turned on again', async () => {
    // Owner ruling 2026-09-19: the release honours the device's own opt-in. The
    // hold is recorded at the release and carried onto the SAME build's plan, so
    // the restore lane that runs after the posture pass cannot resume the pump
    // before the next build reads the stored hold.
    const leaveOffOnRelease = vi.fn((): ReleaseHoldOutcome => 'held');
    const h = makeHarness({ totalKw: 0.5, leaveOffOnRelease });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);

    await vi.advanceTimersByTimeAsync(10_000);
    // Observed off, as the producer reports it (`currentState` is what the
    // off-state reason keys on).
    const releasedPump: PlanInputDevice = { ...buildPump({ on: false, surplusOnly: false }), currentState: 'off' };
    const after = await h.builder.buildDevicePlanSnapshot([releasedPump]);

    expect(leaveOffOnRelease).toHaveBeenCalledWith(PUMP);
    // Exactly what every later build reports once the producer reads the stored
    // hold: inactive, under its own reason, with no turn-on intent.
    const pump = deviceOf(after, PUMP);
    expect(pump?.externalOffHoldActive).toBe(true);
    expect(pump?.plannedState).toBe('inactive');
    expect(pump?.reason).toEqual({ code: PLAN_REASON_CODES.externalOffHold });
    expect(intentOf(after, PUMP)?.desiredOn).not.toBe(true);
    // PELS's own record is released either way; the hold now owns "stay off".
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toBeUndefined();
    expect(h.state.shedDecisions.standingShedIds.has(PUMP)).toBe(false);
  });

  it.each([0.5, 12])('waits for a pending OFF before releasing solar posture at %s kW', async (totalKw) => {
    const leaveOffOnRelease = vi.fn((): ReleaseHoldOutcome => 'held');
    const h = makeHarness({ totalKw, leaveOffOnRelease });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: true })]);
    const pending = createPendingBinaryCommandStore(h.state.pendingBinaryCommands, fixedConfirmationWindows);
    pending.record(PUMP, { desired: false, startedMs: Date.now() });

    await vi.advanceTimersByTimeAsync(1000);
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: true, surplusOnly: false })]);
    expect(leaveOffOnRelease).not.toHaveBeenCalled();
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: true, startPolicy: false });

    pending.clear(PUMP);
    await vi.advanceTimersByTimeAsync(1000);
    const after = await h.builder.buildDevicePlanSnapshot([
      { ...buildPump({ on: false, surplusOnly: false }), currentState: 'off' },
    ]);
    expect(leaveOffOnRelease).toHaveBeenCalledWith(PUMP);
    expect(deviceOf(after, PUMP)?.externalOffHoldActive).toBe(true);
    expect(intentOf(after, PUMP)?.desiredOn).not.toBe(true);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toBeUndefined();
  });

  it('resumes a de-opted dump load its owner did not ask to leave off', async () => {
    // The managed default, unchanged: a released device is a plain managed
    // binary device, which PELS runs under available power.
    const h = makeHarness({ totalKw: 0.5, leaveOffOnRelease: () => 'released' });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);

    await vi.advanceTimersByTimeAsync(10_000);
    const after = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false, surplusOnly: false })]);

    expect(deviceOf(after, PUMP)?.externalOffHoldActive).toBeUndefined();
    expect(intentOf(after, PUMP)?.desiredOn).toBe(true);
  });

  it('decides nothing when the hold cannot be read or stored, and asks again next build', async () => {
    // A transient settings failure is a no-op, not a resume: the pump stays off
    // this build and PELS keeps its record, so the release is retried.
    const outcomes: ReleaseHoldOutcome[] = ['unavailable', 'held'];
    const leaveOffOnRelease = vi.fn((): ReleaseHoldOutcome => outcomes.shift() ?? 'held');
    const h = makeHarness({ totalKw: 0.5, leaveOffOnRelease });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    await vi.advanceTimersByTimeAsync(10_000);
    const released: PlanInputDevice = { ...buildPump({ on: false, surplusOnly: false }), currentState: 'off' };

    const failed = await h.builder.buildDevicePlanSnapshot([released]);
    expect(intentOf(failed, PUMP)?.desiredOn).not.toBe(true);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: true, startPolicy: false });

    await vi.advanceTimersByTimeAsync(10_000);
    await h.builder.buildDevicePlanSnapshot([released]);
    expect(leaveOffOnRelease).toHaveBeenCalledTimes(2);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toBeUndefined();
  });

  it('asks once, and the next build reads the stored hold without asking again', async () => {
    const leaveOffOnRelease = vi.fn((): ReleaseHoldOutcome => 'held');
    const h = makeHarness({ totalKw: 0.5, leaveOffOnRelease });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    await vi.advanceTimersByTimeAsync(10_000);
    const released: PlanInputDevice = { ...buildPump({ on: false, surplusOnly: false }), currentState: 'off' };
    await h.builder.buildDevicePlanSnapshot([released]);

    // From here the producer reports the stored hold on the input.
    await vi.advanceTimersByTimeAsync(10_000);
    const next = await h.builder.buildDevicePlanSnapshot([{ ...released, externalOffHoldActive: true }]);

    expect(leaveOffOnRelease).toHaveBeenCalledTimes(1);
    expect(deviceOf(next, PUMP)?.plannedState).toBe('inactive');
    expect(intentOf(next, PUMP)?.desiredOn).not.toBe(true);
  });

  it('does not ask when the posture drops while the owner is still opted in', async () => {
    // Power-limit control off, unmanaged, a control-model change or a move to a
    // meter area also clears `surplusOnly`. None is the owner withdrawing the
    // posture, and a hold minted there would outlive the posture coming back.
    const leaveOffOnRelease = vi.fn((): ReleaseHoldOutcome => 'held');
    const h = makeHarness({
      totalKw: 0.5,
      leaveOffOnRelease,
      priceOptSettings: {
        [PUMP]: {
          enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: 0,
        },
      },
    });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    await vi.advanceTimersByTimeAsync(10_000);
    await h.builder.buildDevicePlanSnapshot([{ ...buildPump({ on: false, surplusOnly: false }), currentState: 'off' }]);

    expect(leaveOffOnRelease).not.toHaveBeenCalled();
  });

  it('counts clearing "Run on solar surplus" as a withdrawal while a paused start policy is still stored', async () => {
    // Power limiting on takes "Only PELS starts this device" out of force, but
    // the owner's stored `pels_only` stays. The surplus hold earned this stamp, so
    // clearing surplus is the owner withdrawing it; the paused start policy did
    // not earn it and must not make the release look like "still opted in".
    const leaveOffOnRelease = vi.fn((): ReleaseHoldOutcome => 'held');
    const h = makeHarness({ totalKw: 0.5, leaveOffOnRelease });
    const pausedPolicy = { startPolicy: 'pels_only', startPolicyInForce: 'unrestricted' } as const;
    await h.builder.buildDevicePlanSnapshot([{ ...buildPump({ on: false }), ...pausedPolicy }]);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: true, startPolicy: false });

    await vi.advanceTimersByTimeAsync(10_000);
    await h.builder.buildDevicePlanSnapshot([{
      ...buildPump({ on: false, surplusOnly: false }), ...pausedPolicy, currentState: 'off',
    }]);

    expect(leaveOffOnRelease).toHaveBeenCalledWith(PUMP);
  });

  it('counts clearing "Only PELS starts this device" on a device PELS turned off as a withdrawal', async () => {
    // Reachable only for a device PELS was holding SHED under the policy (a
    // start it turned back off). An already-off `pels_only` device is inactive,
    // not shed, so it carries no stamp and is never released here.
    const leaveOffOnRelease = vi.fn((): ReleaseHoldOutcome => 'held');
    const h = makeHarness({ totalKw: 0.5, leaveOffOnRelease });
    // In force as well as stored: the policy applies only with power limiting off.
    const running: PlanInputDevice = {
      ...buildPump({ on: true, surplusOnly: false }), startPolicy: 'pels_only', startPolicyInForce: 'pels_only',
    };
    await h.builder.buildDevicePlanSnapshot([running]);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: false, startPolicy: true });

    await vi.advanceTimersByTimeAsync(10_000);
    const after = await h.builder.buildDevicePlanSnapshot([{
      ...buildPump({ on: false, surplusOnly: false }),
      startPolicy: 'unrestricted', startPolicyInForce: 'unrestricted', currentState: 'off',
    }]);

    expect(leaveOffOnRelease).toHaveBeenCalledWith(PUMP);
    expect(deviceOf(after, PUMP)?.reason).toEqual({ code: PLAN_REASON_CODES.externalOffHold });
  });

  it('keeps a held dump load off after it is opted back into surplus, reading as held', async () => {
    // Owner ruling 2026-09-19: "Leave off until turned on again" keeps its
    // meaning. Re-opting does not start the device; turning it on does. Until
    // then it claims no surplus pool and does not read "Waiting for solar surplus".
    const h = makeHarness({ totalKw: -2 });
    const heldPump: PlanInputDevice = {
      ...buildPump({ on: false }), currentState: 'off', externalOffHoldActive: true,
    };
    const plan = await engagePump(h, () => [heldPump]);

    const pump = deviceOf(plan, PUMP);
    expect(pump?.plannedState).toBe('inactive');
    expect(pump?.reason).toEqual({ code: PLAN_REASON_CODES.externalOffHold });
    expect(intentOf(plan, PUMP)?.desiredOn).not.toBe(true);
    expect(h.state.surplusEligibilityByDevice[PUMP]?.eligible).not.toBe(true);
  });

  it('never asks to leave off a de-opted dump load that is running', async () => {
    // "Leave off" has planning effect only while the device is observed off; a
    // running device marked held would never be resumed or stepped again.
    const leaveOffOnRelease = vi.fn((): ReleaseHoldOutcome => 'held');
    const h = makeHarness({ totalKw: 0.5, leaveOffOnRelease });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);

    await vi.advanceTimersByTimeAsync(10_000);
    const after = await h.builder.buildDevicePlanSnapshot([buildPump({ on: true, surplusOnly: false })]);

    expect(leaveOffOnRelease).not.toHaveBeenCalled();
    expect(deviceOf(after, PUMP)?.externalOffHoldActive).toBeUndefined();
  });

  it('keeps the surplus-hold reason through a plan-wide shed cooldown and stays exempt from the stepped-restore-block', async () => {
    // Finding A on #1817: a plan-wide shed cooldown (any recent shed) makes
    // markOffDevicesStayOff stamp cooldown_shedding on the still-held pump. The
    // surplus framing must win — otherwise the pump reads cooldown_shedding and
    // `isSurplusOnlyHoldShed` (keyed on awaitingSolarSurplus) would NOT exempt it,
    // wrongly counting it as capacity pressure in the stepped-restore-block.
    const h = makeHarness({ totalKw: 0.5 });
    // Seed a recent shed so `inCooldown` is active this build.
    h.state.restoreBackoff.lastInstabilityMs = Date.now();
    const plan = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    const pump = deviceOf(plan, PUMP);
    expect(pump?.plannedState).toBe('shed');
    expect(pump?.reason).toEqual({ code: PLAN_REASON_CODES.awaitingSolarSurplus });
    // Exempt: a plan whose only shed is this surplus hold has no capacity-shed posture.
    expect(hasExecutableShedDevices(plan, buildExecutablePlan(plan))).toBe(false);
  });

  it('keeps the reason byte-identical across consecutive cycles (rebuild-storm guard)', async () => {
    const h = makeHarness({ totalKw: 0.5 });
    const first = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    await vi.advanceTimersByTimeAsync(10_000);
    const second = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(JSON.stringify(deviceOf(first, PUMP)?.reason)).toBe(JSON.stringify(deviceOf(second, PUMP)?.reason));
  });

  it('lifts the hold once export persists past the settle window and emits a normal restore intent', async () => {
    // Exporting 2 kW clears the 1 kW draw + 0.25 reserve engage bar.
    const h = makeHarness({ totalKw: -2 });
    const plan = await engagePump(h, () => [buildPump({ on: false })]);
    const pump = deviceOf(plan, PUMP);
    expect(pump?.plannedState).toBe('keep');
    expect(intentOf(plan, PUMP)).toEqual({
      desiredOn: true, deviceId: PUMP, name: 'Pool pump', source: 'controlled',
    });
    // The stamp lingers until the posture is withdrawn, and the hold never was a
    // shed PELS undoes — so a capacity-control-off while the lifted pump is still
    // awaiting its restore actuation resolves to "leave it off" (the safe posture).
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: true, startPolicy: false });
    expect(h.state.shedDecisions.standingShedIds.has(PUMP)).toBe(false);
  });

  it('prunes the surplus-posture stamps when a held device leaves the snapshot', async () => {
    // Uncovered behaviour, pinned: `releaseAbandonedSurplusPosture` iterates the
    // STAMP MAP rather than `admittedDevices`, so a device that is gone while
    // surplus-held is in neither `surplusOnlyNow`
    // nor `shedSet` and falls through both guards to the clear. "Left the
    // snapshot" means genuinely gone (removed from Homey, unpaired) — NOT a
    // flaky SDK read: `shouldDeferEmptySnapshotCommit` declines to commit an
    // empty raw read at all, and `mergeTargetedRefreshSnapshot` holds a
    // per-device grace, so a transient miss never reaches this prune. That is
    // what makes clearing safe here rather than a reset-on-one-missed-read.
    // It matters because a surviving stamp would keep answering for a posture
    // decided before the device left. The function's own comment used to claim
    // this case was unhandled — hence the pin.
    const h = makeHarness({ totalKw: 2 });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: true, startPolicy: false });
    expect(h.state.shedDecisions.lastPlannedShedIds.has(PUMP)).toBe(true);

    // The device vanishes from the snapshot while held.
    await h.builder.buildDevicePlanSnapshot([]);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toBeUndefined();
    expect(h.state.shedDecisions.lastPlannedShedIds.has(PUMP)).toBe(false);
  });

  it('re-stamps a returning device rather than reviving the pruned posture', async () => {
    // The other half: the prune must not cost the device its posture when it comes
    // back. The stamp is rebuilt from this cycle's decision rather than revived
    // from the last one. A prune, not a downgrade.
    const h = makeHarness({ totalKw: 2 });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    await h.builder.buildDevicePlanSnapshot([]);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toBeUndefined();

    const returned = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(deviceOf(returned, PUMP)?.plannedState).toBe('shed');
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: true, startPolicy: false });
  });

  it('reports the funded plan, excluding unused export and a reservation still settling', async () => {
    const h = makeHarness({ totalKw: -2 });
    const statusOf = (plan: DevicePlan) => buildPelsStatus(plan, PriceLevel.NORMAL, Date.now(), false);
    const start = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(statusOf(start).solarSurplusKw).toBe(0);
    await vi.advanceTimersByTimeAsync(SURPLUS_ABSORB_SETTLE_MS);
    const restored = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(statusOf(restored).solarSurplusKw).toBe(PUMP_DRAW_KW);
    const removed = await h.builder.buildDevicePlanSnapshot([buildPump({ on: true, surplusOnly: false })]);
    expect(statusOf(removed)).not.toHaveProperty('solarSurplusKw');
  });

  it('flags surplusAbsorbActive only while the pump is eligible, unheld, and observed ON', async () => {
    const h = makeHarness({ totalKw: -2 });
    // Held and off: not active.
    const held = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(deviceOf(held, PUMP)?.surplusAbsorbActive).toBe(false);
    // Engaged and running on export: active — drives the card's
    // "On to use your solar power" line.
    await vi.advanceTimersByTimeAsync(SURPLUS_ABSORB_SETTLE_MS);
    const running = await h.builder.buildDevicePlanSnapshot([buildPump({ on: true })]);
    expect(deviceOf(running, PUMP)?.plannedState).toBe('keep');
    expect(deviceOf(running, PUMP)?.surplusAbsorbActive).toBe(true);
  });

  it('keeps a still-OFF eligible dump load HELD when surplus collapses before its ON materializes', async () => {
    // Codex P2 on #1817: the pump becomes eligible while off (its ON has not
    // materialized — restore cooldown / delayed snapshot), then surplus vanishes.
    // The allocator LATCHES `eligible` through the release settle/dwell, so a bare
    // eligible check would leave the pump `keep` and the generic binary-restore lane
    // would turn it ON from grid HEADROOM. The still-off pump must stay HELD.
    const h = makeHarness({ totalKw: -2 });
    const engaged = await engagePump(h, () => [buildPump({ on: false })]);
    // Engage in progress: eligible, keep, restore intent — but the pump is still OFF.
    expect(deviceOf(engaged, PUMP)?.plannedState).toBe('keep');
    expect(intentOf(engaged, PUMP)?.desiredOn).toBe(true);
    expect(h.state.surplusEligibilityByDevice[PUMP]?.eligible).toBe(true);

    // Surplus vanishes (importing 2 kW, but 8 kW of headroom under the 10 kW cap)
    // while the pump is STILL OFF. First collapse cycle: eligibility latches (release
    // pending), and the still-off pump must flip to HELD — not left as keep.
    h.setTotalKw(2);
    const held = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    const pump = deviceOf(held, PUMP);
    expect(pump?.plannedState).toBe('shed');
    expect(pump?.reason).toEqual({ code: PLAN_REASON_CODES.awaitingSolarSurplus });
    expect(intentOf(held, PUMP)?.desiredOn).not.toBe(true);
    // The bug is real: eligibility is still LATCHED (release pending), so a bare
    // `eligible === true` check would have suppressed the hold.
    expect(h.state.surplusEligibilityByDevice[PUMP]?.eligible).toBe(true);
    expect(h.state.surplusEligibilityByDevice[PUMP]?.pendingSinceMs).toBeDefined();
  });

  it('re-enters the hold with the reason and a shed intent once the surplus collapses', async () => {
    const h = makeHarness({ totalKw: -2 });
    await engagePump(h, () => [buildPump({ on: false })]);
    // The pump turned on; the sun then sets — sustained 1.5 kW whole-home import
    // is unambiguously past the hard-off bar, so the release skips the min dwell
    // after one settle window.
    h.setTotalKw(1.5);
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: true })]);
    await vi.advanceTimersByTimeAsync(SURPLUS_ABSORB_SETTLE_MS);
    const plan = await h.builder.buildDevicePlanSnapshot([buildPump({ on: true })]);
    const pump = deviceOf(plan, PUMP);
    expect(pump?.plannedState).toBe('shed');
    expect(pump?.reason).toEqual({ code: PLAN_REASON_CODES.awaitingSolarSurplus });
    expect(intentOf(plan, PUMP)?.desiredOn).toBe(false);
    expect(h.state.shedDecisions.surplusOnlyByDevice[PUMP]).toEqual({ surplus: true, startPolicy: false });
  });

  it('holds the pump when whole-home power is stale (fail-closed: no blind surplus)', async () => {
    const h = makeHarness({ totalKw: -2, powerSampleAgeMs: POWER_SAMPLE_STALE_SHED_TIMEOUT_MS });
    const plan = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(deviceOf(plan, PUMP)?.plannedState).toBe('shed');
    expect(deviceOf(plan, PUMP)?.reason).toEqual({ code: PLAN_REASON_CODES.awaitingSolarSurplus });
  });

  it('lets a fresh capacity shed decision win the reason while the pump is eligible and running', async () => {
    // A tight dynamic soft limit (1 kW) so the post-collapse 11 kW total is a
    // deep, immediately-actionable overshoot.
    const h = makeHarness({ totalKw: -2, capacityPaceKw: 1 });
    await engagePump(h, () => [buildPump({ on: false })]);
    // The home swings to heavy import while the pump runs: capacity shedding
    // selects the pump (the only load). Eligibility has not released yet (dwell),
    // so the hold does not apply — and the fresh capacity decision must own the
    // reason, not the surplus framing. Advance the clock so the shed plan sees a
    // NEW power measurement (the shedding lane skips re-planning on a stale one).
    await vi.advanceTimersByTimeAsync(10_000);
    h.setTotalKw(11);
    const plan = await h.builder.buildDevicePlanSnapshot([buildPump({ on: true })]);
    const pump = deviceOf(plan, PUMP);
    expect(pump?.plannedState).toBe('shed');
    expect(pump?.reason.code).not.toBe(PLAN_REASON_CODES.awaitingSolarSurplus);
  });

  it('excludes a device with an admitted smart task from the hold (plan-side precedence)', async () => {
    const h = makeHarness({
      totalKw: 0.5,
      decorate: (devices) => ({
        admittedDevices: devices,
        decisionsByDeviceId: new Map([[PUMP, { control: 'planned' }]]),
        evTaskBooking: 'not_booked',
      }),
    });
    const plan = await h.builder.buildDevicePlanSnapshot([buildPump({ on: true })]);
    const pump = deviceOf(plan, PUMP);
    // No surplus, but the smart task governs the device: the hold must not fire.
    expect(pump?.plannedState).toBe('keep');
    expect(pump?.reason.code).not.toBe(PLAN_REASON_CODES.awaitingSolarSurplus);
  });

  it('does NOT make a smart-task-governed dump load eligible for surplus (allocation exclusion)', async () => {
    // Finding B on #1817: with the pump governed by a smart task, even ample export
    // (which would normally engage it) must never mark it eligible — so it never
    // RESERVES the shared pool ahead of a lower-priority willing device.
    const h = makeHarness({
      totalKw: -3,
      decorate: (devices) => ({
        admittedDevices: devices,
        decisionsByDeviceId: new Map([[PUMP, { control: 'planned' }]]),
        evTaskBooking: 'not_booked',
      }),
    });
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    await vi.advanceTimersByTimeAsync(SURPLUS_ABSORB_SETTLE_MS);
    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(h.state.surplusEligibilityByDevice[PUMP]?.eligible ?? false).toBe(false);
  });

  it('HOIST byte-identity: a non-solar fixture builds a byte-identical plan with the surplus pass idle vs absent', async () => {
    // The eligibility pass now runs unconditionally in the builder pipeline
    // (hoisted out of buildInitialPlanDevices). For a home with no willing
    // device it must be a pure no-op: byte-identical plans whether the
    // price-opt blob is empty or carries a non-willing entry.
    const devices = (): PlanInputDevice[] => [
      buildInputDevice({ id: 'heater', name: 'Heater', currentDrawKw: 0.8 }),
      buildInputDevice({ id: 'light', name: 'Light', binaryControl: { on: false }, currentDrawKw: 0 }),
    ];
    const empty = makeHarness({ totalKw: 1.2 });
    const nonWilling = makeHarness({
      totalKw: 1.2,
      priceOptSettings: {
        heater: {
          enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: false, surplusDelta: 0,
        },
      },
    });
    const planA = await empty.builder.buildDevicePlanSnapshot(devices());
    const planB = await nonWilling.builder.buildDevicePlanSnapshot(devices());
    expect(JSON.stringify(planA)).toBe(JSON.stringify(planB));
    expect(empty.state.surplusEligibilityByDevice).toEqual({});
    // Without a battery the storage stages are inert: no hold, no decision, no release.
    expect(empty.state.storageLeverByDevice).toEqual({});
    expect(planA.storageReleases).toEqual([]);
    expect(planA.devices.every((device) => device.storageHold.kind === 'none' && !('storageDecision' in device)))
      .toBe(true);
  });
});

describe('surplus beside a full battery', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'setInterval'] });
    vi.setSystemTime(new Date('2026-07-01T10:30:00.000Z'));
  });
  afterEach(() => vi.useRealTimers());

  /** A battery at its charge ceiling stays idle under PELS control. */
  const fullBattery = (priority: number): PlanInputDevice & StoragePlanInputKind => ({
    ...buildPlanInputDevice({
      id: 'battery',
      name: 'Battery',
      isBatteryOrSolar: true,
      commandAuthority: false,
      binaryControllable: false,
      currentDrawKw: 0,
      priority,
    }),
    storage: {
      reading: 'observed',
      range: { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
      handBackDeferred: false,
      signedPowerW: 0,
      // In step with every meter reading this spec takes: no battery reading lags.
      observedAtMs: Number.POSITIVE_INFINITY,
      claimHeld: false,
      admissible: true,
      verdict: 'unverified', sent: { kind: 'none' as const },
      deliveryCeilingW: 2500, canSetDischargePower: true, ownModeBalancesMeter: false,
      chargeCeilingW: 0,
      ownModeGridCharge: { kind: 'observed' },
      powerLimitControl: true,
      // Its plan keeps the energy through the cloud: without one it would cover the house.
      continuousPlan: {
        setpointW: 0, validUntilMs: Number.POSITIVE_INFINITY, reason: 'hold_energy', storesSurplus: true,
      },
    },
  });

  it('engages and holds the dump load the same way with a full battery at any priority', async () => {
    // A heater ranked above the pump, the pump on 3 kW of export, then a cloud.
    const heater = () => buildInputDevice({ id: 'heater', name: 'Heater', currentDrawKw: 0.8, priority: 1 });
    const pumpAt = () => ({ ...buildPump({ on: false }), priority: 5 });
    const withoutBattery = (plan: DevicePlan): string => JSON.stringify({
      meta: plan.meta,
      devices: plan.devices.filter((device) => device.id !== 'battery'),
      chargingPhaseDecisions: [],
      inverterDecisions: [], storageReleases: plan.storageReleases,
    });
    const run = async (battery: PlanInputDevice[]) => {
      vi.setSystemTime(new Date('2026-07-01T10:30:00.000Z'));
      const h = makeHarness({ totalKw: -3 });
      const devices = () => [heater(), pumpAt(), ...battery];
      const plans = [await engagePump(h, devices)];
      h.setTotalKw(1.5);
      await vi.advanceTimersByTimeAsync(10_000);
      plans.push(await h.builder.buildDevicePlanSnapshot(devices()));
      return { plans: plans.map(withoutBattery), eligibility: h.state.surplusEligibilityByDevice, h };
    };
    const without = await run([]);
    expect(without.eligibility[PUMP]?.eligible).toBe(true);
    // Without a battery no surplus offer exists to make: the storage stages stay inert.
    expect(without.h.state.storageLeverByDevice).toEqual({});
    for (const priority of [1, 3, 9]) {
      const beside = await run([fullBattery(priority)]);
      expect(beside.plans).toEqual(without.plans);
      expect(beside.eligibility).toEqual(without.eligibility);
      expect(beside.h.state.storageLeverByDevice.battery?.setpointW).toBe(0);
    }
  });
});

describe('surplus-held devices are never swap candidates', () => {
  it('buildSwapCandidates never selects a surplus-held (planned-shed) device to make room', () => {
    // Transitive coverage pin (judge 1): the hold rides plannedState==='shed',
    // and isViableSwapCandidate excludes planned-shed devices — a surplus-held
    // pump can never be swapped out (and, being shed, never reaches the restore
    // lane to be swapped IN — pinned by isRestoreLiveEligibleDevice below).
    const heldPump = buildPlanDevice({
      id: PUMP,
      name: 'Pool pump',
      plannedState: 'shed',
      reason: { code: PLAN_REASON_CODES.awaitingSolarSurplus },
      measuredPowerKw: PUMP_DRAW_KW,
      priority: 9,
    });
    const wantsRoom = buildPlanDevice({ id: 'heater', name: 'Heater', priority: 1, expectedPowerKw: 1 });
    const { toShed, ready } = buildSwapCandidates(wantsRoom, [heldPump], new SwapLedger(), new Map(), { availableKw: 0, phaseRoom: { kind: 'off' } }, 1, new Set(), new Map());
    expect(toShed).toEqual([]);
    expect(ready).toBe(false);
  });
});

// ─── The release lane: a surplus hold is never PELS's to undo ────────────────

const buildExecutorCtx = (snapshot: TargetDeviceSnapshot, state: PlanEngineState = createPlanEngineState()) => {
  const setCapabilityCalls: { capabilityId: string; value: boolean }[] = [];
  const observation = {
    getSnapshot: () => [snapshot],
    getSnapshotByDeviceId: (id: string) => (id === snapshot.id ? snapshot : undefined),
  };
  const ctx = createTestExecutorCommandContext(state, {
    readDevice: observation.getSnapshotByDeviceId,
    getObservedState: observation.getSnapshotByDeviceId,
    actuator: createDeviceActuator({
requestCarWake: async () => false,
requestChargingPhaseControl: async () => false,
requestProductionControl: async () => { throw new Error('Unexpected inverter control'); },
requestTargetPowerControlClaim: async () => ({ kind: 'not_sent' as const }),
      canTurnOnDevice: () => true,
      resolveTemperatureTarget: (_deviceId, desired) => desired,
      requestSteppedLoadStep: async () => ({ requested: false, reason: 'command_unavailable' }),
      ...noStorageTransport,
      requestBinaryControl: async (_deviceId: string, desired: boolean) => {
        setCapabilityCalls.push({ capabilityId: 'onoff', value: desired });
        return undefined;
      },
      requestTemperatureTarget: (_deviceId, desired) => Promise.resolve(desired),
    }),
  });
  return { ctx, state, setCapabilityCalls };
};

const offPumpSnapshot: TargetDeviceSnapshot = {
  id: PUMP,
  binaryCapabilityId: 'onoff',
  capabilities: ['onoff'],
  canSetControl: true,
  binaryControl: { on: false },
  available: true,
} as unknown as TargetDeviceSnapshot;

const onPumpSnapshot: TargetDeviceSnapshot = {
  ...offPumpSnapshot,
  binaryControl: { on: true },
} as unknown as TargetDeviceSnapshot;

const uncontrolledRestoreIntent = {
  desiredOn: true as const,
  deviceId: PUMP,
  name: 'Pool pump',
  source: 'uncontrolled' as const,
};

describe('capacity-control-off can never force-turn-ON a dump load', () => {
  it('leaves a surplus-held pump off when power limiting goes off: the hold is not a shed PELS undoes', async () => {
    const h = makeHarness({ totalKw: 0.5 });
    const held = await h.builder.buildDevicePlanSnapshot([buildPump({ on: false })]);
    expect(deviceOf(held, PUMP)?.plannedState).toBe('shed');

    // The owner turns Power-limit control off; the producer drops the posture
    // with it, and the plan keeps the pump without authority — which is exactly
    // the release lane's input.
    const letGo = await h.builder.buildDevicePlanSnapshot([
      buildPump({ on: false, surplusOnly: false, powerLimitControl: false }),
    ]);
    expect(intentOf(letGo, PUMP)).toEqual(uncontrolledRestoreIntent);

    const exec = buildExecutorCtx(offPumpSnapshot, h.state);
    expect(await applyUncontrolledBinaryRestore(exec.ctx, uncontrolledRestoreIntent, undefined)).toBe(false);
    expect(exec.setCapabilityCalls).toEqual([]);
  });

  it('never records the surplus hold switching a RUNNING pump off as a shed PELS undoes', async () => {
    // The hold is what switches the pump off here, so "already off" does not
    // keep it out of the record: the posture must.
    const h = makeHarness({ totalKw: 0.5 });
    const held = await h.builder.buildDevicePlanSnapshot([buildPump({ on: true })]);
    expect(deviceOf(held, PUMP)?.plannedState).toBe('shed');
    expect(h.state.shedDecisions.standingShedIds.has(PUMP)).toBe(false);

    await h.builder.buildDevicePlanSnapshot([buildPump({ on: false, surplusOnly: false, powerLimitControl: false })]);
    const exec = buildExecutorCtx(offPumpSnapshot, h.state);
    expect(await applyUncontrolledBinaryRestore(exec.ctx, uncontrolledRestoreIntent, undefined)).toBe(false);
    expect(exec.setCapabilityCalls).toEqual([]);
  });

  it('never turns on a running "Only PELS starts this device" load its policy held off, once the policy is cleared', async () => {
    // Power limiting off: the policy is PELS's only lever. It switches the
    // running device off; clearing it withdraws PELS's authority, and letting
    // go must not start the device.
    const h = makeHarness({ totalKw: 0.5 });
    const policyDevice = (on: boolean, startPolicy: 'pels_only' | 'unrestricted') => buildInputDevice({
      id: PUMP,
      name: 'Pool pump',
      binaryControl: { on },
      currentDrawKw: on ? PUMP_DRAW_KW : 0,
      expectedPowerKw: PUMP_DRAW_KW,
      controllable: false,
      // The policy is the grant: with power limiting off, "Only PELS starts
      // this device" is what gives PELS authority (`resolveDeviceControlPosture`).
      control: { managed: true, commandAuthority: startPolicy === 'pels_only' },
      startPolicy,
    });
    const held = await h.builder.buildDevicePlanSnapshot([policyDevice(true, 'pels_only')]);
    expect(deviceOf(held, PUMP)?.plannedState).toBe('shed');
    expect(h.state.shedDecisions.standingShedIds.has(PUMP)).toBe(false);

    await h.builder.buildDevicePlanSnapshot([policyDevice(false, 'unrestricted')]);
    const exec = buildExecutorCtx(offPumpSnapshot, h.state);
    expect(await applyUncontrolledBinaryRestore(exec.ctx, uncontrolledRestoreIntent, undefined)).toBe(false);
    expect(exec.setCapabilityCalls).toEqual([]);
  });

  it('restart race: a fresh post-restart state issues no ON either', async () => {
    // After a restart the record is empty (in-memory), so nothing is a shed
    // PELS still holds. The race resolves fail-safe: nothing to undo, no command.
    const h = buildExecutorCtx(offPumpSnapshot);
    const applied = await applyUncontrolledBinaryRestore(h.ctx, uncontrolledRestoreIntent, undefined);
    expect(applied).toBe(false);
    expect(h.setCapabilityCalls).toEqual([]);
  });

  it('control case: a genuinely capacity-shed device IS restored on capacity-control-off', async () => {
    const h = buildExecutorCtx(offPumpSnapshot);
    h.state.shedDecisions.standingShedIds = new Set([PUMP]);
    const applied = await applyUncontrolledBinaryRestore(h.ctx, uncontrolledRestoreIntent, undefined);
    expect(applied).toBe(true);
    expect(h.setCapabilityCalls).toEqual([{ capabilityId: 'onoff', value: true }]);
  });

  it('reconcile contract: a manually-turned-ON held pump is turned back off through the shed lane', async () => {
    // The user flips the pump on at the wall while it is surplus-held. The next
    // cycle's plan keeps it in the shed set (hold), the executable intent is a
    // shed, and the executor turns it off — the exact behaviour the toggle's
    // helper copy promises.
    const h = buildExecutorCtx(onPumpSnapshot);
    const applied = await applyBinarySheddingToDevice(h.ctx, PUMP, 'Pool pump');
    expect(applied).toBe(true);
    expect(h.setCapabilityCalls).toEqual([{ capabilityId: 'onoff', value: false }]);
  });
});

// ─── Producer stamp: toPlanDevice blob → surplusOnly round-trip ───────────────

describe('toPlanDevice surplusOnly producer stamp', () => {
  const buildSocketSnapshot = (overrides: Partial<TargetDeviceSnapshot> = {}): TargetDeviceSnapshot => ({
    id: PUMP,
    name: 'Pool pump',
    targets: [],
    deviceClass: 'socket',
    binaryCapabilityId: 'onoff',
    binaryControl: { on: false },
    // A real dump-load plug reports its draw; PELS switches a device only when
    // it has a power reading (`resolveDeviceControlPosture`), off or not.
    measuredPowerKw: 0,
    ...overrides,
  }) as TargetDeviceSnapshot;

  // The producer also gates `surplusOnly` on the home's surplus pool being
  // reachable; seed export history so these candidacy specs isolate the
  // modality/managed/controllable predicates (reachability has its own specs
  // below).
  // The tracker a home that has exported carries — the persisted evidence that
  // makes the surplus pool reachable, and so the precondition for the posture
  // being stamped at all.
  const exportedBefore = { exportDailyTotals: { '2026-08-05': 4 } };

  it('stamps surplusOnly for a willing managed binary device', () => {
    const ctx = createAppContextMock({
      powerTracker: exportedBefore,
      priceOptimizationSettings: {
        [PUMP]: {
          enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: 0,
        },
      },
    });
    (ctx as unknown as { resolveManagedState: () => boolean }).resolveManagedState = () => true;
    (ctx as unknown as { isCapacityControlEnabled: () => boolean }).isCapacityControlEnabled = () => true;
    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSocketSnapshot())).surplusOnly).toBe(true);
  });

  // ── Pool reachability: the gate that keeps a dump load out of a hold it can
  // never leave. The posture is SOURCE-independent — a flow home reporting
  // `import − export` is stamped on exactly the same evidence as a Homey Energy
  // one — but it is not unconditional.
  const willingCtxOnSource = (source: string, powerTracker?: typeof exportedBefore) => {
    const ctx = createAppContextMock({
      ...(powerTracker ? { powerTracker } : {}),
      priceOptimizationSettings: {
        [PUMP]: {
          enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: 0,
        },
      },
    });
    vi.mocked(ctx.homey.settings.get).mockImplementation(
      (key: string) => (key === POWER_SOURCE ? source : undefined),
    );
    // The key list agrees with what `get` answers, as a real store's does. An
    // empty list is a flake, which leaves the export latch unreadable.
    vi.mocked(ctx.homey.settings.getKeys).mockReturnValue([POWER_SOURCE]);
    (ctx as unknown as { resolveManagedState: () => boolean }).resolveManagedState = () => true;
    (ctx as unknown as { isCapacityControlEnabled: () => boolean }).isCapacityControlEnabled = () => true;
    return ctx;
  };

  it('stamps surplusOnly on the flow power source once the home has exhibited export', () => {
    const ctx = willingCtxOnSource('flow', exportedBefore);
    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSocketSnapshot())).surplusOnly).toBe(true);
  });

  it('does NOT stamp when no surplus can ever arrive — the held-off-forever regression', () => {
    // The upgrade case: a flow install whose Flow predates signed watts. Net is
    // never negative, so measured export is impossible; the curtailment
    // estimator is dormant, so the inferred term is null. The pool is <= 0
    // forever, and a stamped device would sit in `awaiting_solar_surplus`
    // permanently with no time-based escape. Leaving it unstamped lets it run.
    const ctx = willingCtxOnSource('flow');
    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSocketSnapshot())).surplusOnly).toBeUndefined();
  });

  it('stamps on a contributing curtailment estimator with no export at all', () => {
    // The zero-export home: the inverter throttles so net pins ~0 and measured
    // export never appears. Gating on export alone would trap this home too.
    const ctx = willingCtxOnSource('homey_energy');
    ctx.canContributeCurtailmentSurplus = () => true;
    expect(toPlanDevice(ctx, withDeviceConfiguration(buildSocketSnapshot())).surplusOnly).toBe(true);
  });

  it('does not stamp a non-willing device, an unmanaged device, or a temperature device', () => {
    const willing = {
      [PUMP]: {
        enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: 0,
      },
    };
    const managedCtx = (settings: typeof willing | Record<string, never>, managed: boolean) => {
      const ctx = createAppContextMock({ priceOptimizationSettings: settings });
      (ctx as unknown as { resolveManagedState: () => boolean }).resolveManagedState = () => managed;
      (ctx as unknown as { isCapacityControlEnabled: () => boolean }).isCapacityControlEnabled = () => true;
      return ctx;
    };
    expect(toPlanDevice(managedCtx({}, true), withDeviceConfiguration(buildSocketSnapshot())).surplusOnly).toBeUndefined();
    expect(toPlanDevice(managedCtx(willing, false), withDeviceConfiguration(buildSocketSnapshot())).surplusOnly).toBeUndefined();
    expect(toPlanDevice(managedCtx(willing, true), withDeviceConfiguration(buildSocketSnapshot({
      targets: [{ id: 'target_temperature', value: 20 }] as TargetDeviceSnapshot['targets'],
    }))).surplusOnly).toBeUndefined();
  });

  it('never stamps a target-power (continuous/preset) or non-binary-controlModel device', () => {
    // Runtime candidacy must match the settings-UI gate: a device the UI would
    // classify continuous/preset/stepped (an enabled targetPowerConfig or a
    // non-binary controlModel) is NOT a dump-load candidate, even if willing.
    const willingCtx = () => {
      const ctx = createAppContextMock({
        powerTracker: exportedBefore,
        priceOptimizationSettings: {
          [PUMP]: {
            enabled: false, cheapDelta: 0, expensiveDelta: 0, surplusWilling: true, surplusDelta: 0,
          },
        },
      });
      (ctx as unknown as { resolveManagedState: () => boolean }).resolveManagedState = () => true;
      (ctx as unknown as { isCapacityControlEnabled: () => boolean }).isCapacityControlEnabled = () => true;
      return ctx;
    };
    expect(toPlanDevice(willingCtx(), withDeviceConfiguration(buildSocketSnapshot({
      targetPowerConfig: { enabled: true },
    } as Partial<TargetDeviceSnapshot>))).surplusOnly).toBeUndefined();
    expect(toPlanDevice(willingCtx(), withDeviceConfiguration(buildSocketSnapshot({
      controlModel: 'stepped_load',
      steppedLoadProfile: { steps: [
        { id: 'off', planningPowerW: 0 },
        { id: 'on', planningPowerW: 1_000 },
      ] },
      selectedStepId: 'on',
    } as Partial<TargetDeviceSnapshot>))).surplusOnly).toBeUndefined();
    // A disabled target-power config + explicit binary_power model IS still a candidate.
    expect(toPlanDevice(willingCtx(), withDeviceConfiguration(buildSocketSnapshot({
      targetPowerConfig: { enabled: false },
      controlModel: 'binary_power',
    } as Partial<TargetDeviceSnapshot>))).surplusOnly).toBe(true);
  });
});
