import type {
  BinaryCommandDispatchAcceptedEvent,
  BinaryCommandLifecycleEvent,
  BinaryCommandLifecycleListener,
} from '../../observer/pendingBinaryCommands';
import { getLogger } from '../../logging/logger';

const logger = getLogger('plan/binary-command-reachability');

/**
 * Why the last command failed. `refused`: the device answered the write with
 * a no (a dispatch failure marked `refused`, `isDeviceRefusal`). `unanswered`:
 * the command timed out, or its write failed without the device answering it
 * (a busy or unavailable Homey, a gateway, a Z-Wave node with no
 * acknowledgement). `reverted`: the device took a start and then went off
 * again, whether it rejected the start or something switched it off later.
 */
type FailureCause = 'refused' | 'unanswered' | 'reverted';

const minutes = (values: readonly number[]): readonly number[] => values.map((value) => value * 60 * 1000);

/**
 * The wait before each retry, by cause; the last entry repeats. A start that did
 * not stick is tried again sooner (5, 10, then every 15 minutes): it showed
 * the device is reachable and takes the write, and its wait is the planner's
 * own restore pace held a little longer, not a wait for a device to come back.
 * This is the one wait before PELS sends a device a turn-on again after it went
 * off; the executor does not hold a turn-on (`lib/executor/binaryControlShared.ts`).
 */
const RETRY_DELAYS_MS: Record<FailureCause, readonly number[]> = {
  refused: minutes([15, 30, 60]),
  unanswered: minutes([15, 30, 60]),
  reverted: minutes([5, 10, 15]),
};
/**
 * A charger with a car on the cable whose start was refused or never answered
 * is tried again every 15 minutes, not after 30 and 60. A car that would not
 * start often accepts a later try, and a longer wait can cost a whole charging
 * hour.
 */
const CONNECTED_CHARGER_RETRY_DELAY_MS = 15 * 60 * 1000;
/**
 * A start the device has kept this long has stuck: the failure count starts
 * over, so the next OFF waits the first step of the ladder again.
 */
export const TURN_ON_KEPT_MS = 15 * 60 * 1000;

/**
 * A failed write is a refusal only when the device answered it with a no
 * (`refused`, set by the dispatch from `isDeviceRefusal`). A start whose write
 * failed any other way is `unanswered`: the device gave no answer to it.
 */
const resolveFailureCause = (
  event: BinaryCommandLifecycleEvent, lane: 'dispatch' | 'sweep' | 'revert',
): FailureCause => {
  if (lane === 'revert') return 'reverted';
  return lane === 'dispatch' && event.refused === true ? 'refused' : 'unanswered';
};

const REASON_BY_CAUSE = {
  refused: 'binary_command_refused',
  unanswered: 'binary_command_retry',
  reverted: 'binary_command_reverted',
} as const satisfies Record<FailureCause, BinaryCommandabilityProjection['reason']>;

/**
 * A device's back-off, kept per device id and owned by the switch binding it
 * was earned on. When the owner chooses another on/off switch for the device,
 * the binding generation changes and the state is forgotten, as by `clear`:
 * the back-off, the failure count and the retry rebuild all go.
 */
type ReachabilityState = {
  /**
   * The switch binding the state was earned on, from the command's lifecycle
   * event (`BinarySwitchBindings`); `undefined` for a device whose switch was
   * never chosen in setup. Compared as is, so a first choice also forgets it.
   */
  binarySwitchGeneration: number | undefined;
  /**
   * The direction that failed. A start backs off after any failure; a stop
   * only after the device refused it (`onDispatchFailed` with `refused`). Either
   * is forgotten once the device is observed in that state, unless that state
   * is a start PELS sent that is still settling ({@link isStartSettling}).
   */
  desired: boolean;
  failures: number;
  retryAtMs?: number;
  /** When the last failure was recorded; a charger connection after it is a new session. */
  failedAtMs?: number;
  sawUnavailable?: boolean;
  /** The device was last projected as a charger with a car on the cable. */
  connectedCharger?: boolean;
  /**
   * Why the last failure happened. It picks the retry ladder and what the owner
   * is told; every cause is tried again.
   */
  cause?: FailureCause;
  /**
   * A start confirmed after earlier failures. The count is kept until the
   * device has stayed on for {@link TURN_ON_KEPT_MS}, so a device that goes off
   * again soon after each start backs off longer each time.
   */
  confirmedAtMs?: number;
  /**
   * The confirmation deadline of a start PELS sent after earlier failures, set
   * when the transport accepts it and dropped when it is confirmed, times out
   * or is undone. Until then an ON report is that start settling, not the
   * device coming on by itself, so it keeps the count for `onConfirmed`. It
   * lapses at the deadline, so a pending entry that ends with no lifecycle
   * event leaves it inert. A re-bound switch forgets the whole state instead.
   */
  startDueAtMs?: number;
};

