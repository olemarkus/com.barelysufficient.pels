import type {
  HomeBatteryClaimObservation,
  HomeBatteryControlCapability,
  HomeBatteryControlSurface,
  HomeBatteryLevelObservation,
  HomeBatterySetpointRange,
} from '../../packages/contracts/src/types';
import type { ObservedDeviceStateRefreshPayload } from '../../packages/contracts/src/observedDeviceState';
import type { StorageSentSetpoint, StorageVerdict } from '../../packages/planner-types/src/planInputDevice';
import type { StorageReleaseReason } from '../planContract/storageDecision';
import type { AppActionControlTarget, StorageControlBinding, StorageClaimRejected } from './storageCommand';

/** Re-exported so `lib/battery`, a leaf domain, names the plan's hand-back reasons through its port. */
export type { StorageReleaseReason } from '../planContract/storageDecision';

/** The claim value a battery last reported on its surface's claim capability, or that it has reported none. */
export type HomeBatteryClaimRead = { kind: 'unreported' } | HomeBatteryClaimObservation;

/**
 * Whether a command PELS sent holds until PELS sends another (`none`), or
 * must be sent again every `everyMs` while it holds, because the battery's app
 * lets that command run out on its own countdown or policy. Read per setpoint
 * (`keepAliveFor`): an app may keep some commands and drop others.
 */
export type BatteryCommandKeepAlive = { kind: 'none' } | { kind: 'resend'; everyMs: number };

/**
 * How soon a battery takes a new setpoint, beyond what the storage lane holds
 * back for every battery. `unpaced` adds nothing. `paced` is a battery whose
 * app asks for few control writes: a setpoint that raises grid import (less
 * discharge, more charge) waits until `importRaisingIntervalMs` after the
 * last setpoint sent, and any new setpoint waits `minimumIntervalMs` after the
 * last command, a keep-alive included, for an app that cannot take two in
 * quick succession. A setpoint that lowers grid import waits for nothing else:
 * the plan counts on it to hold a limit.
 */
export type BatteryCommandPacing =
  | { kind: 'unpaced' }
  | { kind: 'paced'; importRaisingIntervalMs: number; minimumIntervalMs: number };

/**
 * A device as the battery control owner reads it, resolved by the device
 * transport from its snapshot (`readBatteryControl` on `DeviceTransport`): not
 * observed (yet), not a home battery at all, a battery PELS can only observe
 * (no setpoint surface, or app actions its app does not offer), one it can
 * drive through its setpoint surface, or one it drives through its app's Flow
 * actions.
 *
 * - `setpoint` and `app_actions` are the two drivable reads. `keepAliveFor`
 *   says how the command for a setpoint (PELS's sign) is kept in force: a
 *   setpoint surface always holds it (`none`); an app's actions may let it run
 *   out on their own countdown or policy.
 * - `app_actions` is claim-less: the battery reports no claim, so PELS's own
 *   claim record is the claim, and nothing it reports can show a takeover or a
 *   landed hand-back. `range` is the signed range in PELS's sign.
 * - `homey_api_key_missing`: an `app_actions` battery whose actions need the
 *   owner's Homey API key, and no key that may run Flow actions is saved.
 *   PELS can neither command nor hand it back until one is.
 */
/**
 * Why a battery reads `unobserved`, for the owner's copy only: `no_readings`
 * is an app-actions battery Homey lists as available whose app lists its
 * readings with no value in any, and `local_api_off` the same for an app that
 * reads the battery over its local API (`HomeBatteryActionBinding.noReadingsCause`);
 * `unknown` is every other case (not observed
 * yet, its app still starting, its actions not read yet). Control treats both
 * alike.
 */
export type BatteryUnobservedCause = 'no_readings' | 'local_api_off' | 'unknown';

/**
 * Why PELS only observes a battery, for the owner's copy only:
 * `controlled_through_local_device` is a driver whose app controls the same
 * battery through its local-network device (`HomeBatteryWatchOnlyBinding`);
 * `device_only` is an individual reading excluded from home battery totals.
 */
