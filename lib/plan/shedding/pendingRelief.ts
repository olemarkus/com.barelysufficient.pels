/**
 * Relief a recent shed counted on that the whole-home reading does not show yet.
 *
 * A shed decision spends relief against a deficit measured on one whole-home
 * reading. The next reading usually arrives before that relief shows on it, for
 * two independent reasons:
 *
 * - **The device has not delivered it yet.** An EV charger takes seconds to
 *   ramp to a new current, and it echoes the new setpoint before its draw
 *   moves. After stepping from 20 A to 14 A to cover a 1.02 kW deficit, a
 *   charger can still draw 20 A three seconds later. In this case, the next reading
 *   re-priced it from that draw and cut it to 12 A, then the 14 A landed.
 * - **The meter has not caught up.** The aggregate lags the switch: a repeat of
 *   the pre-shed watts, or a jitter of a watt or two (4351 -> 4348),
 *   reads as a deficit the shed has already covered.
 *
 * Either way, deepening on that reading cuts load the owner ranked higher for a
 * deficit that is already answered. So for `PENDING_SHED_RELIEF_WINDOW_MS` after
 * a device's shed was decided, the relief that decision banked still counts, the
 * device is held where the decision put it, and only what the credit leaves open
 * is shed anew.
 *
 * The two causes are told apart per device, from the device's OWN meter
 * (`notes/state-management/actuation-clocks-and-settle.md`: whether a specific
 * device responded is read from that device, never from the whole-home sum):
 *
 * - **Undelivered** relief is the draw still above the state the decision put the
 *   device in: above the held rung for a step-down, all of it for a turn-off.
 *   It counts in full whatever the whole-home reading does — the
 *   command, once it lands, removes that draw however it got there. A charger
 *   rung's nameplate is its current at nominal mains, so a charger that reads a
 *   little over its held rung has landed there (`resolveLandedRungAllowanceKw`).
 *   A temperature restriction has no electrical target. Ordinary pacing may
 *   credit its draw as a bounded opportunity to respond; grid pressure and an
 *   actual-cap projection retire that demand credit permanently.
 * - **Delivered** relief is the rest of what was credited. It counts only until
 *   the whole-home reading has fallen by half of it: a lagging aggregate shows a
 *   switch not at all, or (averaged across its interval) in part, while jitter
 *   moves it by watts. Past half, the reading has seen the shed and is believed
 *   as it stands. A device whose own meter overstated its draw frees less than
 *   it claimed (a water heater credited 2 kW freed 1.08 kW, 2026-08-01), and
 *   holding that gap open would stall a real deficit for the whole window.
 *   Under period pacing a new load masking that fall is under-answered until
 *   the window ends, trading a few watt-hours for avoiding another cut. Under
 *   grid pressure only undelivered relief counts: once the device confirms
 *   delivery, the next whole-home sample can shed again even if new unmanaged
 *   demand masked the fall. The same bounded window still applies to commands
 *   that have not landed.
 *
 * The reading's fall is laid against the oldest decisions first. Commands land
 * in the order they were sent and a lagging meter shows them in that order, so
 * a fall that shows only an earlier step does not retire a later one; the
 * decisions taken on one reading share the half rule. A decision past its
 * window credits nothing, but keeps its claim on the fall while a newer one
 * stands, and a seen decision takes the fall it claimed with it when it is
 * dropped, so every decision is measured only against the fall it alone can
 * claim. A residual shed re-latches against its own reading, restating each
 * standing decision as what it still has to show there, so a partly seen
 * decision's half rule restarts on the remainder: a 1 kW step seen by 0.4 kW
 * needs 0.3 kW more, not 0.1 kW. Accepted: it errs toward crediting, and only
 * until that decision's own window ends.
 *
 * Every decision carries its own stamp, so a later residual shed never extends
 * an earlier one's credit: a command that has not shown up within the window
 * stops being credited and escalates, as an unconfirmed command always has.
 * That holds for one device's decisions too. A held device chosen again once it
 * has delivered what it was already asked for gets a new decision beside the
 * old one, which keeps its stamp and expires on it. Folding the old relief into
 * a restamped decision re-dated it: a charger walked down one rung per reading
 * under a ramping heat pump kept every step it had already given credited, and
 * the next device was never shed. A device that has not moved has the new
 * relief added to its newest decision on that decision's stamp, so a stuck
 * command cannot be renewed one rung at a time while nothing else is shed.
 *
 * Retirement is one-way. A decision whose relief the reading has shown, whose
 * device has left the snapshot or lost its meter, or whose rung is no longer on
 * the device's ladder, has no evidence left to credit and is dropped from the
 * latch the pass commits; a later rise in the reading, or the device coming
 * back, cannot revive it.
 *
 * A home battery chosen to cap its charge is credited here like any device:
 * its own signed power shows the charge falling, so its undelivered relief is
 * its charge above the setpoint PELS holds it at (`StorageLeverState`). Only
 * the charge it stops is banked here; a discharge it was asked for is the
 * storage term's credit (`StorageShedTerm`), so the two never count one watt
 * twice. A battery PELS no longer holds, or cannot read, has nothing to credit.
 *
 * This is bookkeeping about the planner's own decisions, not a settle verdict:
 * nothing here says whether a write landed, and no settle tolerance or timing is
 * applied to the device's reading; the one allowance is the mains-voltage one on
 * a charger's landed rung, which is about what that rung's nameplate means. The
 * executor still owns settle.
 */
