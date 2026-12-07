/**
 * The storage lane: converges a newly built plan's home-battery decisions
 * (`StorageDecision`, decided by `lib/plan/battery/storageRelief.ts`) and
 * verifies the battery follows them. Main only: a meter area builds no lane
 * (`StorageLaneBinding`, `NO_STORAGE_LANE`).
 *
 * - **Claim.** `admitClaim` answers before every `storage_power`: the owner
 *   records the claim value the battery holds before the first one. The write
 *   goes through Main's fenced plan actuator, like every other plan write, and
 *   is dispatched after the plan's shed writes, so a slow cloud battery never
 *   delays a shed.
 * - **Drift.** A setpoint has work only until it is sent; a release only while
 *   the claim is held and no hand-back is running, backing off or stopped. A
 *   write the battery or Homey refused is judged like an unanswered setpoint,
 *   never resent every rebuild, unless the owner reads a rejected claim as the
 *   battery's app refusing control: then it only watches the battery, and the
 *   lane has no lever on it.
 * - **Keep-alive.** A setpoint the battery's app lets run out on its own
 *   countdown or policy (`keepAliveFor` it reads `resend`, a battery driven
 *   through its app's actions) is sent again every `everyMs` while the
 *   plan keeps deciding it: a re-send is drift like an unsent setpoint. It
 *   lives here rather than in a transport timer on purpose. A re-send is a
 *   control write, so it goes through the owner's admission and Main's fenced
 *   actuator like every setpoint: a battery PELS should no longer hold (Managed
 *   off, the fence closed, capacity simulation, the hand-back running) is never
 *   kept alive below the seam. And it follows the plan: when the meter goes
 *   silent the plan rebuilds no more, nothing is re-sent, and the app's own
 *   countdown hands the battery back even if PELS's hand-back cannot reach it.
 *   A re-send keeps the setpoint's verification where it is: it is the same
 *   command, not a new one to judge. One that fails is tried again
 *   `KEEP_ALIVE_RETRY_MS` later rather than a whole interval later, so with
 *   re-sends at a third of the app's countdown, a failed one still has
 *   several tries before the countdown runs out.
 * - **Holding back.** Batteries answer a setpoint after half a minute or
 *   more, and the plan follows a meter that moves every few seconds, so a
 *   battery sent every new decision is sent setpoints it never gets to
 *   answer. A setpoint that raises grid import (less discharge or more charge
 *   than the one in force) is held back: it waits until the one in
 *   force has its verdict or its confirmation window ends
 *   (`CONTROL_COMMAND_CONFIRMATION_MS`), so a battery that stops short is
 *   judged and its ceiling learned rather than its setpoint replaced first.
 *   One that turns the battery back, a discharge stopped or a charge started
 *   right after the one in force
 *   started a discharge or stopped a charge, also waits until that one has
 *   held for `DIRECTION_DWELL_MS`. A setpoint within the setpoint tolerance
 *   (`storageSetpointToleranceW`) of the one in force, on the same side of
 *   0 W, is the same command: it is not sent, either way, before the next
 *   keep-alive. Any other setpoint that lowers grid import goes at once:
 *   shedding credits a discharge increase before the battery delivers it, so
 *   one held back would be credit for a command never sent. A price
 *   schedule's setpoints (`scheduleAuthority`) keep their timing, the
 *   schedule's leases bound them. The plan keeps deciding a held setpoint and
 *   it goes out when due.
 * - **Pacing.** A battery whose app asks for few control writes (`pacing` reads
 *   `paced`) also takes a setpoint that raises grid import only once its
 *   interval has passed since the last setpoint sent, and any new setpoint
 *   only once its minimum interval has passed since the last command. After a
 *   failed write, every battery waits out the retry delay before a new
 *   setpoint too, so an app that stopped answering is not sent one write per
 *   plan. The first setpoint and a release are never held back.
 * - **Release.** A release decision hands the battery back through its owner
 *   (`releaseClaim`), which restores the claim value it recorded. Capacity
 *   simulation dispatches nothing, and the planner decides nothing for a
 *   battery then; the owner hands a held one back itself.
 * - **Verification** (`syncStorageCommands`, once per plan reading, modelled on
 *   `targetPowerCommandLifecycle.ts`). Homey dates a battery's report only when
 *   its value changes, and batteries report anywhere from every few seconds to
 *   every few minutes, so a report's age is no evidence. A setpoint is
 *   confirmed by any report within the setpoint tolerance
 *   (`storageSetpointToleranceW`), charge and discharge alike, including the
 *   one it went out against when the battery already showed it. Any other
 *   verdict needs the battery's answer: a report dated at least
 *   `VERIFICATION_RESPONSE_WAIT_MS` after the setpoint went out. A setpoint
 *   with no answer by `VERIFICATION_MAX_WAIT_MS` gets no verdict: the battery
 *   stays held and nothing is learned. Past the window, an INCREASE in
 *   discharge that moved but stopped short teaches the delivery ceiling, as
 *   does one that starts at the last plateau or at a discharge it already
 *   delivers and gets no further; an increase in charge that stops short, moved
 *   or not, teaches the charge ceiling (a full battery stops charging, which is
 *   its own limit and no verdict); a step toward 0 W that stops short teaches
 *   nothing. A discharge with no movement from rest is `not_responding`, and the plan
 *   hands the battery back. A setpoint too small to tell from noise, or from
 *   a minimum the battery may have and does not
 *   declare, gives no verdict at all. A battery whose claim no longer reads
 *   Homey's after the window was taken by someone else: it is judged not
 *   responding rather than claimed back. A battery the owner handed back (opt
 *   out) is simply forgotten, never judged.
 * - **Sign.** After a followed step in which the battery's own power moved at
 *   least 1 kW, either way, the whole-home meter's move, less the move of the
 *   managed devices' own metered draw, is compared with the battery's. A
 *   reading within `SIGN_CHECK_ACTION_QUIET_MS` of PELS's own shed or restore is
 *   no evidence. Two readings in a row decide a step; three inverted steps, one
 *   of them toward charge (a step down in discharge, or a charge increase), mark
 *   the battery `sign_inverted`, and each is logged with its evidence. Peer apps
 *   drove batteries with a silently inverted sign for months.
 *
 * The verdicts are the battery owner's (`lib/battery/batteryVerification.ts`);
 * this lane writes them through the owner's port and reads them back through
 * `readControl`, so the planner input and this lane read one answer.
 */