export type BatteryObserveOnlyCause = 'controlled_through_local_device' | 'device_only' | 'other';

/**
 * Who a battery's own app reports running it, where the app reports it
 * (`HomeBatteryActionBinding.readControlMode`): `homey` while it runs under
 * Homey's control, the state PELS's commands put it in; `own` while it runs a
 * mode of its own app, named as the app names it; `unreported` for an app that
 * reports neither, or a read without a value. The owner's copy names it when
 * a battery did not follow PELS. Native balancing also uses a dated mode
 * report to confirm the command.
 */
export type HomeBatteryControlMode =
  | { kind: 'unreported' }
  | { kind: 'homey'; observedAtMs?: number }
  | { kind: 'own'; mode: string; observedAtMs?: number };

/**
 * Whether a battery follows PELS's setpoints, as the owner's verification
 * judged it (`BatteryVerificationLedger`): `not_following` from an unanswered
 * setpoint until the battery answers one, through the back-off and the
 * re-probe after it, with the control mode its app reports now. Every other
 * verdict reads `following`: not judged yet, answered, or turned off for an
 * inverted sign, which the planner already treats as a battery it never holds.
 */
export type HomeBatteryDelivery =
  | { kind: 'following' }
  | { kind: 'not_following'; controlMode: HomeBatteryControlMode };

export type BatteryControlRead =
  | { kind: 'unobserved'; cause: BatteryUnobservedCause }
  | { kind: 'not_battery' }
  | { kind: 'observe_only'; cause: BatteryObserveOnlyCause }
  | { kind: 'homey_api_key_missing' }
  | {
    kind: 'setpoint';
    surface: Extract<HomeBatteryControlSurface, { kind: 'setpoint' }>;
    claim: HomeBatteryClaimRead;
    forcedLeases?: import('./batteryCommandLease').BatteryCommandLeases;
    keepAliveFor(setpointW: number): BatteryCommandKeepAlive;
    pacing: BatteryCommandPacing;
  }
  | {
    kind: 'app_actions';
    target: AppActionControlTarget;
    range: HomeBatterySetpointRange;
    forcedLeases?: import('./batteryCommandLease').BatteryCommandLeases;
    keepAliveFor(setpointW: number): BatteryCommandKeepAlive;
    pacing: BatteryCommandPacing;
    controlMode: HomeBatteryControlMode;
    ownModeBalancesMeter: boolean;
  };

/** What the battery control owner reads from the device transport. */
export type BatteryControlDeviceReads = {
  readBatteryControl(deviceId: string): BatteryControlRead;
};

/**
 * Why PELS may not claim a battery now:
 *
 * - `not_drivable` — the device is not observed, is no home battery, or PELS
 *   cannot drive it now (no `setpoint` surface, or no runnable app actions).
 * - `watch_only` — its app rejected PELS's claim and refuses control as it is
 *   set up (`isWatchOnly`).
 * - `control_disabled` — the owner turned PELS's control of this battery off.
 * - `claim_lost` — a newer observation shows another controller took over.
 * - `claim_contested` — the battery reported another claim value after PELS's
 *   last claim write, inside the confirmation window: a stale echo of the
 *   battery app's own mode, or a takeover. No claim is written until the
 *   battery shows Homey's value again or the window ends (then a takeover).
 * - `control_setting_unreadable` — the opt-out setting has never read cleanly
 *   (fail closed for a claim).
 * - `not_main_home` — the battery is not a Main-home member (v1 is Main only),
 *   or membership is not settled (not resolved yet, an ownership change is
 *   pending, or the battery is held out of every home for a zone the zone
 *   tree does not know yet).
 * - `actuation_fenced` — Main's write fence is closed.
 * - `dry_run` — capacity simulation is on: nothing may be written.
 * - `release_in_flight` — a hand-back of this battery is running.
 * - `claim_records_unread` — the claim records could not be listed, so PELS
 *   cannot tell whether it already owes this battery a hand-back.
 * - `claim_record_unreadable` — this battery's stored record does not parse.
 * - `claim_record_mismatch` — the stored record names a claim capability the
 *   battery no longer claims through (or app actions it no longer has).
 * - `claim_unobserved` — the battery has not reported its claim value, so there
 *   is nothing to record to hand back to.
 * - `claim_value_undeclared` — the value to hand back to is not one the claim
 *   capability declares, so PELS could never restore it.
 * - `claim_record_unwritable` — the record could not be stored; claiming
 *   without it would leave a crash with nothing to recover.
 */