import type { DeviceReason } from '../../../packages/shared-domain/src/planReasonSemantics';
import type { ShedLatchDecision, ShedPlanLatch, ShedRelief, ShedStepTarget, StorageLeverState } from '../planState';
import type { MeteredPlanInputDevice, PlanInputDevice, SteppedPlanInputDevice } from '../planTypes';
import { isMeteredPlanDevice } from '../planMeteredDevice';
import {
  isSteppedLoadDevice, isSteppedLoadStepBelow, resolveSteppedLoadPlanningKw, scaleSteppedDescentTargetKw,
} from '../planSteppedLoad';
import { getSteppedLoadStep, sortSteppedLoadSteps } from '../../../packages/shared-domain/src/deviceControlProfiles';
import type { ShedSelection } from './selection';
import { permitsDemandRelief, type ShedPressure } from './pressure';
import { chooseShedRung } from './steppedCandidates';
import type { ShedCandidate, StorageSetpoint, SteppedShedCandidate } from './types';
import { hasStorageInput } from '../battery/storageLadder';

/** The holds PELS keeps on home batteries (`PlanEngineState.storageLeverByDevice`). */
type StorageLevers = Readonly<Record<string, StorageLeverState>>;

/**
 * How long a shed's relief is credited against readings that do not show it.
 * An EV charger takes 14-30 s to apply a step and the `homey_energy` poll runs
 * every 10 s, so 30 s covers a slow ramp and two polls. It is also
 * `OVERSHOOT_ESCALATION_INTERVAL_MS`, so a shed that achieved nothing escalates
 * on the same cadence as a stuck reading always has.
 */
export const PENDING_SHED_RELIEF_WINDOW_MS = 30 * 1000;

/** How far the reading must fall, as a share of the delivered relief, to have seen it. */
const DELIVERED_RELIEF_SEEN_FRACTION = 0.5;

/**
 * How far above its held rung's nameplate an EV charger may draw and still have
 * landed there, as a share of that nameplate; see `resolveLandedRungAllowanceKw`.
 * 5% covers mains up to 241.5 V.
 */
const LANDED_RUNG_OVERDRAW_RATIO = 0.05;

/** The share of the gap to the rung above that the allowance never reaches. */
const LANDED_RUNG_GAP_FRACTION = 0.5;

/** 1 W — below any real shed decision, above float drift in a derived deficit. */
export const PENDING_RELIEF_EPSILON_KW = 0.001;

export type PendingShedRelief = {
  readonly latch: ShedPlanLatch;
  /** This cycle's whole-home reading, which the credit is counted against. */
  readonly powerW: number;
  /**
   * Per device, the latched decisions that still stand, oldest first: in their
   * window, for a device still in the snapshot with a meter and its decided
   * rung, whose relief the reading has not yet shown. What is held.
   */
  readonly held: ReadonlyMap<string, readonly ShedLatchDecision[]>;
  /**
   * The latch with every retired decision dropped — what a pass that adds
   * nothing commits. It keeps the latched reading, lowered by the fall the
   * dropped decisions claimed, and the expired decisions that still have a fall
   * to claim while a newer one stands.
   */
  readonly retained: ShedPlanLatch;
  /**
   * The retained decisions on their own stamps, each credited with what it
   * still has to show on `powerW`: what a re-latch against `powerW` carries over.
   */
  readonly rebased: ReadonlyMap<string, readonly RebasedDecision[]>;
  /** Per held device, the relief still to show on `powerW`. */
  readonly outstandingKw: ReadonlyMap<string, number>;
  /** Per held device that banked relief, the part its own meter says it has not delivered yet. */
  readonly undeliveredKwByDevice: ReadonlyMap<string, number>;
  readonly totalKw: number;
  readonly electricalKw: number;
  /** Credited relief the held devices have not delivered, by their own meters. */
  readonly undeliveredKw: number;
  /** Credited relief they have delivered, by their own meters. */
  readonly deliveredKw: number;
  /** How far the whole-home reading has fallen since the latched one. */
  readonly realisedKw: number;
};

/**
 * A retained decision restated against this cycle's reading, with the part of
 * its credit that is already off the device: what it keeps if its device is
 * priced again from its meter.
 */
type RebasedDecision = ShedLatchDecision & { readonly unshownDeliveredKw: number };

