/**
 * Observer-owned pending-binary-command state.
 *
 * Per `notes/state-management/observer-transport-split.md` (step 6 / PR #4),
 * pending-binary-command bookkeeping is observer-owned:
 *
 * - Writes happen at dispatch time (`lib/executor/binaryControlDispatch.ts`)
 *   after executor binary-command preflight accepts the requested command.
 * - Deletes happen in two places: the dispatcher clears when the actuator
 *   declines or dispatch fails, and the per-cycle sync sweep (this module's
 *   `syncPendingBinaryCommands`) clears on confirmation or timeout.
 * - Reads happen in plan/executor predicates that need to know "is a
 *   command in flight for this device?".
 *
 * The store is the canonical owner in BOTH directions: writes go through
 * `record` / `clear`, and reads go through `hasActiveCommand` /
 * `hasActiveTurnOn` / `hasActiveTurnOff` — the three in-flight questions,
 * resolved here so no consumer re-derives them. `get` (freshness-evicting) and
 * `peek` (raw) remain for the few sites that need the RECORD, or the eviction
 * itself. Plan- and executor-side consumers no longer touch
 * `state.pendingBinaryCommands[id]` directly — the store binds to that
 * backing `Record` (supplied by `PlanEngine`) but is the only path that
 * mutates or evicts it. The field survives only as the store's backing
 * store and the `isPlanActivelyConverging` active-command probe; no consumer
 * reads or evicts it in place.
 */
import { isPendingBinaryCommandActive } from './pendingBinaryCommandTypes';
import type { PendingBinaryCommand } from '../ports/pendingBinaryCommand';
import type {
  ConfirmationWindows,
  PendingBinaryLiveDevice,
  PendingObservationSource,
} from '../ports/controlCommandConfirmation';
import { getDebugEmitter } from '../logging/logger';

const emitPendingCommandDebug = getDebugEmitter('observer', 'devices');
export const RECENT_CONFIRMED_BINARY_OFF_MS = 5 * 60 * 1000;
/**
 * How long after the report that confirmed a PELS turn-ON the device's own OFF
 * still counts as the device rejecting that turn-ON. Devices that undo a write
 * they just took have been seen to report OFF 0.1 s, 4.7 s and 9.3 s after the
 * ON; 30 s covers them with margin. Such an OFF is PELS's own for the
 * external-off hold, so it never starts one. A later OFF is an outside OFF:
 * the hold takes it on a device with "Leave off until turned on again".
 */
export const CONTRADICTED_TURN_ON_WINDOW_MS = 30 * 1000;

export type BinaryCommandLifecycleEvent = {
  deviceId: string;
  desired: boolean;
  binarySwitchGeneration?: number;
  startedAtMs?: number;
  settledAtMs?: number;
  /**
   * On a dispatch failure: the transport answered the write with an error, so the
   * device did not take the command. Absent for a failure the device may not
   * have seen (a Z-Wave relay that sent no acknowledgement).
   */
  refused?: true;
};

export type BinaryCommandDispatchAcceptedEvent = {
  deviceId: string;
  desired: boolean;
  startedAtMs: number;
  /** The window the command was sent with; it is due for confirmation at `startedAtMs` plus this. */
  confirmationWindowMs: number;
  /**
   * The switch binding the command was sent on, as the pending entry holds it:
   * `undefined` for a device whose on/off switch was never chosen in setup.
   */
  binarySwitchGeneration: number | undefined;
};

export type BinaryCommandLifecycleListener = {
  onDispatchAccepted?: (event: BinaryCommandDispatchAcceptedEvent) => void;
  onDispatchFailed?: (event: BinaryCommandLifecycleEvent) => void;
  onConfirmed?: (event: BinaryCommandLifecycleEvent) => void;
  onTimedOut?: (event: BinaryCommandLifecycleEvent) => void;
  /**
   * A confirmed PELS turn-ON the device has since reported OFF, with no PELS
   * command in between: the turn-ON did not stick, whether the device rejected
   * it or something switched it off later. Raised once per OFF by the settle
   * sweep, so on whichever lane ran it, as {@link onTimedOut} is.
   */
  onTurnOnReverted?: (event: BinaryCommandLifecycleEvent) => void;
};

