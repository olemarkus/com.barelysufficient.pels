import type { ChargingPhaseVector } from '../../packages/contracts/src/chargingPhases';
import type { PhaseFootprint } from '../../packages/planner-types/src/phaseFootprint';
import type { ContinuousStoragePlan, ObservedStorageInput } from '../../packages/planner-types/src/planInputDevice';
import type { StorageLeverState } from './planState';

/*
 * What the ranked surplus allocator (`rankedSurplusAllocation.ts`) and its consumers exchange: each
 * consumer's want and claim, and what a home battery claims and is offered at its turn. A module of
 * its own so the allocator, the surplus pass (`planSurplusAbsorb.ts`) and the battery stage share it
 * without importing one another.
 */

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

/** Reserving a turn can block lower ranks before the device has any funded load. */
export type SurplusClaim = {
  claimKw: number;
  fundedKw: number;
  want: SurplusWant;
  incomingPerPhaseKw?: ChargingPhaseVector;
};

/**
 * The strongest demand the devices ranked above a home battery put on it this
 * cycle: a device `waiting` for power its charge could free, else one
 * `running` on surplus, else `none`.
 */
export type SurplusDemand = SurplusWant['kind'];

/**
 * A home battery as the allocator ranks it: an ordinary surplus consumer at
 * its own place in the priority order (owner ruling, 2026-10-06). Resolved by
 * the builder (`resolveStorageSurplusClaimants`, `battery/storageRelief.ts`).
 * Only a battery PELS may claim is one: Managed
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
   * Existing charge reserved when no solar claim is active, W. Routine,
   * scheduled and opportunistic solar compute their reservations at their ranked turns.
   */
  reservedW: number;
  /** Its own discharge as `StorageSurplus.dischargeW` counts it, W (0 or more). */
  dischargeW: number;
  /** An actually sent economic solar charge whose effect is not fully reported yet. */
  pendingCharge?: PendingSolarCharge;
  /** Solar a battery can take at its ranked turn. */
  solar?: StorageSolarClaim;
};

export type StorageSolarPolicy = {
  storage: ObservedStorageInput;
  previous: StorageLeverState | undefined;
  footprint: PhaseFootprint;
};
export type ContinuousSolarClaim = StorageSolarPolicy & {
  kind: 'scheduled' | 'opportunistic'; plan: ContinuousStoragePlan;
};
type StorageSolarClaim = (StorageSolarPolicy & { kind: 'baseline' }) | ContinuousSolarClaim;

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
  /** Continuous solar charge funded by this allocation, including retained charge, W. */
  fundedChargeW?: number;
  demandAbove: SurplusDemand;
  /**
   * What the pool counted of this battery's own charge, W
   * (`StorageSurplusClaimant.chargeW`): part of `availableW`, so the storage
   * stage takes it out again before it funds the battery's charge.
   */
  addedBackW: number;
};

export type PendingSolarCharge = {
  targetW: number;
  unreportedW: number;
  footprint: PhaseFootprint;
  /** The lesser of the sent target and latest decision while the meter is not importing, W. */
  retentionCeilingW: number;
};