/** One latched decision's relief, split by its device's own meter. */
type ReliefShare = {
  readonly deviceId: string;
  readonly decision: ShedLatchDecision;
  readonly undeliveredKw: number;
  readonly deliveredKw: number;
};

/**
 * The latched decisions that still stand, and the relief to credit for them,
 * against this cycle's reading — or null when there is no latch. Nothing
 * standing is an answer too: its `retained` latch retires the rest for good.
 *
 * Grid pressure retires delivered relief on the next reading. Grid pressure and
 * an actual-cap projection also retire demand restrictions: their targets do
 * not promise an electrical reduction (`shedding/AGENTS.md` § "Grid import pressure").
 */
export function resolvePendingShedRelief(
  latch: ShedPlanLatch | null,
  devices: readonly PlanInputDevice[],
  powerW: number,
  nowTs: number,
  storageLevers: StorageLevers,
  pressure: ShedPressure,
): PendingShedRelief | null {
  if (latch === null) return null;
  const devicesById = new Map(devices.map((device) => [device.id, device]));
  // A decision whose device has left the snapshot, or whose rung is gone, is
  // dropped with its claim: a later fall that shows its step goes to the newer
  // decisions. Accepted — there is nothing left to read the claim from.
  const shares = [...latch.decisions].flatMap(([deviceId, decisions]) => {
    const device = devicesById.get(deviceId);
    // Withdraw usable demand credit without losing its earlier claim on a
    // meter fall. Otherwise a fall showing this demand restriction would retire
    // a later electrical command's credit. Withdrawal is one-way.
    const taken = decisions.filter((decision) => decision.decidedAtMs <= nowTs).map((decision) => {
      if (decision.kind === 'electrical' && device?.relayShedNoAck?.decisionAtMs === decision.decidedAtMs) {
        return { ...decision, kind: 'withdrawn_no_ack' as const };
      }
      return !permitsDemandRelief(pressure) && decision.kind === 'demand'
        ? { ...decision, kind: 'withdrawn_demand' as const } : decision;
    });
    const storageUndeliveredKw = resolveStorageUndeliveredKw(device, storageLevers[deviceId]);
    if (storageUndeliveredKw === 'gone') return [];
    if (storageUndeliveredKw !== 'not_storage') return splitDeviceRelief(deviceId, taken, storageUndeliveredKw);
    const stepId = latch.stepTargets.get(deviceId);
    if (!isStillDecidable(device, stepId?.stepId)) return [];
    return splitDeviceRelief(deviceId, taken, resolveUndeliveredReliefKw(device, stepId));
  });
  const realisedKw = (latch.powerW - powerW) / 1000;
  const attribution = attributeRealisedRelief(shares, realisedKw);
  const assessed = shares.map((share) => {
    const { unseenShare } = attribution.get(share.decision.decidedAtMs) ?? NOTHING_ATTRIBUTED;
    const unshownDeliveredKw = pressure.kind !== 'grid' ? share.deliveredKw * unseenShare : 0;
    return {
      share,
      live: isWithinWindow(share.decision, nowTs),
      seen: unseenShare === 0,
      unshownDeliveredKw,
      outstandingKw: share.undeliveredKw + unshownDeliveredKw,
    };
  });
  // A credited decision with nothing left outstanding has been delivered and
  // seen: it is done. One that banked nothing is held for its window only.
  const standing = assessed.filter(({ share, live, outstandingKw }) => (
    share.decision.creditedKw <= 0 ? live : outstandingKw > PENDING_RELIEF_EPSILON_KW
  ));
  const crediting = standing.filter(({ live, share }) => live && isCreditable(share.decision));
  // An expired decision credits nothing, but while a newer one stands on the
  // same reading it keeps the fall its own step can claim: a lagging meter that
  // shows the older step late must not retire the newer one's credit.
  const liveHistoricalClaim = standing.some(({ live, share }) => live && !isCreditable(share.decision));
  const kept = crediting.length > 0 || liveHistoricalClaim ? standing : [];
  const held = groupByDevice(crediting.map(({ share }) => [share.deviceId, share.decision] as const));
  const outstandingKw = sumByDevice(crediting
    .filter(({ share }) => share.decision.creditedKw > 0)
    .map(({ share, outstandingKw: kw }) => [share.deviceId, kw] as const));
  const liveShares = assessed
    .filter(({ live, share }) => live && isCreditable(share.decision))
    .map(({ share }) => share);
  const retainedDecisions = groupByDevice(kept.map(({ share, seen }) => [share.deviceId, seen
    ? { ...share.decision, creditedKw: Math.min(share.decision.creditedKw, share.undeliveredKw) }
    : share.decision] as const));
  return {
    latch,
    powerW,
    held,
    retained: {
      powerW: latch.powerW - resolveSeenFallKw(attribution) * 1000,
      decisions: retainedDecisions,
      stepTargets: new Map([...latch.stepTargets].filter(([deviceId]) => retainedDecisions.has(deviceId))),
    },
    // A decision that banked nothing has nothing outstanding, so it carries 0.
    rebased: groupByDevice(kept.map(({ share, outstandingKw: kw, unshownDeliveredKw }) => [
      share.deviceId, { ...share.decision, creditedKw: kw, unshownDeliveredKw },
    ] as const)),
    outstandingKw,
    undeliveredKwByDevice: sumByDevice(crediting
      .filter(({ share }) => outstandingKw.has(share.deviceId))
      .map(({ share }) => [share.deviceId, share.undeliveredKw] as const)),
    totalKw: sumKw([...outstandingKw.values()]),
    electricalKw: sumKw(crediting.flatMap(({ share, outstandingKw: kw }) => (
      share.decision.kind === 'electrical' && outstandingKw.has(share.deviceId) ? [kw] : []
    ))),
    undeliveredKw: sumKw(liveShares.map((share) => share.undeliveredKw)),
    deliveredKw: sumKw(liveShares.map((share) => share.deliveredKw)),
    realisedKw,
  };
}