import { BatteryPriceDispatch } from './batteryPriceDispatch';
import type { Actuator } from '../actuator/deviceActuator';
import { getLogger } from '../logging/logger';
import { CONTROL_COMMAND_CONFIRMATION_MS } from '../ports/controlCommandConfirmation';
import type {
  BatteryCommandKeepAlive, BatteryControlOwner, BatteryLeverRead, BatterySetpointOutcome,
} from '../ports/batteryControlOwner';
import type { HomeBatteryPowerObservation } from '../../packages/contracts/src/types';
import { hasObservedMeasuredPower } from '../../packages/shared-domain/src/measuredPowerObservedState';
import { resolveLatchedMeterReading, type LatchedMeterReading } from '../power/lastTotalPower';
import type { PowerTrackerState } from '../power/tracker';
import type { ExecutorDeviceReadDeps } from './executorDeviceRead';
import {
  STORAGE_SETPOINT_ANSWER_WAIT_MS, storageSetpointToleranceW,
  type StorageDecidedDevice,
  type StorageDecision,
  type StorageReleaseIntent,
} from '../planContract/storageDecision';
import { normalizeError } from '../utils/errorUtils';
import {
  isCommandSpacingMet, logSetpointHeld, resolveExportTurnAtMs, resolveSetpointHold, type SetpointHold,
} from './batteryCommandHold';
import {
  afterFailedSend, hasSetpointProgress, isKeepAlive, isResendDue, nextKeepAliveAtMs, NO_FAILED_SEND, sendRetry,
  type FailedSendRetry, type SentBatterySetpoint,
} from './batteryCommandRetry';

const logger = getLogger('executor/battery');

/**
 * How long a setpoint waits for the battery to answer, ms: past it, a setpoint
 * with no report dated after `VERIFICATION_RESPONSE_WAIT_MS` gets no verdict.
 */
export const VERIFICATION_MAX_WAIT_MS = 5 * 60 * 1000;
/**
 * A report dated at least this long after a setpoint went out is the battery's
 * answer to it, ms (`STORAGE_SETPOINT_ANSWER_WAIT_MS`). An earlier one may
 * predate the battery's response, so it can confirm a setpoint it already
 * shows but never teach a ceiling or judge the battery not responding.
 */
export const VERIFICATION_RESPONSE_WAIT_MS = STORAGE_SETPOINT_ANSWER_WAIT_MS;
/** Below this, a setpoint may sit under a minimum power the battery does not declare: no verdict. */
const NO_VERDICT_BELOW_W = 500;
/** A followed step that moved the battery at least this much, W, is big enough to check the sign against the meter. */
const SIGN_CHECK_MIN_STEP_W = 1000;
/** A meter move smaller than this share of the battery's says nothing about the sign. */
const SIGN_CHECK_MIN_METER_SHARE = 0.5;
/** Meter readings one setpoint may spend on the sign check before it is left to the next. */
const SIGN_CHECK_MAX_SAMPLES = 6;
/** A reading this close after PELS's own shed or restore says nothing about the battery. */
export const SIGN_CHECK_ACTION_QUIET_MS = 30 * 1000;
/** Inverted steps, one of them toward charge, before a battery is marked `sign_inverted`. */
const SIGN_INVERTED_STEPS_REQUIRED = 3;

type SetpointLever = Extract<BatteryLeverRead, { kind: 'setpoint' }>;
type SetpointDecision = Extract<StorageDecision, { kind: 'setpoint' }>;

/** Did the meter move the way the battery says its own power moved? `none` when it moved too little to say. */
type SignSample = 'agrees' | 'inverted' | 'none';