/** A PELS turn-ON the device's own report confirmed, watched for the device undoing it. */
type ConfirmedTurnOn = {
  /** The device report that confirmed the turn-ON. */
  confirmedAtMs: number;
  /** An OFF before this is the device rejecting the turn-ON ({@link CONTRADICTED_TURN_ON_WINDOW_MS}). */
  windowEndsAtMs: number;
  binarySwitchGeneration?: number;
  /** The OFF already reported; cleared when the device is next observed ON. */
  offReportedAtMs?: number;
};

/**
 * Observer-owned facade over the pending-binary-command map. The backing
 * `Record` is supplied by the engine at construction; it is the only SHARED
 * state the store mutates (the deferred-confirmation and recent-confirmed-off
 * maps are private to it), and plan-/executor-side consumers read it only
 * through this class — the `hasActive*` predicates for "is something in
 * flight", `get` / `peek` when the record itself is needed — so the store is
 * the single source of truth in both directions.
 */
export class PendingBinaryCommandStore {
  private readonly lastResortOffByDevice = new Map<string, {
    observedAtMs: number; generation: number | undefined;
  }>();

  private readonly lastResortOffSettledAtByDevice = new Map<string, number>();

  getLastResortOffSettledAt(deviceId: string): number {
    return this.lastResortOffSettledAtByDevice.get(deviceId) ?? 0;
  }

  ownsLastResortOff(deviceId: string, observedAtMs: number, generation: number | undefined): boolean {
    const off = this.lastResortOffByDevice.get(deviceId);
    return off !== undefined && off.observedAtMs === observedAtMs && off.generation === generation;
  }

  hasLastResortOwnership(): boolean { return this.lastResortOffByDevice.size > 0; }

  recordLastResortConfirmation(
    deviceId: string, pending: PendingBinaryCommand, observedAtMs: number,
  ): void {
    if (pending.desired || pending.lastResortMaximumW === undefined) {
      this.lastResortOffByDevice.delete(deviceId);
      return;
    }
    this.lastResortOffSettledAtByDevice.set(deviceId, Math.max(Date.now(), observedAtMs));
    this.lastResortOffByDevice.set(deviceId, { observedAtMs, generation: pending.binarySwitchGeneration });
  }

  reconcileLastResortOwnership(liveById: ReadonlyMap<string, PendingBinaryLiveDevice>): void {
    for (const [id, ownership] of this.lastResortOffByDevice) {
      const live = liveById.get(id);
      const observation = live?.binaryCommandConfirmation;
      if (live && (live.binarySwitchGeneration !== ownership.generation
        || (observation?.state === 'observed' && observation.observedAtMs >= ownership.observedAtMs
          && (observation.observedValue || observation.observedAtMs !== ownership.observedAtMs)))) {
        this.lastResortOffByDevice.delete(id);
      }
    }
  }

  private recordLastResortOffSettled(deviceId: string, pending: PendingBinaryCommand | undefined): void {
    if (pending && !pending.desired && pending.lastResortMaximumW !== undefined) {
      this.lastResortOffSettledAtByDevice.set(deviceId, Date.now());
    }
  }

  private readonly recentConfirmedOffByDevice = new Map<string, {
    confirmedAtMs: number;
    binarySwitchGeneration?: number;
  }>();

  /**
   * A confirmed PELS turn-ON. The device's own ON report can confirm the write
   * before it returns, and the device can then report OFF seconds later: an OFF
   * within {@link CONTRADICTED_TURN_ON_WINDOW_MS} of the confirming report is
   * the device rejecting the turn-ON, so it stays PELS's own and never starts
   * the external-off hold. Every OFF after the turn-ON, inside the window or
   * later, is reported as the turn-ON not sticking (`onTurnOnReverted`), so PELS
   * turns the device on again only after the failed-start back-off
   * (`lib/plan/admission/binaryCommandReachability.ts`). The entry is kept until
   * PELS records another command for the device.
   */
  private readonly recentConfirmedOnByDevice = new Map<string, ConfirmedTurnOn>();

