import { PLAN_REASON_CODES, type DeviceReason } from '../../../packages/shared-domain/src/planReasonSemantics';
import type { PowerLimitCeiling } from '../../../packages/contracts/src/capacitySettings';
import type { DevicePlanDevice } from '../planTypes';
import { buildInsufficientHeadroomUpdate, computeRestoreBufferKw, computeRestoreRequirementKw } from './accounting';
import { resolveReserveAdmission, isReserveAdmitted, buildReservedForStartReason } from '../admission';
import { spendPowerHeadroom } from '../powerLimitMath';
import { attemptSwapRestore, holdPendingSwapTargetUntilSourcesAreOff } from './swap';
import { getOnDevices, resolveInactiveRestoreUpdate } from './devices';
import { shouldWaitForOtherRecovery } from './coordination';
import { sortByPriorityAsc } from '../planSort';
import type { RestoreHeadroomLedger } from './headroomLedger';
import { buildRestoreCooldownReason, resolveMeterSettlingReason } from './timing';
import { setRestorePlanDevice } from './planDeviceUpdates';
import type { RestoreCycle, RestoreLoopState } from './types';
import type { ApplianceAdmissionRequest } from '../../ports/appliance';

export type LastResortRestoreCandidate = DevicePlanDevice & {
  lastResort: NonNullable<DevicePlanDevice['lastResort']> & { observedOffAtMs: number };
};

function isLastResortRestoreCandidate(device: DevicePlanDevice): device is LastResortRestoreCandidate {
  return device.lastResort?.observedOffAtMs !== undefined
    && (device.lastResort.metered !== true || device.lastResortOwnedOffAtMs !== undefined)
    && device.control.commandAuthority && device.commandableNow
    && device.currentState === 'off' && device.plannedState === 'keep' && !device.externalOffHoldActive;
}

/**
 * A relay whose maximum, plus the room PELS keeps for its start, is above the
 * highest rate admission can offer from the grid fits only while solar export or
 * a discharging battery makes the difference. Giving it the priority turn would
 * hold every other start behind it, so it gets none: it starts when measured
 * room covers it (`applyOpportunisticLastResortRestore`), and its card asks the
 * owner to correct the setup.
 */
export function resolveLastResortAboveLimitReason(
  device: DevicePlanDevice, ceiling: PowerLimitCeiling | null,
): DeviceReason | null {
  if (ceiling === null || device.lastResort === undefined) return null;
  const maximumKw = device.lastResort.maximumW / 1000;
  if (maximumKw + computeRestoreBufferKw(maximumKw) <= ceiling.kw) return null;
  return { code: PLAN_REASON_CODES.lastResortAboveLimit, maximumKw, limitKw: ceiling.kw, limit: ceiling.limit };
}

/** The next relay due its priority turn, and the next relay above the ceiling, each in Modes order. */
export function getNextLastResortRestores(
  devices: DevicePlanDevice[], ceiling: PowerLimitCeiling | null,
): { target: LastResortRestoreCandidate | undefined; aboveLimit: LastResortRestoreCandidate | undefined } {
  const candidates = sortByPriorityAsc(devices.filter(isLastResortRestoreCandidate));
  return {
    target: candidates.find((device) => resolveLastResortAboveLimitReason(device, ceiling) === null),
    aboveLimit: candidates.find((device) => resolveLastResortAboveLimitReason(device, ceiling) !== null),
  };
}

export function applyLastResortRestorePass(
  cycle: RestoreCycle, ledger: RestoreHeadroomLedger, device: LastResortRestoreCandidate,
): boolean {
  return applyLastResortRestore(cycle, ledger, device, true);
}

/**
 * Start a relay above the ceiling only when measured room already covers it. It
 * takes no device's power by a swap and holds nothing; left off, it keeps its
 * above-limit reason.
 */
export function applyOpportunisticLastResortRestore(
  cycle: RestoreCycle, ledger: RestoreHeadroomLedger, device: LastResortRestoreCandidate,
): boolean {
  return applyLastResortRestore(cycle, ledger, device, false);
}

