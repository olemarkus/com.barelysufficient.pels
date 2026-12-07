import { PriceTradeLedger } from './priceTradeLedger';
/**
 * The Main home's home-battery control owner (port:
 * `lib/ports/batteryControlOwner.ts`): claim admission, the durable claim
 * record, the hand-back, and what each battery has shown about following a
 * setpoint (`batteryVerification.ts`). It issues no setpoint: the executor's
 * storage lane issues `storage_power` through Main's fenced plan actuator, and
 * only through `dispatchSetpoint`, which serializes admission and the complete
 * write with hand-back. `readControl` is the planner input's read of all of it.
 *
 * - **Admission.** A claim is admitted only for a `setpoint` battery (as the
 *   device transport reads it, `readBatteryControl`) the owner has not opted
 *   out, that is a Main-home member on settled membership, while Main may
 *   write (not fenced, not in capacity simulation). Before the first
 *   admission the owner records the claim value the battery holds
 *   (`batteryClaimStore.ts`).
 * - **Hand-back.** When the plan releases the battery for a safety or control
 *   loss reason, on opt-out, and in capacity simulation. A compatible,
 *   enabled claim from an earlier run is held for measured planning to adopt
 *   during the boot adoption window, however long the app was down: a meter
 *   sample from before the restart says nothing either way, and the first new
 *   one lets the plan adopt it. A hand-back already started
 *   before restart, or a claim that cannot safely be retained, is recovered:
 *   there is none at app stop, because Homey ends the app some 15-20 ms after
 *   "Stopping...", before a capability write could complete. Hand-back is
 *   exempt from Main's fence and from capacity simulation, like the executor's
 *   lifecycle release (`lib/executor/binaryExecutor.ts`, `turnOffDevice`): it
 *   returns the battery to the state the owner chose before PELS took it, which
 *   is never the control action a fence or a simulation exists to hold back.
 * - **Takeover.** A battery observed under another claim value is handed
 *   back anyway unless that observation is dated after PELS's last claim
 *   write: a snapshot older than the write still shows the pre-claim value.
 *   A newer one is contested for `CONTROL_COMMAND_CONFIRMATION_MS` after the
 *   write, because a battery app that read its own mode early in a poll
 *   writes that mode back at the end (the Marstek and Sessy apps both do), so
 *   the next report is PELS's claim again. While contested PELS writes no
 *   claim and does not hand back; a report of Homey's value ends it. Another
 *   value still shown once the window is over is a takeover: PELS turns the
 *   battery's Managed off. A battery that shows the value PELS would restore
 *   after a restore PELS issued this run (or, at boot recovery, after its
 *   claim) was handed back by PELS, not taken over: a hand-back write can
 *   land and still report failure, and a record whose delete failed outlives
 *   the hand-back it recorded. The record is dropped and Managed stays as it
 *   is. Without a hand-back behind it the same report proves nothing: on a
 *   first claim the stale echo is the value PELS would restore.
 * - **Reported hand-back.** A meter-following battery confirms its hand-back
 *   only by reporting the restored mode: its app may drop a mode change made
 *   too soon after the last and still answer success. Its record stays until
 *   that report, and the hand-back is written again if the battery still shows
 *   another mode once `HAND_BACK_REPORT_WINDOW_MS` has passed. It reports only
 *   a change, so after the window its last report is its mode. A new claim
 *   meanwhile adopts the record, which still names the battery's own mode.
 * - **Retries.** A failed hand-back is retried on committed snapshots with a
 *   per-battery backoff. A terminal one (a restore value or claim capability
 *   the battery no longer declares, a battery PELS can only observe, or a
 *   device that is no battery any more) is logged once and keeps its record
 *   without retrying until a committed snapshot shows the battery's control
 *   surface changed what stopped it. A battery PELS only watches is not
 *   handed back while it lasts (its app refuses the writes as well), and
 *   nothing is recorded for the attempt: the hand-back is due again as soon
 *   as watch-only ends.
 * - **Watch only.** A claim write the battery's app rejected, on a binding
 *   whose rejection means the app refuses control as it is set up
 *   (`app_refuses_control`: a Sessy on its cloud login), to a battery that
 *   does not show Homey's claim value, leaves the battery
 *   one PELS can only watch until the app restarts, its control surface
 *   changes, or `BATTERY_WATCH_ONLY_MS` has passed: no claim is admitted and
 *   `readControl` reads no lever, so the plan neither limits it nor stores
 *   solar in it. It stays Managed. A single rejection is not proof enough to
 *   lose control for good: a local-login Sessy whose dongle call failed once
 *   rejects the claim too. When the time is up the next claim decides again,
 *   so a cloud-login Sessy costs one rejected write per period. The
 *   rejected write changed nothing, so a record this same dispatch made is
 *   dropped: there is nothing to hand back. A record made before it is kept,
 *   with the restore value it names. A battery that shows Homey's claim gets
 *   no claim write at all (the transport writes the claim only to one that
 *   does not); one that came to show it while a rejected write was out (one
 *   PELS is driving, or a record a previous run left) is never left
 *   watch-only: a cloud-login Sessy never shows it, so the rejection is a
 *   failed write, and the storage lane judges it like an unanswered setpoint,
 *   so the plan hands the battery back. Any other binding's rejected claim is
 *   judged that way too.
 * - **Claim-less batteries.** A battery whose integration drives it through
 *   its app's Flow actions (`app_actions`, `homey_api_key_missing` in
 *   `BatteryControlRead`) reports no claim capability. Its claim is PELS's own
 *   record (including the exact app-action target), written before the first command and
 *   removed after the hand-back as any other; boot recovery and retries apply
 *   unchanged, and its hand-back runs the integration's hand-back actions.
 *   Nothing it reports can show a takeover or a landed hand-back, so its
 *   standing is always `held`: an owner who changes its mode in the battery's
 *   app while PELS holds it is not detected, and PELS's next command
 *   overrides the change. The executor's verification still judges every
 *   command against the battery's own power. Without a usable Homey API key it
 *   is one PELS only watches (`needs_homey_api_key`); a hand-back owed then is
 *   stopped as terminal until a key is saved. So the key is not removed under
 *   a battery PELS holds: removal waits for each such battery's hand-back
 *   (`handBackBeforeHomeyApiKeyRemoval`), and is refused while one whose
 *   hand-back could run is still held. One whose command actions are gone but
 *   whose hand-back actions are not (`hand_back_only`) is claimed no more,
 *   and a hand-back it owes still runs.
 *
 * A leaf domain: it imports only `lib/ports`, `lib/utils`, `lib/logging` and
 * the shared packages.
 */