  /** Stops in a row the device answered with a refusal, until it takes a command or is observed off. */
  private readonly refusedStopsByDevice = new Map<string, { count: number; binarySwitchGeneration?: number }>();

  refusedStopsInARow(deviceId: string): number {
    return this.refusedStopsByDevice.get(deviceId)?.count ?? 0;
  }

  private recordRefusedStop(deviceId: string, command: BinaryCommandLifecycleEvent): void {
    if (command.desired || command.refused !== true) return;
    const count = this.refusedStopsInARow(deviceId) + 1;
    this.refusedStopsByDevice.set(deviceId, { count, binarySwitchGeneration: command.binarySwitchGeneration });
  }

  /** A device observed off no longer refuses to stop, and a re-bound switch has refused nothing. */
  reconcileRefusedStops(liveById: ReadonlyMap<string, PendingBinaryLiveDevice>): void {
    for (const [deviceId, refused] of this.refusedStopsByDevice) {
      const live = liveById.get(deviceId);
      if (!live) continue;
      const observation = live.binaryCommandConfirmation;
      const observedOff = observation?.state === 'observed' && !observation.observedValue;
      if (observedOff || live.binarySwitchGeneration !== refused.binarySwitchGeneration) {
        this.refusedStopsByDevice.delete(deviceId);
      }
    }
  }

  constructor(
    private readonly backing: Record<string, PendingBinaryCommand>,
    private readonly confirmationWindows: ConfirmationWindows,
    private readonly lifecycle?: BinaryCommandLifecycleListener,
  ) {}

  recordDispatchAccepted(deviceId: string, command: BinaryCommandLifecycleEvent): void {
    const pending = this.backing[deviceId];
    if (!pending) return;
    // The acceptance must belong to the entry it is flipping. Plan logic may
    // supersede an in-flight command with the opposite direction — only a
    // SAME-direction command is skipped as already pending — so a late
    // acceptance from the superseded write can arrive after `record` replaced
    // the entry. Flipping on device id alone would mark the REPLACEMENT
    // accepted on the strength of its predecessor's transport call, letting an
    // echo settle a command whose own write may not have been accepted yet.
    if (pending.desired !== command.desired || pending.binarySwitchGeneration !== command.binarySwitchGeneration
      || (command.startedAtMs !== undefined && pending.startedMs !== command.startedAtMs)) return;
    this.backing[deviceId] = { ...pending, dispatchState: 'accepted' };
    this.refusedStopsByDevice.delete(deviceId);
    this.lifecycle?.onDispatchAccepted?.({
      deviceId,
      desired: command.desired,
      startedAtMs: pending.startedMs,
      confirmationWindowMs: pending.confirmationWindowMs,
      binarySwitchGeneration: pending.binarySwitchGeneration,
    });
    // Nothing is replayed here. An echo that arrived before acceptance is not a
    // consumed event — `binaryCommandConfirmation` is a projection of the
    // device's CURRENT observed value, so it is still there on the next sweep,
    // which now sees `accepted` and confirms it. Parking a closure to fire from
    // here bought one sweep of latency and cost a stale-replay hazard: the
    // closure captured `pending`/`observation`/`liveDevice` from an older sweep,
    // and `record` replaces the entry WITHOUT clearing it, so a closure parked
    // for a superseded command could confirm its stale desired value against the
    // command that replaced it — stamping PELS-actuation provenance from it and
    // clearing the live entry. Re-reading the projection each sweep cannot go
    // stale against itself.
  }

  recordDispatchFailed(deviceId: string, command: BinaryCommandLifecycleEvent): void {
    const pending = this.backing[deviceId];
    if (pending?.binarySwitchGeneration !== command.binarySwitchGeneration
      || (command.startedAtMs !== undefined && (pending?.startedMs !== command.startedAtMs
        || pending.desired !== command.desired))) return;
    this.recordLastResortOffSettled(deviceId, pending);
    this.recordRefusedStop(deviceId, command);
    this.lifecycle?.onDispatchFailed?.({
      ...command,
      deviceId,
      startedAtMs: pending?.startedMs,
      settledAtMs: Date.now(),
    });
  }