/**
 * A home battery's charge above the setpoint PELS holds it at, kW, by its own
 * signed power. `gone` for a battery PELS no longer holds, or cannot read: its
 * decision has nothing left to credit and is dropped, like a load that left
 * the snapshot. `not_storage` for a load, whose decision
 * `resolveUndeliveredReliefKw` prices.
 */
function resolveStorageUndeliveredKw(
  device: PlanInputDevice | undefined,
  lever: Pick<StorageLeverState, 'setpointW'> | undefined,
): number | 'gone' | 'not_storage' {
  if (device === undefined || !hasStorageInput(device)) return 'not_storage';
  if (lever === undefined || device.storage.reading !== 'observed') return 'gone';
  return Math.max(0, device.storage.signedPowerW - Math.max(0, lever.setpointW)) / 1000;
}

/**
 * Per device, the relief its in-window scalar decisions banked that its own
 * meter has not delivered yet: how far this cycle's and earlier scalar sheds
 * will still lower the phases they sit on. A read for the phase pass.
 */
export function resolveUndeliveredScalarReliefKw(
  latch: ShedPlanLatch | null,
  devices: readonly PlanInputDevice[],
  storageSetpointWByDevice: ReadonlyMap<string, number>,
  nowTs: number,
): Map<string, number> {
  const relief = new Map<string, number>();
  if (latch === null) return relief;
  const devicesById = new Map(devices.map((device) => [device.id, device]));
  for (const [deviceId, decisions] of latch.decisions) {
    const device = devicesById.get(deviceId);
    const creditedKw = sumKw(decisions
      .filter((decision) => decision.kind === 'electrical' && isWithinWindow(decision, nowTs)
        && device?.relayShedNoAck?.decisionAtMs !== decision.decidedAtMs)
      .map((decision) => Math.max(0, decision.creditedKw)));
    if (creditedKw <= 0) continue;
    const setpointW = storageSetpointWByDevice.get(deviceId);
    const storageKw = resolveStorageUndeliveredKw(device, setpointW === undefined ? undefined : { setpointW });
    const stepTarget = latch.stepTargets.get(deviceId);
    const meterKw = storageKw !== 'not_storage' || !isStillDecidable(device, stepTarget?.stepId)
      ? 0 : resolveUndeliveredReliefKw(device, stepTarget);
    const undeliveredKw = typeof storageKw === 'number' ? storageKw : meterKw;
    if (undeliveredKw > 0) relief.set(deviceId, Math.min(creditedKw, undeliveredKw));
  }
  return relief;
}

function isCreditable(decision: ShedLatchDecision): boolean {
  return decision.kind === 'electrical' || decision.kind === 'demand';
}

function isWithinWindow(decision: ShedLatchDecision, nowTs: number): boolean {
  const sinceDecidedMs = nowTs - decision.decidedAtMs;
  return sinceDecidedMs >= 0 && sinceDecidedMs < PENDING_SHED_RELIEF_WINDOW_MS;
}

function isReadable(device: PlanInputDevice | undefined): device is MeteredPlanInputDevice {
  return device !== undefined && isMeteredPlanDevice(device);
}

/**
 * Whether there is still evidence to hold this decision against: the device is
 * in the snapshot with a meter, and a decided rung is still on its ladder — a
 * profile edit can remove it, and a rung that no longer exists can be neither
 * re-asserted nor priced.
 */
function isStillDecidable(device: PlanInputDevice | undefined, decidedStepId: string | undefined): boolean {
  if (!isReadable(device)) return false;
  if (decidedStepId === undefined) return true;
  return isSteppedLoadDevice(device) && getSteppedLoadStep(device.steppedLoadProfile, decidedStepId) !== null;
}