export type BinaryCommandabilityProjection = {
  commandableNow: boolean;
  reason: 'none' | 'binary_command_retry' | 'binary_command_refused' | 'binary_command_reverted';
};

/**
 * The device refused PELS's last command and is waiting out its backoff. For a
 * device that is on, that command was a stop: PELS sends it no other stop until
 * the backoff ends, whatever holds it, and it is no lever for shedding.
 */
export const isWaitingAfterRefusal = (
  device: { commandableNow: boolean; commandabilityReason?: string },
): boolean => !device.commandableNow && device.commandabilityReason === 'binary_command_refused';

/** The device waits out the back-off after a command that failed, whatever the cause. */
export const isWaitingToRetryCommand = (device: { commandabilityReason?: string }): boolean => (
  Object.values(REASON_BY_CAUSE).some((reason) => reason === device.commandabilityReason)
);

export type BinaryCommandabilityProjectionInput = {
  deviceId: string;
  base: boolean;
  observedOn: boolean;
  available: boolean;
  /**
   * When an EV charger's current connection started, as the car-link probe
   * saw it; absent for other devices and for an unplugged charger.
   */
  connectedAtMs?: number;
  /**
   * The device's current switch binding, as the transport stamped it on the
   * observed device; `undefined` for a device whose switch was never chosen in
   * setup. A back-off earned on another binding is forgotten.
   */
  binarySwitchGeneration: number | undefined;
};

export type BinaryCommandReachability = {
  lifecycle: BinaryCommandLifecycleListener;
  project: (params: BinaryCommandabilityProjectionInput) => BinaryCommandabilityProjection;
  prune: (presentDeviceIds: ReadonlySet<string>) => void;
  dispose: () => void;
};

/**
 * A charger whose car was plugged in after a start failed is in a new session.
 * A charger left waiting to start often starts once the car is plugged in
 * again, so the old backoff no longer predicts the next start.
 */
const startsNewChargerSession = (current: ReachabilityState, connectedAtMs: number | undefined): boolean => (
  current.desired && connectedAtMs !== undefined
  && current.failedAtMs !== undefined && connectedAtMs > current.failedAtMs
);

/**
 * A start confirmed after earlier failures may still be undone, so its failure
 * count is kept (without a retry time) until {@link isStartSettling} ends. A
 * stop, or a start with no failures behind it, is simply cleared.
 */
const keptAfterConfirmedStart = (
  current: ReachabilityState, event: BinaryCommandLifecycleEvent,
): ReachabilityState | undefined => {
  if (!event.desired || current.failures === 0) return undefined;
  return {
    binarySwitchGeneration: current.binarySwitchGeneration,
    desired: true,
    failures: current.failures,
    failedAtMs: current.failedAtMs,
    confirmedAtMs: event.settledAtMs ?? Date.now(),
    ...(current.connectedCharger ? { connectedCharger: true } : {}),
  };
};

/**
 * The device is on after a start PELS sent following earlier failures: either
 * that start awaits its confirmation, or it is confirmed but not yet kept for
 * {@link TURN_ON_KEPT_MS}.
 */
const isStartSettling = (current: ReachabilityState, observedOn: boolean): boolean => {
  if (!observedOn) return false;
  const nowMs = Date.now();
  if (current.startDueAtMs !== undefined && nowMs < current.startDueAtMs) return true;
  return current.confirmedAtMs !== undefined && nowMs < current.confirmedAtMs + TURN_ON_KEPT_MS;
};

const confirmationDueAtMs = (event: BinaryCommandDispatchAcceptedEvent): number => (
  event.startedAtMs + event.confirmationWindowMs
);