  lifecycleConfirmed(
    deviceId: string,
    command: PendingBinaryCommand,
    observation: ObservedBinaryCommandConfirmation,
  ): void {
    this.lifecycle?.onConfirmed?.({
      deviceId,
      desired: command.desired,
      binarySwitchGeneration: command.binarySwitchGeneration,
      startedAtMs: command.startedMs,
      settledAtMs: observation.observedAtMs,
    });
  }

  lifecycleTimedOut(deviceId: string, command: PendingBinaryCommand): void {
    this.recordLastResortOffSettled(deviceId, command);
    this.confirmationWindows.unconfirmed(deviceId);
    this.lifecycle?.onTimedOut?.({
      deviceId,
      desired: command.desired,
      binarySwitchGeneration: command.binarySwitchGeneration,
      startedAtMs: command.startedMs,
      settledAtMs: Date.now(),
    });
  }

  /**
   * Record a freshly issued command keyed by `deviceId`; replaces any prior
   * entry. The command takes the device's confirmation window now and keeps it.
   */
  record(deviceId: string, command: Omit<PendingBinaryCommand, 'dispatchState' | 'confirmationWindowMs'>): void {
    this.recentConfirmedOnByDevice.delete(deviceId);
    this.backing[deviceId] = {
      ...command,
      confirmationWindowMs: this.confirmationWindows.windowMs(deviceId, command.desired, command.startedMs),
      dispatchState: 'dispatching',
    };
  }

  /** Whether transport accepted the request and observer settlement may commit it. */
  isDispatchAccepted(deviceId: string): boolean {
    return this.backing[deviceId]?.dispatchState === 'accepted';
  }

  /**
   * Preserve telemetry-confirmed PELS actuation provenance after pending is
   * cleared. This covers later duplicate/reordered OFF observations. It is
   * deliberately never created from request acceptance alone: after the
   * pending window, an unconfirmed OFF without transaction attribution is
   * indistinguishable from a user's manual action and must remain eligible to start an external-off hold.
   */
  recordConfirmedBinaryCommand(
    deviceId: string, desired: boolean, confirmedAtMs = Date.now(), binarySwitchGeneration?: number,
  ): void {
    const current = this.recentConfirmedOffByDevice.get(deviceId);
    if (desired) {
      if (
        current && confirmedAtMs > current.confirmedAtMs
      ) {
        this.recentConfirmedOffByDevice.delete(deviceId);
      }
      return;
    }
    if (current && current.binarySwitchGeneration === binarySwitchGeneration
        && current.confirmedAtMs > confirmedAtMs) return;
    this.recentConfirmedOffByDevice.set(deviceId, { confirmedAtMs, binarySwitchGeneration });
  }

  /** Remember a confirmed turn-ON, confirmed by the device report at `confirmedAtMs`. */
  recordConfirmedTurnOn(deviceId: string, command: PendingBinaryCommand, confirmedAtMs: number): void {
    this.recentConfirmedOnByDevice.set(deviceId, {
      confirmedAtMs,
      windowEndsAtMs: confirmedAtMs + CONTRADICTED_TURN_ON_WINDOW_MS,
      binarySwitchGeneration: command.binarySwitchGeneration,
    });
  }

  /**
   * Report each OFF the device shows after a confirmed turn-ON once, and watch
   * for the next one after the device is observed ON again. A charger confirmed
   * on its charging activity reports only an OFF inside the window: it stops
   * charging later for reasons of its own. A device whose switch was re-bound
   * is forgotten. Run by the settle sweep, which owns the
   * store's lifecycle bookkeeping.
   */
  reconcileConfirmedTurnOns(liveById: ReadonlyMap<string, PendingBinaryLiveDevice>): void {
    for (const [deviceId, confirmedOn] of this.recentConfirmedOnByDevice) {
      const live = liveById.get(deviceId);
      const observation = live?.binaryCommandConfirmation;
      if (!live || observation?.state !== 'observed') continue;
      if (live.binarySwitchGeneration !== confirmedOn.binarySwitchGeneration) {
        this.recentConfirmedOnByDevice.delete(deviceId);
        continue;
      }
      const { observedValue, observedAtMs } = observation;
      if (observedAtMs < confirmedOn.confirmedAtMs) continue;
      if (observedValue) {
        if (confirmedOn.offReportedAtMs !== undefined && observedAtMs > confirmedOn.offReportedAtMs) {
          delete confirmedOn.offReportedAtMs;
        }
      } else if (confirmedOn.offReportedAtMs === undefined
        && (observedAtMs < confirmedOn.windowEndsAtMs || live.confirmsOnActivity !== true)) {
        confirmedOn.offReportedAtMs = observedAtMs;
        this.reportRevertedTurnOn(live, confirmedOn, observedAtMs);
      }
    }
  }