export type BatteryClaimRefusal =
  | 'not_drivable'
  | 'watch_only'
  | 'control_disabled'
  | 'claim_lost'
  | 'claim_contested'
  | 'control_setting_unreadable'
  | 'not_main_home'
  | 'actuation_fenced'
  | 'dry_run'
  | 'release_in_flight'
  | 'claim_records_unread'
  | 'claim_record_unreadable'
  | 'claim_record_mismatch'
  | 'claim_unobserved'
  | 'claim_value_undeclared'
  | 'claim_record_unwritable';

export type BatteryClaimAdmission =
  | { status: 'admitted' }
  | { status: 'refused'; reason: BatteryClaimRefusal };

/**
 * What the storage lane's write did: the watts sent, `skipped` (nothing went
 * out: a fenced write, no baseline reading), or the claim write the battery's
 * app rejected.
 */
export type BatterySetpointWrite = number | 'skipped' | StorageClaimRejected;

export type BatteryOwnModeOutcome =
  | { status: 'refused'; reason: BatteryClaimRefusal }
  | { status: 'dispatched'; result: 'sent' | 'skipped' }
  | { status: 'dispatched'; result: 'already_auto'; observedAtMs: number };

/**
 * Admission and the actual watts sent through the actuator, or a fenced write;
 * or a claim the battery's app rejected, and what the owner made of it:
 * `watch_only` (its app refuses control, `isWatchOnly`), or `unanswered`
 * (judged like an unanswered setpoint).
 */
export type BatterySetpointOutcome =
  | { status: 'refused'; reason: BatteryClaimRefusal }
  | { status: 'dispatched'; setpointW: number | 'skipped' }
  | { status: 'claim_rejected'; effect: 'watch_only' | 'unanswered'; errorMessage: string };

/**
 * A battery's lever as the owner reads it for the planner and the executor's
 * storage lane: `none` when the battery is not observed or can only be
 * observed (its surface, or its app refusing control: `isWatchOnly`), else its
 * setpoint surface and what PELS holds on it.
 */
export type BatteryLeverRead =
  | { kind: 'none' }
  | {
    kind: 'setpoint';
    /** Resolved writable range, grid (`stepW`) and exclusion band. */
    range: HomeBatterySetpointRange;
    /**
     * The most discharge PELS may ask for, W: the discharge range, or less
     * while an increase that plateaued short of it is the lesson
     * (`lib/battery/batteryVerification.ts`).
     */
    deliveryCeilingW: number;
    /**
     * The most charge PELS may ask for, by charge level: the charge range, or
     * less while a charge that stopped short of it is the lesson.
     */
    chargeCeiling: BatteryChargeCeiling;
    /** PELS holds a recorded claim and owes the battery a hand-back. */
    claimHeld: boolean;
    /** A measured decision must adopt the claim left by a previous run, even if the reported mode already matches. */
    needsAdoption?: true;
    /**
     * A hand-back of this battery is running, waiting out its retry back-off, or
     * stopped for good: asking for another now would do nothing.
     */
    handBackDeferred: boolean;
    /**
     * The battery reports Homey's claim value, so a setpoint written now steers
     * it. A claim-less battery (`app_actions`) reports none: engaged while PELS
     * holds its record.
     */
    claimEngaged: boolean;
    /** How a setpoint PELS sent is kept in force (`BatteryCommandKeepAlive`). */
    forcedLeases?: import('./batteryCommandLease').BatteryCommandLeases;
    keepAliveFor(setpointW: number): BatteryCommandKeepAlive;
    /** How soon the battery takes a new setpoint (`BatteryCommandPacing`). */
    pacing: BatteryCommandPacing;
    /** How the battery answers a setpoint, and so how the storage lane judges it (`BatteryLeverResponse`). */
    response: BatteryLeverResponse;
    ownModeBalancesMeter: boolean;
    ownMode?: { mode: string; observedAtMs: number };
    /** How it may charge from the grid, for the battery plan: at any power, or only at its one fixed power, W. */
    gridCharge: { kind: 'any' } | { kind: 'fixed'; powerW: number };
    /**
     * What the battery's own mode takes from the grid once handed back:
     * `observed`, judged from its power before the claim (a battery that
     * delivers setpoints), or `declared` by the mode it is handed back to, W
     * (a meter-following battery: 0 for a mode that only follows the meter,
     * its grid-charge power for one that may charge from the grid).
     */
    ownModeGridCharge: { kind: 'observed' } | { kind: 'declared'; chargeW: number };
    /**
     * PELS may hold the battery: `admitClaim` would admit it now, Main's write
     * fence and a contested claim aside (each holds writes for a moment; neither
     * is a reason to hand the battery back). Side-effect free: nothing is
     * recorded.
     */
    admissible: boolean;
    verdict: StorageVerdict;
    /** The setpoint PELS's last dispatched write carried (`SentSetpoints`). */
    sent: StorageSentSetpoint;
  };

