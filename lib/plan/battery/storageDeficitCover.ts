import type { PhaseFootprint } from '../../../packages/planner-types/src/phaseFootprint';
import type { ObservedStorageInput } from '../../../packages/planner-types/src/planInputDevice';
import { STORAGE_SETPOINT_ANSWER_WAIT_MS } from '../../planContract/storageDecision';
import { phaseExportRoomKw, type PhasePower } from '../phase/phasePower';
import { PHASE_ROOM_OFF, phaseRoomFor, spendPhaseRoom, type PhaseRoomAxis } from '../phase/phaseRoom';
import type { StorageSurplusOffer } from '../surplusAllocationTypes';
import type { StorageLeverState } from '../planState';
import type { PlanInputDevice } from '../planTypes';
import { absorbedExportW, baselineSolarChargeW } from './storageContinuous';
import { isContinuingOwnMode } from './storageHold';
import { deadbandWFor, hasStorageInput, ownDischargeWOf } from './storageLadder';
import { isStorageSetpointAnswered, meterStoragePowerW } from './storagePowerBasis';
import type { StorageBalance } from './storageReliefTypes';

export function economicDeficitCeilingW(storage: ObservedStorageInput, nowMs: number): number {
  const plan = storage.continuousPlan;
  return plan?.reason === 'hold_energy' && plan.validUntilMs > nowMs ? (plan.deficitDischargeCeilingW ?? 0) : 0;
}

/** Charge may still be in flight or have changed since the meter sample. */
function hasUncertainCharge(storage: ObservedStorageInput, sampledAtMs: number): boolean {
  const { sent } = storage;
  if (sent.kind !== 'sent') return false;
  if (sent.sentAtMs > sampledAtMs) return true;
  if (sent.setpointW <= 0) return false;
  if (!storage.canSetDischargePower) return sampledAtMs < sent.sentAtMs + STORAGE_SETPOINT_ANSWER_WAIT_MS;
  return !isStorageSetpointAnswered(storage, sampledAtMs);
}

function hasUncertainDischarge(storage: ObservedStorageInput, sampledAtMs: number): boolean {
  const { sent } = storage;
  return sent.kind === 'sent' && sent.setpointW < 0 && !isStorageSetpointAnswered(storage, sampledAtMs);
}

function mayStartCharging(
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
  offer: StorageSurplusOffer | undefined,
  balance: StorageBalance,
  nowMs: number,
): boolean {
  if (hasUncertainCharge(storage, balance.sampledAtMs)) return true;
  if (offer === undefined || storage.chargeCeilingW <= 0 || previous?.purpose === 'limit') return false;
  const plan = storage.continuousPlan;
  if (plan === undefined || plan.validUntilMs <= nowMs) {
    return (offer.baselineChargeW
      ?? baselineSolarChargeW(storage, previous, offer, balance.headroomW, balance.sampledAtMs, nowMs)) > 0;
  }
  return plan.setpointW > 0 || absorbedExportW(storage, plan, offer) > 0;
}

/** Treat small fluctuations during native balancing as noise for Auto retention. */
function isQuietAuto(storage: ObservedStorageInput, previous: StorageLeverState | undefined): boolean {
  return isContinuingOwnMode(storage, previous)
    && Math.max(previous?.setpointW ?? 0, storage.signedPowerW) < deadbandWFor(storage);
}

type DeficitCeilings = { setpointW: number; ownModeW: number };
const NO_DEFICIT_COVER: DeficitCeilings = { setpointW: 0, ownModeW: 0 };

/** Limits on discretionary discharge beyond the planned supply periods. */
export class StorageDeficitCover {
  readonly hadDischarge: boolean;
  private readonly hasCoverPermission: boolean;
  private chargeMayBeOnMeter = false;
  private quietAutoChargeMayBeOnMeter = false;
  private readonly unaccountedDischarges = new Set<string>();
  private pendingImportIncrease = false;
  private exportRoom: PhaseRoomAxis = PHASE_ROOM_OFF;

  constructor(
    devices: readonly PlanInputDevice[],
    levers: Readonly<Record<string, StorageLeverState>>,
    offers: ReadonlyMap<string, StorageSurplusOffer>,
    private readonly balance: StorageBalance,
    private readonly nowMs: number,
    phase: PhasePower,
  ) {
    const previous = Object.values(levers);
    this.hadDischarge = previous.some(({ setpointW }) => setpointW < 0);
    this.hasCoverPermission = devices.some(device => (
      hasStorageInput(device) && device.storage.reading === 'observed'
        && economicDeficitCeilingW(device.storage, nowMs) > 0
    ));
    if (!this.hasCoverPermission) return;
    this.readBatteryEvidence(devices, levers, offers);
    this.exportRoom = phase.kind === 'off' ? PHASE_ROOM_OFF : { kind: 'on', roomKw: {
      L1: phaseExportRoomKw(phase, 'L1') ?? 0,
      L2: phaseExportRoomKw(phase, 'L2') ?? 0,
      L3: phaseExportRoomKw(phase, 'L3') ?? 0,
    } };
  }