  /**
   * PELS's turn-ON did not stick: a failed start, whether the device rejected
   * it or something switched it off later. Every such OFF is reported, so a
   * device that keeps going off waits out a longer back-off each time.
   */
  private reportRevertedTurnOn(
    live: PendingBinaryLiveDevice,
    confirmedOn: ConfirmedTurnOn,
    revertedAtMs: number,
  ): void {
    emitPendingCommandDebug({
      event: 'binary_turn_on_reverted',
      deviceId: live.id,
      deviceName: live.name,
      controlAxis: 'binary',
      confirmedAtMs: confirmedOn.confirmedAtMs,
      revertedAtMs,
      revertDelayMs: revertedAtMs - confirmedOn.confirmedAtMs,
      rejected: revertedAtMs < confirmedOn.windowEndsAtMs,
    });
    this.lifecycle?.onTurnOnReverted?.({
      deviceId: live.id,
      desired: true,
      binarySwitchGeneration: confirmedOn.binarySwitchGeneration,
      settledAtMs: revertedAtMs,
    });
  }

  /** An OFF inside a confirmed turn-ON's window: the device rejecting the turn-ON. */
  private isRejectingTurnOn(
    deviceId: string, nowMs: number, binarySwitchGeneration?: number,
  ): boolean {
    const recent = this.recentConfirmedOnByDevice.get(deviceId);
    if (!recent || recent.binarySwitchGeneration !== binarySwitchGeneration) return false;
    return nowMs < recent.windowEndsAtMs;
  }

  hasRecentConfirmedOff(
    deviceId: string,
    nowMs = Date.now(),
    binarySwitchGeneration?: number,
  ): boolean {
    const recent = this.recentConfirmedOffByDevice.get(deviceId);
    if (!recent || recent.binarySwitchGeneration !== binarySwitchGeneration) return false;
    if ((nowMs - recent.confirmedAtMs) >= RECENT_CONFIRMED_BINARY_OFF_MS) {
      // This is NOT the eviction `hasActiveCommand` forbids a predicate: the map
      // is private to the store, so the delete fires no lifecycle callback and
      // requests no rebuild. Every production caller reads wall-clock time, for
      // which an expired window never un-expires, so the delete only reclaims
      // memory.
      this.recentConfirmedOffByDevice.delete(deviceId);
      return false;
    }
    return true;
  }

  clearRecentConfirmedOff(
    deviceId: string,
    observedOnAtMs?: number,
  ): void {
    const ownership = this.lastResortOffByDevice.get(deviceId);
    if (ownership && (observedOnAtMs === undefined || observedOnAtMs > ownership.observedAtMs)) {
      this.lastResortOffByDevice.delete(deviceId);
    }
    const recent = this.recentConfirmedOffByDevice.get(deviceId);
    if (
      recent && (observedOnAtMs === undefined || observedOnAtMs > recent.confirmedAtMs)
    ) {
      this.recentConfirmedOffByDevice.delete(deviceId);
    }
  }