/**
 * What a setpoint's sign is checked against: the whole-home meter and the
 * managed devices' metered draw when it went out, W, and the last meter
 * reading the check has looked at.
 */
type SignBaseline = { meterW: number; managedW: number; lastAtMs: number };

/**
 * Where a setpoint is in its verification: waiting for its verdict, a followed
 * step sampling its sign against the meter, or `done` (judged, and its sign
 * checked or not worth checking). A setpoint sent with no meter reading
 * latched has no baseline, and its sign goes unchecked.
 */
type CommandPhase =
  | { kind: 'pending'; baseline: SignBaseline | 'unavailable' }
  | { kind: 'sign_check'; baseline: SignBaseline; lastSample: SignSample; samples: number }
  | { kind: 'done' };

type SignCheckPhase = Extract<CommandPhase, { kind: 'sign_check' }>;

const DONE: CommandPhase = { kind: 'done' };

/** One setpoint the lane sent and what it has shown so far. */
type StorageCommandRecord = FailedSendRetry & SentBatterySetpoint & {
  /**
   * When this setpoint is next due to be sent again (`keepAliveFor` it is `resend`): an
   * interval after its last send, or `KEEP_ALIVE_RETRY_MS` after a re-send
   * that failed. Never due for a battery that holds a setpoint until the next.
   */
  keepAliveDueAtMs: number;
  /** First unanswered send: replacement decisions cannot postpone failure forever. */
  unansweredSinceMs: number;
  /** When the last command for this setpoint went out, a keep-alive included. */
  lastCommandAtMs: number;
  /** Whether a price schedule decided it (`scheduleAuthority`): its timing is the schedule's. */
  scheduled: boolean;
  /** When the battery last turned toward export, so turning back waits for `DIRECTION_DWELL_MS`. */
  exportTurnAtMs?: number;
  /** The decided setpoint last held back behind this one, already logged; null when none was. */
  heldSetpointW: number | null;
  phase: CommandPhase;
};

/**
 * What a setpoint showed: the battery `followed` it (reached it, or plateaued
 * on an increase), showed nothing either way (`inconclusive`), or did not
 * answer it (`unanswered`, judged not responding).
 */
type SetpointVerdict = 'followed' | 'inconclusive' | 'unanswered';

/** What this run's sign checks have shown about a battery: confirmed once, or inverted steps so far. */
type SignEvidence = { kind: 'confirmed' } | { kind: 'inverted'; invertedSteps: number; stepDownSeen: boolean };

const NO_INVERTED_STEPS = { kind: 'inverted', invertedSteps: 0, stepDownSeen: false } as const;

/**
 * What PELS did to the managed loads, as the sign check reads it: the plan's
 * execution-owned actuation record (`lib/executor/actuationRecord.ts`).
 */
export type LoadActuationHistory = {
  /** Whether PELS shed or restored any device at or after this time. */
  hasShedOrRestoreSince(sinceMs: number): boolean;
};

/** The managed devices' own metered draw, W: everything metered but a battery or panel. */
const readManagedDrawW = (devices: ExecutorDeviceReadDeps): number => (
  devices.getDeviceConfigurations().reduce((totalW, configuration) => {
    if (configuration.isBatteryOrSolar) return totalW;
    const observed = devices.getObservedState(configuration.id);
    return observed !== undefined && hasObservedMeasuredPower(observed)
      ? totalW + observed.measuredPowerKw * 1000
      : totalW;
  }, 0)
);

/** What the plan executor asks of a home's storage lane. */
export type StorageLane = Pick<BatteryExecutor,
  'apply' | 'hasDrift' | 'sync' | 'releaseAbsent' | 'hasReleaseDrift' | 'readStorageClaimHeld'>;

/** A meter area's lane: it plans no battery, so its plans carry no storage decision to converge. */
export const NO_STORAGE_LANE: StorageLane = {
  apply: async () => false,
  hasDrift: () => false,
  sync: () => undefined,
  releaseAbsent: async () => false,
  hasReleaseDrift: () => false,
  readStorageClaimHeld: () => false,
};

const isBlockedVerdict = (control: SetpointLever): boolean => (
  control.verdict === 'not_responding' || control.verdict === 'sign_inverted'
);

/**
 * How soon a write that failed is tried again: a keep-alive at most its own
 * re-send interval, any other setpoint first, then doubling (`afterFailedSend`).
 */
export const KEEP_ALIVE_RETRY_MS = 20_000;

const resolveSignSample = (batteryDeltaW: number, meterDeltaW: number): SignSample => {
  if (Math.abs(meterDeltaW) < Math.abs(batteryDeltaW) * SIGN_CHECK_MIN_METER_SHARE) return 'none';
  return Math.sign(meterDeltaW) === Math.sign(batteryDeltaW) ? 'agrees' : 'inverted';
};

export class BatteryExecutor {
  private readonly priceDispatch: BatteryPriceDispatch;
  private readonly commands = new Map<string, StorageCommandRecord>();
  private readonly signEvidence = new Map<string, SignEvidence>();