function applyLastResortRestore(
  cycle: RestoreCycle, ledger: RestoreHeadroomLedger, device: LastResortRestoreCandidate, allowSwap: boolean,
): boolean {
  if (holdPendingSwapTargetUntilSourcesAreOff(cycle.swapLedger, device, cycle.deviceMap)) return false;
  const availableHeadroom = ledger.availableFor(device);
  const result = planLastResortRestore(cycle, device, { availableHeadroom, restoredOneThisCycle: false }, allowSwap);
  if (availableHeadroom !== null && result.availableHeadroom !== null) {
    ledger.commit(device, availableHeadroom - result.availableHeadroom);
  }
  return result.restoredOneThisCycle;
}

/**
 * What asks for a last-resort start: a relay in the plan, held off by PELS or
 * found off, or an appliance's program start or resume
 * (`ApplianceAdmissionRequest`). The rule below reads only what admission
 * needs from either.
 */
export type LastResortStarter =
  | { kind: 'relay'; device: LastResortRestoreCandidate }
  | { kind: 'appliance'; request: ApplianceAdmissionRequest };

/**
 * An appliance has no place in Modes. For the room PELS has promised (a
 * startup reserve, a pending swap) it ranks after every device: every promise
 * stands against it.
 */
const APPLIANCE_RANK = Number.POSITIVE_INFINITY;

/** An appliance counts against the daily budget, on a phase PELS does not know. */
export const APPLIANCE_LEDGER_FOOTPRINT = { budgetExempt: false, phaseFootprint: { kind: 'unknown' } } as const;

/**
 * The one admission rule for a last-resort start, whoever asks for it
 * (`decideLastResortStart`):
 * - `waiting`: the meter has not read since the last change, another device's
 *   recovery is unconfirmed, or a swap target of at least its rank waits;
 * - `reserved`: the room is there but promised to a device of higher rank;
 * - `admitted`: measured room covers its full maximum plus the restore buffer
 *   (`computeRestoreRequirementKw`) on every axis that applies;
 * - `short`: it does not fit, by the figures its rejection reports.
 */
export type LastResortStartDecision =
  | { kind: 'waiting'; reason: DeviceReason }
  | { kind: 'reserved'; reason: DeviceReason }
  | { kind: 'admitted'; neededKw: number }
  | { kind: 'short'; neededKw: number; maximumKw: number; availableKw: number; marginKw: number };

const starterId = (starter: LastResortStarter): string => (
  starter.kind === 'relay' ? starter.device.id : starter.request.deviceId
);

const starterRank = (starter: LastResortStarter): Pick<DevicePlanDevice, 'id' | 'priority'> => (
  starter.kind === 'relay' ? starter.device : { id: starter.request.deviceId, priority: APPLIANCE_RANK }
);

const starterMaximumKw = (starter: LastResortStarter): number => (
  (starter.kind === 'relay' ? starter.device.lastResort.maximumW : starter.request.maximumW) / 1000
);

/** The change the meter must have read past before the start is judged. */
const starterChangedAtMs = (starter: LastResortStarter): number => (
  starter.kind === 'relay'
    ? Math.max(starter.device.lastResort.observedOffAtMs, starter.device.lastResortOwnedOffAtMs ?? 0)
    : starter.request.sinceMs
);

/** When PELS last limited it, for the recent-limit inflation of its requirement. */
const starterLimitedAtMs = (cycle: RestoreCycle, starter: LastResortStarter): number | undefined => (
  starter.kind === 'relay'
    ? cycle.state.actuation.lastDeviceShedMs[starterId(starter)]
    : starter.request.limitedAtMs ?? undefined
);

export function decideLastResortStart(
  cycle: RestoreCycle, starter: LastResortStarter, availableHeadroom: number | null,
): LastResortStartDecision {
  const { state, timing } = cycle;
  const id = starterId(starter);
  const afterLastChange = Math.max(starterChangedAtMs(starter), state.actuation.lastRestoreMs ?? 0);
  const waitingForReading = resolveMeterSettlingReason(timing, afterLastChange);
  if (waitingForReading || shouldWaitForOtherRecovery(cycle.deviceMap, id, false)) {
    return { kind: 'waiting', reason: waitingForReading ?? { code: PLAN_REASON_CODES.waitingForOtherDevices } };
  }
  const blockingTarget = cycle.swapLedger.blockingTarget(starterRank(starter), cycle.deviceMap);
  if (blockingTarget !== undefined) {
    return { kind: 'waiting', reason: { code: PLAN_REASON_CODES.swapPending, targetName: blockingTarget.name } };
  }
  const maximumKw = starterMaximumKw(starter);
  const neededKw = computeRestoreRequirementKw(maximumKw, starterLimitedAtMs(cycle, starter), timing.nowTs);
  const reserved = resolveReserveAdmission(starterRank(starter), availableHeadroom, neededKw, cycle.headroomReserves);
  if (isReserveAdmitted(reserved)) return { kind: 'admitted', neededKw };
  if (reserved.kind === 'blocked_by_reserve') {
    return { kind: 'reserved', reason: buildReservedForStartReason(reserved.holderName) };
  }
  return {
    kind: 'short', neededKw, maximumKw, availableKw: reserved.availableKw, marginKw: reserved.admission.marginKw,
  };
}