/**
 * How a battery answers a setpoint, for the storage lane
 * (`HomeBatteryResponse`): it `delivers_setpoint`, so its own power is judged
 * against it and teaches its ceilings, or it `follows_meter` in the mode the
 * setpoint maps to, so its own power says nothing about the command and
 * `reportsSetpoint` says whether the battery reports that mode now.
 */
export type BatteryLeverResponse =
  | { kind: 'delivers_setpoint' }
  | { kind: 'follows_meter'; reportsSetpoint(setpointW: number): boolean };

/**
 * The most charge PELS may ask for a battery, W, by its charge level. A charge
 * that stopped short near full caps only the levels from its band up
 * (`lib/battery/batteryVerification.ts`); resolve a level with
 * `chargeCeilingAtLevelW`.
 */
export type BatteryChargeCeiling = {
  /** The ceiling at every level: the charge range, or a lesson taught below the taper bands. */
  everyLevelW: number;
  /**
   * Live control's lower ceilings from a charge level up, ascending
   * `fromPercent`: each band's lesson while it holds (30 min), after which PELS
   * asks for full power again. Empty without a held taper lesson.
   */
  taper: readonly { fromPercent: number; ceilingW: number }[];
  /**
   * The continuous plan's taper, same shape: each band's latest lesson a
   * second plateau confirmed, kept for days until re-taught or lifted, because
   * the plan charges hours ahead.
   */
  planningTaper: readonly { fromPercent: number; ceilingW: number }[];
};

/**
 * What a followed setpoint showed: the battery's own signed power then
 * (negative discharging, positive charging), the tolerance it was judged
 * within, W, and the battery's charge level then, if it reports one.
 */
export type BatteryDelivery = {
  signedW: number;
  toleranceW: number;
  level: HomeBatteryLevelObservation | undefined;
};

/**
 * What the executor's storage lane learns from each setpoint, written to the
 * owner (`lib/battery/batteryVerification.ts`) and read back through
 * `readControl` by the planner input.
 */
export type BatteryVerificationRecorder = {
  /**
   * The battery followed a setpoint. A learned ceiling, discharge or charge, is
   * lifted only by a delivery past it by more than the tolerance.
   */
  recordResponding(deviceId: string, delivery: BatteryDelivery, nowMs: number): void;
  /** An increase in discharge plateaued short of its setpoint, at this discharge, W. */
  recordDeliveryCeiling(deviceId: string, dischargeW: number, nowMs: number): void;
  /**
   * An increase in charge stopped short of its setpoint, at this delivery: the
   * charge it reached, the tolerance it was judged within, and the charge level,
   * if reported. It teaches the charge ceiling for that level's band and says
   * nothing about whether the battery follows: a full battery stops charging
   * every sunny afternoon.
   */
  recordChargeCeiling(deviceId: string, delivery: BatteryDelivery, nowMs: number): void;
  /**
   * Whether this discharge, W, is a plateau an increase starts from: one the
   * battery already delivers, or within the tolerance of the last plateau it
   * showed this run, held or expired. An increase that starts there and gets
   * no further plateaued again rather than ignored the setpoint.
   */
  startsAtPlateau(deviceId: string, dischargeW: number, toleranceW: number): boolean;
  /** The battery's own power did not move within the confirmation window. */
  recordNotResponding(deviceId: string, nowMs: number): void;
  /** The battery's reported power moved opposite to the whole-home meter across several steps. */
  recordSignInverted(deviceId: string): void;
};