  /**
   * @param owner Main's battery control owner.
   * @param actuator Main's fenced plan actuator.
   * @param devices The executor's device reads: the battery's own signed power
   *   from the observer's record, and the managed devices' metered draw, whose
   *   move the sign check discounts.
   * @param getPowerTracker This home's whole-home meter.
   * @param loadActuations What PELS did to the managed loads.
   * @param recordRestore A hand-back the restore lane decided (`restored`) went
   *   out: stamp the restore clocks, as a confirmed load restore does. Only on
   *   a hand-back the owner actually made: one it declined restored nothing.
   */
  constructor(
    private readonly owner: BatteryControlOwner,
    private readonly actuator: Actuator,
    private readonly devices: ExecutorDeviceReadDeps,
    private readonly getPowerTracker: () => PowerTrackerState,
    private readonly loadActuations: LoadActuationHistory,
    private readonly recordRestore: (deviceId: string, name: string, nowMs: number) => void,
  ) { this.priceDispatch = new BatteryPriceDispatch(owner, devices); }

  readStorageClaimHeld(deviceId: string): boolean | null {
    return this.owner.readStorageClaimHeld(deviceId);
  }

  /** The battery's own signed power, from the observer's record. */
  private readBatteryPower(deviceId: string): HomeBatteryPowerObservation | undefined {
    return this.devices.getObservedState(deviceId)?.batteryPower;
  }

  /** Converge one decision. True when a write or hand-back was requested. */
  async apply(device: StorageDecidedDevice): Promise<boolean> {
    const decision = device.storageDecision;
    // A released battery has no setpoint left to judge.
    if (decision.kind === 'release') this.commands.delete(device.id);
    const control = this.resolveDrift(device);
    if (control === 'no_drift') {
      this.recordConvergedRestore(device);
      return false;
    }
    if (decision.kind === 'setpoint' && control.needsAdoption
      && control.response.kind === 'follows_meter' && control.claimHeld
      && control.response.reportsSetpoint(decision.setpointW)) {
      this.owner.admitClaim(device.id);
      return false;
    }
    return decision.kind === 'release'
      ? this.release(device, decision)
      : this.sendSetpoint(device, decision, control);
  }

  private recordConvergedRestore(device: StorageDecidedDevice): void {
    const decision = device.storageDecision;
    if (decision.kind !== 'setpoint' || !decision.restored
      || this.commands.get(device.id)?.setpointW !== decision.setpointW) return;
    const control = this.owner.readControl(device.id);
    if (control.kind === 'setpoint' && control.claimHeld && !control.handBackDeferred
      && control.admissible && !isBlockedVerdict(control)) {
      this.recordRestore(device.id, device.name, Date.now());
    }
  }

  hasReleaseDrift(intent: StorageReleaseIntent): boolean {
    const control = this.owner.readControl(intent.deviceId);
    // An unobserved binding still needs to transfer recovery to the owner.
    return control.kind === 'none' || (control.claimHeld && !control.handBackDeferred);
  }

  async releaseAbsent(intent: StorageReleaseIntent): Promise<boolean> {
    this.commands.delete(intent.deviceId);
    return await this.owner.releaseClaim(intent.deviceId, intent.reason) === 'released';
  }

  /** Whether this decision has a write or a hand-back due. */
  hasDrift(device: StorageDecidedDevice): boolean {
    return this.resolveDrift(device) !== 'no_drift';
  }

  /**
   * Judge every setpoint in flight against the battery's own power, then its
   * sign against the meter. Run once per plan reading, before the build, so
   * the build reads this reading's verdicts.
   */
  sync(nowMs: number): void {
    for (const [deviceId, recorded] of this.commands) {
      const control = this.owner.readControl(deviceId);
      // Handed back (an opt-out, a hand-back of the owner's own): nothing to judge.
      if (control.kind === 'none' || !control.claimHeld) {
        this.commands.delete(deviceId);
        continue;
      }
      if (control.response.kind === 'follows_meter') {
        this.settleMeterMode(deviceId, recorded, control, control.response, nowMs);
        continue;
      }
      const power = this.readBatteryPower(deviceId);
      if (power === undefined) continue;
      const record = recorded.phase.kind === 'pending' ? this.settle(deviceId, recorded, power, nowMs) : recorded;
      if (record === 'unanswered' || record.phase.kind === 'pending') continue;
      if (this.isClaimLost(deviceId, record, control, nowMs)) continue;
      if (record.phase.kind === 'sign_check') this.sampleSign(deviceId, record, record.phase, power);
    }
  }