/**
 * A start the transport accepted keeps the earlier failures; after any, it is
 * in flight until its confirmation is due.
 */
const acceptedStart = (
  startState: ReachabilityState | undefined, event: BinaryCommandDispatchAcceptedEvent,
): ReachabilityState => {
  const failures = startState?.failures ?? 0;
  return {
    binarySwitchGeneration: event.binarySwitchGeneration,
    desired: true,
    failures,
    retryAtMs: startState?.retryAtMs,
    failedAtMs: startState?.failedAtMs,
    cause: startState?.cause,
    ...(failures > 0 ? { startDueAtMs: confirmationDueAtMs(event) } : {}),
  };
};

/** The failures counted before this one: none once the last confirmed start was kept long enough. */
const priorFailureCount = (
  current: ReachabilityState | undefined, event: BinaryCommandLifecycleEvent,
): number => {
  if (current?.desired !== event.desired) return 0;
  const keptStart = current.confirmedAtMs !== undefined
    && (event.settledAtMs ?? Date.now()) - current.confirmedAtMs >= TURN_ON_KEPT_MS;
  return keptStart ? 0 : current.failures;
};

/** PELS turning off a start it still watches ends that start: its count does not carry over. */
const endsWatchedStart = (current: ReachabilityState | undefined, desired: boolean): boolean => (
  !desired && (current?.confirmedAtMs !== undefined || current?.startDueAtMs !== undefined)
);

const releasesBackoff = (
  current: ReachabilityState,
  { observedOn, available, connectedAtMs }: BinaryCommandabilityProjectionInput,
): boolean => (
  observedOn === current.desired || (available && current.sawUnavailable === true)
  || startsNewChargerSession(current, connectedAtMs)
);

type StateOnBinding = (deviceId: string, generation: number | undefined) => ReachabilityState | undefined;