function planLastResortRestore(
  cycle: RestoreCycle, device: LastResortRestoreCandidate, loop: RestoreLoopState, allowSwap: boolean,
): RestoreLoopState {
  // An above-limit relay keeps its owner-action warning through transient waits.
  const aboveLimit = allowSwap ? null : resolveLastResortAboveLimitReason(device, cycle.deps.admissionCeiling);
  const decision = decideLastResortStart(cycle, { kind: 'relay', device }, loop.availableHeadroom);
  if (decision.kind === 'waiting') return keepRelayOff(cycle, device, aboveLimit ?? decision.reason, loop);
  if (decision.kind === 'reserved') return keepRelayOff(cycle, device, decision.reason, loop);
  const admitted = {
    plannedState: 'keep', lastResortCommand: 'on', reason: { code: PLAN_REASON_CODES.keep, detail: null },
  } as const;
  if (decision.kind === 'admitted') {
    setRestorePlanDevice(cycle.deviceMap, device.id, admitted);
    cycle.restoredThisCycle.add(device.id);
    return {
      availableHeadroom: spendPowerHeadroom(loop.availableHeadroom, decision.neededKw),
      restoredOneThisCycle: true,
    };
  }
  if (aboveLimit !== null) return keepRelayOff(cycle, device, aboveLimit, loop);
  const { neededKw: needed, maximumKw: devPower } = decision;
  const rejected = buildInsufficientHeadroomUpdate(needed, decision.availableKw, decision.marginKw, null, null, null);
  const onDevices = getOnDevices(
    [...cycle.deviceMap.values()], cycle.deps.getShedBehavior, cycle.deps.temperatureSetpoints,
  );
  const swap = attemptSwapRestore(
    cycle, onDevices, device, decision.availableKw,
    { needed, devPower, penaltyLevel: 0, penaltyExtraKw: 0 },
    `binary:${device.id}`, { admitted, rejected },
  );
  if (swap.kind === 'decided') return swap;
  setRestorePlanDevice(cycle.deviceMap, device.id, rejected);
  return loop;
}

function keepRelayOff(
  cycle: RestoreCycle, device: LastResortRestoreCandidate, reason: DeviceReason, loop: RestoreLoopState,
): RestoreLoopState {
  setRestorePlanDevice(cycle.deviceMap, device.id, { plannedState: 'shed', reason });
  return loop;
}

/** Account for waiting and held relays even when no relay restore was admitted. */
export function markUnrestoredLastResort(cycle: RestoreCycle, limiting: boolean): void {
  const { timing, state, deviceMap } = cycle;
  const reason = limiting || timing.activeOvershoot ? { code: PLAN_REASON_CODES.capacity }
    : (resolveMeterSettlingReason(timing, state.actuation.lastRestoreMs)
      ?? (timing.inRestoreCooldown ? buildRestoreCooldownReason(timing)
        : { code: PLAN_REASON_CODES.waitingForOtherDevices }));
  for (const [id, device] of deviceMap) {
    if (!device.lastResort || !device.control.commandAuthority || device.currentState !== 'off'
      || device.plannedState !== 'keep' || device.lastResortCommand === 'on') continue;
    const inactive = resolveInactiveRestoreUpdate(device);
    if (inactive) setRestorePlanDevice(deviceMap, id, inactive);
    else if (isLastResortRestoreCandidate(device)) {
      const aboveLimit = resolveLastResortAboveLimitReason(device, cycle.deps.admissionCeiling);
      setRestorePlanDevice(deviceMap, id, { plannedState: 'shed', reason: aboveLimit ?? reason });
    }
  }
}