  /**
   * The battery's lever when this decision has work: a setpoint only until it
   * is sent, only to a battery PELS may claim, and never to one judged not
   * responding or sign-inverted; a
   * release only while the claim is held and no hand-back is running, backing
   * off or stopped.
   */
  private resolveDrift(device: StorageDecidedDevice): SetpointLever | 'no_drift' {
    const control = this.owner.readControl(device.id);
    if (control.kind === 'none') return 'no_drift';
    const decision = device.storageDecision;
    if (decision.kind === 'release') return control.claimHeld && !control.handBackDeferred ? control : 'no_drift';
    if (!control.admissible || isBlockedVerdict(control)) return 'no_drift';
    // A battery that follows the meter answers a setpoint with a mode, not a
    // power: a new setpoint whose mode it already reports, while PELS holds its
    // claim, is the state it is in, and writing it again is not a command.
    if (control.response.kind === 'follows_meter' && control.claimHeld && !control.needsAdoption
      && control.response.reportsSetpoint(decision.setpointW)) return 'no_drift';
    const record = this.commands.get(device.id);
    if (record === undefined) return control;
    return this.hasRecordedDrift(device, record, decision, control) ? control : 'no_drift';
  }

  /**
   * A setpoint in force drifts when the decision moved past what holds it
   * back, or its keep-alive is due. A decision within its tolerance goes out
   * only with that keep-alive.
   */
  private hasRecordedDrift(
    device: StorageDecidedDevice, record: StorageCommandRecord, decision: SetpointDecision, control: SetpointLever,
  ): boolean {
    const nowMs = Date.now();
    const resendDue = (): boolean => control.claimHeld && isResendDue(record, control.keepAliveFor, nowMs)
      && isCommandSpacingMet(record, control.pacing, nowMs);
    if (record.setpointW === decision.setpointW) return resendDue();
    const hold = resolveSetpointHold(record, decision, control.pacing, nowMs);
    if (hold.kind === 'send') return true;
    if (hold.kind === 'within_tolerance') return resendDue();
    this.noteHold(device, record, decision.setpointW, hold);
    return false;
  }

  /**
   * Say that a decided setpoint is held back, once per held setpoint: the plan
   * keeps deciding it every cycle until it is due. The next command sent
   * starts a new record, which has held nothing yet.
   */
  private noteHold(
    device: StorageDecidedDevice,
    record: StorageCommandRecord,
    setpointW: number,
    hold: Extract<SetpointHold, { kind: 'held' }>,
  ): void {
    if (record.heldSetpointW === setpointW) return;
    this.commands.set(device.id, { ...record, heldSetpointW: setpointW });
    logSetpointHeld(device, record.setpointW, setpointW, hold);
  }

  private async sendSetpoint(
    device: StorageDecidedDevice,
    decision: SetpointDecision,
    control: SetpointLever,
  ): Promise<boolean> {
    const power = this.readBatteryPower(device.id);
    if (power === undefined) return false;
    const keepAlive = isKeepAlive(this.commands.get(device.id), decision.setpointW);
    try {
      const outcome = await this.owner.dispatchSetpoint(device.id, async (controlBinding) => {
        const baseline = this.readBatteryPower(device.id);
        if (baseline === undefined) return 'skipped';
        const sentAtMs = Date.now();
        const grant = this.priceDispatch.reserve(device.id, decision, control, this.commands.get(device.id), sentAtMs);
        if (!grant) return 'skipped';
        if (keepAlive) this.recordKeepAlive(device.id, nextKeepAliveAtMs(grant.keepAlive, sentAtMs), sentAtMs);
        else this.recordSent(device.id, decision, baseline, sentAtMs, grant.keepAlive);
        const sent = await this.priceDispatch.run(device.id, decision, () => this.actuator.apply({
          kind: 'storage_power', deviceId: device.id, setpointW: decision.setpointW, control: controlBinding,
          ...(grant.validUntilMs === undefined ? {} : { validUntilMs: grant.validUntilMs }),
        }));
        if (!sent.requested && sent.reason === 'claim_rejected') {
          return { kind: sent.reason, errorMessage: sent.errorMessage };
        }
        if (!sent.requested || sent.kind !== 'storage_power') return 'skipped';
        this.priceDispatch.acknowledge(device.id, decision, sent.leaseEndsAtMs);
        const record = this.commands.get(device.id);
        if (record) this.commands.set(device.id, { ...record, setpointW: sent.requestedSetpointW, ...NO_FAILED_SEND });
        return sent.requestedSetpointW;
      });
      if (outcome.status === 'refused') {
        logger.info({
          event: 'battery_storage_claim_refused', deviceId: device.id, deviceName: device.name, reason: outcome.reason,
        });
        return false;
      }
      if (outcome.status === 'claim_rejected') {
        this.recordClaimRejected(device, decision, outcome);
        return false;
      }
      if (outcome.setpointW === 'skipped') {
        this.commands.delete(device.id);
        return false;
      }
      logger.info({
        event: 'battery_storage_setpoint_sent', deviceId: device.id, deviceName: device.name,
        setpointW: outcome.setpointW, observedPowerW: power.signedW, verdict: control.verdict,
        ...(keepAlive ? { keepAlive: true } : {}),
      });
      // A keep-alive re-sends a restore already recorded when it first went out.
      if (decision.restored && !keepAlive) this.recordRestore(device.id, device.name, Date.now());
      return true;
    } catch (error) {
      // Keep a rejected send's baseline: verification bounds retries rather
      // than issuing the same rejected write on every meter reading. A failed
      // keep-alive is tried again soon: the app's countdown keeps running.
      this.recordFailedSend(device.id, Date.now(), keepAlive ? control.keepAliveFor(decision.setpointW) : undefined);
      logger.warn({
        event: 'battery_storage_setpoint_failed', deviceId: device.id, deviceName: device.name,
        setpointW: decision.setpointW, err: normalizeError(error),
      });
      return false;
    }
  }