  /**
   * The provenance question — "was this binary change PELS's own?" — asked on
   * the OBSERVATION path: `lib/observer/externalOffHoldDetection.ts` routes every
   * `observedControlStateChanged` event through
   * `composedPlanEngine.hasAttributablePendingBinaryCommand` to here, to decide
   * whether an OFF may start an external-off hold.
   *
   * A query, so it may not command. Reading through the freshness-evicting
   * `get` made this `is…` method mutate the shared backing record and fire
   * {@link lifecycleTimedOut}, whose listener `createBinaryCommandReachability`
   * (`lib/plan/admission/binaryCommandReachability.ts`) counts a reachability
   * failure, arms a retry backoff and calls `requestRebuild()`. Expiring a
   * command is a lifecycle decision, and it belongs to the two callers that own
   * it — `get` and `reconcilePendingEntry`. Asking who actuated a device is not
   * an occasion to make it. Same rule as {@link hasActiveCommand}, and the two
   * predicates answer identically for an expired entry — `false` — so nothing
   * downstream sees a different verdict; only the side effect is gone.
   *
   * Reading `get` here was one of two ways an observation reached the planner,
   * and it was the narrower one. The same Homey event also emits
   * `observedStateChanged` (`lib/device/transport/managerRealtimeHandlers.ts`
   * emits it first, and unconditionally), which
   * `setup/appInit/planObservedStateSubscription.ts` turns into
   * `syncLivePlanState`; that runs the reconcile sweep for EVERY pending entry,
   * so it reached the same escalation for devices this observation said nothing
   * about. Both are closed: `createBinaryCommandReachability` no longer
   * requests an immediate rebuild from `onTimedOut`, only from the dispatch
   * lane (it still arms the retry timer, which is bookkeeping, not a
   * device-picked moment to re-plan). Keep it
   * that way — an observation may refresh the UI and drive the executor's
   * settlement, and it may un-suppress a rebuild, but the capacity decision
   * belongs to the whole-home reading.
   */
  isBinaryChangeAttributableToPels(
    deviceId: string,
    binarySwitchGeneration?: number,
  ): boolean {
    const pending = this.peek(deviceId);
    const nowMs = Date.now();
    return (pending?.binarySwitchGeneration === binarySwitchGeneration && this.hasActiveCommand(deviceId))
      || this.hasRecentConfirmedOff(deviceId, nowMs, binarySwitchGeneration)
      || this.isRejectingTurnOn(deviceId, nowMs, binarySwitchGeneration);
  }

  /** Clear the pending entry for a device, if any. */
  clear(deviceId: string): void {
    delete this.backing[deviceId];
  }

  /** Return the active pending entry, transparently evicting stale entries. */
  get(deviceId: string): PendingBinaryCommand | undefined {
    const entry = this.backing[deviceId];
    if (!entry) return undefined;
    const nowMs = Date.now();
    if (isPendingBinaryCommandActive({ pending: entry, nowMs })) return entry;
    delete this.backing[deviceId];
    this.lifecycleTimedOut(deviceId, entry);
    emitPendingCommandDebug({
      event: 'pending_binary_command_cleared',
      reason: 'stale_age',
      deviceId,
      desired: entry.desired,
      ageMs: nowMs - entry.startedMs,
      timeoutMs: entry.confirmationWindowMs,
    });
    return undefined;
  }

  /**
   * Return the raw pending entry without freshness-eviction; used by plan
   * helpers that read fields like `desired` even after the window expired.
   */
  peek(deviceId: string): PendingBinaryCommand | undefined {
    return this.backing[deviceId];
  }

  /**
   * The three in-flight questions, answered here so no consumer re-derives them.
   *
   * They exist because "is a binary command in flight" is really two different
   * questions and the answers are not interchangeable: the owner-facing
   * "Resuming" state and the restore serializer want a pending turn-ON, while
   * the shortfall log wants ANY direction (a turn-OFF is as much mid-actuation
   * as a turn-ON). Hand-rolling either from `peek` is how the same field name
   * came to mean both, so read the question you actually mean.
   *
   * Non-evicting by construction: an expired entry answers `false` but stays in
   * the backing store, because eviction fires the timeout lifecycle and belongs
   * to `get`/`reconcilePendingEntry`, not to a predicate a projection may call.
   */
  hasActiveCommand(deviceId: string): boolean {
    return isPendingBinaryCommandActive({ pending: this.backing[deviceId] });
  }

