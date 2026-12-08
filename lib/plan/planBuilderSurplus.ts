import type { InverterDecision } from '../planContract/inverterDecision';
import { storageSetpointToleranceW } from '../planContract/storageDecision';
import { resolveStorageSurplusClaimants, type StorageRelief } from './battery/storageRelief';
import { resolveStorageDischargeW } from './battery/storageDischarge';
import type { StorageDischargeObservation } from '../../packages/planner-types/src/storageDischarge';
import type { StorageLeverState } from './planState';
import type { DevicePlanDevice } from './planTypes';
/**
 * Standing-posture pass for the plan builder (PR-7): one call that (1)
 * resolves the standing "Run on solar surplus" dump-load hold
 * (`resolveSurplusHold`) with the smart-task precedence exclusions, and (2)
 * merges the post-shedding holds into the shed set and clears stale posture
 * bookkeeping. Extracted from `planBuilder.ts` so the builder keeps a single
 * statement for the whole pass. The priority-greedy surplus allocator
 * (`resolveSurplusEligibility`) runs earlier in the build, before storage
 * relief and shedding, with the same exclusions: eligibility then exists when
 * the shed set is assembled (`planDevices` only READS it), and each home
 * battery is offered what the consumers ranked above it leave.
 *
 * Order-neutral for non-solar homes: with no willing device the allocator writes
 * no state and the hold is empty — pinned by the byte-identity integration test
 * in `test/integration/surplusDumpLoadPlan.test.ts`.
 */
