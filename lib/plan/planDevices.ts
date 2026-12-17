import type { DevicePlan, DevicePlanDevice, PlanInputDevice, ShedBehavior } from './planTypes';
import { isBinaryPlanDevice } from './planBinaryDevice';
import { resolveSurplusCeilingStepId, type PlanEngineState } from './planState';
import type { PlanContext } from './planContext';
import { buildEffectiveShedPosture, isFairnessLimited } from './keepInvariantPosture';
import { resolveSteppedShedHypotheticalStepId } from './planSteppedShedResolution';
import type { DeviceReason } from '../../packages/shared-domain/src/planReasonSemantics';
import { isSurplusLiftEngaged } from './planSurplusAbsorb';
import { resolvePriceOptimizationConfig } from '../price/priceOptimizer';
import { isSurplusHeldDevice } from './shedding/surplusHold';
import { RECENT_RESTORE_SHED_GRACE_MS } from './planConstants';
import { applyOffStateReason } from './planOffStateReason';
import { isStartPolicyHoldShed } from './shedding/startPolicyHold';
import { isChargeTargetHoldShed } from './shedding/chargeTargetHold';
import { isCarCurrentRangeHoldShed } from './shedding/carCurrentRangeHold';
import { resolveCapacityShedBehavior } from './shedding/capacityShedBehavior';
import { isDeferredHoldShed } from './shedding/deferredHold';
import type { SheddingPlan } from './shedding/types';
import { isSteppedLoadDevice } from './planSteppedLoad';
import { buildBasePlanDevice } from './planDevicesBase';
import { emitBoostStateChange, resolveBoostActive } from './planBoost';
import { isTemperaturePlanDevice } from './planTemperatureDevice';
import { temperatureSetpointsFor } from './planTemperatureSetpoints';
import type {
  PreparedModeTarget,
  PriceTargetShift,
  TemperatureSetpointsByDevice,
} from '../../packages/planner-types/src/temperatureSetpoints';
import { addPerfDuration } from '../utils/perfCounters';
import type { PlanBuilderDeps } from './planBuilderDeps';

/** Standing preparation selected in the last published plan. */
export function readAcceptedFixedPreparationTargets(plan: DevicePlan | null): ReadonlyMap<string, PreparedModeTarget> {
  return new Map(plan?.devices.flatMap(({ id, modePreparation }) => (
    modePreparation?.standing ? [[id, modePreparation] as const] : []
  )));
}

/** The slice of the builder's deps the per-device materialization reads. */
export type PlanDevicesDeps = Pick<PlanBuilderDeps,
  'getShedBehavior' | 'getPriceOptimizationSettings' | 'getInferredSurplusKw' | 'pendingBinaryCommandStore'>;