  /**
   * The battery's app rejected the claim, so no setpoint went out. A battery
   * its owner now only watches has nothing left to judge (the owner logged
   * it). Any other keeps the baseline, as a rejected setpoint does, so
   * verification judges it unanswered and bounds the retries.
   */
  private recordClaimRejected(
    device: StorageDecidedDevice,
    decision: SetpointDecision,
    outcome: Extract<BatterySetpointOutcome, { status: 'claim_rejected' }>,
  ): void {
    if (outcome.effect === 'watch_only') {
      this.commands.delete(device.id);
      return;
    }
    logger.warn({
      event: 'battery_storage_setpoint_failed', deviceId: device.id, deviceName: device.name,
      setpointW: decision.setpointW, failedWrite: 'claim', err: normalizeError(outcome.errorMessage),
    });
  }

  /** A write that failed: send the same setpoint again soon, whatever the battery reports. */
  private recordFailedSend(deviceId: string, nowMs: number, keepAlive?: BatteryCommandKeepAlive): void {
    const record = this.commands.get(deviceId);
    if (!record) return;
    const due = keepAlive ? nextKeepAliveAtMs(keepAlive, nowMs, KEEP_ALIVE_RETRY_MS) : record.keepAliveDueAtMs;
    this.commands.set(deviceId, { ...record, keepAliveDueAtMs: due, ...afterFailedSend(record, nowMs) });
  }

  /**
   * A keep-alive re-send of the setpoint in force: only when it is next due
   * moves, set before the write so a re-send still running is not sent again
   * at the next rebuild, and brought forward when it failed. Its verification
   * stays.
   */
  private recordKeepAlive(deviceId: string, dueAtMs: number, nowMs: number): void {
    const record = this.commands.get(deviceId);
    if (record !== undefined) {
      this.commands.set(deviceId, { ...record, keepAliveDueAtMs: dueAtMs, lastCommandAtMs: nowMs });
    }
  }

  /** The whole-home meter's latched reading, or `unavailable` when none is latched. */
  private readMeter(): LatchedMeterReading | 'unavailable' {
    return resolveLatchedMeterReading(this.getPowerTracker()) ?? 'unavailable';
  }

  /**
   * Capture the battery, meter and managed draw before dispatch. Each replacement
   * gets its own settling window; the first unanswered send bounds the total wait.
   */
  private recordSent(
    deviceId: string,
    decision: SetpointDecision,
    power: HomeBatteryPowerObservation,
    nowMs: number,
    keepAlive: BatteryCommandKeepAlive,
  ): void {
    const meter = this.readMeter();
    const unanswered = this.commands.get(deviceId);
    this.commands.set(deviceId, {
      setpointW: decision.setpointW,
      stepW: decision.stepW,
      issuedAtMs: nowMs,
      lastCommandAtMs: nowMs,
      scheduled: decision.scheduleAuthority !== undefined,
      exportTurnAtMs: resolveExportTurnAtMs(unanswered, decision.setpointW, nowMs),
      keepAliveDueAtMs: nextKeepAliveAtMs(keepAlive, nowMs),
      unansweredSinceMs: unanswered?.phase.kind === 'pending' && !hasSetpointProgress(unanswered, power)
        ? unanswered.unansweredSinceMs : nowMs,
      ...sendRetry(unanswered),
      startSignedW: power.signedW,
      heldSetpointW: null,
      phase: {
        kind: 'pending',
        baseline: meter === 'unavailable'
          ? meter
          : { meterW: meter.powerW, managedW: readManagedDrawW(this.devices), lastAtMs: meter.atMs },
      },
    });
  }

  private async release(
    device: StorageDecidedDevice,
    decision: Extract<StorageDecision, { kind: 'release' }>,
  ): Promise<boolean> {
    if (await this.owner.releaseClaim(device.id, decision.reason) !== 'released') return false;
    logger.info({
      event: 'battery_storage_released', deviceId: device.id, deviceName: device.name, reason: decision.reason,
    });
    if (decision.reason === 'restored') this.recordRestore(device.id, device.name, Date.now());
    return true;
  }

