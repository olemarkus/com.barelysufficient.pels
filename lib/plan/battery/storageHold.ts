import type { ObservedStorageInput } from '../../../packages/planner-types/src/planInputDevice';
import type { StorageDecision, StoragePlanKind, StorageReleaseIntent } from '../../planContract/storageDecision';
import type { StorageLeverState } from '../planState';
import type { DevicePlanDevice, StorageHold } from '../planTypes';
import type { StorageClaimReason, StorageRelief, StorageStateSummary } from './storageReliefTypes';
import {
  STORAGE_RELIEF_SETTLE_WINDOW_MS, ownChargeWOf, ownDischargeWOf, resolveChargeAboveLimitW,
} from './storageLadder';
import { stampRaises } from './storagePowerBasis';

export const isContinuingOwnMode = (
  storage: ObservedStorageInput, previous: StorageLeverState | undefined,
): boolean => (
  storage.sent.kind === 'own_mode' && previous?.purpose === 'continuous'
  && previous.ownMode === true && previous.reading.kind === 'read'
);

/** Shared state for a routine or economic hold. */
export const startContinuousLever = (
  storage: ObservedStorageInput,
  previous: StorageLeverState | undefined,
  setpointW: number,
  nowTs: number,
): StorageLeverState => ({
  setpointW,
  ...stampRaises(previous, setpointW, nowTs),
  purpose: 'continuous',
  increaseDecidedAtMs: nowTs - STORAGE_RELIEF_SETTLE_WINDOW_MS,
  creditBaseW: 0,
  lastDecreaseAtMs: nowTs,
  chargeRaisedAtMs: nowTs,
  lastNeedAtMs: nowTs,
  limitedChargeW: 0,
  stepW: storage.range.stepW,
  reading: { kind: 'read' },
});

/**
 * A sale or unforecast cover needs the battery's own reading to work out its
 * share of the meter's draw. Stop those requests while unread.
 */
export function keepUnreadLever(previous: StorageLeverState, sinceMs: number): StorageLeverState {
  const reading = { kind: 'unread' as const, sinceMs };
  const requiresReading = previous.ownMode === true
    || previous.continuousReason === 'export_energy' || previous.deficitCover === true;
  if (previous.purpose !== 'continuous' || !requiresReading) {
    return { ...previous, reading };
  }
  return {
    ...previous, setpointW: 0, ownMode: undefined, continuousReason: 'hold_energy', deficitCover: undefined, reading,
  };
}

function ownModeClaimReason(lever: StorageLeverState): StorageClaimReason {
  if (lever.continuousReason === 'store_solar') return 'plan_solar';
  return lever.baseline === true ? 'cover_house' : 'plan_supply';
}

/** Why the plan holds the battery this cycle, for the state log and the overview. */
export const resolveClaimReason = (lever: StorageLeverState): StorageClaimReason => {
  if (lever.purpose === 'limit') return lever.setpointW < 0 ? 'relief' : 'charge_limit';
  if (lever.ownMode === true) return ownModeClaimReason(lever);
  if (lever.baseline === true) return lever.setpointW > 0 ? 'plan_solar' : 'cover_house';
  if (lever.setpointW < 0) return lever.continuousReason === 'export_energy' ? 'plan_export' : 'plan_supply';
  if (lever.setpointW === 0) return lever.continuousReason === 'hold_for_ev' ? 'plan_hold_for_ev' : 'plan_wait';
  return lever.continuousReason === 'charge_grid' ? 'plan_charge' : 'plan_solar';
};

/** Under a charge limit, the charge it holds back, W; 0 under any other hold. */
const resolveHeldBackChargeW = (lever: StorageLeverState): number => (
  resolveClaimReason(lever) === 'charge_limit' ? resolveChargeAboveLimitW(lever) : 0
);

/**
 * What restore and admission may not spend for a battery held at this
 * setpoint, W: the discharge it holds or still delivers, and a charge increase
 * the measurement does not show yet.
 */
const resolveWithheldW = (storage: ObservedStorageInput, setpointW: number): number => (
  Math.max(0, -setpointW, ownDischargeWOf(storage)) + Math.max(0, setpointW - ownChargeWOf(storage))
);

export const toSetpointDecision = (lever: StorageLeverState): StorageDecision => {
  const { continuousReason, setpointW, stepW } = lever;
  const requiresPassivePeers = (continuousReason === 'charge_grid' && setpointW > 0)
    || (continuousReason === 'export_energy' && setpointW < 0);
  return { kind: 'setpoint', setpointW, stepW, ...(requiresPassivePeers && { requiresPassivePeers: true }) };
};

export const summarizeHold = (
  deviceId: string,
  storage: ObservedStorageInput,
  lever: StorageLeverState,
  creditW: number,
): StorageStateSummary => ({
  deviceId,
  reading: 'observed',
  claimHeld: storage.claimHeld,
  powerLimitOff: !storage.powerLimitControl,
  claim: resolveClaimReason(lever),
  decision: lever.ownMode === true ? { kind: 'own_mode' } : toSetpointDecision(lever),
  setpointW: lever.setpointW,
  ...(lever.exportPhase === undefined ? {} : { exportPhase: lever.exportPhase }),
  heldBackChargeW: resolveHeldBackChargeW(lever),
  creditW,
  withheldW: resolveWithheldW(storage, lever.setpointW),
});

/** Carry each battery's decision and hold onto its plan device. */
export function attachStorageDecisions(
  planDevices: DevicePlanDevice[],
  relief: StorageRelief,
): DevicePlanDevice[] {
  if (relief.batteries.length === 0) return planDevices;
  const byId = new Map(relief.batteries.map((battery) => [battery.deviceId, battery] as const));
  return planDevices.map((device) => {
    const battery = byId.get(device.id);
    if (battery === undefined) return device;
    const held = { ...device, storageHold: toStorageHold(battery) };
    if (battery.decision.kind === 'none') return held;
    const decided: DevicePlanDevice & StoragePlanKind = { ...held, storageDecision: battery.decision };
    return decided;
  });
}

/** Why PELS holds a battery after this cycle, or why it does not take one over, as the overview names it. */
const toStorageHold = (battery: StorageStateSummary): StorageHold => {
  switch (battery.claim) {
    case 'none': return battery.powerLimitOff ? { kind: 'power_limit_off' } : { kind: 'none' };
    case 'charge_limit': return {
      kind: 'charge_limit',
      heldBackKw: battery.heldBackChargeW / 1000,
      ...(battery.exportPhase === undefined ? {} : { exportPhase: battery.exportPhase }),
    };
    case 'relief': return {
      kind: 'relief', supplyKw: Math.max(0, -battery.setpointW) / 1000,
      ...(battery.exportPhase === undefined ? {} : { exportPhase: battery.exportPhase }),
    };
    default: return { kind: battery.claim };
  }
};

/** Preserve releases whose battery left the home's plan. */
export function collectAbsentStorageReleases(
  planDevices: readonly DevicePlanDevice[],
  relief: StorageRelief,
): StorageReleaseIntent[] {
  const present = new Set(planDevices.map((device) => device.id));
  return relief.batteries.flatMap(({ deviceId, decision }) => (
    decision.kind === 'release' && !present.has(deviceId) ? [{ deviceId, reason: decision.reason }] : []
  ));
}
