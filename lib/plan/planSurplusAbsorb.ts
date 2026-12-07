import {
  phaseBoundedPoolKw, phaseExportPoolKw, phaseShare, resolvePhaseBudget, spendPhaseBudget, spendPhaseBudgetVector,
} from './phase/phaseRoom';
import type { ChargingPhaseVector } from '../../packages/contracts/src/chargingPhases';
import type { PhaseRoomAxis, PhaseBudget } from './phase/phaseRoom';
import type { PhasePower } from './phase/phasePower';
import { resolveSurplusCeilingStepId, type PlanEngineState } from './planState';
import type { ResolvedPriceOptimizationConfig } from '../price/priceOptimizer';
import type { DeviceControlPosture } from '../../packages/planner-types/src/planInputDevice';
import type { MeteredPlanInputDevice, PlanInputDevice } from './planTypes';
import { isMeteredPlanDevice } from './planMeteredDevice';
import { getDebugEmitter } from '../logging/logger';
import type {
  ObservedDeviceState,
  SteppedLoadDescriptorProbe,
  SteppedLoadStep,
} from '../../packages/contracts/src/types';
import { isSteppedLoadSnapshot } from '../../packages/shared-domain/src/steppedLoadObservedState';
import { getHighestKnownPowerKw } from '../observer/observedPower';
import {
  clearSurplusEligibility,
  clearSurplusTracking,
  SURPLUS_ABSORB_HARD_OFF_IMPORT_KW,
  SURPLUS_ABSORB_RESERVE_KW,
  SURPLUS_TRACK_STEP_MIN_INTERVAL_MS,
  syncSurplusEligibilityState,
} from './admission';
import { hasTemperatureBoostTarget } from '../../packages/shared-domain/src/settings/temperatureBoost';
import { resolveBoostActive } from './planBoost';
import {
  getSteppedLoadLowestActiveStep,
  getSteppedLoadStep,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import { isSteppedLoadDevice, resolveMaximumStepKw, clampStepToMaximum } from './planSteppedLoad';
import { resolveHighestSurplusStepWithinKw, surplusDrawShare, surplusStepKw } from './surplusStepPricing';
import type { ChargingDrawPhases } from '../../packages/planner-types/src/phaseFootprint';
import { isFiniteNumber } from '../../packages/shared-domain/src/numberGuards';
import type { ObservedStorageInput } from '../../packages/planner-types/src/planInputDevice';
import type { PhaseFootprint } from '../../packages/planner-types/src/phaseFootprint';
import type { StorageLeverState } from './planState';
import { baselineSolarChargeW } from './battery/storageContinuous';
import { chargeWithinPhaseRoom } from './battery/storagePhaseCharge';
import { meterStoragePowerW, storagePowerBasisW } from './battery/storagePowerBasis';
import { chargeOffer } from './battery/storageDischarge';
import { IDLE_MEASURED_POWER_THRESHOLD_KW } from '../observer/idleDetector';

const emitPlanDebug = getDebugEmitter('plan', 'plan');

// A surplus LIFT is a setpoint raise, so it only means anything on a device with
// a temperature target to raise. This is the one place the question is asked;
// it moved here from the retired `planTemperatureBoost.ts` when the two per-kind
// boost modules collapsed into the generic `planBoost.ts`.
const supportsTemperatureLift = (device: PlanInputDevice): boolean => (
  hasTemperatureBoostTarget(device.targets)
);

// Per-device price-opt blob, extended with the surplus-absorb opt-in fields it
// rides. By convention the planner keeps a local structural copy of this blob
// (matching the inline shapes in planEngine/planBuilder) so it depends on the
// settings-deps seam rather than lib/price's persistence type. The settings
// adapter has already resolved legacy omissions before this reaches planning.
export type PriceOptDeviceConfig = {
  enabled: boolean;
  cheapDelta: number;
  expensiveDelta: number;
  surplusWilling: boolean;
  surplusDelta: number;
};

const positiveOrZero = (value: unknown): number => (isFiniteNumber(value) && value > 0 ? value : 0);

/**
 * "Run on solar surplus" dump-load candidacy (PR-7) — the SINGLE resolution of
 * the binary posture, evaluated once by the producer (`toPlanDevice`) onto the
 * flat `PlanInputDevice.surplusOnly` bit. The same `surplusWilling` opt-in in
 * the per-device price-opt blob disambiguates by modality: a temperature device
 * gets the setpoint lift (above), a plain binary device gets this baseline-off
 * dump-load posture (`surplusDelta` is ignored). Candidates are exactly the
 * plain binary loads: not temperature (no `target_temperature`), not stepped,
 * not continuous / target-power, not EV (class or `evcharger_charging`
 * capability), and both managed and power-limit-controllable. The
 * continuous/target-power/non-binary classification is pre-resolved AT THE
 * PRODUCER into the flat `plainBinaryControlModel` bit, so this planner helper
 * carries no control-model / target-power branch (control-model vocab rule).
 * Structural params so the producer can
 * call it on the raw snapshot; the runtime predicates match the plan guards AND
 * the settings-UI gate (`resolveDeviceDetailControlMode !== 'default'`), so
 * runtime candidacy never disagrees with what the toggle offers — a device the
 * UI classifies continuous/preset/stepped is never stamped `surplusOnly`.
 *
 * This answers which modality the device's shape and control allow. Whether
 * the owner opted the device in, and whether the home's surplus pool can ever
 * open, are asked once for both postures by the producer before either
 * predicate runs (`resolveSurplusPostureForDevice`).
 */
export function resolveSurplusOnlyPosture(
  device: Pick<ObservedDeviceState, 'targets' | 'binaryControl'> & SteppedLoadDescriptorProbe,
  control: DeviceControlPosture,
  // Producer-resolved: true only for a plain binary-power control device — i.e.
  // NOT an enabled continuous / target-power (EV-preset) config and NOT a
  // non-binary control model. Resolved at the producer so this planner helper
  // carries no target-power / control-model branch.
  plainBinaryControlModel: boolean,
  // Producer-resolved: being off means going without. A dump load qualifies; a
  // charger does not, because its demand arrives with a car. Asked as this bit
  // rather than as the device's kind — the planner does not get to know which
  // kinds exist (`PlanInputDevice.hasStandingDemand`).
  hasStandingDemand: boolean,
): boolean {
  return device.binaryControl !== undefined
    && hasStandingDemand
    && !isSteppedLoadSnapshot(device)
    && plainBinaryControlModel
    && !hasTemperatureTarget(device)
    && control.commandAuthority
    && control.managed;
}

/**
 * "Match solar surplus" TRACKING candidacy — the modulating third modality,
 * resolved once by the producer onto the flat `PlanInputDevice.surplusTracking`
 * bit exactly as {@link resolveSurplusOnlyPosture} is. The same `surplusWilling`
 * opt-in disambiguates by modality: a temperature device gets the setpoint lift,
 * a plain binary device gets the baseline-off dump-load hold, and a device with
 * a usable step ladder gets this one — the allocator parks it on the highest
 * rung its allocated surplus covers.
 *
 * Candidacy is the ladder, not the device kind. An EV charger under a
 * current-control preset qualifies because it is a stepped load, not because it
 * is an EV; a manually configured stepped water heater qualifies on identical
 * terms. That is deliberate — the planner does not get to know which kinds exist
 * (`lib/plan/AGENTS.md`, `scripts/check-ev-vocab.mjs`).
 *
 * Two gates from the binary posture are deliberately ABSENT:
 *
 * - `plainBinaryControlModel`, which exists to keep stepped/continuous/preset
 *   devices out of the binary hold. Those devices are precisely this modality's
 *   subject, so the bit is inverted here rather than required.
 * - `hasStandingDemand`, which carries two arguments: that being off means going
 *   without, and that a charger with no car would reserve surplus it never
 *   draws. The first does not apply — a tracking device's ladder floor IS its
 *   "going without", and the floor policy is the owner's answer to it. The
 *   second is real, and is answered at the allocator by `commandableNow` (an
 *   unplugged charger claims nothing), which is the honest mechanism rather than
 *   a bit that only names EVs.
 *
 * The opt-in and the pool-reachability gates are the producer's, shared with
 * the binary posture (`resolveSurplusPostureForDevice`).
 */
export function resolveSurplusTrackingPosture(
  device: Pick<ObservedDeviceState, 'targets'> & SteppedLoadDescriptorProbe,
  control: DeviceControlPosture,
): boolean {
  return isSteppedLoadSnapshot(device)
    && !hasTemperatureTarget(device)
    && control.commandAuthority
    && control.managed;
}

const hasTemperatureTarget = (device: Pick<ObservedDeviceState, 'targets'>): boolean => (
  device.targets.some((target) => target.id === 'target_temperature')
);

// Hard-off: the release condition is unambiguous — the whole-home signal is
// lost, or the home is drawing sustained grid import beyond what a zero-export
// controller's standing import can explain. The gate may then release an
// engaged lift without waiting out the min dwell (the dwell only protects the
// passing-cloud dip, where net hovers near zero).
//
// The import counted is the one the surplus devices cause, hidden or not. A
// battery whose own mode holds the meter at 0 W discharges to cover a device
// the solar no longer funds, so the meter shows no import while stored energy
// runs a surplus device. Its discharge (`StorageSurplus.dischargeW`) counts as
// import here, so the device yields exactly as it would to visible import; the
// battery is not claimed for it.
const isHardOffCondition = (signedNetKw: number, storageDischargeKw: number): boolean => (
  signedNetKw + storageDischargeKw > SURPLUS_ABSORB_HARD_OFF_IMPORT_KW
);

/**
 * Does this device's own draw belong back in the pool?
 *
 * A FIXED claimant (temperature lift, binary dump load) only draws on the
 * surplus while eligible — off that, its draw is its ordinary baseline and is
 * genuinely part of household load, so the eligibility gate is the right
 * question.
 *
 * A TRACKING device is different, and the difference is the whole reason this
 * predicate exists. Stopping it is a shed, and a shed parks it wherever the
 * configured shed action says — which for `set_step`, or for `turn_off` on a
 * step-only stepper, is a rung that still draws. That draw depresses measured
 * export exactly as an engaged one does, so gating the add-back on eligibility
 * left the pool reading low by the device's own consumption and the device
 * unable to earn its way back up: re-engaging took roughly twice the true
 * surplus it should have. `claimForTrackingDevice` reserves the same draw, so it
 * is subtracted once and lower-priority devices are still never offered it.
 */
const addsBackOwnDraw = (state: PlanEngineState, dev: MeteredPlanInputDevice): boolean => {
  if (!dev.surplusTracking) return state.surplusEligibilityByDevice[dev.id]?.eligible === true;
  // ...but only the draw this posture actually governs. A device PELS cannot
  // command, and one a boost has taken over, both keep drawing whatever the pool
  // says: their consumption is ordinary household load, subtracted once by the
  // meter and freed by no decision made here. Crediting it would hand a
  // higher-priority absorber export that is already spoken for, and report the
  // result as solar. Both cases claim 0 below, so each draw still counts once.
  if (dev.commandableNow !== true || resolveBoostActive(dev)) return false;
  return state.surplusTrackingByDevice[dev.id] !== undefined;
};

/**
 * The pool, kW, the part of it that is the willing devices' own add-back, and
 * the devices whose measured draw is in it.
 */
type SurplusPool = { poolKw: number; deviceAddBackKw: number; addedBackIds: ReadonlySet<string> };

/**
 * Compose the whole-home surplus budget: measured export + the add-back of
 * already-absorbing willing devices + the charge the home batteries store that
 * PELS can free, less what they discharge + the producer-resolved inferred
 * curtailed surplus (max(0, term)). Every battery's charge is in it, so the
 * consumers ranked above a battery may take that charge; the battery reserves
 * it again at its own turn (`StorageSurplusClaimant.reservedW`). Emits the `surplus_pool` composition record — the
 * only place the inferred term is distinguishable from measured export
 * (downstream sees only the flat pool).
 */
function composeSurplusPool(
  willing: MeteredPlanInputDevice[],
  state: PlanEngineState,
  signedNetKw: number,
  storage: StorageSurplus,
  inferredSurplusKw: number,
): SurplusPool {
  let deviceAddBackKw = 0;
  const addedBackIds = new Set<string>();
  for (const dev of willing) {
    if (!addsBackOwnDraw(state, dev)) continue;
    deviceAddBackKw += positiveOrZero(dev.currentDrawKw);
    addedBackIds.add(dev.id);
  }
  const measuredExportKw = -signedNetKw;
  const storageChargeW = storage.claimants.reduce((totalW, claimant) => totalW + claimant.chargeW, 0);
  // No clamp: the producers already answer a finite kW >= 0 for every state
  // they can be in, so re-guarding them here would be the hedging consumer
  // AGENTS.md rules out. The components therefore sum to poolKw by construction.
  const storageTermKw = (storageChargeW - storage.dischargeW) / 1000;
  const poolKw = measuredExportKw + deviceAddBackKw + storageTermKw + inferredSurplusKw;
  // Only when there is something to allocate it to: a willing device, or a
  // battery whose charge is in it.
  if (willing.length > 0 || storageChargeW > 0) {
    emitPlanDebug({
      event: 'surplus_pool',
      measuredExportKw,
      addBackKw: deviceAddBackKw,
      storageChargeKw: storageChargeW / 1000,
      storageDischargeKw: storage.dischargeW / 1000,
      inferredSurplusKw,
      poolKw,
    });
  }
  return { poolKw, deviceAddBackKw, addedBackIds };
}

/**
 * Whether surplus this large, kW, could fund a device's smallest runnable
 * step: the bar its eligibility engages at (`SURPLUS_ABSORB_RESERVE_KW`).
 */
const couldFund = (availableKw: number, runKw: number): boolean => availableKw >= runKw + SURPLUS_ABSORB_RESERVE_KW;

/**
 * What a willing device wants of the surplus this cycle, as a home battery
 * ranked below it reads it (`battery/storageRelief.ts`):
 *
 * - `running` — it runs on surplus and draws, and the pool it was offered
 *   covers that draw. Its draw is measured, so it is already out of the export.
 * - `waiting` — it is not running, and the pool it was offered (battery charge
 *   PELS could free included) could fund its smallest runnable step, `runKw`.
 * - `none` — it runs and draws nothing (a tank at its lifted setpoint, a full
 *   car), it draws more than the surplus covers, the pool could never fund it,
 *   or it cannot draw now or a boost holds it up.
 */
export type SurplusWant = { kind: 'none' } | { kind: 'running' } | { kind: 'waiting'; runKw: number };

/** One willing device's claim: the kW it reserves from the devices after it, and what it wants. */
type SurplusClaim = { claimKw: number; want: SurplusWant; incomingPerPhaseKw?: ChargingPhaseVector };

const NO_WANT: SurplusWant = { kind: 'none' };

/** A device that reserves nothing and wants nothing. */
const NO_CLAIM: SurplusClaim = { claimKw: 0, want: NO_WANT };

/** An engaged device's want: `running` while it draws, on surplus that covers its draw. */
const runningWant = (dev: MeteredPlanInputDevice, availableKw: number): SurplusWant => (
  dev.currentDrawKw > IDLE_MEASURED_POWER_THRESHOLD_KW && availableKw >= dev.currentDrawKw
    ? { kind: 'running' }
    : NO_WANT
);

/** A device that is not running: `waiting` when the pool could fund its smallest runnable step. */
const waitingWant = (availableKw: number, runKw: number): SurplusWant => (
  couldFund(availableKw, runKw) ? { kind: 'waiting', runKw } : NO_WANT
);

/**
 * The strongest demand the devices ranked above a home battery put on it this
 * cycle: a device `waiting` for power its charge could free, else one
 * `running` on surplus, else `none`.
 */
export type SurplusDemand = SurplusWant['kind'];

const DEMAND_RANK: Readonly<Record<SurplusDemand, number>> = { none: 0, running: 1, waiting: 2 };

/**
 * A home battery as the allocator ranks it: an ordinary surplus consumer at
 * its own place in the priority order (owner ruling, 2026-10-06). Resolved by
 * the builder (`resolveStorageSurplusClaimants`, `battery/storageRelief.ts`), so this
 * allocator reads no battery. Only a battery PELS may claim is one: Managed
 * and Power-limit control on, readable, and holdable.
 */
export type StorageSurplusClaimant = {
  deviceId: string;
  /** Its place in the priority order (`1` is highest), as a device's. */
  priority: number;
  /**
   * The charge it stores that PELS can free, W: added back into the pool for
   * the consumers ranked above it.
   */
  chargeW: number;
  /**
   * Existing charge reserved for an economic or capacity hold, W.
   * The routine solar policy computes its reservation on its turn.
   */
  reservedW: number;
  /** Its own discharge as `StorageSurplus.dischargeW` counts it, W (0 or more). */
  dischargeW: number;
  /** Facts for the routine solar policy, which selects a charge at its ranked turn. */
  baseline?: { storage: ObservedStorageInput; previous: StorageLeverState | undefined; footprint: PhaseFootprint };
};

/** The home batteries as the surplus pool counts them. */
export type StorageSurplus = {
  /** Whole-home import room available to new charging, W. Omitted when unconstrained. */
  headroomW?: number;
  /** When the meter sample the pool and `headroomW` come from was taken, ms. */
  sampledAtMs: number;
  claimants: readonly StorageSurplusClaimant[];
  /**
   * Every battery's own discharge, W: stored energy, never surplus. Out of the
   * pool, and counted as import by the hard-off. A held battery not read this
   * cycle counts the discharge PELS last held it to, a sale included.
   */
  dischargeW: number;
};

/**
 * What the allocator offers one home battery at its turn
 * (`battery/storageRelief.ts`).
 */
export type StorageSurplusOffer = {
  /**
   * What the consumers ranked above it left for it, W: measured export, plus
   * the charge of every battery not reached yet (its own included), less what
   * every battery discharges, plus any inferred curtailed production, less the
   * smallest runnable step of every `waiting` device above it and what each
   * battery above it reserved. A running device's measured draw is already
   * out of the export; a reservation for a device that draws nothing is never
   * taken from a battery. Negative when the waiting devices outrun it. At
   * most 0 while another battery discharges (`chargeOffer`).
   */
  availableW: number;
  /** Another battery discharges: this one is funded no charge at all (`chargeOffer`). */
  chargeBlocked?: true;
  /** Routine charge funded at the battery's turn, W. */
  baselineChargeW?: number;
  demandAbove: SurplusDemand;
  /**
   * What the pool counted of this battery's own charge, W
   * (`StorageSurplusClaimant.chargeW`): part of `availableW`, so the storage
   * stage takes it out again before it funds the battery's charge.
   */
  addedBackW: number;
  /**
   * What the consumers ranked below it take out of `availableW`, W: the
   * smallest runnable step of every `waiting` device, what every other device
   * reserves beyond its measured draw, and the charge of every battery below
   * it. A raise past the battery's own mode's charge comes only out of what is
   * left, so no watt is funded twice.
   */
  belowW: number;
};

/** A consumer in the priority order: a willing device, or a home battery. */
type RankedSurplusConsumer =
  | { kind: 'device'; priority: number; dev: MeteredPlanInputDevice }
  | { kind: 'storage'; priority: number; claimant: StorageSurplusClaimant };

/**
 * Top priority first (PELS priority `1` is highest — ascending order). A
 * battery sharing a device's priority comes after it: devices, then the
 * battery, as with the battery last.
 */
const compareConsumers = (a: RankedSurplusConsumer, b: RankedSurplusConsumer): number => (
  a.priority - b.priority || Number(a.kind === 'storage') - Number(b.kind === 'storage')
);

/**
 * Drop every per-device surplus map entry for a device that is still in the
 * snapshot but is no longer a willing candidate this cycle (its mode target went
 * missing, it stopped being willing, its lift was cleared, or a smart task took
 * it over). Departed-from-snapshot devices are pruned by the lockstep cleanup in
 * `planHeadroomState`; this catches the still-present-but-not-a-candidate case.
 *
 * All three maps are pruned together because each leaks differently if it is
 * not: a stale eligibility re-engages from `eligible = true` with no surplus when
 * the device returns to the candidate set, lifting the setpoint until the
 * release settle expires; a stale `surplusAbsorbActiveByDevice` keeps the
 * curtailment estimator's `Object.values(...).some()` reporting an engaged lift
 * forever, so its `lastLiftEngaged` never clears; and a stale tracking decision
 * clamps a device the posture has left to a rung nothing is maintaining.
 */
/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
function pruneNonCandidateSurplusState(
  state: PlanEngineState,
  willingIds: ReadonlySet<string>,
): void {
  for (const deviceId of Object.keys(state.surplusEligibilityByDevice)) {
    if (!willingIds.has(deviceId)) clearSurplusEligibility(state, deviceId);
  }
  const liftActive = state.surplusAbsorbActiveByDevice;
  for (const deviceId of Object.keys(liftActive)) {
    if (!willingIds.has(deviceId)) delete liftActive[deviceId];
  }
  for (const deviceId of Object.keys(state.surplusTrackingByDevice)) {
    if (!willingIds.has(deviceId)) clearSurplusTracking(state, deviceId);
  }
}
/* eslint-enable functional/immutable-data */

/**
 * Hold a ceiling CLIMB back until `SURPLUS_TRACK_STEP_MIN_INTERVAL_MS` has passed
 * since the last one; drops pass through untouched. Answers the rung to use.
 *
 * The pool is recomputed every build, so without this the ceiling would chase
 * every cloud edge at build cadence — a charger current change every 10 s. The
 * asymmetry is the point: waiting to take more power costs a little
 * self-consumption, while waiting to give it back means importing against
 * surplus that is already gone.
 */
/* eslint-disable functional/immutable-data, no-param-reassign --
   In-place update avoids another state or accumulator copy. */
function paceCeilingClimb(
  dev: MeteredPlanInputDevice,
  state: PlanEngineState,
  target: SteppedLoadStep,
  nowTs: number,
): SteppedLoadStep {
  const currentId = resolveSurplusCeilingStepId(state, dev.id);
  if (currentId === undefined || currentId === target.id) {
    state.surplusTrackingRaisedMs[dev.id] = nowTs;
    return target;
  }
  if (!isSteppedLoadDevice(dev)) return target;
  const current = getSteppedLoadStep(dev.steppedLoadProfile, currentId);
  // An unknown current rung (profile changed under us) is not evidence of
  // anything — take the fresh answer rather than pacing against a ghost.
  if (!current) {
    state.surplusTrackingRaisedMs[dev.id] = nowTs;
    return target;
  }
  if (target.planningPowerW <= current.planningPowerW) return target;
  const raisedMs = state.surplusTrackingRaisedMs[dev.id];
  if (isFiniteNumber(raisedMs) && nowTs - raisedMs < SURPLUS_TRACK_STEP_MIN_INTERVAL_MS) {
    return current;
  }
  state.surplusTrackingRaisedMs[dev.id] = nowTs;
  return target;
}
/* eslint-enable functional/immutable-data, no-param-reassign */

/**
 * The VARIABLE claimant. A fixed claimant (temperature lift, binary dump load)
 * reserves one number it cannot change — `getHighestKnownPowerKw` — and the
 * pool's remainder after the last claimant is discarded. A tracking device
 * instead chooses how much of the pool to take, so it reserves exactly the rung
 * it was allocated and hands the rest down the priority order.
 *
 * Three things are settled here, in this order:
 *
 * 1. **A device that cannot draw claims nothing.** `commandableNow === false` is
 *    an unplugged charger (or an unavailable device). Reserving for it would
 *    starve the lower-priority devices behind it on surplus that will never be
 *    consumed — the exact failure `hasStandingDemand` guards the binary posture
 *    against. Its eligibility is dropped, so when the car comes back it
 *    re-engages through the full settle window.
 * 2. **The on↔off gate runs against the ladder FLOOR**, not against the rung
 *    finally chosen. The floor is what it costs to run at all, so it is the
 *    right `expectedDrawKw` for a settle/dwell/hard-off decision that is about
 *    whether to run — the rung is a separate, cheaper question asked below.
 * 3. **Eligibility alone owns the on↔off flip.** While the gate says the device
 *    may run it always holds SOME rung — {@link resolveTrackingRung} falls back
 *    to the ladder floor — and it stops only when the gate releases, with the
 *    90 s settle, the 5 min dwell and the hard-off bypass all applying exactly
 *    as they do to the other two modalities.
 *
 *    This used to be split in two. The rung was chosen against `pool − reserve`
 *    while the gate released at a bare `pool < floorKw`, so anywhere in the
 *    0.25 kW band between them the device was eligible but "nothing fit" — and
 *    was stopped on a SINGLE build, with no settle and no dwell. On a
 *    three-phase charger (floor 4.14 kW) every dip below 4.39 kW ended the
 *    charging session, which is precisely the passing-cloud chatter the settle
 *    exists to absorb.
 *
 * Returns the kW to subtract from the pool: the chosen rung while running, and
 * the device's MEASURED draw while stopped; and what it wants of the surplus. A stop is a shed, and a shed parks
 * the device wherever its configured shed action says — which may still draw.
 * Reserving that keeps the pool honest for lower-priority devices, and pairs
 * with the add-back in {@link addsBackOwnDraw} so the draw is counted once.
 */
/* eslint-disable functional/immutable-data, no-param-reassign --
   In-place update avoids another state or accumulator copy. */
function claimForTrackingDevice(
  dev: MeteredPlanInputDevice,
  state: PlanEngineState,
  poolKw: number,
  nowTs: number,
): SurplusClaim {
  // A tracking device gets its OWN hard-off test, and it must: the shared one
  // (`isHardOffCondition`) reads raw net import, which for a fixed-draw absorber
  // is honest evidence that surplus is gone. For a modulating one it is not —
  // this device's own draw is what pushed net positive, so any cloud at all
  // would trip a 0.35 kW threshold and release it outright. The right answer to
  // "my rung is now too high" is to step DOWN, which the pool arithmetic already
  // produces (the add-back reconstructs the true surplus). So the unambiguous
  // condition here is the POOL being gone, not the meter reading positive.
  const hardOff = poolKw <= 0;
  // Narrowing, not a re-derivation: the posture already required a ladder, so a
  // device reaching here without one is a producer bug rather than a state to
  // model. Leave it unclamped.
  if (!isSteppedLoadDevice(dev)) {
    clearSurplusTracking(state, dev.id);
    return NO_CLAIM;
  }
  if (dev.commandableNow !== true) {
    clearSurplusEligibility(state, dev.id);
    clearSurplusTracking(state, dev.id);
    return NO_CLAIM;
  }
  // A boost outranks the surplus posture — `isSurplusHeldDevice` deliberately
  // lets a boosted tracker keep running — so its draw is a live demand this
  // module cannot end. Decide nothing for it: no rung, because the sun is not
  // what is holding it up; and no claim, because its draw was never added back
  // (`addsBackOwnDraw`) and the meter already carries it as ordinary load.
  if (resolveBoostActive(dev)) {
    clearSurplusEligibility(state, dev.id);
    clearSurplusTracking(state, dev.id);
    return NO_CLAIM;
  }

  const floorStep = getSteppedLoadLowestActiveStep(dev.steppedLoadProfile);
  if (!floorStep) {
    // No runnable rung: the ladder cannot express the posture. Leave the device
    // unclamped rather than inventing a decision out of an unusable profile.
    clearSurplusTracking(state, dev.id);
    return NO_CLAIM;
  }
  // Every rung is priced at what it may draw from the surplus: its nameplate,
  // scaled to the phases the car is seen drawing on (`surplusStepPricing.ts`),
  // never a learned figure that can only be lower.
  const drawPhases = dev.chargingDrawPhases;
  const floorKw = surplusStepKw(floorStep, drawPhases);

  const { eligible } = syncSurplusEligibilityState(state, dev.id, poolKw, floorKw, hardOff, nowTs);

  if (eligible) {
    const paced = paceCeilingClimb(
      dev, state, resolveTrackingRung(dev, state, poolKw, floorStep, drawPhases), nowTs,
    );
    const rungKw = surplusStepKw(paced, drawPhases);
    state.surplusTrackingByDevice[dev.id] = {
      kind: 'rung', stepId: paced.id, funded: rungKw <= poolKw,
    };
    return { claimKw: rungKw, want: runningWant(dev, poolKw) };
  }

  // The gate has released: the device stops. THAT is all this module decides —
  // what stopping means belongs to the configured shed action, reached through
  // the ordinary shed path (`resolveSteppedLoadDirectShedStepId`), so a solar
  // stop and a capacity stop park the device in the same place instead of this
  // module inventing a second answer out of the ladder's rungs.
  state.surplusTrackingByDevice[dev.id] = { kind: 'stopped', needKw: floorKw };
  return { claimKw: positiveOrZero(dev.currentDrawKw), want: waitingWant(poolKw, floorKw) };
}
/* eslint-enable functional/immutable-data, no-param-reassign */

/**
 * The rung an ELIGIBLE tracking device holds this build. Never null: eligibility
 * has already said the device may run, and the ladder floor is the cheapest way
 * to do that, so "may run but no rung" is not a state worth representing.
 *
 * Asymmetric, and deliberately the same band the eligibility gate itself uses:
 * buying a NEW or HIGHER rung must clear `pool − reserve`, while a rung already
 * held costs only its bare admission power to keep. The reserve is the
 * hysteresis, exactly as it is for the engage/release decision — without the
 * keep arm, a pool wandering across the reserve band would re-price the device
 * every build.
 */
function resolveTrackingRung(
  dev: MeteredPlanInputDevice,
  state: PlanEngineState,
  poolKw: number,
  floorStep: SteppedLoadStep,
  drawPhases: ChargingDrawPhases,
): SteppedLoadStep {
  // What the pool would buy from scratch, reserve included.
  const affordable = isSteppedLoadDevice(dev)
    ? resolveHighestSurplusStepWithinKw(dev.steppedLoadProfile, poolKw - SURPLUS_ABSORB_RESERVE_KW,
      drawPhases, dev.maximumStepId) : null;
  const held = resolveHeldStep(dev, state);
  if (held && surplusStepKw(held, drawPhases) <= poolKw) {
    // The held rung is still covered on the bare pool, so keep it — and move
    // only for something strictly HIGHER. Answering `affordable` here instead
    // would step the device DOWN the moment the pool dipped inside the reserve,
    // which is the re-pricing this band exists to stop.
    return affordable && affordable.planningPowerW > held.planningPowerW ? affordable : held;
  }
  // Nothing the pool covers, but the gate has not released yet. Hold the
  // CHEAPEST rung rather than the one it had: still running, as the settle and
  // dwell require, but importing as little as the ladder allows while they run.
  // Recorded as unfunded, so nothing downstream calls this "running on solar".
  return affordable ?? floorStep;
}

const resolveHeldStep = (
  dev: MeteredPlanInputDevice,
  state: PlanEngineState,
): SteppedLoadStep | undefined => {
  const heldId = resolveSurplusCeilingStepId(state, dev.id);
  if (heldId === undefined || !isSteppedLoadDevice(dev)) return undefined;
  return clampStepToMaximum(dev, getSteppedLoadStep(dev.steppedLoadProfile, heldId)) ?? undefined;
};

/**
 * The silent-meter pass's half of eligibility: with no measurement there is no
 * surplus to allocate, so every willing device is released — the same
 * hard-off release a sustained import produces, without waiting out a dwell.
 * (Owner ruling 2026-09-02: this used to be an `!powerIsMeasured` branch inside
 * `resolveSurplusEligibility`; it is the unmeasured path's own call now.)
 */
export function withdrawSurplusEligibility(
  devices: PlanInputDevice[],
  state: PlanEngineState,
  getConfig: (deviceId: string) => ResolvedPriceOptimizationConfig,
  excludeIds: ReadonlySet<string>,
  nowTs: number,
): void {
  for (const dev of selectSurplusCandidates(devices, state, getConfig, excludeIds)) {
    syncSurplusEligibilityState(state, dev.id, null, getHighestKnownPowerKw(dev).kw, true, nowTs);
  }
}

/**
 * The willing devices this cycle, across all three modalities, and the
 * surplus state of every other device dropped (`pruneNonCandidateSurplusState`).
 * Absorbing surplus is spending measured export, so only a device with a power
 * reading can take part; a temperature device without one keeps its setpoint
 * logic and never claims from the pool.
 */
export function selectSurplusCandidates(
  devices: PlanInputDevice[],
  state: PlanEngineState,
  getConfig: (deviceId: string) => ResolvedPriceOptimizationConfig,
  // Smart-task precedence at the ALLOCATION stage (mirrors the hold exclusion):
  // a device an active deferred objective currently governs must never be
  // eligible for surplus and must never RESERVE the shared pool ahead of a
  // lower-priority willing device. Excluded devices are dropped from the willing
  // set, and the lockstep cleanup then clears any latched eligibility so a
  // newly-governed device stops reserving immediately. Empty in the common
  // case (no smart tasks) — byte-identical there.
  excludeIds: ReadonlySet<string>,
): MeteredPlanInputDevice[] {
  const willing = devices.filter(
    (dev): dev is MeteredPlanInputDevice => isMeteredPlanDevice(dev)
      && !excludeIds.has(dev.id)
      && (dev.surplusOnly === true
        || dev.surplusTracking
        || (getConfig(dev.id).surplusLiftC > 0 && supportsTemperatureLift(dev))),
  );
  pruneNonCandidateSurplusState(state, new Set(willing.map((dev) => dev.id)));
  return willing;
}

/**
 * Priority-greedy surplus allocator — the *producer* of surplus-absorb
 * eligibility. Runs once per plan build, BEFORE per-device target resolution, and
 * reserves the whole-home export budget across all willing temperature devices in
 * priority order, so two devices cannot both engage on the same surplus and
 * oscillate (the limit cycle). It writes each device's eligibility into
 * `PlanEngineState`; the prep path (`applySurplusAbsorbDelta`) only reads the flat
 * bit.
 *
 * Budget baseline = the export that would exist if no willing device absorbed:
 * `-net + Σ measuredDraw(eligible willing devices) + inferred curtailed surplus`.
 * Adding back the draw of already-absorbing devices keeps the pool from being
 * double-charged for power the measured net already reflects. The inferred term
 * (producer: `lib/solar/curtailmentSurplus.ts`, injected flat through the plan
 * deps) is production a zero-export inverter is throttling away — it enlarges
 * the pool exactly like measured export, and every safety decision about it
 * (import guard, verification, battery suppression) is already resolved in the
 * producer: this allocator never branches on where the pool's kW came from.
 * Each admitted/settling device then reserves its expected draw from the running
 * pool, so lower-priority devices only see what is left. Priority is top-first
 * (PELS priority `1` is highest), so the most important willing device claims
 * scarce surplus before the rest.
 *
 * The willing set is the union of ALL THREE surplus modalities in ONE pool,
 * ordered purely by user priority: temperature devices with a real lift
 * (`surplusLiftC > 0`), binary dump loads carrying the producer-resolved
 * `surplusOnly` posture, and stepped loads carrying `surplusTracking`. Every one
 * of them runs the same settle/dwell/hard-off gate, so a thermostat, a pool pump
 * and an EV charger can never all engage on the same export.
 *
 * They differ in what they RESERVE. The first two are fixed claimants: they
 * reserve `getHighestKnownPowerKw`, a number they cannot change, and whatever is
 * left after the last claimant is discarded. A tracking device is a VARIABLE
 * claimant — it chooses a rung from the pool and reserves exactly that, so the
 * remainder keeps flowing down the priority order instead of being thrown away
 * (see {@link claimForTrackingDevice}).
 *
 * A home battery is a consumer in the same order, at its own priority (owner
 * ruling, 2026-10-06: surplus by priority; last, the default, is devices, then
 * the battery, then export). Its charge is in the pool, so a device ranked
 * above it may take that charge; at its turn the battery reserves as much as
 * the current policy can use, within what
 * the consumers above it left it, so a device ranked below it sees the
 * remaining solar. A battery in its routine policy selects and reserves its
 * charge here. The offer also carries downstream demand for economic plans.
 */
export function resolveSurplusEligibility(
  /** This cycle's candidates (`selectSurplusCandidates`). */
  willing: MeteredPlanInputDevice[],
  state: PlanEngineState,
  /** The measured whole-home draw, signed (`MeasuredPower.drawKw`). */
  signedNetKw: number,
  // Producer-resolved inferred curtailed-surplus term (kW, >= 0; producer:
  // `lib/solar/curtailmentSurplus.ts`), 0 when it has nothing to claim or is
  // suppressed. `composeSurplusPool` sums it with measured export and the
  // add-back, so on a zero-export home — where the meter is pinned near zero
  // and reports no export — a positive inferred term is precisely what opens
  // the pool. It only ever adds.
  inferredSurplusKw: number,
  // The home batteries (`resolveStorageSurplusClaimants`): resolved by the builder, so
  // this allocator never reads a battery.
  storage: StorageSurplus,
  // One timestamp for the whole admission pass, so a single plan build cannot
  // flip devices on different milliseconds at the settle/dwell threshold.
  nowTs: number,
  // Solar exported on L2 and L3 is no room on L1: each device claims within its phases.
  phasePower: PhasePower,
): ReadonlyMap<string, StorageSurplusOffer> {
  const hardOff = isHardOffCondition(signedNetKw, storage.dischargeW / 1000);

  const pool = composeSurplusPool(willing, state, signedNetKw, storage, inferredSurplusKw);
  const allocation = new RankedSurplusAllocation(
    reserveChargingPhasePool(state, pool, phasePower), storage.headroomW, storage.sampledAtMs,
  );
  const ranked: RankedSurplusConsumer[] = [
    ...willing.map((dev) => ({ kind: 'device' as const, priority: dev.priority, dev })),
    ...storage.claimants.map((claimant) => ({ kind: 'storage' as const, priority: claimant.priority, claimant })),
  ].sort(compareConsumers);
  for (const consumer of ranked) {
    if (consumer.kind === 'storage') {
      allocation.reserveStorage(consumer.claimant, storage.dischargeW, nowTs);
      continue;
    }
    const { dev } = consumer;
    const measuredKw = pool.addedBackIds.has(dev.id) ? positiveOrZero(dev.currentDrawKw) : 0;
    const { poolKw, phaseBudget } = allocation;
    const claim = claimForChargingPhase(dev, state, poolKw, measuredKw, phaseBudget.room, nowTs)
      ?? claimForOrdinaryDevice(dev, state, phaseBudget, poolKw, measuredKw, hardOff, nowTs);
    allocation.reserveDevice(dev, measuredKw, claim);
  }
  return allocation.storageOffers();
}

type SurplusBalance = { poolKw: number; storageKw: number; phaseBudget: PhaseBudget };
type StorageTurn = Omit<StorageSurplusOffer, 'belowW'> & { takenAtTurnKw: number };

class RankedSurplusAllocation {
  poolKw: number;
  phaseBudget: PhaseBudget;
  private storageKw: number;
  private demandAbove: SurplusDemand = 'none';
  private takenKw = 0;
  private readonly turns = new Map<string, StorageTurn>();

  constructor(
    initial: SurplusBalance, private batteryHeadroomW: number | undefined, private readonly sampledAtMs: number,
  ) {
    this.poolKw = initial.poolKw;
    this.storageKw = initial.storageKw;
    this.phaseBudget = initial.phaseBudget;
  }

  /** `storageDischargeW`: every battery's discharge (`StorageSurplus.dischargeW`), W. */
  reserveStorage(claimant: StorageSurplusClaimant, storageDischargeW: number, nowTs: number): void {
    const offer = {
      ...chargeOffer(this.storageKw * 1000, storageDischargeW - claimant.dischargeW),
      demandAbove: this.demandAbove,
      addedBackW: claimant.chargeW,
    };
    const baseline = claimant.baseline;
    const baselineChargeW = baseline === undefined ? undefined : this.routineCharge(baseline, offer, nowTs);
    // Existing charge outside the pool is already measured demand, on the add-back's basis.
    const requestedReserveW = baselineChargeW === undefined || baseline === undefined
      ? claimant.reservedW
      : Math.max(0, baselineChargeW - Math.max(0, storagePowerBasisW(baseline.storage)) + claimant.chargeW);
    const reservedKw = Math.min(Math.max(0, this.storageKw), requestedReserveW / 1000);
    this.poolKw -= reservedKw;
    this.storageKw -= reservedKw;
    this.takenKw += baselineChargeW === undefined ? Math.max(claimant.chargeW / 1000, reservedKw) : reservedKw;
    const turn = baselineChargeW === undefined ? offer : { ...offer, baselineChargeW };
    this.turns.set(claimant.deviceId, { ...turn, takenAtTurnKw: this.takenKw });
  }

  private routineCharge(
    baseline: NonNullable<StorageSurplusClaimant['baseline']>,
    offer: Omit<StorageSurplusOffer, 'belowW'>,
    nowTs: number,
  ): number {
    const { storage, previous, footprint } = baseline;
    const requestedW = baselineSolarChargeW(
      storage, previous, offer, this.batteryHeadroomW ?? null, this.sampledAtMs, nowTs,
    );
    const { setpointW } = chargeWithinPhaseRoom(
      this.phaseBudget.room, storage, footprint, requestedW, this.sampledAtMs,
    );
    // The meter sample may not show a charge PELS sent yet: count it once against shared room.
    const addedW = Math.max(0, setpointW - Math.max(0, meterStoragePowerW(storage, this.sampledAtMs)));
    if (this.batteryHeadroomW !== undefined) {
      this.batteryHeadroomW = Math.max(0, this.batteryHeadroomW - addedW);
    }
    if (footprint.kind === 'single' || footprint.kind === 'all_three') {
      this.phaseBudget = spendPhaseBudget(this.phaseBudget, footprint, addedW / 1000);
    }
    return setpointW;
  }

  reserveDevice(dev: MeteredPlanInputDevice, measuredKw: number, claim: SurplusClaim): void {
    const increaseKw = Math.max(0, claim.claimKw - measuredKw);
    this.poolKw -= claim.claimKw;
    this.phaseBudget = claim.incomingPerPhaseKw
      ? spendPhaseBudgetVector(this.phaseBudget, claim.incomingPerPhaseKw)
      : spendPhaseBudget(this.phaseBudget, dev.phaseFootprint, increaseKw / surplusDrawShare(dev));
    const waitingKw = claim.want.kind === 'waiting' ? claim.want.runKw : 0;
    // A tracker can still rise after its present draw was measured.
    this.storageKw -= dev.surplusTracking ? Math.max(waitingKw, increaseKw) : waitingKw;
    if (DEMAND_RANK[claim.want.kind] > DEMAND_RANK[this.demandAbove]) this.demandAbove = claim.want.kind;
    this.takenKw += Math.max(waitingKw, increaseKw);
  }

  storageOffers(): ReadonlyMap<string, StorageSurplusOffer> {
    return new Map([...this.turns].map(([deviceId, { takenAtTurnKw, ...offer }]) => (
      [deviceId, { ...offer, belowW: (this.takenKw - takenAtTurnKw) * 1000 }]
    )));
  }
}

function reserveChargingPhasePool(
  state: PlanEngineState, pool: ReturnType<typeof composeSurplusPool>, phasePower: PhasePower,
): SurplusBalance {
  let { poolKw } = pool;
  // A running device's measured draw is already out of a battery's export share.
  let storageKw = pool.poolKw - pool.deviceAddBackKw;
  let phaseBudget = resolvePhaseBudget(phasePower);
  for (const debit of state.chargingPhaseCycle.pendingDebits().values()) {
    poolKw -= debit.totalKw;
    storageKw -= debit.totalKw;
    phaseBudget = spendPhaseBudgetVector(phaseBudget, debit.perPhaseKw);
  }
  return { poolKw, storageKw, phaseBudget };
}

function claimForOrdinaryDevice(
  dev: MeteredPlanInputDevice, state: PlanEngineState, phaseBudget: PhaseBudget,
  poolKw: number, measuredKw: number, hardOff: boolean, nowTs: number,
): SurplusClaim {
  // Phase room is in ladder kW; a car drawing on fewer phases takes `share` of it.
  const share = surplusDrawShare(dev);
  const devicePoolKw = Math.max(
    phaseBoundedPoolKw(phaseBudget.room, dev.phaseFootprint, poolKw / share, measuredKw / share) * share,
    phaseExportPoolKw(phaseBudget.exportRemainder, dev.phaseFootprint, phaseBudget.room) * share,
  );
  return dev.surplusTracking
    ? claimForTrackingDevice(dev, state, devicePoolKw, nowTs)
    : claimForFixedDevice(dev, state, devicePoolKw, hardOff, nowTs);
}

const LADDER_GEOMETRY: ChargingDrawPhases = { kind: 'ladder' };

/** The phase owner's allocation remains owned during an independently observed firmware pause. */
function claimForChargingPhase(
  dev: MeteredPlanInputDevice, state: PlanEngineState, poolKw: number, measuredKw: number,
  room: PhaseRoomAxis, nowTs: number,
): SurplusClaim | undefined {
  const phases = state.chargingPhaseCycle;
  const proposal = dev.surplusTracking
    ? phases.chooseSurplus(dev.id, poolKw - SURPLUS_ABSORB_RESERVE_KW, room, resolveMaximumStepKw(dev)) : undefined;
  if ((!proposal && !phases.hasReservation(dev.id)) || !isSteppedLoadDevice(dev)) return undefined;
  const floor = getSteppedLoadLowestActiveStep(dev.steppedLoadProfile);
  if (!floor) return undefined;
  const targetKw = proposal?.decision.target.totalKw
    ?? phases.continuationTargetKw(dev.id) ?? floor.planningPowerW / 1000;
  const availableKw = phases.availableSolarKw(dev.id, poolKw);
  const rung = resolvePhaseTrackingRung(dev, state, availableKw, floor, nowTs);
  const eligible = recordPhaseTrackingRung(state, dev, availableKw, rung, targetKw, nowTs);
  const ordinaryKw = eligible ? rung.planningPowerW / 1000 : measuredKw;
  const ordinaryIncreaseKw = Math.max(0, ordinaryKw - measuredKw);
  const incoming = proposal?.debit.perPhaseKw ?? { L1: 0, L2: 0, L3: 0 };
  return {
    claimKw: Math.max(ordinaryKw, measuredKw + (proposal?.debit.totalKw ?? 0)),
    want: measuredKw > 0 ? runningWant(dev, availableKw) : waitingWant(availableKw, targetKw),
    incomingPerPhaseKw: {
      L1: Math.max(incoming.L1, ordinaryIncreaseKw * phaseShare(dev.phaseFootprint, 'L1')),
      L2: Math.max(incoming.L2, ordinaryIncreaseKw * phaseShare(dev.phaseFootprint, 'L2')),
      L3: Math.max(incoming.L3, ordinaryIncreaseKw * phaseShare(dev.phaseFootprint, 'L3')),
    },
  };
}

/** A proposal alone grants no current reduction; an admitted pending operation retains its floor. */
function resolvePhaseTrackingRung(
  dev: MeteredPlanInputDevice, state: PlanEngineState, availableKw: number, floor: SteppedLoadStep, nowTs: number,
): SteppedLoadStep {
  if (state.chargingPhaseCycle.hasReservation(dev.id)) return floor;
  // The phase owner's ladder already names the envelope it switched to.
  return paceCeilingClimb(dev, state, resolveTrackingRung(dev, state, availableKw, floor, LADDER_GEOMETRY), nowTs);
}

function recordPhaseTrackingRung(
  state: PlanEngineState, dev: MeteredPlanInputDevice, availableKw: number, rung: SteppedLoadStep,
  targetKw: number, nowTs: number,
): boolean {
  const { eligible } = syncSurplusEligibilityState(state, dev.id, availableKw, targetKw, availableKw <= 0, nowTs);
  if (!eligible) state.chargingPhaseCycle.withdrawSolarOffer(dev.id);
  // eslint-disable-next-line functional/immutable-data, no-param-reassign -- Planner owns this cycle's solar tracker.
  state.surplusTrackingByDevice[dev.id] = eligible
    ? { kind: 'rung', stepId: rung.id, funded: rung.planningPowerW / 1000 <= availableKw }
    : { kind: 'stopped', needKw: targetKw };
  return eligible;
}

/**
 * A FIXED claimant (temperature lift, binary dump load) against the pool the
 * devices before it left: its eligibility advanced, the kW it reserves, and
 * what it wants. It reserves its expected draw while eligible OR settling
 * toward engage, so a lower-priority device cannot claim the same surplus.
 */
function claimForFixedDevice(
  dev: MeteredPlanInputDevice,
  state: PlanEngineState,
  poolKw: number,
  hardOff: boolean,
  nowTs: number,
): SurplusClaim {
  const expectedDrawKw = getHighestKnownPowerKw(dev).kw;
  const { eligible } = syncSurplusEligibilityState(state, dev.id, poolKw, expectedDrawKw, hardOff, nowTs);
  if (eligible) return { claimKw: expectedDrawKw, want: runningWant(dev, poolKw) };
  const want = waitingWant(poolKw, expectedDrawKw);
  return { claimKw: want.kind === 'waiting' ? expectedDrawKw : 0, want };
}

/**
 * Whether the allocator has this temperature device absorbing surplus this
 * cycle. Eligibility is resolved up-front by {@link resolveSurplusEligibility};
 * this only reads the flat bit. Capacity-independent — the capacity layer stays
 * the ceiling. The lifted SETPOINT is not computed here: it is resolved before
 * the planner with every other setpoint, in the device's own heating/cooling
 * direction (`TemperatureSetpoints.surplusC`).
 */
export function isSurplusLiftEngaged(
  dev: PlanInputDevice,
  config: ResolvedPriceOptimizationConfig,
  state: PlanEngineState,
): boolean {
  if (config.surplusLiftC <= 0) {
    // Not a real absorber (unwilling or no lift): drop any stale eligibility the
    // allocator no longer maintains.
    clearSurplusEligibility(state, dev.id);
    return false;
  }
  return state.surplusEligibilityByDevice[dev.id]?.eligible === true;
}