/** Whether `releaseClaim` handed the battery back. */
export type BatteryHandBackOutcome = 'released' | 'not_released';

/**
 * The owner's Managed choice per home battery, one answer before and after
 * the battery control owner exists (`BatteryManagedSettings` in
 * `lib/battery/batteryControlSettings.ts`, which the owner delegates to).
 */
export type BatteryManagedRead = {
  /**
   * On unless the owner turned it off. A failed re-read keeps the last map
   * that read cleanly; off while the setting has never read cleanly (fail
   * closed).
   */
  isManaged(deviceId: string): boolean;
};

/** Result of removing the shared Homey API key after stopping the batteries that run on it. */
export type BatteryKeyRemovalOutcome = 'removed' | 'claim_records_unreadable';

/**
 * The Main home's battery control owner (`lib/battery/batteryControlOwner.ts`):
 * claim admission, the durable claim record, and the hand-back. It issues no
 * setpoint; the executor does, through Main's fenced actuator, after
 * `admitClaim` admitted the battery.
 */
export type BatteryControlOwner = {
  readonly priceTrade?: import('./batteryTrade').BatteryTrade;
  /**
   * Must answer `admitted` before any `storage_power` intent reaches the
   * battery. Before the first admission it durably records the claim value the
   * battery holds, so a crash leaves something to hand back to.
   */
  admitClaim(deviceId: string): BatteryClaimAdmission;
  /** Serialize admission and the complete setpoint write with this battery's hand-backs. */
  dispatchSetpoint(
    deviceId: string, write: (control: StorageControlBinding) => Promise<BatterySetpointWrite>,
  ): Promise<BatterySetpointOutcome>;
  /** Serialize selecting the battery's own mode under the same claim. */
  dispatchOwnMode(
    deviceId: string, afterMs: number,
    write: (control: Extract<StorageControlBinding, { kind: 'app_actions' }>) => Promise<'sent' | 'skipped'>,
  ): Promise<BatteryOwnModeOutcome>;
  /** Retained Auto claims, including batteries temporarily absent from the device reads. */
  readClaimedOwnModeDeviceIds(): readonly string[];
  /** A durable claim, even when the battery is absent. Null means ownership cannot be read. */
  readStorageClaimHeld(deviceId: string): boolean | null;
  /** The battery's lever as of now. */
  readControl(deviceId: string): BatteryLeverRead;
  /**
   * Hand the battery back because the plan released it. Joins a hand-back
   * already running, and honours one waiting out its back-off or stopped for
   * good (`not_released`); a failed one is retried by the owner like any other.
   */
  releaseClaim(deviceId: string, reason: StorageReleaseReason): Promise<BatteryHandBackOutcome>;
  /** Where the executor's storage lane records what each setpoint did. */
  readonly verification: BatteryVerificationRecorder;
  /**
   * A committed device snapshot: prunes the record of a battery gone from
   * Homey, drops the record of one that already shows the hand-back it is
   * owed, turns Managed off for one taken over, retries every hand-back that
   * is due (boot recovery and failed releases, with backoff), and every
   * stopped one whose control surface no longer stops it.
   */
  onSnapshotCommitted(refresh: ObservedDeviceStateRefreshPayload): void;
  /**
   * Re-read the owner's Managed map: hand back every claimed battery it turns
   * off, and drop the takeover record of one it turns back on.
   */
  applyControlSettings(): void;
  /** The owner's Managed choice for this battery (`BatteryManagedRead`). */
  isManaged(deviceId: string): boolean;
  /**
   * Whether PELS turned this battery's Managed off this run because the owner
   * changed its mode in the battery's own app; false again once Managed is on.
   */
  wasTakenOver(deviceId: string): boolean;
  /**
   * Whether PELS can only watch this battery for now: its app rejected the
   * claim, and its binding says that means the app refuses control as it is
   * set up (a Sessy connected through its cloud login). PELS claims, limits
   * and stores solar in it no more until the app restarts, the battery's
   * control surface changes, or 6 h have passed, when the next claim decides
   * again; it stays Managed and on its card.
   */
  isWatchOnly(deviceId: string): boolean;
  /**
   * Whether PELS can drive this home battery now: `drivable`, `watch_only`
   * (`isWatchOnly`), `needs_homey_api_key` (its app actions need the owner's
   * Homey API key), or `observe_only` (no setpoint surface or runnable app
   * actions, or not observed yet). What the settings UI and the capacity-control Flow cards ask before
   * offering a battery's Power-limit control.
   */
  readControlCapability(deviceId: string): HomeBatteryControlCapability | 'not_battery';
  /** A resolved control surface that cannot discharge stored energy beyond household import. */
  isStoredEnergyExportUnsupported(deviceId: string): boolean;
  /**
   * Whether the battery follows PELS's setpoints, as verification judged it
   * (`HomeBatteryDelivery`), for its card.
   */
  readDelivery(deviceId: string): HomeBatteryDelivery;
  /** The native balancing binding's last reported mode, for the device page. */
  readReportedOwnMode(deviceId: string): string | undefined;
  /**
   * Whether PELS drives this battery through its app's Flow actions, which
   * run with the owner's Homey API key (`app_actions` or
   * `homey_api_key_missing`): where its device page offers that key.
   */
  usesHomeyApiKey(deviceId: string): boolean;
  /**
   * Stop driving the battery and drop its claim record, writing nothing. What
   * the retired battery recovery route still does, for a settings page that
   * predates its removal.
   */
  dropClaim(deviceId: string): Promise<void>;
  /**
   * The owner's Homey API key is about to be removed: stop driving every
   * battery PELS drives through its app's actions, writing nothing, then call
   * `removeKey`. No such battery is claimed while this runs. Such a battery
   * keeps PELS's last command until its owner sets its mode in its own app.
   * Answers `removed` once `removeKey` ran, or `claim_records_unreadable`
   * (the key is kept) when the stored claims cannot be read.
   */
  stopBeforeHomeyApiKeyRemoval(removeKey: () => void): Promise<BatteryKeyRemovalOutcome>;
};

/**
 * A home's binding to home-battery control: Main's battery control owner, or
 * `none` for a meter area, which projects no storage lever
 * (`lib/planInput/storageProjection.ts`) and builds no storage lane
 * (`lib/executor/batteryExecutor.ts`).
 */
/**
 * What a home battery's card asks the battery control owner of its home: can
 * PELS drive it now, and does it follow PELS's setpoints.
 */
export type HomeBatteryCardReads = Pick<BatteryControlOwner, 'readControlCapability' | 'readDelivery'>;

/**
 * The card reads of a home that drives no battery (a meter area; home-battery
 * control is Main only): no device is a battery PELS controls there, and none
 * is judged to ignore PELS.
 */
export const NO_HOME_BATTERY_CONTROL: HomeBatteryCardReads = {
  readControlCapability: () => 'not_battery',
  readDelivery: () => ({ kind: 'following' }),
};

export type StorageLaneBinding =
  | { kind: 'battery_control'; owner: BatteryControlOwner }
  | { kind: 'none' };

/** Main-home authority used to decide if a restored claim can wait for a plan. */
export type BatteryOwnershipScope = {
  readMembership(deviceId: string): 'main' | 'other' | 'unsettled';
  isPowerLimitEnabled(deviceId: string): boolean;
};