  private readBatteryEvidence(
    devices: readonly PlanInputDevice[],
    levers: Readonly<Record<string, StorageLeverState>>,
    offers: ReadonlyMap<string, StorageSurplusOffer>,
  ): void {
    // Until a fresh observation or the unread-claim release, an outstanding
    // target may still arrive. A locally stopped unread lever also has no answer.
    const unobserved = new Set(Object.keys(levers));
    for (const device of devices) {
      if (!hasStorageInput(device)) continue;
      const { storage } = device;
      if (storage.reading === 'watched') this.chargeMayBeOnMeter ||= storage.signedPowerW > 0;
      if (storage.reading === 'missing') unobserved.add(device.id);
      if (storage.reading !== 'observed') continue;
      unobserved.delete(device.id);
      this.noteCharge(storage, levers[device.id], offers.get(device.id));
      if (hasUncertainDischarge(storage, this.balance.sampledAtMs)) this.unaccountedDischarges.add(device.id);
    }
    for (const deviceId of unobserved) {
      this.chargeMayBeOnMeter ||= (levers[deviceId]?.setpointW ?? 0) > 0;
      this.unaccountedDischarges.add(deviceId);
    }
  }

  private noteCharge(
    storage: ObservedStorageInput, prior: StorageLeverState | undefined, offer: StorageSurplusOffer | undefined,
  ): void {
    // The ranked allocator already resolved the funded charge for every battery.
    this.chargeMayBeOnMeter ||= mayStartCharging(storage, prior, offer, this.balance, this.nowMs);
    if (this.chargeMayBeOnMeter || Math.max(prior?.setpointW ?? 0, storage.signedPowerW) <= 0) return;
    if (isQuietAuto(storage, prior)) this.quietAutoChargeMayBeOnMeter = true;
    else this.chargeMayBeOnMeter = true;
  }

  /** Do not cover another battery's charge or request the watts an unsettled discharge could cover. */
  ceilings(
    storage: ObservedStorageInput,
    previous: StorageLeverState | undefined,
    footprint: PhaseFootprint,
  ): DeficitCeilings {
    const economicCeilingW = economicDeficitCeilingW(storage, this.nowMs);
    if (this.chargeMayBeOnMeter || economicCeilingW <= 0) return NO_DEFICIT_COVER;
    if (this.quietAutoChargeMayBeOnMeter && !isQuietAuto(storage, previous)) return NO_DEFICIT_COVER;
    const { sampledAtMs } = this.balance;
    const observedDischargeW = storage.observedAtMs <= sampledAtMs
      ? Math.min(ownDischargeWOf(storage), Math.max(0, -meterStoragePowerW(storage, sampledAtMs))) : 0;
    const phase = phaseRoomFor(this.exportRoom, footprint);
    const phaseCeilingW = phase.kind === 'off' ? Infinity : Math.max(0, observedDischargeW + phase.kw * 1000);
    const sentW = storage.sent.kind === 'sent' ? storage.sent.setpointW : 0;
    const underwayW = Math.max(0, -(previous?.setpointW ?? sentW));
    const settledCeilingW = this.unaccountedDischarges.size > 0 ? underwayW : Infinity;
    const withdrawalCeilingW = this.pendingImportIncrease ? observedDischargeW : Infinity;
    const ownModeW = Math.min(
      storage.deliveryCeilingW, phaseCeilingW, settledCeilingW, withdrawalCeilingW, economicCeilingW,
    );
    return { setpointW: this.quietAutoChargeMayBeOnMeter ? 0 : ownModeW, ownModeW };
  }

  /** Earlier targets already spend phase export room. A cut request leaves its pending discharge unresolved. */
  record(
    deviceId: string, storage: ObservedStorageInput, footprint: PhaseFootprint, expectedW: number, changeW: number,
  ): void {
    if (!this.hasCoverPermission) return;
    if (changeW < 0) this.exportRoom = spendPhaseRoom(this.exportRoom, footprint, -changeW / 1000);
    if (changeW > 0) {
      // A cut cannot fund a raise until measured, but existing cover can stay.
      // A positive target would have us supplying another battery's charge.
      this.pendingImportIncrease = true;
      if (expectedW > 0) this.chargeMayBeOnMeter = true;
    }
    if (storage.sent.kind === 'sent' && expectedW <= storage.sent.setpointW) {
      this.unaccountedDischarges.delete(deviceId);
    }
  }
}