// `undefined` ⟺ the device is not a temperature device (no setpoint to plan).
// For a temperature device the resolution is TOTAL: the observer's atomic facet
// guarantees a finite current target, so every seed lane produces a number and
// there is no skip/grace state left to model.
type ResolvedPlannedTarget = number | undefined;
export function buildInitialPlanDevices(
  context: Pick<PlanContext, 'devices' | 'temperatureSetpoints' | 'nowTs'>,
  state: PlanEngineState,
  /**
   * This cycle's shedding decision, WHOLE. Its `shedSet`, `shedReasons` and
   * the rungs each stepped shed was priced at used to arrive here as three
   * loose members, which meant the one object the stage above already holds
   * was taken apart to be listed again. Copied onto the device, never
   * re-derived — see `resolveSteppedLoadDirectShedStepId`.
   */
  sheddingPlan: SheddingPlan,
  deps: PlanDevicesDeps,
  allowsSolar = true,
): DevicePlanDevice[] {
  const { shedSet, shedReasons, guardInShortfall } = sheddingPlan;
  // Drop entries that must NOT count as capacity-shed posture, so the keep-invariant
  // stepped clamp (docs/technical.md:222) is symmetric with the executor's
  // hasExecutableShedDevices: the phantom set_step shed entries it also ignores, PLUS
  // the STANDING POSTURES ("Run on solar surplus", the "Only PELS starts this
  // device" start policy and a charger's target battery level) and a smart task's
  // deferred-hour hold. None is capacity pressure: the device is off because its
  // owner opted into a baseline or a target, or its task scheduled it for a cheaper
  // hour, not because the house is short of power.
  // The executor (`hasExecutableShedDevices`) and the restore side
  // (`countShedDevices`) answer alike through `nonCapacityHoldShed`, stamped from
  // these same predicates.
  const effectiveShedSet = buildEffectiveShedPosture(
    context.devices,
    shedSet,
    (dev) => isPhantomSetStepShed(dev, context.devices, state, deps)
      || isSurplusOnlyHoldShed(dev, state, shedReasons)
      || isStartPolicyHoldShed(dev, shedReasons)
      || isChargeTargetHoldShed(dev, shedReasons)
      || isCarCurrentRangeHoldShed(dev, shedReasons)
      || isDeferredHoldShed(dev, shedReasons),
  );
  const devicesById = new Map(context.devices.map((dev) => [dev.id, dev]));
  // Per-stage accumulators (split inside the per-device loop). Emitted once
  // after the loop so the perf log shows where plan_devices_ms is going
  // without per-iteration log spam. Added during 2026-05-18 memory-regression
  // investigation; keep as a permanent diagnostic surface for future
  // regressions in this hot path.
  let setupMs = 0;
  let baseMs = 0;
  let offStateMs = 0;
  // Surplus-absorb eligibility is resolved BEFORE this materialization pass, in
  // `planBuilder.buildPlanSnapshotWithTimings` (hoisted so the standing dump-load
  // hold can read it when the shed set is assembled). This module only READS
  // `state.surplusEligibilityByDevice` — it never advances the allocator.
  /* eslint-disable functional/immutable-data, no-param-reassign --
     In-place update avoids another state or accumulator copy. */
  const result = context.devices.map((dev) => {
    const t0 = Date.now();
    const plannedTarget = resolvePlannedTarget(dev, context.temperatureSetpoints, state, deps, allowsSolar);
    // Binary dump-load surplus flag: "PELS is running this device on solar
    // surplus right now" — eligible per the allocator, not held this cycle, and
    // actually observed on. `resolvePlannedTarget` above reset the per-cycle
    // default to false, so a released/held/off device can never carry a stale
    // true. Drives the card's "On to use your solar power" line.
    if (dev.surplusOnly === true && isBinaryPlanDevice(dev)) {
      state.surplusAbsorbActiveByDevice[dev.id] = state.surplusEligibilityByDevice[dev.id]?.eligible === true
        && !shedSet.has(dev.id)
        && dev.currentOn;
    }
    // The tracking modality's counterpart. `surplusCeilingStepId` is the rung the
    // allocator bought this device; it is passed FLAT to the base builder rather
    // than the builder reading engine state, matching how `surplusAbsorbActive`
    // and `boostActive` already cross that seam.
    const surplusCeilingStepId = dev.surplusTracking
      ? resolveSurplusCeilingStepId(state, dev.id)
      : undefined;
    if (dev.surplusTracking && isSteppedLoadDevice(dev)) {
      // "PELS is running this device on solar right now" — so the rung has to
      // have been PAID for, not merely held. While the release settle runs, an
      // eligible device keeps its cheapest rung on grid power; saying it is
      // running on solar there would be exactly the dishonesty the whole
      // surplus vocabulary is written to avoid.
      const decision = state.surplusTrackingByDevice[dev.id];
      state.surplusAbsorbActiveByDevice[dev.id] = !shedSet.has(dev.id)
        && decision?.kind === 'rung'
        && decision.funded;
    }
    const shedBehavior = resolvePlanShedBehavior(dev, context.temperatureSetpoints, deps.getShedBehavior);
    const previousBoostActive = state.boostActiveByDevice[dev.id] === true;
    const boostActive = resolveBoostActive(dev);
    emitBoostStateChange(dev, previousBoostActive, boostActive);
    setupMs += Date.now() - t0;
    const t1 = Date.now();
    const base = buildBasePlanDevice({
      dev,
      recentlyRestored: isRecentlyRestored(state.actuation.lastDeviceRestoreMs[dev.id], context.nowTs),
      binaryCommandPending: deps.pendingBinaryCommandStore.hasActiveTurnOn(dev.id),
      plannedTarget,
      shedBehavior,
      sheddingPlan,
      fairnessLimited: isFairnessLimited(effectiveShedSet, dev, boostActive, devicesById),
      boostActive,
      surplusHoldShed: isSurplusOnlyHoldShed(dev, state, shedReasons),
      // Set by resolvePlannedTarget above (read after it ran for this device).
      surplusAbsorbActive: state.surplusAbsorbActiveByDevice[dev.id] === true,
      priceTargetShift: resolvePriceTargetShift(dev, context.temperatureSetpoints, plannedTarget),
      ...temperatureIntentFields(dev, context.temperatureSetpoints),
      surplusCeilingStepId,
    });
    baseMs += Date.now() - t1;
    state.boostActiveByDevice[dev.id] = base.boostActive;
    const t2 = Date.now();
    const withOffStateReason = applyOffStateReason(base, guardInShortfall);
    offStateMs += Date.now() - t2;
    return withOffStateReason;
  });
  /* eslint-enable functional/immutable-data, no-param-reassign */
  addPerfDuration('plan_devices_setup_ms', setupMs);
  addPerfDuration('plan_devices_base_ms', baseMs);
  addPerfDuration('plan_devices_offstate_ms', offStateMs);
  return result;
}
/**
 * The setpoint a temperature device's outcome commands this cycle: the
 * surplus-lift setpoint while the allocator has it absorbing surplus, the kept
 * setpoint otherwise. Both are resolved before the planner
 * (`PlanContext.temperatureSetpoints`); this only picks. A limit is not decided
 * here — `resolveShedAction` swaps in the limit for a device the plan sheds.
 */