/**
 * The draw above the state the decision put this device in: above the held rung, or all of it.
 * The decision retains its target draw estimate: ordinary rungs use nameplate, EV rungs may
 * use fewer phases. A step echo cannot replace that estimate with a new measured-to-nameplate
 * ratio before the power change lands. Deeper reductions are net of this same target.
 */
function resolveDrawAboveDecidedKw(
  device: PlanInputDevice | undefined,
  target: ShedStepTarget | undefined,
): number {
  if (!isReadable(device)) return 0;
  const drawKw = Math.max(0, device.currentDrawKw);
  if (target === undefined || !isSteppedLoadDevice(device)) return drawKw;
  return Math.max(0, drawKw - target.expectedDrawKw);
}

/**
 * The relief this device has still to deliver, by its own meter: its draw above the decided state,
 * except a charger within the mains-voltage allowance of its held rung, which has landed there.
 */
function resolveUndeliveredReliefKw(
  device: PlanInputDevice | undefined,
  target: ShedStepTarget | undefined,
): number {
  const aboveKw = resolveDrawAboveDecidedKw(device, target);
  if (!isReadable(device) || target === undefined || !isSteppedLoadDevice(device)) return aboveKw;
  return aboveKw > resolveLandedRungAllowanceKw(device, target) ? aboveKw : 0;
}

/**
 * How far over its held rung's nameplate a device may draw and still be on that rung. Only an EV
 * charger's ladder is a current, whose draw scales with mains voltage: its rung is the current at
 * 230 V, so at 240 V a landed 14 A step reads 3.36 kW against a 3.22 kW rung. Counted as
 * undelivered, that excess was credited for the whole window whatever the reading did and kept the
 * device from ever counting as delivered. Any other ladder is watts the owner chose, at whatever
 * spacing, so a draw over its rung is a step still to come.
 *
 * Watts alone cannot always tell a landed rung from the rung above: 32 A at 220 V reads 7.04 kW,
 * and 30 A at 240 V reads 7.2 kW. The allowance stays under half the gap to the rung above, so at
 * nominal mains a charger still on that rung is never read as landed. Under low mains it can be;
 * that relief then counts as delivered, which the reading still has to show, and choosing the
 * charger again opens a decision beside it rather than renewing it.
 */
function resolveLandedRungAllowanceKw(device: SteppedPlanInputDevice, target: ShedStepTarget): number {
  if (!device.isEvCharger) return 0;
  const heldKw = resolveSteppedLoadPlanningKw(device, target.stepId);
  if (heldKw <= 0) return 0;
  const ratioKw = target.expectedDrawKw * LANDED_RUNG_OVERDRAW_RATIO;
  const steps = sortSteppedLoadSteps(device.steppedLoadProfile.steps);
  const above = steps[steps.findIndex((step) => step.id === target.stepId) + 1];
  if (above === undefined) return ratioKw;
  const gapKw = resolveSteppedLoadPlanningKw(device, above.id) - heldKw;
  return Math.min(ratioKw, gapKw * (target.expectedDrawKw / heldKw) * LANDED_RUNG_GAP_FRACTION);
}

/**
 * One device's live decisions, oldest first, each with the share of its credit the device's own
 * meter says is still to come. Commands land in the order they were sent, so what is undelivered
 * is the newest decisions' relief; the newest credited one also carries any draw beyond everything
 * credited. A decision that banked nothing has no share of either.
 */
function splitDeviceRelief(
  deviceId: string,
  decisions: readonly ShedLatchDecision[],
  undeliveredKw: number,
): ReliefShare[] {
  const creditedKw = (decision: ShedLatchDecision): number => Math.max(0, decision.creditedKw);
  const totalCreditedKw = sumKw(decisions.map(creditedKw));
  let newestCreditedIndex = -1;
  for (const [index, decision] of decisions.entries()) {
    if (creditedKw(decision) > 0) newestCreditedIndex = index;
  }
  return decisions.map((decision, index) => {
    if (creditedKw(decision) <= 0) return { deviceId, decision, undeliveredKw: 0, deliveredKw: 0 };
    const newerKw = sumKw(decisions.slice(index + 1).map(creditedKw));
    const beyondCreditedKw = index === newestCreditedIndex ? Math.max(0, undeliveredKw - totalCreditedKw) : 0;
    const ownKw = Math.min(creditedKw(decision), Math.max(0, undeliveredKw - newerKw)) + beyondCreditedKw;
    return { deviceId, decision, undeliveredKw: ownKw, deliveredKw: Math.max(0, decision.creditedKw - ownKw) };
  });
}

/** One decision stamp's part of the reading's fall. */
type StampAttribution = {
  /** The share of the stamp's delivered relief the reading has not shown; 0 once it has seen half. */
  readonly unseenShare: number;
  /** The fall the stamp's decisions took. */
  readonly claimedKw: number;
};

const NOTHING_ATTRIBUTED: StampAttribution = { unseenShare: 0, claimedKw: 0 };