import type { ObservedDeviceStateRefreshPayload } from '../../packages/contracts/src/observedDeviceState';
import type { HomeBatteryControlCapability } from '../../packages/contracts/src/types';
import type { BatteryRecovery } from '../../packages/contracts/src/batteryRecovery';
import { getLogger } from '../logging/logger';
import { AbsentBatteries } from './absentBatteries';
import { handBackBeforeKeyRemoval } from './batteryKeyRemoval';
import { LegacyBatteryRecovery } from './legacyBatteryRecovery';
import type {
  BatteryClaimAdmission, BatteryClaimRefusal,
  BatteryControlOwner, BatteryControlDeviceReads, BatteryControlRead,
  BatteryHandBackOutcome, BatteryKeyRemovalOutcome,
  BatteryLeverRead, BatteryOwnershipScope, BatterySetpointOutcome, BatterySetpointWrite,
  StorageReleaseReason,
} from '../ports/batteryControlOwner';
import type { SettingsPort } from '../ports/homeyRuntime';
import { SetpointAfterClaimError, type StorageActuation, type StorageControlBinding } from '../ports/storageCommand';
import { POWER_SAMPLE_STALE_SHED_TIMEOUT_MS } from '../../packages/shared-domain/src/powerFreshness';
import { normalizeError } from '../utils/errorUtils';
import { BatteryClaimStore, type BatteryClaimRecord, type LoadedBatteryClaims } from './batteryClaimStore';
import { SentSetpoints } from './sentSetpoints';
import { BatteryWriteQueue } from './batteryWriteQueue';
import {
  ClaimWriteLog, describeBatteryControl, describeHandBack,
  isClaimEngaged, toGridChargeFacts, toLeverResponse,
  isDrivableBattery, resolveTerminalFailure, isRecordOfBinding, runsOnHomeyApiKey,
  isTerminalFailureLifted, resolveValueToRecord, toControlBinding, toReleaseCommand,
  type ClaimToRecord,
  type DrivableBatteryRead,
  type ReleaseVerdict,
  type SetpointBatteryRead,
  type WriteAdmission,
} from './batteryClaimStanding';
import { isBatteryControlEnabled } from '../../packages/shared-domain/src/settings/batteryControlDevices';
import type { BatteryManagedSettings } from './batteryControlSettings';
import { PendingHandBacks, type ReleaseReason } from './pendingHandBacks';
import { resolveRetryReason, resolveStopWrite, writeStopZero } from './batteryStop';
import { BatteryVerificationLedger } from './batteryVerification';
import { BatteryWatchOnlyLedger } from './batteryWatchOnly';

const logger = getLogger('battery');

/**
 * Whether an admission check holds what only holds a write back (Main's write
 * fence, a contested claim, capacity simulation) against the battery. None is
 * a reason to hand the battery back, so the lever read ignores them: in
 * simulation the planner decides for the battery as live control would, while
 * every claim and write is still refused (`admitClaim`).
 */
type MomentaryHolds = 'holds_apply' | 'holds_ignored';

/**
 * An admission check that passed, writing nothing: the battery's record is
 * stored (`recorded`), or the claim value it reports now can be recorded
 * before the first claim (`recordable`).
 */