import type { PendingBinaryCommandStore } from '../observer/pendingBinaryCommands';
import { resolvePriceOptimizationConfig } from '../price/priceOptimizer';
import type { PlanEngineState } from './planState';
import type { BaselineOffPosture, ShedDecisions } from './shedDecisions';
import type { PlanContext } from './planContext';
import type { PlanBuilderDeps } from './planBuilderDeps';
import type { PlanInputDevice } from './planTypes';
import type { SheddingPlan } from './shedding/types';
import type { ReleaseHoldOutcome } from '../observer/externalOffHold';
import { isBinaryPlanDevice } from './planBinaryDevice';
import type { DeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';
import type { DeferredDecorationBundle } from '../../packages/planner-types/src/deferredDecoration';
import { withdrawSurplusEligibility, type PriceOptDeviceConfig, type StorageSurplus } from './planSurplusAbsorb';
import type { MeasuredPower } from './planContext';
import { resolveSurplusHold } from './shedding/surplusHold';
import { resolveStartPolicyHold } from './shedding/startPolicyHold';
import { isChargeTargetHeldDevice, resolveChargeTargetHold } from './shedding/chargeTargetHold';
import { isCarCurrentRangeHeldDevice, resolveCarCurrentRangeHold } from './shedding/carCurrentRangeHold';

// Re-exported so the builder's deps typing needs no extra planSurplusAbsorb import.
export type { PriceOptDeviceConfig };

/**
 * Merge the post-shedding hold id-sets (decoration force-shed, solar dump-load)
 * into the plan's shed set. Nested `for` (no spread allocation inside a loop)
 * per the hot-path perf rule.
 */
export function mergeHoldsIntoShedSet(shedSet: Set<string>, holds: ReadonlyArray<Iterable<string>>): void {
  for (const hold of holds) {
    for (const id of hold) shedSet.add(id);
  }
}

/**
 * Devices a decision that outranks the standing postures governs this build, so
 * the surplus allocator must not reserve pool for them and the surplus hold must
 * not claim them. Computed once and shared by both, so the two stages can never
 * disagree.
 *
 * - The smart-task precedence set: a governed device is the task's to run. That
 *   is `admittedDeviceIds`, the `planned` and `idle` decisions; the force-shed
 *   set, the avoid set and the release intents are all drawn from those same
 *   decisions, so they add nothing to it.
 * - "Leave off until turned on again": a held device runs for nobody until it is
 *   turned on, surplus included (owner ruling 2026-09-19). Without it a held dump
 *   load that is still opted into surplus would reserve pool it can never use
 *   and read "Waiting for solar surplus"; excluded, it reads as held, and
 *   turning it on releases the hold and hands it back to surplus control.
 * - A charger its target battery level holds off: it will not charge when
 *   surplus arrives, so it must not reserve pool another device could use. Its
 *   own hold claims it (`resolveChargeTargetHold`).
 */
export function resolvePostureExcludeIds(
  decoration: Pick<DeferredDecorationBundle, 'admittedDeviceIds'>,
  admittedDevices: readonly PlanInputDevice[],
): Set<string> {
  return new Set([
    ...decoration.admittedDeviceIds,
    ...admittedDevices.filter((device) => device.externalOffHoldActive === true).map((device) => device.id),
    ...admittedDevices.filter(isChargeTargetHeldDevice).map((device) => device.id),
    ...admittedDevices.filter(isCarCurrentRangeHeldDevice).map((device) => device.id),
  ]);
}

/**
 * Standing-posture + post-shedding-hold pass for the plan builder: resolve the
 * standing dump-load hold with smart-task precedence, then merge the
 * post-shedding holds into `shedSet` and clear the stale posture bookkeeping.
 * Returns the dump-load `reasonById` for the downstream reason normalization.
 * `shedSet` is mutated in place.
 */
export function runStandingPostureHolds(
  state: PlanEngineState,
  /** Its shed set takes the holds; a solar stop clears its own decided rung. */
  sheddingPlan: SheddingPlan,
  decoration: Pick<DeferredDecorationBundle, 'admittedDevices' | 'forceShedSet'>,
  // Smart-task precedence set (`resolvePostureExcludeIds`), applied at BOTH the
  // allocation stage (`resolveSurplusEligibility` — so a governed device never
  // reserves the pool) AND the hold stage (`resolveSurplusHold`). Resolved once
  // by the builder and shared, so the two stages can never disagree about
  // which devices a deferred objective governs.
  excludeIds: ReadonlySet<string>,
  getConfig: (deviceId: string) => PriceOptDeviceConfig | undefined,
  // "Leave off until turned on again" at the moment a standing posture is
  // released (`PlanBuilderDeps.leaveOffOnRelease`).
  leaveOffOnRelease: (deviceId: string) => ReleaseHoldOutcome,
  pendingBinaryCommands: PendingBinaryCommandStore,
): StandingPostureHolds {
  const { admittedDevices } = decoration;
  const surplusHold = resolveSurplusHold(admittedDevices, state, excludeIds);
  // The second standing posture. It reads each device's own `startPolicyHoldLifted`
  // rather than `excludeIds`: a device its own task left idle this hour must stay
  // held, which is the difference between "only PELS starts it" and "any governing
  // task starts it". See `resolveStartPolicyHold`.
  const startPolicyHold = resolveStartPolicyHold(admittedDevices);
  // The third, the charger's target battery level. Lifted the same way, by the
  // device's own `chargeTargetHoldLifted`. It is not a baseline-off posture for
  // the release below: a charger below its target is an ordinary managed device,
  // so it earns no posture stamp (`ShedDecisions.recordPlannedShed`).
  const chargeTargetHold = resolveChargeTargetHold(admittedDevices);
  const carCurrentRangeHold = resolveCarCurrentRangeHold(admittedDevices);
  const heldOffOnReleaseIds = applyPostSheddingHolds(
    sheddingPlan,
    decoration,
    new Set([
      ...surplusHold.holdIds, ...startPolicyHold.holdIds, ...chargeTargetHold.holdIds, ...carCurrentRangeHold.holdIds,
    ]),
    state.shedDecisions,
    getConfig,
    leaveOffOnRelease,
    pendingBinaryCommands,
  );
  // Merged into one map because reason normalization asks one question of it:
  // "did a standing posture hold this device this cycle?".
  //
  // The two DO overlap: `isSurplusHeldDevice` covers `surplusTracking` steppers
  // as well as `surplusOnly` dump loads, and either can also carry the start
  // policy. When both hold the same device the start policy wins — the device
  // stays shed even once surplus arrives — and that is the owner's ruling
  // (2026-09-10): "Only PELS starts this device" means a smart task and nothing
  // else, so solar surplus is not a PELS start. The start-policy reason is
  // therefore written SECOND, so the CARD names the posture that is actually
  // holding the device. Writing the surplus reason last read "Waiting for solar
  // surplus" on a device that would never start when surplus arrived, sending the
  // owner to tune an export threshold that could not release it. Locking the two
  // toggles against each other in the settings UI is the open follow-up.
  //
  // The charge target is written LAST, for the same reason: where it holds a
  // charger it is what keeps it off whatever surplus or the start policy do, and
  // its reason says what the device needs (`getInactiveReason` agrees).
  return {
    reasonById: new Map([
      ...surplusHold.reasonById, ...startPolicyHold.reasonById, ...chargeTargetHold.reasonById,
      ...carCurrentRangeHold.reasonById,
    ]),
    heldOffOnReleaseIds,
  };
}

/** What the standing-posture pass decided for one build. */
export type StandingPostureHolds = {
  /** Why each device a standing posture held this cycle is held. */
  reasonById: Map<string, DeviceReason>;
  /**
   * Devices whose released posture handed them to "Leave off until turned on
   * again" this build (`releaseAbandonedSurplusPosture`). The hold is already
   * recorded; the plan input was built before it existed, so the builder carries
   * it into this build's input before materialization ({@link withHeldOffOnRelease}).
   */
  heldOffOnReleaseIds: ReadonlySet<string>;
};

/**
 * Carry a hold recorded during this build into the build's input. The plan
 * input was resolved before the hold existed, so without this the restore lane
 * — which runs after the posture pass in the same build — would resume the
 * device the hold was just recorded to keep off. Materialization then treats it
 * exactly as every later build will, when the producer reads the stored hold.
 */
export function withHeldOffOnRelease(
  context: PlanContext,
  heldOffOnReleaseIds: ReadonlySet<string>,
): PlanContext {
  if (heldOffOnReleaseIds.size === 0) return context;
  return {
    ...context,
    devices: context.devices.map((device) => (
      heldOffOnReleaseIds.has(device.id) ? { ...device, externalOffHoldActive: true as const } : device
    )),
  };
}

/**
 * Drop the shedding planner's decided rung for a device the solar posture stops.
 *
 * Both lanes can pick the same device in one build: `selectShedDevices` runs
 * first and may price a capacity shed at a gentle rung, and the surplus hold is
 * merged afterwards. Materialization delivers the decided rung and reads the
 * configured shed action only when none was decided
 * (`resolveSteppedLoadDirectShedStepId`), so leaving the capacity rung in place
 * would dilute the stop to whatever capacity happened to need — a charger parked
 * at 10 A, importing from the grid, under a card reading "Waiting for solar
 * surplus". Clearing it hands the question back to the configured shed action,
 * which is this PR's whole point: a solar stop parks where a capacity stop
 * parks. The action's floor is the deepest the cycle may go and a priced rung
 * never sits below it, so this can only ever deepen the shed, never soften it.
 *
 * Only a stepped device can carry an entry, so the binary dump loads in the same
 * id-set delete nothing.
 */
/**
 * The silent-meter pass's surplus stage: no measurement, so no surplus —
 * eligibility is withdrawn for every willing device and the standing
 * dump-load hold engages for each surplus-only device, exactly as a
 * collapsed surplus would hold it. Returns the hold reasons the pass writes
 * onto those devices (it runs no reason-normalization stage).
 */
export function runSilentMeterSurplusHold(
  context: PlanContext,
  state: PlanEngineState,
  sheddingPlan: SheddingPlan,
  decoration: DeferredDecorationBundle,
  nowTs: number,
  deps: Pick<PlanBuilderDeps, 'getPriceOptimizationSettings' | 'leaveOffOnRelease' | 'pendingBinaryCommandStore'>,
): Map<string, DeviceReason> {
  const priceSettings = deps.getPriceOptimizationSettings();
  const { admittedDevices } = decoration;
  const excludeIds = resolvePostureExcludeIds(decoration, admittedDevices);
  withdrawSurplusEligibility(
    context.devices, state,
    (deviceId) => resolvePriceOptimizationConfig(priceSettings, deviceId), excludeIds, nowTs,
  );
  const surplusHold = resolveSurplusHold(admittedDevices, state, excludeIds);
  // BOTH standing postures, here as on the measured path. A standing posture is
  // not capacity pressure, so a missing meter does not change what it decides —
  // and the start policy's floor is OFF, not the owner's power-limiting floor.
  // Without it the fail-closed directive shed a `pels_only` charger to its
  // configured rung, and the composed gate then blocks every rebuild until a
  // sample returns, so it kept drawing there for the whole outage.
  const startPolicyHold = resolveStartPolicyHold(admittedDevices);
  // And the charge target, off rather than at the owner's floor, as measured.
  const chargeTargetHold = resolveChargeTargetHold(admittedDevices);
  const carCurrentRangeHold = resolveCarCurrentRangeHold(admittedDevices);
  applyPostSheddingHolds(
    sheddingPlan,
    decoration,
    new Set([
      ...surplusHold.holdIds, ...startPolicyHold.holdIds, ...chargeTargetHold.holdIds, ...carCurrentRangeHold.holdIds,
    ]),
    state.shedDecisions,
    (deviceId) => priceSettings[deviceId],
    deps.leaveOffOnRelease,
    deps.pendingBinaryCommandStore,
  );
  // Written in rising precedence, the same as the measured pass: the start
  // policy over surplus, and the charge target last, so it wins the card. A
  // hold recorded on release needs no marking here:
  // this pass restores nothing, and the next build reads the stored hold.
  return new Map([
    ...surplusHold.reasonById, ...startPolicyHold.reasonById, ...chargeTargetHold.reasonById,
    ...carCurrentRangeHold.reasonById,
  ]);
}

function clearShedStepTargets(
  shedStepTargets: Map<string, string>,
  surplusHoldIds: Iterable<string>,
): void {
  for (const id of surplusHoldIds) shedStepTargets.delete(id);
}

/**
 * Merge the post-shedding holds into the plan's shed set and then clear the stale
 * posture bookkeeping. (1) Merge the decoration force-shed and solar dump-load
 * holds. (2) Release a device that left the dump-load posture.
 *
 * Note there is deliberately no lane here that sheds devices on another device's
 * behalf. The smart-task "pause lower-priority devices" permission used to add one
 * (`resolvePauseHold`), which selected every lower-priority managed device — idle
 * ones included, for zero relief. It is now an admission term instead:
 * `lib/plan/admission/headroomReserve.ts` holds power back from lower-priority
 * devices' admission without shedding anyone.
 */
export function applyPostSheddingHolds(
  sheddingPlan: Pick<SheddingPlan, 'shedSet' | 'shedStepTargets'>,
  decoration: Pick<DeferredDecorationBundle, 'admittedDevices' | 'forceShedSet'>,
  surplusHoldIds: Iterable<string>,
  shedDecisions: ShedDecisions,
  getConfig: (deviceId: string) => PriceOptDeviceConfig | undefined,
  leaveOffOnRelease: (deviceId: string) => ReleaseHoldOutcome,
  pendingBinaryCommands: PendingBinaryCommandStore,
): ReadonlySet<string> {
  mergeHoldsIntoShedSet(sheddingPlan.shedSet, [decoration.forceShedSet, surplusHoldIds]);
  clearShedStepTargets(sheddingPlan.shedStepTargets, surplusHoldIds);
  return releaseAbandonedSurplusPosture(
    shedDecisions, decoration.admittedDevices, getConfig, leaveOffOnRelease, pendingBinaryCommands,
  );
}

/**
 * Release the posture stamp of a device that WAS held under a baseline-off
 * posture but no longer carries one this cycle (the owner toggled "Run on solar
 * surplus" off, or the device was unmanaged). Clears
 * `shedDecisions.surplusOnlyByDevice` so the device is no longer RECORDED as a
 * dump-load device: a stamp left behind would answer for a posture decided
 * before the device changed, and this release would ask about it again.
 *
 * What happens to a released device that is still OFF is the owner's own
 * switches' call, not a rule of this function (owner ruling 2026-09-19). Once the
 * posture is gone the device is a plain managed binary device, which PELS's
 * generic restore lane resumes under available power — unless the owner opted
 * it into "Leave off until turned on again". For such a device the release asks
 * `leaveOffOnRelease`, which records that hold, and the device stays off until
 * it is turned on again.
 *
 * Asked only when the OWNER withdrew the posture: neither "Run on solar surplus"
 * (`surplusWilling`) nor "Only PELS starts this device" stands any more. The
 * posture also drops for reasons that are not a withdrawal — Power-limit control
 * off, the device unmanaged, a control-model change, a move to a meter area, and
 * for the start policy Power-limit control ON, which takes it out of force —
 * and minting a hold there would outlive the posture coming back and keep a
 * surplus load off for good. Each stamp records which posture earned it and is
 * judged against that posture's own stored setting (`isBaselineOffStillWanted`).
 * Clearing "Only PELS starts this device" counts as a withdrawal too, where it
 * reaches this function: for a device PELS was holding shed under the policy.
 * An already-off `pels_only` device is inactive rather than shed, carries no
 * stamp, and is never released here.
 *
 * Returns the devices the release handed to that hold, so the builder can carry
 * it into this build's input before restore runs.
 *
 * `lastDeviceShedMs` is intentionally NOT cleared here: if PELS actually turned
 * the device off, that shed-cooldown clock is legitimate and clearing it would
 * only let the device restore sooner. A released device is never one PELS turns
 * on as it lets go either: a posture shed never enters
 * `ShedDecisions.standingShedIds`, so nothing here has to withdraw it.
 *
 * A device that left the SNAPSHOT entirely is covered, and the loop shape is why:
 * it iterates the stamp map, not `admittedDevices`. An absent device is not in
 * `baselineOffNow`, so it falls through to the clear. An earlier version of this
 * comment wrongly said the case was unhandled; that was a misreading of this
 * loop, and the two prune pins in `test/integration/surplusDumpLoadPlan.test.ts`
 * exist so it cannot be made true by accident.
 */
/**
 * Does the owner still hold a setting that earned this stamp? Each posture is
 * judged against its OWN stored setting, never the one in force: this asks
 * whether the owner withdrew it. A start policy that stopped applying because
 * Power-limit control came on was not withdrawn, and answering it with "Leave
 * off until turned on again" would park the device off with the house under its
 * cap, the outcome turning power limiting on is meant to end. A cleared "Run on
 * solar surplus" is withdrawn even while a paused start policy is still stored,
 * because the start policy did not earn that stamp.
 */
function isBaselineOffStillWanted(
  device: PlanInputDevice,
  posture: BaselineOffPosture,
  getConfig: (deviceId: string) => PriceOptDeviceConfig | undefined,
): boolean {
  return (posture.surplus && getConfig(device.id)?.surplusWilling === true)
    || (posture.startPolicy && device.startPolicy === 'pels_only');
}

function releaseAbandonedSurplusPosture(
  shedDecisions: ShedDecisions,
  admittedDevices: PlanInputDevice[],
  getConfig: (deviceId: string) => PriceOptDeviceConfig | undefined,
  leaveOffOnRelease: (deviceId: string) => ReleaseHoldOutcome,
  pendingBinaryCommands: PendingBinaryCommandStore,
): ReadonlySet<string> {
  const stamps = Object.entries(shedDecisions.surplusOnlyByDevice);
  const heldOffIds = new Set<string>();
  if (stamps.length === 0) return heldOffIds;
  // EITHER baseline-off posture keeps the stamp alive, matching what stamps it
  // (`ShedDecisions.recordPlannedShed`). A `pels_only` device the owner has just
  // opted OUT of is in neither set and falls through to the clear. The policy
  // IN FORCE, so a device whose owner turned Power-limit control on is released
  // too: its baseline of off no longer applies (`resolveStartPolicyInForce`).
  const baselineOffNow = new Set(
    admittedDevices
      .filter((dev) => dev.surplusOnly === true || dev.startPolicyInForce === 'pels_only')
      .map((dev) => dev.id),
  );
  // Only a binary device observed OFF can be left off: "Leave off until turned
  // on again" has planning effect only while the device is still observed off
  // (`resolveExternalOffHoldActive`), and a running device must never be marked
  // held. A device that left the snapshot is in neither set and is simply released.
  const binaryById = new Map(admittedDevices.filter((dev) => isBinaryPlanDevice(dev)).map((dev) => [dev.id, dev]));
  for (const [id, posture] of stamps) {
    if (baselineOffNow.has(id)) continue; // still a baseline-off device — keep the stamp
    const device = binaryById.get(id);
    // Keep the release evidence until an in-flight OFF lands. Pending is not
    // observed OFF and must not mint a hold on a device still running.
    if (device?.currentOn && pendingBinaryCommands.hasActiveTurnOff(id)) continue;
    const withdrawn = device?.currentOn === false && !isBaselineOffStillWanted(device, posture, getConfig);
    const outcome = withdrawn ? leaveOffOnRelease(id) : 'released';
    // `unavailable` decides nothing (a transient settings failure is a no-op):
    // the device stays off this build, as the hold's own fail-closed read would
    // keep it, and the stamp stays so the next build asks again.
    if (outcome !== 'released') heldOffIds.add(id);
    if (outcome === 'unavailable') continue;
    shedDecisions.clearPostureStamp(id);
  }
  return heldOffIds;
}

/** Useful loads get their normal surplus settle and activation before PV is reduced. */
export function retainSolarWhileDemandSettles(
  decisions: InverterDecision[], state: PlanEngineState, devices: DevicePlanDevice[],
  restoredThisCycle: ReadonlySet<string>,
  storage: StorageRelief,
  // A phase past its export target opens the very settle window this waits on, so it is not held back by it.
  phaseExportExcessKw: number,
): InverterDecision[] {
  if (decisions.length === 0 || phaseExportExcessKw > 0) return decisions;
  const settling = restoredThisCycle.size > 0
    || Object.values(state.surplusEligibilityByDevice).some((entry) => (
      entry.eligible !== true && entry.pendingSinceMs !== undefined
    ))
    || Object.values(state.pendingBinaryCommands).some((command) => command.desired)
    || Object.keys(state.pendingTargetCommands).length > 0
    || devices.some((device) => device.stepCommandPending === true)
    // The storage owner withholds a charge increase until measured demand
    // includes it. Curtailing against the earlier grid reading would remove
    // the solar that this battery has just been asked to store. Own mode
    // has no pending charge setpoint to wait for.
    || storage.batteries.some((battery) => battery.decision.kind === 'setpoint' && battery.setpointW > 0
      && battery.withheldW > storageSetpointToleranceW(battery.setpointW, battery.decision.stepW));
  if (!settling) return decisions;
  return decisions.filter((decision) => decision.kind === 'release'
    || decision.limitW >= decision.observation.limit.value);
}

/**
 * The home batteries as the surplus allocator reads them: each claimant's
 * charge, the battery headroom, and their discharge, all from the one meter
 * sample the allocator spends.
 */
export const resolveStorageSurplus = (
  devices: readonly PlanInputDevice[],
  levers: Readonly<Record<string, StorageLeverState>>,
  power: MeasuredPower,
  observations: ReadonlyMap<string, StorageDischargeObservation>,
  nowTs: number,
): StorageSurplus => ({
  claimants: resolveStorageSurplusClaimants(devices, levers, power.drawKw * 1000, nowTs, power.sampledAtMs),
  ...(power.headroom.kind === 'on' ? { headroomW: Math.max(0, power.headroom.kw * 1000) } : {}),
  sampledAtMs: power.sampledAtMs,
  dischargeW: resolveStorageDischargeW(observations, levers, devices, power.sampledAtMs),
});