/**
 * Per decision stamp, its part of the fall since the latched reading. The fall
 * is laid against the oldest stamp first, and what one stamp's decisions claim,
 * up to what they delivered, is spent; decisions on one stamp were taken on one
 * reading and share it.
 */
function attributeRealisedRelief(
  shares: readonly ReliefShare[],
  realisedKw: number,
): Map<number, StampAttribution> {
  const stamps = [...new Set(shares.map((share) => share.decision.decidedAtMs))].sort((a, b) => a - b);
  const attribution = new Map<number, StampAttribution>();
  let unclaimedKw = Math.max(0, realisedKw);
  for (const stamp of stamps) {
    const deliveredKw = sumKw(shares
      .filter((share) => share.decision.decidedAtMs === stamp)
      .map((share) => share.deliveredKw));
    attribution.set(stamp, {
      unseenShare: resolveUnseenDeliveredShare(deliveredKw, unclaimedKw),
      claimedKw: Math.min(unclaimedKw, deliveredKw),
    });
    unclaimedKw = Math.max(0, unclaimedKw - deliveredKw);
  }
  return attribution;
}

/**
 * The fall the decisions the reading has seen took. A pass that adds nothing
 * lowers its latched reading by this much as it drops them, so the fall they
 * claimed is not laid again against the decisions still standing; each of those
 * keeps exactly the fall it could claim before. Rebasing onto this cycle's
 * reading instead would restate every partly seen credit as a fresh whole, and
 * a fall that arrives in parts would then never reach half of it.
 */
function resolveSeenFallKw(attribution: ReadonlyMap<number, StampAttribution>): number {
  return sumKw([...attribution.values()]
    .filter((stamp) => stamp.unseenShare === 0)
    .map((stamp) => stamp.claimedKw));
}

/** The share of delivered relief the reading has not shown, or 0 once it has seen half. */
function resolveUnseenDeliveredShare(deliveredKw: number, realisedKw: number): number {
  if (deliveredKw <= PENDING_RELIEF_EPSILON_KW) return 0;
  if (realisedKw >= deliveredKw * DELIVERED_RELIEF_SEEN_FRACTION) return 0;
  return Math.min(1, Math.max(0, (deliveredKw - realisedKw) / deliveredKw));
}

function sumByDevice(entries: readonly (readonly [string, number])[]): Map<string, number> {
  return new Map([...groupByDevice(entries)].map(([deviceId, kws]) => [deviceId, sumKw(kws)] as const));
}

function groupByDevice<T>(entries: readonly (readonly [string, T])[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const [deviceId, value] of entries) grouped.set(deviceId, (grouped.get(deviceId) ?? []).concat([value]));
  return grouped;
}

/**
 * The held decisions, re-asserted where they stand: every held device that is
 * still a candidate keeps its shed, and a stepped one stays at the rung it was
 * sent to rather than being re-priced from wherever it now reports. That
 * re-pricing walked an EV charger one rung deeper per held cycle against the
 * same deficit.
 *
 * Bounded by candidacy, as an ordinary cycle is: a device now confirmed off is
 * not a candidate and leaves the set — it needs no off command, and whether it
 * stays off is the restore lane's decision. Its delivered relief is still
 * credited until the reading shows it.
 */
export function holdPendingShedDecision(
  candidates: readonly ShedCandidate[],
  pending: PendingShedRelief,
  reason: DeviceReason,
): Omit<ShedSelection, 'reliefByDevice'> {
  const shedSet = new Set<string>();
  const shedReasons = new Map<string, DeviceReason>();
  const shedStepTargets = new Map<string, string>();
  for (const candidate of candidates) {
    // A held battery stays where its hold puts it: the hold itself persists
    // (`StorageLeverState`) until the restore lane hands it back.
    if (!pending.held.has(candidate.id) || candidate.kind === 'storage') continue;
    shedSet.add(candidate.id);
    shedReasons.set(candidate.id, reason);
    const heldStepId = resolveHeldStepId(candidate, pending.latch);
    if (heldStepId === undefined) continue;
    // A newly imposed ceiling reduces the requested target, not the already
    // banked credit. Further relief is still priced against the latched rung.
    const maximum = candidate.maximumStepId;
    const target = maximum !== undefined && isSteppedLoadDevice(candidate)
      && isSteppedLoadStepBelow(candidate, maximum, heldStepId) ? maximum : heldStepId;
    shedStepTargets.set(candidate.id, target);
  }
  return {
    shedSet, shedReasons, shedStepTargets, storageSetpoints: new Map<string, StorageSetpoint>(),
  };
}

