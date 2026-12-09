import type { ObservedStorageInput } from '../../packages/planner-types/src/planInputDevice';
import type { MeteredPlanInputDevice } from './planTypes';
import type { ContinuousSolarClaim, StorageSolarPolicy, StorageSurplusClaimant, StorageSurplusOffer,
  SurplusClaim, SurplusDemand } from './planSurplusAbsorb';
import { spendPhaseBudget, spendPhaseBudgetVector, type PhaseBudget } from './phase/phaseRoom';
import { surplusDrawShare } from './surplusStepPricing';
import { absorbedExportW, baselineSolarChargeW, heldChargeW, offeredChargeW } from './battery/storageContinuous';
import { chargeOffer } from './battery/storageDischarge';
import { drawMarginWFor } from './battery/storageLadder';
import { chargeWithinPhaseRoom } from './battery/storagePhaseCharge';
import {
  meterStoragePowerW, paceChargeRaiseW, reportedStorageChargeW, storagePowerBasisW,
} from './battery/storagePowerBasis';
import { floorStorageSetpointW } from '../utils/storageSetpoint';

const DEMAND_RANK: Readonly<Record<SurplusDemand, number>> = { none: 0, running: 1, waiting: 2 };

export type SurplusBalance = { poolKw: number; storageKw: number; phaseBudget: PhaseBudget };
type StorageTurn = Omit<StorageSurplusOffer, 'belowW'> & { takenAtTurnKw: number; reservedW: number };

export class RankedSurplusAllocation {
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
    const { solar } = claimant;
    let requestedW = claimant.reservedW;
    let funded: Pick<StorageSurplusOffer, 'baselineChargeW' | 'fundedChargeW'> = {};
    if (solar?.kind === 'baseline') {
      const setpointW = this.routineCharge(solar, offer, nowTs);
      requestedW = setpointW - Math.max(0, storagePowerBasisW(solar.storage)) + claimant.chargeW;
      funded = { baselineChargeW: setpointW };
    } else if (solar?.kind === 'scheduled') {
      const setpointW = this.fundCharge(solar, offer);
      requestedW = this.poolChargeW(claimant, solar.storage, setpointW);
      funded = { fundedChargeW: setpointW };
    }
    const reservedW = this.spendStorage(requestedW);
    this.takenKw += (solar?.kind === 'baseline' ? reservedW : Math.max(claimant.chargeW, reservedW)) / 1000;
    this.turns.set(claimant.deviceId, { ...offer, ...funded, reservedW, takenAtTurnKw: this.takenKw });
  }

  fundUnplannedSolar(claimant: StorageSurplusClaimant): void {
    const { solar } = claimant;
    const turn = this.turns.get(claimant.deviceId);
    if (solar?.kind !== 'opportunistic' || turn === undefined) return;
    // The first pass already debited this battery's existing reservation.
    // Only the increase takes from the remainder here. The original offer's
    // belowW still protects downstream device draws when relief uses this cap.
    const offer = {
      ...turn,
      availableW: Math.min(turn.availableW, turn.reservedW + Math.max(0, this.storageKw * 1000)),
    };
    const setpointW = this.fundCharge(solar, offer);
    this.spendStorage(this.poolChargeW(claimant, solar.storage, setpointW) - turn.reservedW);
    turn.fundedChargeW = setpointW;
  }

  private poolChargeW(claimant: StorageSurplusClaimant, storage: ObservedStorageInput, setpointW: number): number {
    // Charging already on the meter outside the pool costs no extra surplus.
    return setpointW - reportedStorageChargeW(storage, this.sampledAtMs) + claimant.chargeW;
  }

  private spendStorage(requestedW: number): number {
    const reservedKw = Math.min(Math.max(0, this.storageKw), Math.max(0, requestedW) / 1000);
    this.poolKw -= reservedKw;
    this.storageKw -= reservedKw;
    return reservedKw * 1000;
  }

  private routineCharge(solar: StorageSolarPolicy, offer: Omit<StorageSurplusOffer, 'belowW'>, nowTs: number): number {
    const requestedW = baselineSolarChargeW(
      solar.storage, solar.previous, offer, this.batteryHeadroomW ?? null, this.sampledAtMs, nowTs,
    );
    return this.chargeWithinRoom(solar, requestedW);
  }

  private fundCharge(solar: ContinuousSolarClaim, offer: Omit<StorageSurplusOffer, 'belowW'>): number {
    const { storage, previous } = solar;
    const marginW = drawMarginWFor(storage);
    const requestedW = solar.kind === 'scheduled'
      ? Math.min(solar.plan.setpointW, offeredChargeW(heldChargeW(storage, offer), offer, marginW))
      : absorbedExportW(storage, solar.plan, { ...offer, belowW: 0 }, marginW);
    const roomW = this.batteryHeadroomW === undefined ? Infinity
      : Math.max(0, meterStoragePowerW(storage, this.sampledAtMs) + this.batteryHeadroomW - marginW);
    const pacedW = paceChargeRaiseW(previous, Math.min(requestedW, roomW, storage.chargeCeilingW), this.sampledAtMs);
    return this.chargeWithinRoom(solar, floorStorageSetpointW(pacedW, storage.range));
  }

  private chargeWithinRoom(solar: StorageSolarPolicy, requestedW: number): number {
    const { storage, footprint } = solar;
    const { setpointW } = chargeWithinPhaseRoom(
      this.phaseBudget.room, storage, footprint, requestedW, this.sampledAtMs,
    );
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
    return new Map([...this.turns].map(([deviceId, { takenAtTurnKw, reservedW: _reservedW, ...offer }]) => (
      [deviceId, { ...offer, belowW: (this.takenKw - takenAtTurnKw) * 1000 }]
    )));
  }
}