type RecordableClaim = { kind: 'recordable'; claims: LoadedBatteryClaims; value: ClaimToRecord };
type CurrentClaimRecord = Exclude<BatteryClaimRecord, { kind: 'legacy_app_actions' }>;
type ClaimCheck = { kind: 'recorded'; record: CurrentClaimRecord } | RecordableClaim;

export class HomeBatteryControlOwner implements BatteryControlOwner {
  readonly priceTrade: PriceTradeLedger;
  private readonly store: BatteryClaimStore;
  private readonly legacyRecovery: LegacyBatteryRecovery;
  /** Records still owed a hand-back that is not running right now. */
  private readonly pending = new PendingHandBacks();
  /** A healthy meter alone cannot keep an unadopted battery's last setpoint running. */
  private readonly bootAdoptionDeadlineMs = Date.now() + POWER_SAMPLE_STALE_SHED_TIMEOUT_MS;
  /** Complete refreshes in a row each recorded battery has been missing from. */
  private readonly absent = new AbsentBatteries();
  /** Hand-backs running now, each answering whether the battery went back. */
  private readonly releasing = new Map<string, Promise<boolean>>();
  /** Batteries whose Managed PELS turned off this run because the owner took them over. */
  private readonly takenOver = new Set<string>();
  /** Batteries whose app refused control, for now (`batteryWatchOnly.ts`). */
  private readonly watchOnly = new BatteryWatchOnlyLedger();
  /** One write at a time per battery: setpoints and hand-backs alike. */
  private readonly writes = new BatteryWriteQueue();
  /** What each held battery was last sent. */
  private readonly sent = new SentSetpoints();
  /** PELS's own claim writes, which a battery's claim standing is read against. */
  private readonly claimWrites = new ClaimWriteLog();
  /** Key removals waiting for their hand-backs (`handBackBeforeHomeyApiKeyRemoval`): no app-actions claim meanwhile. */
  private homeyApiKeyRemovals = 0;
  readonly verification = new BatteryVerificationLedger();

  /**
   * @param settings The settings store the claim records live in, and the
   *   Managed map is written to.
   * @param managed The owner's Managed map; `isManaged` and admission answer from it.
   * @param actuation The write seam. The owner dispatches only hand-backs through it.
   * @param devices Battery control and legacy hand-back as the transport resolves them.
   * @param scope The settled membership and power-limit control ports.
   * @param isActuationFenced Main's write fence: a home torn down, ownership
   *   unsettled, or a superseded apply.
   * @param isCapacityDryRun Capacity simulation (dry run): nothing may be written.
   */
  constructor(
    settings: SettingsPort,
    private readonly managed: BatteryManagedSettings,
    private readonly actuation: StorageActuation,
    private readonly devices: BatteryControlDeviceReads,
    private readonly scope: BatteryOwnershipScope,
    private readonly isActuationFenced: () => boolean,
    private readonly isCapacityDryRun: () => boolean,
  ) {
    this.priceTrade = new PriceTradeLedger(settings);
    this.store = new BatteryClaimStore(settings, (deviceId) => this.pending.markBootRecovery(deviceId));
    this.legacyRecovery = new LegacyBatteryRecovery(devices, managed, actuation, this.store);
    // Settle the map the owner starts from, so the first change to it is told
    // apart from it (`applyControlSettings`).
    managed.read();
  }

  admitClaim(deviceId: string): BatteryClaimAdmission {
    const admission = this.admitWrite(deviceId);
    return admission.status === 'admitted' ? { status: 'admitted' } : admission;
  }

  private admitWrite(deviceId: string): WriteAdmission {
    this.settleObservedHandBack(deviceId);
    const check = this.checkClaim(deviceId, 'holds_apply');
    if (check === 'claim_lost') {
      this.disableAfterTakeover(deviceId);
      return { status: 'refused', reason: 'control_disabled' };
    }
    if (typeof check === 'string') return { status: 'refused', reason: check };
    if (check.kind === 'recorded') {
      // A record a previous run left is adopted rather than handed back: it
      // still names the value the battery held before PELS first claimed it.
      if (check.record.releasePending) {
        const claims = this.store.load();
        if (claims.status !== 'loaded' || !this.store.setReleasePending(claims, deviceId, check.record, false)) {
          return { status: 'refused', reason: 'claim_record_unwritable' };
        }
      }
      this.pending.delete(deviceId);
      return { status: 'admitted', control: toControlBinding(check.record) };
    }
    const record = this.recordClaim(deviceId, check);
    return typeof record === 'string' ? { status: 'refused', reason: record }
      : { status: 'admitted', control: toControlBinding(record) };
  }