/**
 * The candidates a cycle may still spend on once the pending relief is
 * credited. A held binary or setback device offers nothing more: its whole
 * relief is the decision already credited. A held stepped device can still go
 * deeper, but only for what the held rung leaves: each rung is re-priced net of
 * the draw above the held rung, which the credit has already counted. Pricing
 * it from the meter alone counted those watts twice — the 22:25 charger priced
 * 14 A -> 12 A at 1.9 kW instead of 0.4 kW. A held device that banked nothing (an
 * older command was still unconfirmed when it was taken) is held only: its
 * watts are neither credited nor offered net, and it escalates as such a
 * command always has.
 *
 * A held battery is priced from the setpoint it is held at already
 * (`StorageShedCandidate.baseW`), so what it offers is net by construction.
 *
 * Kept in this cycle's ranking order. The ranking keys a held device on its
 * meter-priced relief, which over-states what is left below its rung; that can
 * only move it ahead of an equal-priority candidate, and what it is then spent
 * for is still sized net.
 */
export function candidatesBeyondPendingRelief(
  candidates: readonly ShedCandidate[],
  pending: PendingShedRelief,
): ShedCandidate[] {
  return candidates.flatMap((candidate): ShedCandidate[] => {
    const heldDecisions = pending.held.get(candidate.id);
    if (heldDecisions === undefined || candidate.kind === 'storage') return [candidate];
    const bankedKw = sumKw(heldDecisions.map((decision) => decision.creditedKw));
    if (candidate.kind !== 'stepped' || bankedKw <= 0) return [];
    const heldStepId = resolveHeldStepId(candidate, pending.latch);
    if (heldStepId === undefined) return [];
    const target = pending.latch.stepTargets.get(candidate.id);
    if (target === undefined) return [];
    const beyond = withReliefBelowHeldStep(candidate, heldStepId, target);
    return beyond === null ? [] : [beyond];
  });
}

/**
 * Where the latch keeps a stepped device: the rung it was sent to, or the
 * device's own step if it already sits lower — re-asserting the decided rung
 * there would be a climb. Undefined for a device the latch gave no rung (a
 * binary, setback, or prepared-binary-off decision).
 */
function resolveHeldStepId(candidate: ShedCandidate, latch: ShedPlanLatch): string | undefined {
  if (candidate.kind !== 'stepped' || !isSteppedLoadDevice(candidate)) return undefined;
  const decidedStepId = latch.stepTargets.get(candidate.id)?.stepId;
  if (decidedStepId === undefined) return undefined;
  return isSteppedLoadStepBelow(candidate, candidate.fromStepId, decidedStepId)
    ? candidate.fromStepId
    : decidedStepId;
}

/**
 * The candidate's relief beyond its held rung, or null when nothing is left.
 * Rungs at or above the held one are dropped; the rest are priced net of the
 * draw above the decided target, with no mains-voltage allowance. EV rungs
 * reuse the latched target's physical scale, including when the step echo has
 * arrived ahead of its power change. A prepared-binary-off
 * candidate (no rungs) keeps its binary off, net the same way. What is left is
 * new relief, so it is banked.
 */
function withReliefBelowHeldStep(
  candidate: SteppedShedCandidate,
  heldStepId: string,
  target: ShedStepTarget,
): SteppedShedCandidate | null {
  if (!isSteppedLoadDevice(candidate)) return null;
  const aboveDecidedKw = resolveDrawAboveDecidedKw(candidate, target);
  if (candidate.rungs.length === 0) {
    const offReliefKw = candidate.effectivePower - aboveDecidedKw;
    if (offReliefKw <= 0) return null;
    return { ...candidate, effectivePower: offReliefKw, unconfirmedRelief: false };
  }
  const rungs = candidate.rungs
    .filter((rung) => isSteppedLoadStepBelow(candidate, rung.toStepId, heldStepId))
    .map((rung) => ({
      toStepId: rung.toStepId,
      reliefKw: candidate.isEvCharger
        ? Math.min(candidate.currentDrawKw, target.expectedDrawKw) - scaleSteppedDescentTargetKw(
          candidate.steppedLoadProfile,
          resolveSteppedLoadPlanningKw(candidate, rung.toStepId),
          target.expectedDrawKw,
          resolveSteppedLoadPlanningKw(candidate, target.stepId),
        )
        : rung.reliefKw - aboveDecidedKw,
    }))
    .filter((rung) => rung.reliefKw > 0);
  const deepest = chooseShedRung(rungs, Number.POSITIVE_INFINITY);
  if (deepest === null) return null;
  return {
    ...candidate,
    fromStepId: heldStepId,
    rungs,
    effectivePower: deepest.reliefKw,
    unconfirmedRelief: false,
  };
}