function resolvePlanShedBehavior(
  device: PlanInputDevice, setpoints: TemperatureSetpointsByDevice, getShedBehavior: PlanDevicesDeps['getShedBehavior'],
): ShedBehavior {
  if (isTemperaturePlanDevice(device)) {
    const { shed } = temperatureSetpointsFor(setpoints, device.id);
    return shed.action === 'set_temperature' ? { action: shed.action, temperature: shed.limitC } : shed;
  }
  return isSteppedLoadDevice(device)
    ? resolveCapacityShedBehavior(device, getShedBehavior) : { action: 'turn_off' };
}

/* eslint-disable functional/immutable-data, no-param-reassign -- Stamps this device's surplus flag in place. */
function resolvePlannedTarget(
  dev: PlanInputDevice,
  temperatureSetpoints: TemperatureSetpointsByDevice,
  state: PlanEngineState,
  deps: PlanDevicesDeps,
  allowsSolar: boolean,
): ResolvedPlannedTarget {
  // Default: surplus is not the binding cause unless the lift below proves it is.
  // Reset every cycle for every device so a stale true never lingers.
  state.surplusAbsorbActiveByDevice[dev.id] = false;
  if (!isTemperaturePlanDevice(dev)) return undefined;
  if (dev.waitingForTaskPlan) return dev.currentTarget;
  const setpoints = temperatureSetpointsFor(temperatureSetpoints, dev.id);
  const lifted = allowsSolar && isSurplusLiftEngaged(
    dev, resolvePriceOptimizationConfig(deps.getPriceOptimizationSettings(), dev.id), state,
  );
  // Surplus is the binding cause only when the lift actually commands something
  // else: false when a deadline floor already sits there, and when a sub-step
  // lift rounds back to the kept setpoint (the device would draw the same).
  state.surplusAbsorbActiveByDevice[dev.id] = lifted && setpoints.surplusC !== setpoints.keepC;
  return lifted ? setpoints.surplusC : setpoints.keepC;
}
/* eslint-enable functional/immutable-data, no-param-reassign */

const NO_PRICE_TARGET_SHIFT: PriceTargetShift = { kind: 'none' };