  dispatchSetpoint(
    deviceId: string, write: (control: StorageControlBinding) => Promise<BatterySetpointWrite>,
  ): Promise<BatterySetpointOutcome> {
    return this.writes.run(deviceId, async () => {
      const recordBefore = this.readRecord(deviceId);
      const admission = this.admitWrite(deviceId);
      if (admission.status === 'refused') return admission;
      // The transport writes the claim before the setpoint only to a battery
      // that does not report Homey's value (`requestStoragePower`).
      const battery = this.devices.readBatteryControl(deviceId);
      if (battery.kind === 'setpoint' && !isClaimEngaged(battery)) this.claimWrites.noteWrite(deviceId, Date.now());
      const written = await write(admission.control).catch((error: unknown) => {
        if (!(error instanceof SetpointAfterClaimError)) throw error;
        // Run after the failed setpoint leaves this battery's write queue.
        void this.release(deviceId, 'setpoint_failed_after_claim');
        throw error.cause;
      });
      if (typeof written === 'object') {
        // The record this dispatch made names a claim the rejected write never
        // took: nothing to hand back. One made before keeps its restore value.
        return this.watchOnly.judgeClaimRejected(deviceId, this.devices.readBatteryControl(deviceId), written, () => {
          const claims = this.store.load();
          return recordBefore === undefined && claims.status === 'loaded'
            && claims.records.has(deviceId) && this.forget(claims, deviceId);
        });
      }
      if (written !== 'skipped') this.sent.note(deviceId, written, Date.now());
      return { status: 'dispatched', setpointW: written };
    });
  }

  wasTakenOver(deviceId: string): boolean {
    return this.takenOver.has(deviceId);
  }

  isWatchOnly(deviceId: string): boolean {
    const battery = this.devices.readBatteryControl(deviceId);
    const surface = battery.kind === 'setpoint' ? battery.surface : battery.kind;
    return this.watchOnly.isWatchOnly(deviceId, surface, Date.now());
  }

  readControlCapability(deviceId: string): HomeBatteryControlCapability | 'not_battery' {
    if (this.readLegacyRecovery(deviceId)) return 'recovery_required';
    return describeBatteryControl(this.devices.readBatteryControl(deviceId),
      (battery) => this.watchOnly.isWatchOnly(deviceId, battery.surface, Date.now()));
  }

  isStoredEnergyExportUnsupported(deviceId: string): boolean {
    const battery = this.devices.readBatteryControl(deviceId);
    // The meter-mode surface can discharge only to cover household import.
    return battery.kind === 'setpoint' && battery.surface.response.kind === 'follows_meter';
  }

  readDelivery(deviceId: string) {
    return this.verification.readDelivery(deviceId, this.devices.readBatteryControl(deviceId), Date.now());
  }

  usesHomeyApiKey(deviceId: string): boolean {
    return runsOnHomeyApiKey(this.devices.readBatteryControl(deviceId))
      || this.readLegacyRecovery(deviceId) !== undefined;
  }

  readLegacyRecovery(deviceId: string): BatteryRecovery | undefined {
    return this.legacyRecovery.read(deviceId, this.readRecord(deviceId));
  }

  resolveLegacyRecovery(deviceId: string, body: unknown): Promise<void> {
    return this.writes.run(deviceId, () => {
      const claims = this.store.load();
      if (claims.status !== 'loaded') throw new Error('Battery recovery could not be loaded. Try again.');
      return this.legacyRecovery.complete(deviceId, body, claims.records, () => this.clearClaimState(claims, deviceId));
    });
  }

  async handBackBeforeHomeyApiKeyRemoval(removeKey: () => void): Promise<BatteryKeyRemovalOutcome> {
    this.homeyApiKeyRemovals += 1;
    try {
      return await handBackBeforeKeyRemoval(
        () => this.readAppActionClaims(),
        (deviceId) => this.release(deviceId, 'homey_api_key_removed'),
        (deviceId) => this.devices.readBatteryControl(deviceId),
        removeKey,
      );
    } finally { this.homeyApiKeyRemovals -= 1; }
  }

  /** The batteries PELS holds through their app's actions, `undefined` while the claim records cannot be read. */
  private readAppActionClaims(): string[] | undefined {
    const loaded = this.store.load();
    if (loaded.status !== 'loaded') return undefined;
    const claims = this.store.retryUnreadable(loaded);
    if (claims.unreadable.size > 0) return undefined;
    return [...claims.records].flatMap(([deviceId, record]) => (record.kind !== 'claim_capability' ? [deviceId] : []));
  }

  isManaged(deviceId: string): boolean { return this.managed.isManaged(deviceId); }

  /** Store the owner's Managed choice for this battery, then apply it as any settings change is applied. */
  setControlEnabled(deviceId: string, enabled: boolean): void {
    this.managed.setManaged(deviceId, enabled);
    this.applyControlSettings();
  }