  /**
   * A meter-following battery's command is judged by the mode it reports, never
   * by its power: in its mode it covers whatever the house imports or exports,
   * so its power teaches no ceiling, and a battery with nothing to cover is
   * idle, not unresponsive. The command landed once the battery reports the
   * mode it maps to. Past the confirmation window without it, a battery that
   * left PELS's modes was taken over (`isClaimLost`); one still in another of
   * PELS's modes did not take the command (its app may drop a change made too
   * soon after the last), and the command goes out again at the next rebuild.
   */
  private settleMeterMode(
    deviceId: string,
    record: StorageCommandRecord,
    control: SetpointLever,
    response: Extract<SetpointLever['response'], { kind: 'follows_meter' }>,
    nowMs: number,
  ): void {
    if (record.phase.kind === 'pending' && response.reportsSetpoint(record.setpointW)) {
      this.commands.set(deviceId, { ...record, phase: DONE });
      logger.info({
        event: 'battery_storage_mode_confirmed', deviceId, setpointW: record.setpointW,
        elapsedMs: nowMs - record.issuedAtMs,
      });
      return;
    }
    if (this.isClaimLost(deviceId, record, control, nowMs)) return;
    if (record.phase.kind !== 'pending' || nowMs - record.issuedAtMs < CONTROL_COMMAND_CONFIRMATION_MS) return;
    this.commands.delete(deviceId);
    logger.info({ event: 'battery_storage_mode_unconfirmed', deviceId, setpointW: record.setpointW });
  }

  /**
   * Settle a pending setpoint once the battery reached it or its window is
   * over: the record as it stands now, or `unanswered` once it was judged so
   * and dropped.
   */
  private settle(
    deviceId: string,
    record: StorageCommandRecord,
    power: HomeBatteryPowerObservation,
    nowMs: number,
  ): StorageCommandRecord | 'unanswered' {
    const toleranceW = storageSetpointToleranceW(record.setpointW, record.stepW);
    const answered = power.observedAtMs >= record.issuedAtMs + VERIFICATION_RESPONSE_WAIT_MS;
    const elapsedMs = nowMs - record.issuedAtMs;
    const reached = Math.abs(power.signedW - record.setpointW) <= toleranceW;
    const unansweredOver = nowMs - record.unansweredSinceMs >= VERIFICATION_MAX_WAIT_MS;
    const windowOver = answered
      && (elapsedMs >= CONTROL_COMMAND_CONFIRMATION_MS || (unansweredOver && !hasSetpointProgress(record, power)));
    const noAnswer = unansweredOver && !answered;
    if (!reached && !windowOver && !noAnswer) return record;
    const tooSmall = Math.abs(record.setpointW) < Math.max(toleranceW, NO_VERDICT_BELOW_W);
    const verdict = tooSmall || (noAnswer && !reached)
      ? this.noVerdict(deviceId, record, power, tooSmall)
      : this.judge(deviceId, record, power, reached, nowMs);
    if (verdict === 'unanswered') {
      this.commands.delete(deviceId);
      return verdict;
    }
    const settled = {
      ...record,
      phase: verdict === 'followed' ? this.resolveSignPhase(deviceId, record, power) : DONE,
    };
    this.commands.set(deviceId, settled);
    return settled;
  }

  /** A setpoint too small to judge, or one the battery never answered: nothing is learned. */
  private noVerdict(
    deviceId: string,
    record: StorageCommandRecord,
    power: HomeBatteryPowerObservation,
    tooSmall: boolean,
  ): 'inconclusive' {
    if (!tooSmall) {
      logger.info({
        event: 'battery_storage_setpoint_no_answer', deviceId, setpointW: record.setpointW,
        startPowerW: record.startSignedW, observedPowerW: power.signedW, observedAtMs: power.observedAtMs,
      });
    }
    return 'inconclusive';
  }

  /** Record what the setpoint showed with the battery's owner. */
  private judge(
    deviceId: string,
    record: StorageCommandRecord,
    power: HomeBatteryPowerObservation,
    reached: boolean,
    nowMs: number,
  ): SetpointVerdict {
    const toleranceW = storageSetpointToleranceW(record.setpointW, record.stepW);
    const { verification } = this.owner;
    const level = this.devices.getObservedState(deviceId)?.batteryLevel;
    const event = {
      deviceId, setpointW: record.setpointW, startPowerW: record.startSignedW, observedPowerW: power.signedW,
    };
    if (reached) {
      verification.recordResponding(deviceId, { signedW: power.signedW, toleranceW, level }, nowMs);
      logger.info({ event: 'battery_storage_setpoint_confirmed', ...event, elapsedMs: nowMs - record.issuedAtMs });
      return 'followed';
    }
    const towardDischarge = record.setpointW < record.startSignedW;
    // An increase moves the setpoint away from 0 W on its own side; a judged
    // setpoint is never 0 W (`NO_VERDICT_BELOW_W`), so it has a side.
    const increase = towardDischarge ? record.setpointW < 0 : record.setpointW > 0;
    const progressW = (power.signedW - record.startSignedW) * Math.sign(record.setpointW - record.startSignedW);
    const moved = progressW >= toleranceW;
    if (increase && !towardDischarge) {
      verification.recordChargeCeiling(deviceId, { signedW: power.signedW, toleranceW, level }, nowMs);
      logger.info({ event: 'battery_storage_charge_plateaued', ...event, moved, levelPercent: level?.percent ?? null });
      if (!moved) return 'inconclusive';
      verification.recordResponding(deviceId, { signedW: power.signedW, toleranceW, level }, nowMs);
      return 'followed';
    }
    if (increase && (moved || verification.startsAtPlateau(deviceId, -record.startSignedW, toleranceW))) {
      verification.recordDeliveryCeiling(deviceId, Math.max(0, -power.signedW), nowMs);
      logger.info({ event: 'battery_storage_setpoint_plateaued', ...event });
      return 'followed';
    }
    if (!increase && moved) {
      // A step toward 0 W that stopped short teaches nothing about what it can deliver.
      logger.info({ event: 'battery_storage_step_down_short', ...event });
      return 'inconclusive';
    }
    verification.recordNotResponding(deviceId, nowMs);
    logger.warn({ event: 'battery_storage_setpoint_unanswered', ...event });
    return 'unanswered';
  }