  /**
   * The active entry, read without expiring it. For presentation reads: they may
   * ask what is in flight, but expiring a command (and firing
   * {@link lifecycleTimedOut}) is the settle sweep's decision, as with
   * {@link hasActiveCommand}.
   */
  peekActive(deviceId: string): PendingBinaryCommand | undefined {
    return this.hasActiveCommand(deviceId) ? this.backing[deviceId] : undefined;
  }

  /** A pending turn-ON, specifically. See {@link hasActiveCommand}. */
  hasActiveTurnOn(deviceId: string): boolean {
    return this.hasActiveCommand(deviceId) && this.backing[deviceId]?.desired === true;
  }

  /** A pending turn-OFF, specifically. See {@link hasActiveCommand}. */
  hasActiveTurnOff(deviceId: string): boolean {
    return this.hasActiveCommand(deviceId) && this.backing[deviceId]?.desired === false;
  }

  /** True if the store carries at least one entry. */
  hasAny(): boolean {
    return Object.keys(this.backing).length > 0;
  }

  /** Iterate all entries (active + expired). Order is insertion order. */
  entries(): Array<[string, PendingBinaryCommand]> {
    return Object.entries(this.backing);
  }
}

export function createPendingBinaryCommandStore(
  backing: Record<string, PendingBinaryCommand>,
  confirmationWindows: ConfirmationWindows,
  lifecycle?: BinaryCommandLifecycleListener,
): PendingBinaryCommandStore {
  return new PendingBinaryCommandStore(backing, confirmationWindows, lifecycle);
}

/** A pending binary command telemetry just confirmed. */
export type PendingBinaryConfirmation = {
  liveDevice: PendingBinaryLiveDevice;
  pending: PendingBinaryCommand;
  source: PendingObservationSource;
  confirmedAtMs: number;
};

/**
 * Per-cycle reconciliation sweep. For every pending entry, either:
 *
 * - confirm and clear (telemetry on the matching capability arrived with
 *   the desired value) — invokes `onConfirmed` first,
 * - drop and clear (window expired without confirmation),
 * - record progress (an observation that disagrees with desired updates
 *   the `lastObserved*` fields for diagnostics).
 *
 * Returns true when at least one entry changed (added, removed, or
 * progress fields mutated). This drives the live-plan refresh in
 * `PlanService.syncLivePlanState`.
 */
export function syncPendingBinaryCommands(
  store: PendingBinaryCommandStore,
  liveDevices: PendingBinaryLiveDevice[],
  source: PendingObservationSource,
  onConfirmed?: (confirmation: PendingBinaryConfirmation) => void,
): boolean {
  const liveById = new Map(liveDevices.map((device) => [device.id, device]));
  store.reconcileLastResortOwnership(liveById);
  const nowMs = Date.now();
  store.reconcileConfirmedTurnOns(liveById);
  store.reconcileRefusedStops(liveById);
  let changed = false;

  for (const [deviceId, pending] of store.entries()) {
    const liveDevice = liveById.get(deviceId);
    if (reconcilePendingEntry(store, deviceId, pending, liveDevice, source, nowMs, onConfirmed)) {
      changed = true;
    }
  }

  return changed;
}