  /**
   * Turn Managed off for a battery someone else took over. An owner's re-enable
   * that is stored but not applied yet (its settings event is still on its way)
   * overrules the takeover: it is applied, which adopts the battery's new mode,
   * rather than overwritten with off.
   */
  private disableAfterTakeover(deviceId: string): boolean {
    if (this.hasUnappliedReenable(deviceId)) {
      this.applyControlSettings();
      return true;
    }
    // Turning Managed off applies at once, and its opted-out hand-back finds the
    // same takeover in the same turn: that one is already recorded and logged.
    if (this.takenOver.has(deviceId) && !this.isManaged(deviceId)) return true;
    this.takenOver.add(deviceId);
    try {
      this.setControlEnabled(deviceId, false);
      logger.info({ event: 'battery_control_claim_lost', deviceId });
      return true;
    } catch (error) {
      this.takenOver.delete(deviceId);
      logger.warn({ event: 'battery_control_opt_out_failed', deviceId, err: normalizeError(error) });
      return false;
    }
  }

  private hasUnappliedReenable(deviceId: string): boolean {
    const held = this.managed.read();
    const stored = this.managed.readStored();
    return held.status === 'resolved' && stored.status === 'resolved'
      && !isBatteryControlEnabled(held.devices, deviceId) && isBatteryControlEnabled(stored.devices, deviceId);
  }

  readStorageClaimHeld(deviceId: string): boolean | null {
    return this.store.readClaimHeld(deviceId);
  }

  readControl(deviceId: string): BatteryLeverRead {
    // A hand-back waiting for the battery's report settles on the rebuild that
    // reads it, not only at the next committed snapshot.
    if (this.pending.isAwaitingReport(deviceId)) this.settleObservedHandBack(deviceId);
    const battery = this.devices.readBatteryControl(deviceId);
    // A watch-only battery is still read, so its discharge counts against
    // surplus devices; `checkClaim` answers `watch_only`, so it is never
    // admissible and never claimed, limited or offered surplus.
    if (!isDrivableBattery(battery)) return { kind: 'none' };
    const range = battery.kind === 'setpoint' ? battery.surface.range : battery.range;
    const nowMs = Date.now();
    const claims = this.store.load();
    const verification = this.verification.read(deviceId, range, nowMs);
    const record = claims.status === 'loaded' ? claims.records.get(deviceId) : undefined;
    const claimHeld = claims.status === 'loaded' && claims.records.has(deviceId);
    return {
      kind: 'setpoint',
      range,
      deliveryCeilingW: verification.deliveryCeilingW,
      chargeCeiling: verification.chargeCeiling,
      claimHeld,
      ...(claimHeld && this.isBootRecovery(deviceId) ? { needsAdoption: true } : {}),
      handBackDeferred: this.releasing.has(deviceId) || this.pending.isWaiting(deviceId, nowMs)
        || (record !== undefined && this.claimWrites.readStanding(deviceId, record, battery, nowMs) === 'taken_over'),
      // A claim-less battery reports no claim: PELS's record is its claim.
      claimEngaged: battery.kind === 'setpoint' ? isClaimEngaged(battery) : claimHeld,
      ...(battery.forcedLeases ? { forcedLeases: battery.forcedLeases } : {}),
      keepAliveFor: battery.keepAliveFor, pacing: battery.pacing,
      response: toLeverResponse(battery), ...toGridChargeFacts(battery, record),
      // Main's write fence is a moment (a superseded apply, a teardown), not a
      // reason to hand the battery back: the fenced actuator already holds
      // every write while it lasts. A contested claim is one too: it ends at
      // the battery's next report or with the confirmation window.
      admissible: typeof this.checkClaim(deviceId, 'holds_ignored') !== 'string',
      verdict: verification.verdict,
      sent: this.sent.read(deviceId),
    };
  }

  async releaseClaim(deviceId: string, reason: StorageReleaseReason): Promise<BatteryHandBackOutcome> {
    if (this.pending.isWaiting(deviceId, Date.now())) return 'not_released';
    return (await this.release(deviceId, reason)) ? 'released' : 'not_released';
  }

  onSnapshotCommitted(refresh: ObservedDeviceStateRefreshPayload): void {
    const claims = this.store.load();
    if (claims.status !== 'loaded') return;
    this.store.retryUnreadable(claims);
    this.absent.onSnapshot(claims.records.keys(), refresh, (deviceId) => {
      if (this.releasing.has(deviceId) || this.legacyRecovery.isRunning(deviceId)) return false;
      this.forget(claims, deviceId);
      return true;
    });
    this.disableTakenOverClaims(claims);
    // Capacity simulation writes nothing, so no plan apply would ever carry the
    // planner's hand-back of a battery claimed before it was switched on.
    // Hand-back is exempt from simulation; the owner does it here.
    if (this.isCapacityDryRun()) {
      for (const deviceId of claims.records.keys()) {
        if (!this.pending.has(deviceId) && !this.releasing.has(deviceId)) void this.release(deviceId, 'not_admissible');
      }
    }
    this.retryPendingHandBacks(claims, Date.now());
  }

