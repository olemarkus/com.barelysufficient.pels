import type { ObservedStorageInput } from '../../packages/planner-types/src/planInputDevice';
import { getSteppedLoadStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import type { ChargingDrawPhases } from '../../packages/planner-types/src/phaseFootprint';
import { isSteppedLoadDevice } from './planSteppedLoad';
import type { DevicePlanDevice, MeteredPlanInputDevice } from './planTypes';
import type { ContinuousSolarClaim, PendingSolarCharge, StorageSolarPolicy, StorageSurplusClaimant, StorageSurplusOffer,
  SurplusClaim, SurplusDemand } from './surplusAllocationTypes';
import { spendPhaseBudget, spendPhaseBudgetVector, spendPhaseRoom, type PhaseBudget } from './phase/phaseRoom';
import { surplusDrawShare, surplusStepKw } from './surplusStepPricing';
import {
  opportunisticChargeRequestW, baselineSolarChargeW, heldChargeW, offeredChargeW,
} from './battery/storageContinuous';
import { chargeOffer } from './battery/storageDischarge';
import { drawMarginWFor } from './battery/storageLadder';
import { chargeWithinPhaseRoom } from './battery/storagePhaseCharge';
import {
  meterStoragePowerW, paceChargeRaiseW, reportedStorageChargeW, storagePowerBasisW,
} from './battery/storagePowerBasis';
import { floorStorageSetpointW } from '../utils/storageSetpoint';

const DEMAND_RANK: Readonly<Record<SurplusDemand, number>> = { none: 0, running: 1, waiting: 2 };

export type SurplusBalance = { poolKw: number; storageKw: number; phaseBudget: PhaseBudget };

/** Retain only a sent share, not a raise, and never spend above-ranked claims again. */
function retainedPendingChargeW(
  solar: ContinuousSolarClaim, offer: StorageSurplusOffer, pending: PendingSolarCharge | undefined,
): number {
  if (pending === undefined || offer.chargeBlocked === true) return 0;
  const scheduledCeilingW = solar.kind === 'scheduled' ? solar.plan.setpointW : Infinity;
  const economicCeilingW = 'surplusChargeCeilingW' in solar.plan
    ? solar.plan.surplusChargeCeilingW ?? Infinity : Infinity;
  return Math.min(
    pending.retentionCeilingW, Math.max(0, offer.availableW + pending.unreportedW), scheduledCeilingW, economicCeilingW,
  );
}

type FundedDevice = { kw: number; phases: ChargingDrawPhases };

/** Only the two results leave the allocator, never its mutable balances. */
export type SurplusAllocation = Pick<RankedSurplusAllocation, 'plannedSolarKw' | 'storageOffers'>;

function keptSolarKw(device: DevicePlanDevice, funded: FundedDevice): number {
  if (!device.control.commandAuthority || device.plannedState !== 'keep') return 0;
  // A dump load can be planned on before the first on report. Other loads
  // need an actual lift or funded tracking step in the plan.
  if (!device.surplusOnly && !device.surplusAbsorbActive) return 0;
  if (!device.surplusTracking || !isSteppedLoadDevice(device)) return funded.kw;
  const step = getSteppedLoadStep(device.steppedLoadProfile, device.desiredStepId ?? device.selectedStepId);
  return step ? Math.min(funded.kw, surplusStepKw(step, funded.phases)) : 0;
}

export class RankedSurplusAllocation {
  poolKw: number;
  phaseBudget: PhaseBudget;
  private storageKw: number;
  private demandAbove: SurplusDemand = 'none';
  private readonly deviceShares = new Map<string, FundedDevice>();
  private readonly turns = new Map<string, StorageSurplusOffer>();

  constructor(
    initial: SurplusBalance, private batteryHeadroomW: number | undefined, private readonly sampledAtMs: number,
  ) {
    this.poolKw = initial.poolKw;
    this.storageKw = initial.storageKw;
    this.phaseBudget = initial.phaseBudget;
  }

  /** Withhold outstanding charge from new allocations, not from already-running devices' measured draw. */
  reservePendingCharges(claimants: readonly StorageSurplusClaimant[], exportKw: number): void {
    let pendingW = 0;
    for (const { pendingCharge } of claimants) {
      if (pendingCharge === undefined) continue;
      const { unreportedW, footprint } = pendingCharge;
      pendingW += unreportedW;
      if (footprint.kind === 'single' || footprint.kind === 'all_three') {
        this.phaseBudget = spendPhaseBudget(this.phaseBudget, footprint, unreportedW / 1000);
      }
    }
    this.spendStorage(Math.min(pendingW, Math.max(0, exportKw) * 1000));
    if (this.batteryHeadroomW !== undefined) this.batteryHeadroomW -= pendingW;
  }

  /** `storageDischargeW`: every battery's discharge (`StorageSurplus.dischargeW`), W. */
  reserveStorage(claimant: StorageSurplusClaimant, storageDischargeW: number, nowTs: number): void {
    const offer = {
      ...chargeOffer(this.storageKw * 1000, storageDischargeW - claimant.dischargeW),
      demandAbove: this.demandAbove,
      addedBackW: claimant.chargeW,
    };
    const { solar, pendingCharge } = claimant;
    const pendingW = pendingCharge?.unreportedW ?? 0;
    let requestedW = claimant.reservedW;
    let funded: Pick<StorageSurplusOffer, 'baselineChargeW' | 'fundedChargeW'> = {};
    if (solar?.kind === 'baseline') {
      const setpointW = this.routineCharge(solar, offer, nowTs, pendingCharge);
      // A routine offer adds back the basis, except when an old economic
      // command is still pending and only reported charge was added back.
      requestedW = pendingCharge === undefined
        ? setpointW - Math.max(0, storagePowerBasisW(solar.storage)) + claimant.chargeW
        : this.poolChargeW(claimant, solar.storage, setpointW);
      funded = { baselineChargeW: setpointW };
    } else if (solar !== undefined) {
      const setpointW = this.fundCharge(solar, offer, pendingCharge);
      requestedW = this.poolChargeW(claimant, solar.storage, setpointW);
      funded = { fundedChargeW: setpointW };
    }
    this.spendStorage(requestedW - pendingW);
    this.turns.set(claimant.deviceId, { ...offer, ...funded });
  }

  private poolChargeW(claimant: StorageSurplusClaimant, storage: ObservedStorageInput, setpointW: number): number {
    // Charging already on the meter outside the pool costs no extra surplus.
    return setpointW - reportedStorageChargeW(storage, this.sampledAtMs) + claimant.chargeW;
  }

  private spendStorage(requestedW: number): void {
    const reservedKw = Math.min(Math.max(0, this.storageKw), Math.max(0, requestedW) / 1000);
    this.poolKw -= reservedKw;
    this.storageKw -= reservedKw;
  }

  private routineCharge(
    solar: StorageSolarPolicy, offer: StorageSurplusOffer, nowTs: number, pending: PendingSolarCharge | undefined,
  ): number {
    const pendingW = pending?.unreportedW ?? 0;
    const requestedW = baselineSolarChargeW(
      solar.storage, solar.previous, offer, this.headroomFor(pendingW), this.sampledAtMs, nowTs,
    );
    return this.chargeWithinRoom(solar, Math.min(requestedW, pending?.targetW ?? Infinity), pendingW);
  }

  private fundCharge(
    solar: ContinuousSolarClaim, offer: StorageSurplusOffer, pending: PendingSolarCharge | undefined,
  ): number {
    const { storage, previous } = solar;
    const marginW = drawMarginWFor(storage);
    const ordinaryW = solar.kind === 'scheduled'
      ? Math.min(solar.plan.setpointW, offeredChargeW(heldChargeW(storage, offer), offer, marginW))
      : opportunisticChargeRequestW(storage, solar.plan, offer, marginW);
    const retainedW = retainedPendingChargeW(solar, offer, pending);
    const requestedW = Math.min(Math.max(ordinaryW, retainedW), pending?.targetW ?? Infinity);
    const pendingW = pending?.unreportedW ?? 0;
    const headroomW = this.headroomFor(pendingW);
    const roomW = headroomW === null ? Infinity
      : Math.max(0, meterStoragePowerW(storage, this.sampledAtMs) + headroomW - marginW);
    const pacedW = paceChargeRaiseW(previous, Math.min(requestedW, roomW, storage.chargeCeilingW), this.sampledAtMs);
    return this.chargeWithinRoom(solar, floorStorageSetpointW(pacedW, storage.range), pendingW);
  }

  private headroomFor(pendingW: number): number | null {
    return this.batteryHeadroomW === undefined ? null : Math.max(0, this.batteryHeadroomW + pendingW);
  }

  private chargeWithinRoom(solar: StorageSolarPolicy, requestedW: number, pendingW: number): number {
    const { storage, footprint } = solar;
    const phaseRoom = footprint.kind === 'single' || footprint.kind === 'all_three'
      ? spendPhaseRoom(this.phaseBudget.room, footprint, -pendingW / 1000) : this.phaseBudget.room;
    const { setpointW } = chargeWithinPhaseRoom(
      phaseRoom, storage, footprint, requestedW, this.sampledAtMs,
    );
    const addedW = Math.max(0, setpointW - Math.max(0, meterStoragePowerW(storage, this.sampledAtMs)) - pendingW);
    if (this.batteryHeadroomW !== undefined) {
      this.batteryHeadroomW -= addedW;
    }
    if (footprint.kind === 'single' || footprint.kind === 'all_three') {
      this.phaseBudget = spendPhaseBudget(this.phaseBudget, footprint, addedW / 1000);
    }
    return setpointW;
  }

  reserveDevice(dev: MeteredPlanInputDevice, measuredKw: number, claim: SurplusClaim): void {
    this.deviceShares.set(dev.id, { kw: claim.fundedKw, phases: dev.chargingDrawPhases });
    const increaseKw = Math.max(0, claim.claimKw - measuredKw);
    this.poolKw -= claim.claimKw;
    this.phaseBudget = claim.incomingPerPhaseKw
      ? spendPhaseBudgetVector(this.phaseBudget, claim.incomingPerPhaseKw)
      : spendPhaseBudget(this.phaseBudget, dev.phaseFootprint, increaseKw / surplusDrawShare(dev));
    const waitingKw = claim.want.kind === 'waiting' ? claim.want.runKw : 0;
    // A tracker can still rise after its present draw was measured.
    this.storageKw -= dev.surplusTracking ? Math.max(waitingKw, increaseKw) : waitingKw;
    if (DEMAND_RANK[claim.want.kind] > DEMAND_RANK[this.demandAbove]) this.demandAbove = claim.want.kind;
  }

  /** The funded load that survived holds and restore. Storage has its own plan. */
  plannedSolarKw(devices: readonly DevicePlanDevice[]): number | undefined {
    if (this.deviceShares.size === 0) return undefined;
    let total = 0;
    for (const device of devices) {
      const share = this.deviceShares.get(device.id);
      if (share) total += keptSolarKw(device, share);
    }
    return total;
  }

  storageOffers(): ReadonlyMap<string, StorageSurplusOffer> {
    return this.turns;
  }
}