function reconcilePendingEntry(
  store: PendingBinaryCommandStore,
  deviceId: string,
  pending: PendingBinaryCommand,
  liveDevice: PendingBinaryLiveDevice | undefined,
  source: PendingObservationSource,
  nowMs: number,
  onConfirmed: ((confirmation: PendingBinaryConfirmation) => void) | undefined,
): boolean {
  if (liveDevice && liveDevice.binarySwitchGeneration !== pending.binarySwitchGeneration) {
    store.clear(deviceId);
    return true;
  }
  if (!isPendingBinaryCommandActive({
    pending,
    nowMs,
  })) {
    store.clear(deviceId);
    store.lifecycleTimedOut(deviceId, pending);
    emitPendingCommandDebug({
      event: 'pending_binary_command_timed_out',
      deviceId,
      deviceName: liveDevice ? liveDevice.name : undefined,
      controlAxis: 'binary',
      desired: pending.desired,
      ageMs: nowMs - pending.startedMs,
      timeoutMs: pending.confirmationWindowMs,
      lastObservedValue: pending.lastObservedValue,
      lastObservedSource: pending.lastObservedSource,
    });
    return true;
  }
  if (!liveDevice) return false;

  const observation = getSettlingBinaryObservation(liveDevice, pending);
  if (!observation) return false;
  const observedValue = observation.observedValue;
  if (observedValue === pending.desired) {
    // Observer settlement may only commit once transport has accepted the
    // request. Until then this is a no-op, NOT a deferral: the observation is a
    // projection of the device's current value, so the next sweep sees the same
    // echo against an accepted entry and confirms it then. A contradiction
    // arriving first simply falls through below and supersedes it, with no
    // parked evidence to cancel.
    if (!store.isDispatchAccepted(deviceId)) return false;
    confirmPendingBinaryCommand(store, pending, liveDevice, source, observation, onConfirmed);
    return true;
  }

  if (
    pending.lastObservedValue === observedValue
    && pending.lastObservedSource === source
    && pending.lastObservedAtMs === observation.observedAtMs
  ) {
    return false;
  }
  // Persist the latest disagreeing observation as a diagnostic breadcrumb;
  // the entry itself is the canonical observer-owned record so in-place
  // updates keep the live-plan refresh on the same identity.
  /* eslint-disable functional/immutable-data, no-param-reassign --
     observer-owned pending entry: in-place breadcrumb update preserved
     for diagnostic continuity (pre-PR-4 behaviour). */
  pending.lastObservedValue = observedValue;
  pending.lastObservedSource = source;
  pending.lastObservedAtMs = observation.observedAtMs;
  /* eslint-enable functional/immutable-data, no-param-reassign */
  emitPendingCommandDebug({
    event: 'pending_binary_command_waiting',
    deviceId,
    deviceName: liveDevice.name,
    controlAxis: 'binary',
    observedValue,
    expected: pending.desired,
    source,
  });
  return true;
}

function confirmPendingBinaryCommand(
  store: PendingBinaryCommandStore,
  pending: PendingBinaryCommand,
  liveDevice: PendingBinaryLiveDevice,
  source: PendingObservationSource,
  observation: ObservedBinaryCommandConfirmation,
  onConfirmed: ((confirmation: PendingBinaryConfirmation) => void) | undefined,
): void {
  const deviceId = liveDevice.id;
  store.recordConfirmedBinaryCommand(
    deviceId, pending.desired, observation.observedAtMs, pending.binarySwitchGeneration,
  );
  store.recordLastResortConfirmation(deviceId, pending, observation.observedAtMs);
  if (pending.desired) store.recordConfirmedTurnOn(deviceId, pending, observation.observedAtMs);
  onConfirmed?.({
    liveDevice,
    pending,
    source,
    confirmedAtMs: observation.observedAtMs,
  });
  store.lifecycleConfirmed(deviceId, pending, observation);
  store.clear(deviceId);
  emitPendingCommandDebug({
    event: 'pending_binary_command_confirmed',
    deviceId,
    deviceName: liveDevice.name,
    controlAxis: 'binary',
    observedValue: observation.observedValue,
    source,
  });
}

type ObservedBinaryCommandConfirmation = Extract<
  PendingBinaryLiveDevice['binaryCommandConfirmation'],
  { state: 'observed' }
>;

function getSettlingBinaryObservation(
  liveDevice: PendingBinaryLiveDevice,
  pending: PendingBinaryCommand,
): ObservedBinaryCommandConfirmation | undefined {
  const observation = liveDevice.binaryCommandConfirmation;
  if (observation.state === 'unavailable') return undefined;
  if (!Number.isFinite(observation.observedAtMs)) return undefined;
  // Millisecond timestamps can be equal when Homey echoes the capability value
  // synchronously inside the SDK write. The command was only dispatched because
  // the prior observed value disagreed, so a matching observation at the same
  // timestamp is valid post-dispatch evidence.
  if (observation.observedAtMs < pending.startedMs) return undefined;
  return observation;
}