  /** Retry each hand-back that is due, and each terminal one the battery's control surface lifted. */
  private retryPendingHandBacks(claims: LoadedBatteryClaims, nowMs: number): void {
    for (const [deviceId, pending] of this.pending) {
      if (pending.state === 'awaiting_owner' || this.releasing.has(deviceId)) continue;
      const record = claims.records.get(deviceId);
      if (record && pending.state === 'due' && pending.reason === 'boot_recovery'
        && pending.failures === 0 && !pending.awaitingReport
        && !this.shouldRecoverBootClaim(deviceId, record, nowMs)) continue;
      const retry = pending.state === 'terminal'
        ? isTerminalFailureLifted(record, this.devices.readBatteryControl(deviceId), pending.failure)
        // An unseen battery has no binding to write through yet.
        : pending.nextAttemptAtMs <= nowMs && (record?.kind === 'app_actions'
          || this.devices.readBatteryControl(deviceId).kind !== 'unobserved');
      if (retry) void this.release(deviceId, resolveRetryReason(pending.reason, record));
    }
  }

  private shouldRecoverBootClaim(deviceId: string, record: BatteryClaimRecord, nowMs: number): boolean {
    if (record.releasePending || record.kind === 'legacy_app_actions' || nowMs >= this.bootAdoptionDeadlineMs
      || this.isCapacityDryRun() || !this.scope.isPowerLimitEnabled(deviceId)) return true;
    const managed = this.managed.read();
    if (managed.status === 'resolved' && !isBatteryControlEnabled(managed.devices, deviceId)) return true;
    if (this.scope.readMembership(deviceId) === 'other') return true;
    const battery = this.devices.readBatteryControl(deviceId);
    return battery.kind !== 'unobserved' && (!isDrivableBattery(battery)
      || !isRecordOfBinding(record, battery) || resolveTerminalFailure(record, battery) !== undefined);
  }

  private isBootRecovery(deviceId: string): boolean {
    return this.pending.get(deviceId)?.reason === 'boot_recovery';
  }

  private disableTakenOverClaims(claims: LoadedBatteryClaims): void {
    const nowMs = Date.now();
    for (const [deviceId, record] of claims.records) {
      if (this.releasing.has(deviceId) || this.settleObservedHandBack(deviceId)) continue;
      const battery = this.devices.readBatteryControl(deviceId);
      if (battery.kind !== 'setpoint') continue;
      const standing = this.claimWrites.readStanding(deviceId, record, battery, nowMs);
      if (standing === 'taken_over') this.disableAfterTakeover(deviceId);
    }
  }

  /** Whether PELS's own hand-back of this battery landed (`ClaimWriteLog.showsLandedHandBack`): never a takeover. */
  private showsOwedHandBack(deviceId: string, record: BatteryClaimRecord, battery: SetpointBatteryRead): boolean {
    return this.claimWrites.showsLandedHandBack(deviceId, record, battery, this.isBootRecovery(deviceId), Date.now());
  }

  /**
   * Drop the record of a battery that shows its owed hand-back
   * (`showsOwedHandBack`), logged as released. True when it did.
   */
  private settleObservedHandBack(deviceId: string): boolean {
    const claims = this.store.load();
    if (claims.status !== 'loaded' || this.releasing.has(deviceId)) return false;
    const record = claims.records.get(deviceId);
    const pending = this.pending.get(deviceId);
    const battery = this.devices.readBatteryControl(deviceId);
    if (record === undefined || pending === undefined || battery.kind !== 'setpoint') return false;
    if (!this.showsOwedHandBack(deviceId, record, battery)) return false;
    this.forgetHandedBack(claims, deviceId, record, pending.reason);
    return true;
  }

  private forgetHandedBack(
    claims: LoadedBatteryClaims,
    deviceId: string,
    record: BatteryClaimRecord,
    reason: ReleaseReason,
  ): void {
    const recordRemoved = this.forget(claims, deviceId);
    logger.info({
      event: 'battery_control_released',
      deviceId,
      reason,
      restoredClaimValue: describeHandBack(record),
      recordRemoved,
      evidence: 'battery_reports_restore_value',
    });
  }

  applyControlSettings(): void {
    // A failed read keeps the last map that read cleanly (`BatteryManagedSettings`),
    // so a battery PELS holds stays managed, and stays in the plan, through it.
    const previous = this.managed.read();
    const control = this.managed.reload();
    if (control.status !== 'resolved') return;
    const { devices } = control;
    for (const deviceId of [...this.takenOver]) {
      if (isBatteryControlEnabled(devices, deviceId)) this.takenOver.delete(deviceId);
    }
    const claims = this.store.load();
    if (claims.status !== 'loaded') return;
    for (const deviceId of [...claims.records.keys()]) {
      if (!isBatteryControlEnabled(devices, deviceId)) {
        void this.release(deviceId, 'opted_out');
      } else if (previous.status === 'resolved' && !isBatteryControlEnabled(previous.devices, deviceId)) {
        this.adoptAfterReenable(claims, deviceId);
      }
    }
  }