export function createBinaryCommandReachability(
  requestRebuild: () => void,
  scheduleRebuild: (deviceId: string, dueAtMs: number) => void,
  clearScheduledRebuild: (deviceId: string) => void,
): BinaryCommandReachability {
  const stateByDevice = new Map<string, ReachabilityState>();
  let disposed = false;

  const clear = (deviceId: string): void => {
    clearScheduledRebuild(deviceId);
    stateByDevice.delete(deviceId);
  };

  /** The device's state on this switch binding; a state earned on another one is forgotten. */
  const stateOnBinding: StateOnBinding = (deviceId, generation) => {
    const current = stateByDevice.get(deviceId);
    if (current === undefined || current.binarySwitchGeneration === generation) return current;
    clear(deviceId);
    return undefined;
  };

  /**
   * The failure bookkeeping both lanes share: count it, arm the backoff, and
   * schedule the retry rebuild. Deliberately does NOT request an immediate
   * rebuild — that is the caller's decision, because the two lifecycle events
   * that land here arrive on different lanes and only one of them may ask.
   * Returns whether the failure was recorded, so a caller that may ask does not
   * have to re-derive the `disposed` / turn-OFF guards.
   */
  const recordFailure = (
    event: BinaryCommandLifecycleEvent,
    lane: 'dispatch' | 'sweep' | 'revert',
  ): boolean => {
    if (disposed) return false;
    // A stop that timed out, or that a Z-Wave relay did not acknowledge, keeps
    // its own retry path (`notes/state-management/zwave-relay-shed-recovery.md`).
    // Only a stop the device refused outright backs off: retrying it on every
    // meter reading cannot succeed, and while it is retried the shed counts as
    // relief on its way, so the capacity shortfall never opens.
    if (!event.desired && !(lane === 'dispatch' && event.refused === true)) return false;
    const current = stateOnBinding(event.deviceId, event.binarySwitchGeneration);
    const priorFailures = priorFailureCount(current, event);
    const cause = resolveFailureCause(event, lane);
    const ladder = RETRY_DELAYS_MS[cause];
    const failures = Math.min(priorFailures + 1, ladder.length);
    const connectedCharger = current?.connectedCharger === true;
    // A start the charger took and then lost follows the one reverted ladder;
    // the 15 minutes is for a car that would not start at all.
    const retryDelayMs = connectedCharger && cause !== 'reverted'
      ? CONNECTED_CHARGER_RETRY_DELAY_MS
      : ladder[failures - 1] ?? ladder.at(-1) ?? 0;
    // A start that did not stick waits from the OFF, not from the sweep that
    // noticed it, so the first try comes five minutes after the stop.
    const failedAtMs = lane === 'revert' && event.settledAtMs !== undefined
      ? Math.min(event.settledAtMs, Date.now()) : Date.now();
    const retryAtMs = failedAtMs + retryDelayMs;
    stateByDevice.set(event.deviceId, {
      binarySwitchGeneration: event.binarySwitchGeneration,
      desired: event.desired, failures, retryAtMs, failedAtMs, cause,
      ...(connectedCharger ? { connectedCharger } : {}),
    });
    scheduleRebuild(event.deviceId, retryAtMs);
    // The arming is the fact worth logging, and it is logged HERE rather than at
    // either call site so both lanes report it identically. The sweep lane asks
    // for no rebuild, so without this it would arm a 15/30/60-minute backoff with
    // no production signal at all: `pending_binary_command_timed_out` is a
    // `logger.debug` and the pino root sits at `info`, and `binary_command_retry`
    // is a commandability reason that never reaches a log line. Reading an absent
    // `binary_command_reachability_changed` as "the backoff never armed" was only
    // ever sound while the sweep lane also requested a rebuild
    // (`notes/ev-ready-by/README.md`).
    logger.info({
      event: 'binary_command_reachability_backoff_armed',
      component: 'plan',
      deviceId: event.deviceId,
      desired: event.desired,
      lane,
      failures,
      retryAtMs,
      retryDelayMs,
    });
    return true;
  };

  return {
    lifecycle: {
      onDispatchAccepted: (event) => {
        if (disposed) return;
        const watched = stateOnBinding(event.deviceId, event.binarySwitchGeneration);
        if (endsWatchedStart(watched, event.desired)) clear(event.deviceId);
        if (!event.desired) return;
        const current = stateByDevice.get(event.deviceId);
        if (current !== undefined && !current.desired) clear(event.deviceId);
        stateByDevice.set(event.deviceId, acceptedStart(current?.desired === true ? current : undefined, event));
        scheduleRebuild(event.deviceId, confirmationDueAtMs(event));
      },
      // The DISPATCH lane. A definite answer from the transport — a rejection,
      // a 4xx/5xx, an actuator that declined — delivered on the same call stack
      // as the write PELS itself issued. Asking for a rebuild here reports a
      // command outcome, not a device observation, so it stays.
      // A refused stop asks for no rebuild: the next whole-home reading
      // chooses another lever. Asking here could let any path that still
      // projects that stop dispatch it again at once.
      onDispatchFailed: (event) => {
        if (recordFailure(event, 'dispatch') && event.desired) requestRebuild();
      },
      // The SWEEP lane, and the reason the two are no longer the same function.
      // `onTimedOut` fires from `reconcilePendingEntry`, which runs on whichever
      // lane happened to call the sweep — including the OBSERVATION lane, where
      // `setup/appInit/planObservedStateSubscription.ts` turns every
      // `observedStateChanged` event into `syncLivePlanState`. Requesting a
      // rebuild from here therefore let a device observation drive the planner,
      // which it may not do: an observation may update the UI and drive the
      // executor, but the capacity decision belongs to the whole-home reading,
      // and a rebuild driven by a device event runs against a reading taken
      // before the change (root `AGENTS.md` § Control Flow).
      //
      // No escalation is lost by staying quiet, and the reason is ORDERING, not
      // cadence. `recordFailure` above writes `stateByDevice` synchronously, and
      // `buildPlanForRebuild` runs the sweep BEFORE it reads the devices
      // (`lib/plan/planServiceRebuild.ts` — sweep, then `getPlanDevices()`, whose
      // `project` call reads that state). So whichever rebuild comes next raises
      // this timeout and projects the device uncommandable in the SAME pass that
      // would otherwise have acted on it. There is no pass in which the planner
      // selects this device believing it still commandable.
      //
      // That ordering is the whole argument, and it is sufficient. Deliberately
      // do NOT prop it up with a claim about how soon the next rebuild arrives —
      // two such claims look true and are not. `POWER_SAMPLE_REBUILD_CADENCE.maxIntervalMs`
      // (30 s) is evaluated per ARRIVING sample, so it bounds nothing on
      // `power_source = flow`, where cadence is the owner's Flow cadence and
      // `MeterSilenceEscalation` is explicitly not a heartbeat. And
      // on `homey_energy` the tight-noop backoff returns `false` ABOVE the
      // max-interval escape (`lib/plan/rebuildScheduler/policy.ts`), holding
      // rebuilds up to `TIGHT_NOOP_BACKOFF_MAX_MS` (120 s) in exactly the
      // tight-headroom state a failed resume creates — and the usual escape,
      // `PlanRebuildThrottle.onObservation`, cannot fire, because a
      // device that stopped answering emits no observation.
      //
      // Nor does the confirmation deadline cover it. The timer `onDispatchAccepted`
      // arms for `startedAtMs + confirmationWindowMs` usually fires at
      // this instant, but is not guaranteed to be there: a Flow-backed binary write
      // awaits an SDK trigger with no timeout, so its entry can reach expiry still
      // `dispatching` and never accepted; `project` below calls `clear` —
      // cancelling that timer — for any device that flaps unavailable and back
      // inside the window; and the `scheduleRebuild` above REPLACES it, because
      // both share the timer key `binaryCommandReachability:<homeId>:<deviceId>`
      // and the registry clears the old handle on register. That replacement
      // loses at most the deadline's own rebuild: a command times out only once
      // its age reaches its `confirmationWindowMs`, when that deadline is
      // due, so a sweep that gets there first (the observation lane's, say) has
      // already recorded the failure the rebuild was for, and what is deferred is
      // the cosmetic part below. The reverse order needs PELS to dispatch a
      // turn-on during the backoff, which it does not: `project` keeps the device
      // uncommandable until `retryAtMs`.
      //
      // What IS deferred is cosmetic: the committed plan snapshot and the settings
      // UI keep showing the device commandable until the next rebuild. The retry
      // rebuild armed above is the long backstop, and it un-blocks rather than
      // blocks — `project` compares `Date.now()` against `retryAtMs` at read time.
      onTimedOut: (event) => {
        recordFailure(event, 'sweep');
      },
      // A start the device took and then went off again, at once or later, with
      // no PELS command in between, did not stick: it backs off on the
      // `reverted` ladder. Raised by the same settle sweep as `onTimedOut`, so
      // it asks for no rebuild either.
      onTurnOnReverted: (event) => {
        recordFailure(event, 'revert');
      },
      onConfirmed: (event) => {
        const current = disposed ? undefined : stateOnBinding(event.deviceId, event.binarySwitchGeneration);
        if (current?.desired !== event.desired) return;
        const kept = keptAfterConfirmedStart(current, event);
        if (!kept) {
          clear(event.deviceId);
          return;
        }
        clearScheduledRebuild(event.deviceId);
        stateByDevice.set(event.deviceId, kept);
      },
    },
    project: (input) => {
      const { deviceId, base, available, connectedAtMs } = input;
      const current = disposed ? undefined : stateOnBinding(deviceId, input.binarySwitchGeneration);
      if (!current || isStartSettling(current, input.observedOn)) return { commandableNow: base, reason: 'none' };
      if (releasesBackoff(current, input)) {
        clear(deviceId);
        return { commandableNow: base, reason: 'none' };
      }
      const connectedCharger = connectedAtMs !== undefined;
      if ((!available && !current.sawUnavailable) || connectedCharger !== (current.connectedCharger === true)) {
        stateByDevice.set(deviceId, {
          ...current, sawUnavailable: current.sawUnavailable || !available, connectedCharger,
        });
      }
      if (!base) return { commandableNow: false, reason: 'none' };
      const retryAtMs = current.retryAtMs;
      if (retryAtMs === undefined || Date.now() >= retryAtMs) {
        return { commandableNow: true, reason: 'none' };
      }
      return { commandableNow: false, reason: REASON_BY_CAUSE[current.cause ?? 'unanswered'] };
    },
    prune: (presentDeviceIds) => {
      if (disposed) return;
      for (const deviceId of stateByDevice.keys()) {
        if (!presentDeviceIds.has(deviceId)) clear(deviceId);
      }
    },
    dispose: () => {
      disposed = true;
      for (const deviceId of stateByDevice.keys()) clearScheduledRebuild(deviceId);
      stateByDevice.clear();
    },
  };
}