/**
 * The latch a shed leaves behind: `chosen` is what this cycle newly decided,
 * `carried` the held decisions still in their window. A carried decision keeps
 * its own stamp — a later shed must not extend an earlier one's credit — and the
 * credit still outstanding against `powerW`. A device chosen this cycle gets a
 * decision of its own, stamped now, for what it freed, unless it was held and
 * has not delivered what it was already asked for: then the new relief is added
 * to its newest decision on that decision's stamp, so a stuck command is never
 * renewed however often it is deepened. A device given a new decision was
 * priced from its meter, which already counts every watt its earlier decisions
 * have not yet removed, so those keep only relief already off the device: a
 * charger whose expired step never landed, chosen again, must not have that
 * step's watts credited twice. A carried device keeps its rung, so its
 * undelivered relief is still measured against it while it is no longer a
 * candidate (a charger parked at its floor); a device chosen again takes the new
 * rung, or none for a binary off.
 */
export function latchShedDecision(
  chosen: ShedSelection,
  carried: PendingShedRelief | null,
  powerW: number,
  nowTs: number,
  devices: readonly PlanInputDevice[],
): ShedPlanLatch {
  const rebased = carried?.rebased ?? new Map<string, readonly RebasedDecision[]>();
  const decisions = new Map<string, readonly ShedLatchDecision[]>([...rebased].map(([deviceId, standing]) => [
    deviceId, standing.map(({ kind, decidedAtMs, creditedKw }) => ({ kind, decidedAtMs, creditedKw })),
  ] as const));
  // A battery chosen is latched like a shed device: its stopped charge is what it banked.
  for (const [deviceId, relief] of chosen.reliefByDevice) {
    const standing = decisions.get(deviceId) ?? [];
    decisions.set(deviceId, extendShedHistory(deviceId, standing, relief, carried, nowTs));
  }
  return { powerW, decisions, stepTargets: latchSteppedShedTargets(chosen, carried, devices) };
}

/** One device's new decision preserves the stamps and claims its earlier actions still own. */
function extendShedHistory(
  deviceId: string,
  standing: readonly ShedLatchDecision[],
  relief: ShedRelief,
  carried: PendingShedRelief | null,
  nowTs: number,
): readonly ShedLatchDecision[] {
  const newest = standing[standing.length - 1];
  const newKw = relief.creditedKw;
  // A zero-credit reassertion cannot renew or erase a withdrawn claim.
  if (newest?.kind === 'withdrawn_demand' && relief.kind === 'demand' && newKw === 0) return standing;
  const stillUndelivered = (carried?.undeliveredKwByDevice.get(deviceId) ?? 0) > PENDING_RELIEF_EPSILON_KW;
  const offDevice = (carried?.rebased.get(deviceId) ?? [])
    .map(({ kind, decidedAtMs, unshownDeliveredKw }) => ({ kind, decidedAtMs, creditedKw: unshownDeliveredKw }))
    .filter((decision) => decision.creditedKw > PENDING_RELIEF_EPSILON_KW);
  const carriedHistory = relief.kind === 'demand' && newKw === 0
    ? standing.filter((decision) => decision.kind === 'withdrawn_demand').concat(
      offDevice.filter((decision) => decision.kind !== 'withdrawn_demand'),
    )
    : offDevice;
  if (newest !== undefined && newest.kind === relief.kind && stillUndelivered) {
    return standing.slice(0, -1).concat([{
      kind: relief.kind, decidedAtMs: newest.decidedAtMs, creditedKw: newest.creditedKw + newKw,
    }]);
  }
  return carriedHistory.concat([{ kind: relief.kind, creditedKw: newKw, decidedAtMs: nowTs }]);
}

/** Retain the physical estimate separately from later telemetry of the selected rung. */
function latchSteppedShedTargets(
  chosen: ShedSelection,
  carried: PendingShedRelief | null,
  devices: readonly PlanInputDevice[],
): ReadonlyMap<string, ShedStepTarget> {
  const stepTargets = new Map(carried?.retained.stepTargets ?? []);
  for (const deviceId of chosen.shedSet) {
    if (!chosen.shedStepTargets.has(deviceId)) stepTargets.delete(deviceId);
  }
  const steppedDevices = devices.filter(
    (device): device is SteppedPlanInputDevice & MeteredPlanInputDevice => (
      isMeteredPlanDevice(device) && isSteppedLoadDevice(device)
    ),
  );
  for (const device of steppedDevices) {
    const stepId = chosen.shedStepTargets.get(device.id);
    if (stepId === undefined) continue;
    const previous = carried?.held.has(device.id) ? carried.latch.stepTargets.get(device.id) : undefined;
    const targetNameplateKw = resolveSteppedLoadPlanningKw(device, stepId);
    const expectedDrawKw = device.isEvCharger
      ? scaleSteppedDescentTargetKw(
        device.steppedLoadProfile,
        targetNameplateKw,
        previous?.expectedDrawKw ?? device.currentDrawKw,
        resolveSteppedLoadPlanningKw(device, previous?.stepId ?? device.selectedStepId),
      )
      : targetNameplateKw;
    stepTargets.set(device.id, { stepId, expectedDrawKw });
  }
  return stepTargets;
}

function sumKw(values: readonly number[]): number {
  return values.reduce((total, kw) => total + kw, 0);
}