  /**
   * A followed step's sign is checked when it went out against a meter
   * reading, the battery's own power moved enough to show on the meter, and no
   * step has confirmed this battery's sign yet this run. The move is what the
   * battery did, not what it was asked: a step that plateaued where it started
   * moved nothing for the meter to agree or disagree with.
   */
  private resolveSignPhase(
    deviceId: string,
    record: StorageCommandRecord,
    power: HomeBatteryPowerObservation,
  ): CommandPhase {
    if (record.phase.kind !== 'pending' || record.phase.baseline === 'unavailable') return DONE;
    if (Math.abs(power.signedW - record.startSignedW) < SIGN_CHECK_MIN_STEP_W) return DONE;
    if (this.signEvidence.get(deviceId)?.kind === 'confirmed') return DONE;
    return { kind: 'sign_check', baseline: record.phase.baseline, lastSample: 'none', samples: 0 };
  }

  /**
   * A held battery that no longer reports Homey's claim after the confirmation
   * window was taken by something else. It is judged not responding, so the
   * plan hands it back, and PELS does not fight the other controller by writing
   * the claim again.
   */
  private isClaimLost(
    deviceId: string,
    record: StorageCommandRecord,
    control: SetpointLever,
    nowMs: number,
  ): boolean {
    if (control.claimEngaged || nowMs - record.issuedAtMs < CONTROL_COMMAND_CONFIRMATION_MS) return false;
    this.commands.delete(deviceId);
    this.owner.verification.recordNotResponding(deviceId, nowMs);
    logger.warn({ event: 'battery_storage_claim_lost', deviceId, setpointW: record.setpointW });
    return true;
  }

  /**
   * One sign sample per new whole-home reading. A reading near PELS's own shed
   * or restore is skipped; otherwise the meter's move less the managed devices'
   * metered move is laid against the battery's. Two readings in a row decide
   * this step.
   */
  private sampleSign(
    deviceId: string,
    record: StorageCommandRecord,
    phase: SignCheckPhase,
    power: HomeBatteryPowerObservation,
  ): void {
    const meter = this.readMeter();
    if (meter === 'unavailable' || meter.atMs <= phase.baseline.lastAtMs) return;
    const quiet = !this.loadActuations.hasShedOrRestoreSince(record.issuedAtMs - SIGN_CHECK_ACTION_QUIET_MS);
    const batteryDeltaW = power.signedW - record.startSignedW;
    const managedDeltaW = readManagedDrawW(this.devices) - phase.baseline.managedW;
    const meterDeltaW = meter.powerW - phase.baseline.meterW - managedDeltaW;
    const sample = quiet ? resolveSignSample(batteryDeltaW, meterDeltaW) : 'none';
    const decided = sample !== 'none' && phase.lastSample === sample;
    const samples = phase.samples + 1;
    this.commands.set(deviceId, {
      ...record,
      phase: decided || samples >= SIGN_CHECK_MAX_SAMPLES ? DONE : {
        kind: 'sign_check',
        baseline: { ...phase.baseline, lastAtMs: meter.atMs },
        lastSample: sample === 'none' ? phase.lastSample : sample,
        samples,
      },
    });
    if (!decided) return;
    const evidence = { deviceId, setpointW: record.setpointW, batteryDeltaW, meterDeltaW, managedDeltaW };
    if (sample === 'agrees') {
      this.signEvidence.set(deviceId, { kind: 'confirmed' });
      logger.info({ event: 'battery_storage_sign_confirmed', ...evidence });
      return;
    }
    const previous = this.signEvidence.get(deviceId);
    const prior = previous?.kind === 'inverted' ? previous : NO_INVERTED_STEPS;
    const invertedSteps = prior.invertedSteps + 1;
    const stepDownSeen = prior.stepDownSeen || record.setpointW > record.startSignedW;
    this.signEvidence.set(deviceId, { kind: 'inverted', invertedSteps, stepDownSeen });
    logger.warn({ event: 'battery_storage_sign_step_inverted', ...evidence, invertedSteps, stepDownSeen });
    if (invertedSteps < SIGN_INVERTED_STEPS_REQUIRED || !stepDownSeen) return;
    this.commands.delete(deviceId);
    this.signEvidence.delete(deviceId);
    this.owner.verification.recordSignInverted(deviceId);
  }
}