  /**
   * The owner turned Managed back on. A record still naming a takeover is the
   * one the owner just overruled: it would otherwise read as the takeover again
   * and turn Managed straight back off. Dropping it lets the next claim record
   * the mode the battery runs now, which is the one PELS hands back to.
   */
  private adoptAfterReenable(claims: LoadedBatteryClaims, deviceId: string): void {
    const record = claims.records.get(deviceId);
    const battery = this.devices.readBatteryControl(deviceId);
    if (record?.kind !== 'claim_capability' || battery.kind !== 'setpoint') return;
    if (this.claimWrites.readStanding(deviceId, record, battery, Date.now()) === 'held') return;
    const recordRemoved = this.forget(claims, deviceId);
    if (!recordRemoved) {
      // The record stays stored and would read as the takeover again at the
      // next boot, turning Managed straight back off.
      logger.warn({ event: 'battery_control_takeover_record_remove_failed', deviceId });
      return;
    }
    logger.info({ event: 'battery_control_reenabled_after_takeover', deviceId });
  }

  /** Drivable, and not on a Homey API key being removed: the hand-back that runs first stays its last command. */
  private isClaimable(battery: BatteryControlRead): battery is DrivableBatteryRead {
    return isDrivableBattery(battery) && !(battery.kind === 'app_actions' && this.homeyApiKeyRemovals > 0);
  }

  /** What holds only a write back (`MomentaryHolds`): Main's write fence, then capacity simulation. */
  private resolveWriteOnlyRefusal(): 'actuation_fenced' | 'dry_run' | null {
    if (this.isActuationFenced()) return 'actuation_fenced';
    return this.isCapacityDryRun() ? 'dry_run' : null;
  }

  /** Every admission check, writing nothing. */
  private checkClaim(deviceId: string, holds: MomentaryHolds): BatteryClaimRefusal | ClaimCheck {
    const battery = this.devices.readBatteryControl(deviceId);
    if (!this.isClaimable(battery)) return 'not_drivable';
    if (this.isWatchOnly(deviceId)) return 'watch_only';
    const control = this.managed.read();
    if (control.status !== 'resolved') return 'control_setting_unreadable';
    if (!isBatteryControlEnabled(control.devices, deviceId) || !this.scope.isPowerLimitEnabled(deviceId)) {
      return 'control_disabled';
    }
    if (this.scope.readMembership(deviceId) !== 'main') return 'not_main_home';
    const momentary = holds === 'holds_apply' ? this.resolveWriteOnlyRefusal() : null;
    if (momentary !== null) return momentary;
    if (this.releasing.has(deviceId) || this.pending.holdsClaim(deviceId, Date.now())) return 'release_in_flight';
    const claims = this.store.load();
    if (claims.status !== 'loaded') return 'claim_records_unread';
    if (claims.unreadable.has(deviceId)) return 'claim_record_unreadable';
    const record = claims.records.get(deviceId);
    if (record !== undefined) {
      return this.checkRecordedClaim(deviceId, record, battery, holds);
    }
    const value = resolveValueToRecord(battery);
    return typeof value === 'string' ? value : { kind: 'recordable', claims, value };
  }

  private checkRecordedClaim(
    deviceId: string,
    record: BatteryClaimRecord,
    battery: DrivableBatteryRead,
    holds: MomentaryHolds,
  ): BatteryClaimRefusal | ClaimCheck {
    if (record.kind === 'legacy_app_actions' || !isRecordOfBinding(record, battery)) return 'claim_record_mismatch';
    const nowMs = Date.now();
    if (this.isBootRecovery(deviceId) && (record.releasePending || nowMs >= this.bootAdoptionDeadlineMs)) {
      return 'release_in_flight';
    }
    const standing = this.claimWrites.readStanding(deviceId, record, battery, nowMs);
    if (standing === 'taken_over') return 'claim_lost';
    return standing === 'contested' && holds === 'holds_apply' ? 'claim_contested' : { kind: 'recorded', record };
  }

  /** Durably record what the battery holds now, before any claim write. */
  private recordClaim(deviceId: string, recordable: RecordableClaim): BatteryClaimRefusal | CurrentClaimRecord {
    const record = this.store.claim(deviceId, recordable.value);
    if (record === false) return 'claim_record_unwritable';
    recordable.claims.records.set(deviceId, record);
    return record;
  }

  /** The battery's stored claim record, or `undefined` when it has none or the records are not read. */
  private readRecord(deviceId: string): BatteryClaimRecord | undefined {
    const claims = this.store.load();
    return claims.status === 'loaded' ? claims.records.get(deviceId) : undefined;
  }

  private forget(claims: LoadedBatteryClaims, deviceId: string): boolean {
    this.clearClaimState(claims, deviceId);
    return this.store.remove(deviceId);
  }

  private clearClaimState(claims: LoadedBatteryClaims, deviceId: string): void {
    claims.records.delete(deviceId);
    this.claimWrites.forget(deviceId);
    this.sent.forget(deviceId);
    this.pending.delete(deviceId);
    this.absent.forget(deviceId);
  }