/** The price shift behind the planned target: only when the kept setpoint is what the plan commands. */
function resolvePriceTargetShift(
  dev: PlanInputDevice,
  temperatureSetpoints: TemperatureSetpointsByDevice,
  plannedTarget: ResolvedPlannedTarget,
): PriceTargetShift {
  if (!isTemperaturePlanDevice(dev) || dev.waitingForTaskPlan) return NO_PRICE_TARGET_SHIFT;
  const setpoints = temperatureSetpointsFor(temperatureSetpoints, dev.id);
  return plannedTarget === setpoints.keepC ? setpoints.keepPriceShift : NO_PRICE_TARGET_SHIFT;
}

function isRecentlyRestored(lastRestoreMs: number | undefined, nowTs: number): boolean {
  if (!lastRestoreMs) return false;
  return nowTs - lastRestoreMs < RECENT_RESTORE_SHED_GRACE_MS;
}
// Mirrors isDroppedUnderspecifiedSetStepShed at plan-build time, minus the
// !isHeldByRestoreAdmission conjunct: plan reasons aren't computed at this pre-pass.
// Mild inverse-direction asymmetry vs. lib/executor/executablePlanProjection.ts:126-135.
//
// This is the one place that still RECOMPUTES a shed step, and deliberately so.
// It runs before selection, over every stepped `set_step` device rather than the
// chosen ones, and asks a hypothetical — "if this device were shed, would it
// move?" — so there is no planner decision to honour yet. Materialization is the
// opposite case and must never recompute: it is handed the rung the shed was
// priced at (`resolveSteppedLoadDirectShedStepId`).
function isPhantomSetStepShed(
  dev: PlanInputDevice,
  devices: PlanInputDevice[],
  state: PlanEngineState,
  deps: PlanDevicesDeps,
): boolean {
  if (!isSteppedLoadDevice(dev)) return false;
  const behavior = resolveCapacityShedBehavior(dev, deps.getShedBehavior);
  if (behavior.action !== 'set_step') return false;
  const directStepId = resolveSteppedShedHypotheticalStepId(
    dev, devices, state, behavior,
  );
  return directStepId === undefined || directStepId === dev.selectedStepId;
}
// A "Run on solar surplus" hold is an opt-in posture (baseline off), not capacity
// pressure, so it must NOT count toward the keep-invariant stepped clamp (it would
// otherwise cap unrelated stepped loads at their lowest step while merely waiting
// for export). Precise mirror of the executor's `awaitingSolarSurplus`-reason
// exclusion: a surplusOnly device is a surplus HOLD only while it is not eligible
// (surplus not yet allocated) AND no FRESH shed decision (`shedReasons`) claimed it
// this cycle — exactly the condition under which `normalizeShedReasons` adopts the
// `awaitingSolarSurplus` reason. A dump load genuinely capacity-shed (in
// `shedReasons`) is excluded from this and still counts as posture.
function isSurplusOnlyHoldShed(
  dev: PlanInputDevice,
  state: PlanEngineState,
  shedReasons: Map<string, DeviceReason>,
): boolean {
  // Delegates to `isSurplusHeldDevice`, the one definition shared with
  // `resolveSurplusHold`. These two were hand-mirrored and drifted once: the
  // proxy used here missed the release-pending window (eligible latched, still
  // off, `pendingSinceMs` set), letting a pump waiting for solar clamp unrelated
  // stepped loads to their lowest step. A fresh capacity shed reason still wins
  // — that is a real decision this cycle, not a standing posture.
  return !shedReasons.has(dev.id) && isSurplusHeldDevice(dev, state);
}

function temperatureIntentFields(dev: PlanInputDevice, setpoints: TemperatureSetpointsByDevice) {
  if (!isTemperaturePlanDevice(dev)) return { temporaryTemperatureActive: false };
  const { temporaryTemperatureActive, manualTemperatureHold, modePreparation } = (
    temperatureSetpointsFor(setpoints, dev.id)
  );
  return { temporaryTemperatureActive, manualTemperatureHold, modePreparation };
}