  /**
   * Hand a battery back and drop its record, answering whether it went back.
   * One hand-back per battery runs at a time; a second request while one runs
   * joins it. Never rejects.
   */
  private release(deviceId: string, reason: ReleaseReason): Promise<boolean> {
    const running = this.releasing.get(deviceId);
    if (running !== undefined) return running;
    const work = this.writes.run(deviceId, () => this.runRelease(deviceId, reason)).finally(() => {
      this.releasing.delete(deviceId);
    });
    this.releasing.set(deviceId, work);
    return work;
  }

  private async runRelease(deviceId: string, reason: ReleaseReason): Promise<boolean> {
    const claims = this.store.load();
    if (claims.status !== 'loaded') return false;
    const record = claims.records.get(deviceId);
    if (record === undefined) return false;
    if (resolveStopWrite(reason) !== 'hand_back') return this.stopDriving(claims, deviceId, reason);
    if (record.kind === 'legacy_app_actions' && !this.legacyRecovery.admitAutoRelease(deviceId, this.pending, reason)) {
      return false;
    }
    const battery = this.devices.readBatteryControl(deviceId);
    if (battery.kind === 'unobserved' && record.kind !== 'app_actions') {
      this.pending.scheduleRetry(deviceId, reason, { kind: 'unobserved' });
      return false;
    }
    // Its app refuses control, so it refuses the hand-back's writes as well.
    // Nothing is recorded: the hand-back is due again once watch-only ends.
    if (this.isWatchOnly(deviceId)) return false;
    const verdict: ReleaseVerdict = battery.kind === 'unobserved' ? { kind: 'release' }
      : this.claimWrites.classifyRelease(deviceId, record, battery, this.isBootRecovery(deviceId), Date.now());
    if (verdict.kind !== 'release') return this.settleWithoutWrite(claims, deviceId, record, reason, verdict);
    this.store.noteReleasePending(deviceId, reason);
    this.pending.noteRestoreUnreported(deviceId, reason);
    this.claimWrites.noteRestore(deviceId, Date.now());
    try {
      const outcome = await this.actuation.apply(toReleaseCommand(deviceId, record));
      if (!outcome.requested) {
        this.pending.scheduleRetry(deviceId, reason, { kind: 'not_requested' });
        return false;
      }
    } catch (error) {
      this.pending.scheduleRetry(deviceId, reason, { kind: 'write_failed', error });
      return false;
    }
    // Its record stays until the battery reports the restored mode (`settleObservedHandBack`).
    if (this.claimWrites.owesHandBackReport(deviceId, record, this.devices.readBatteryControl(deviceId), Date.now())) {
      return this.pending.awaitReport(deviceId, reason, Date.now(), describeHandBack(record));
    }
    const recordRemoved = this.forget(claims, deviceId);
    const restoredClaimValue = describeHandBack(record);
    logger.info({ event: 'battery_control_released', deviceId, reason, restoredClaimValue, recordRemoved });
    return true;
  }

  /**
   * Stop driving a battery (`resolveStopWrite`): drop its record, so PELS
   * commands it no more and claims it again only once it may drive it. Nothing
   * is written but a wrong-way battery's single 0 W. Never rejects.
   */
  private async stopDriving(claims: LoadedBatteryClaims, deviceId: string, reason: ReleaseReason): Promise<boolean> {
    const writable = isDrivableBattery(this.devices.readBatteryControl(deviceId)) && !this.isWatchOnly(deviceId);
    const zeroSetpoint = await writeStopZero(this.actuation, deviceId, claims.records.get(deviceId), reason, writable);
    const recordRemoved = this.forget(claims, deviceId);
    logger.info({ event: 'battery_control_stopped', deviceId, reason, zeroSetpoint, recordRemoved });
    return true;
  }

  /**
   * A hand-back that writes nothing, answering whether the battery went back:
   * stopped for good, PELS's own earlier hand-back already landed, held while
   * the claim is contested, or superseded by a takeover.
   */
  private settleWithoutWrite(
    claims: LoadedBatteryClaims,
    deviceId: string,
    record: BatteryClaimRecord,
    reason: ReleaseReason,
    verdict: Exclude<ReleaseVerdict, { kind: 'release' }>,
  ): boolean {
    if (verdict.kind === 'terminal') {
      this.pending.stopRetrying(deviceId, reason, verdict.failure);
      return false;
    }
    if (verdict.kind === 'handed_back') {
      this.forgetHandedBack(claims, deviceId, record, reason);
      return true;
    }
    if (verdict.kind === 'contested') {
      this.pending.scheduleRetry(deviceId, reason, { kind: 'claim_contested' });
      return false;
    }
    // Keep the record if the opt-out could not be stored: a restart must
    // still recognize the takeover rather than admit a new claim.
    if (!this.disableAfterTakeover(deviceId)) return false;
    const recordRemoved = this.forget(claims, deviceId);
    logger.info({ event: 'battery_control_claim_superseded', deviceId, reason, recordRemoved });
    // Nothing was handed back: someone else had already taken the battery.
    return false;
  }
}
