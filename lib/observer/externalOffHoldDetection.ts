/**
 * Detection for "Leave off until turned on again": decides whether an observed
 * binary change was an outside-off action PELS must respect, or its release.
 * The hold itself is stored by `externalOffHold.ts`; setup only routes each
 * observation to its owning home's pending-command store.
 *
 * It runs on the observed control-state change, the one point where every
 * required fact is available at once: the observed state, the observed
 * transition, and the owning home's pending commands. Both push ingest routes
 * (`realtime_capability` and `device_update`) dispatch through
 * `observed_control_state_changed`.
 *
 * A HOLD NEEDS A TRANSITION, NOT A LEVEL. The single most dangerous mistake here
 * is reading "device is off while the plan says keep" as a user action: that is
 * ALSO what PELS failing to turn a device ON looks like. A slow device (cloud,
 * Zigbee, flow-backed) that takes longer than its command-confirmation window to confirm a
 * restore emits exactly that shape, so a level-based test fabricates a hold on
 * the first shed/restore cycle and strands the device. `startHold` therefore
 * requires an observed ON→OFF transition on the control capability, which PELS's
 * unconfirmed ON can never produce.
 *
 * A charging-activity axis needs a raw ON→OFF and adapter evidence that the
 * session reports a stop. The two reports may arrive in either order. Remember
 * the provenance at the OFF edge and pair it only with the same observation.
 *
 * PROVENANCE. A transaction-matched PELS OFF never starts a hold. For reads
 * and Flow reports without that attribution, the observer-owned store answers "was this OFF
 * ours?" for native and Flow-backed control alike. It is consulted for a
 * pending command in EITHER direction: mid-command is mid-command, and a
 * pending ON is precisely the slow-restore case above. A recently confirmed
 * OFF remains attributable briefly so duplicate/reordered observations cannot
 * be mistaken for a user action. The device's own ON report can confirm a
 * PELS turn-ON before the write returns, and the device can then report OFF
 * within seconds (`CONTRADICTED_TURN_ON_WINDOW_MS`). That OFF is PELS's
 * restore not taking: it stays PELS's own once, and PELS restores again. An
 * OFF inside the window of that retry is respected as an outside OFF, so a
 * Flow or person that keeps the device off still gets its hold.
 *
 * PLAN-INDEPENDENT. A genuine outside OFF starts the hold regardless of whether
 * the current plan says keep, shed, or inactive, and regardless of availability,
 * control mode, or simulation. Beside the activity axis above, the one domain
 * carve-out is an EV session becoming unplugged/discharging: that can fold the
 * observed control to OFF but is not an explicit outside OFF action.
 *
 * RELEASE IS THE SAFE DIRECTION and is deliberately looser than detection: it
 * needs no transition, no opt-in, and no provenance. `releaseExternalOffHoldsForObservedOn`
 * additionally sweeps the pull path, so a hold cannot outlive a device that is
 * observably running just because its ON arrived while the live feed was down.
 */

import type { ExternalOffHoldPolicy } from './externalOffHold';
import { getDebugEmitter } from '../logging/logger';
import { isEvDevice, isEvSessionInactive } from '../../packages/shared-domain/src/evPlugState';
import {
  isBinaryObservedOn,
  type BinaryControlObserved,
} from '../../packages/shared-domain/src/binaryControlState';
import type {
  DeviceControlAdapterSnapshot,
  DeviceDescriptor,
  EvObservedProbe,
  ObservedDeviceState,
} from '../../packages/contracts/src/types';

const emitReconcileDebug = getDebugEmitter('reconcile', 'devices');

/**
 * `started` — a hold was created; the caller must suppress this reconcile (it
 * would turn the device back on) and rebuild instead.
 * `cleared` — the device was turned on again; the caller must ALSO suppress,
 * because the stale plan still says inactive and reconciling it would command the
 * device straight back off. The rebuild re-plans it under current conditions.
 * `none` — nothing to do; the caller proceeds with its usual drift handling.
 */
export type ExternalOffHoldSyncOutcome = 'started' | 'cleared' | 'none';

/** One observed capability change, as carried on the reconcile event. */
export type ObservedBinaryChange = {
  capabilityId?: string;
  observedCapabilityId?: string;
  previousValue?: string;
  nextValue?: string;
};

/**
 * Narrow observer projection consumed by hold detection. It deliberately stays
 * outside `PlanInputDevice`: affirmative axis evidence and outside-action
 * provenance are observation concerns, and detection must also cover devices
 * filtered out of the current home's plan input.
 */
export type ExternalOffHoldObservedDevice = {
  id: string;
  binaryObservationCapabilityId?: string;
  binaryAxisOn: boolean;
  binarySwitchGeneration?: number;
  binaryAxisObservedAtMs?: number;
  evSessionInactive: boolean;
  offEvidence: 'switch' | 'unsupported_activity'
    | NonNullable<DeviceControlAdapterSnapshot['activityOffEvidence']>;
};

/** The resolved device configuration facts detection reads. */
export type ExternalOffHoldDeviceIdentity = Pick<DeviceDescriptor, 'isEvCharger' | 'controlAdapter'>;

export function toExternalOffHoldObservedDevice(
  device: (ObservedDeviceState & EvObservedProbe) | undefined,
  // The device's resolved identity (device configuration). The session question
  // below applies only to a charger, and the Observer record carries no
  // identity: read alone, every charger was "not a charger" and unplugging one
  // started a hold.
  identity: ExternalOffHoldDeviceIdentity | undefined,
): ExternalOffHoldObservedDevice | undefined {
  if (!device || !identity) return undefined;
  const { evChargingState } = device;
  const adapter = identity.controlAdapter;
  const activityAxis = adapter?.binaryAxis === 'charging_activity';
  return {
    id: device.id,
    binaryObservationCapabilityId: device.binaryControlObservation?.capabilityId,
    binaryAxisOn: isBinaryObservedOn(device),
    ...(device.binarySwitchGeneration === undefined ? {} : { binarySwitchGeneration: device.binarySwitchGeneration }),
    binaryAxisObservedAtMs: activityAxis
      ? device.evChargingObservedAtMs : device.binaryControlObservation?.observedAtMs,
    // The device's own session question, asked directly of the decided
    // plug-state — this seam wants only that bit, not a whole commandability
    // resolution it would then throw away.
    evSessionInactive: isEvDevice(identity)
      && evChargingState !== undefined
      && isEvSessionInactive(evChargingState),
    offEvidence: activityAxis ? adapter.activityOffEvidence ?? 'unsupported_activity' : 'switch',
  };
}

export type ExternalOffHoldSyncDeps = {
  policy: ExternalOffHoldPolicy | undefined;
  /**
   * Pending-command lookup for the device's OWNING home. Main and each sub-home
   * keep their own store, so asking main's about a sub-home device would report
   * "no pending command" for PELS's own write and fabricate a hold.
   */
  hasPendingBinaryCommand: (deviceId: string, binarySwitchGeneration?: number) => boolean;
  clearRecentBinaryOffCommand: (deviceId: string) => void;
};

/**
 * The observation carried a genuine ON→OFF transition on the control capability.
 * Both push routes stamp `previousValue`/`nextValue` via `formatBinaryState`
 * ('on' | 'off' | 'unknown'); an event without such a change — including the
 * binary settle-window timeout that fires while PELS is still trying to turn the
 * device ON — is not a user action.
 */
function sawOnToOffTransition(
  changes: readonly ObservedBinaryChange[] | undefined,
  capabilityId: string,
): boolean {
  return (changes ?? []).some((change) => (
    change.capabilityId === capabilityId
    && change.previousValue === 'on'
    && change.nextValue === 'off'
  ));
}

function sawRawControlOnToOffTransition(
  changes: readonly ObservedBinaryChange[] | undefined,
  capabilityId: string,
): boolean {
  return (changes ?? []).some((change) => (
    change.capabilityId === capabilityId
    && (change.observedCapabilityId ?? change.capabilityId) === capabilityId
    && change.previousValue === 'on'
    && change.nextValue === 'off'
  ));
}

function sawRawControlOffToOnTransition(
  changes: readonly ObservedBinaryChange[] | undefined,
  capabilityId: string,
): boolean {
  return (changes ?? []).some((change) => (
    change.capabilityId === capabilityId
    && (change.observedCapabilityId ?? change.capabilityId) === capabilityId
    && change.previousValue === 'off'
    && change.nextValue === 'on'
  ));
}

/**
 * Every precondition for CREATING a hold. Split out from the sync entry point so
 * the release path stays visibly unconditional above it — release must never
 * acquire a gate, or a missed release strands the device.
 */
function canAttributeOutsideOff(deps: ExternalOffHoldSyncDeps, device: ExternalOffHoldObservedDevice): boolean {
  const deviceId = device.id;
  if (deps.policy?.isEnabledForDevice(deviceId) !== true) return false;
  return device.binarySwitchGeneration === undefined ? !deps.hasPendingBinaryCommand(deviceId)
    : !deps.hasPendingBinaryCommand(deviceId, device.binarySwitchGeneration);
}

/**
 * Starts or releases the external-off hold for one device.
 *
 * Ordering matters: the release check runs before every eligibility gate, so
 * turning the device on always hands control back — even if the opt-in was
 * switched off, the device went unavailable, or Power-limit control was disabled
 * while the hold was active.
 */
type ExternalOffObservation = {
  pelsEcho: boolean;
  deps: ExternalOffHoldSyncDeps;
  deviceId: string;
  observedDevice: ExternalOffHoldObservedDevice | undefined;
  changes?: readonly ObservedBinaryChange[];
};

type OffObservation = Pick<ExternalOffHoldObservedDevice,
  'binaryAxisObservedAtMs' | 'binarySwitchGeneration' | 'binaryObservationCapabilityId'>;

/** Correlates split adapter reports for this app's observer. */
export class ExternalOffHoldDetection {
  private readonly pendingActivityOff = new Map<string, OffObservation>();

  sync(observation: ExternalOffObservation): ExternalOffHoldSyncOutcome {
    return syncExternalOffHoldForDevice(observation, this.pendingActivityOff);
  }
}

function matchesOffObservation(
  pending: OffObservation | undefined, device: ExternalOffHoldObservedDevice, lastOnAtMs: number,
): boolean {
  if (!pending) return false;
  const { binaryAxisObservedAtMs } = device;
  const edgeAtMs = pending.binaryAxisObservedAtMs;
  // Repeated OFF readings advance the raw timestamp within the same interval.
  return edgeAtMs !== undefined && binaryAxisObservedAtMs !== undefined
    && edgeAtMs > lastOnAtMs && edgeAtMs <= binaryAxisObservedAtMs
    && pending.binarySwitchGeneration === device.binarySwitchGeneration
    && pending.binaryObservationCapabilityId === device.binaryObservationCapabilityId;
}

function sawOutsideOff(
  params: ExternalOffObservation,
  device: ExternalOffHoldObservedDevice,
  capabilityId: string,
  pendingActivityOff: Map<string, OffObservation> | undefined,
): boolean {
  const { deps, changes } = params;
  const { offEvidence, id, binaryAxisObservedAtMs, binarySwitchGeneration } = device;
  const rawOff = sawRawControlOnToOffTransition(changes, capabilityId);
  const pending = pendingActivityOff?.get(id);
  if (offEvidence !== 'awaiting_state' || rawOff) pendingActivityOff?.delete(id);
  if (offEvidence === 'switch') {
    return (device.evSessionInactive ? rawOff : sawOnToOffTransition(changes, capabilityId))
      && canAttributeOutsideOff(deps, device);
  }
  if (typeof offEvidence === 'number') {
    return (rawOff || matchesOffObservation(pending, device, offEvidence)) && canAttributeOutsideOff(deps, device);
  }
  if (offEvidence === 'awaiting_state' && rawOff && canAttributeOutsideOff(deps, device)) {
    pendingActivityOff?.set(id, { binaryAxisObservedAtMs, binarySwitchGeneration,
      binaryObservationCapabilityId: capabilityId });
  }
  return false;
}

export function syncExternalOffHoldForDevice(
  params: ExternalOffObservation,
  pendingActivityOff?: Map<string, OffObservation>,
): ExternalOffHoldSyncOutcome {
  const {
    deps, deviceId, observedDevice: device, changes,
  } = params;
  const { policy } = deps;
  if (!policy) return 'none';

  if (!device || device.id !== deviceId || device.binaryObservationCapabilityId === undefined) {
    pendingActivityOff?.delete(deviceId);
    return 'none';
  }
  // v1 is binary-capability only. A step-only stepped load has no affirmative
  // binary-axis evidence, so a step change must not read as an outside OFF.
  const { binaryObservationCapabilityId: capabilityId } = device;

  if (device.binaryAxisOn) {
    pendingActivityOff?.delete(deviceId);
    // An affirmative outside ON ends both the hold and the older PELS-OFF
    // attribution. The level alone may be the stale pre-OFF observation, so
    // provenance clears only on an explicit raw-axis OFF→ON action; the pull
    // sweep has its own timestamp comparison.
    if (sawRawControlOffToOnTransition(changes, capabilityId)) {
      deps.clearRecentBinaryOffCommand(deviceId);
    }
    if (!policy.isHeld(deviceId)) return 'none';
    policy.clearHold(deviceId);
    emitReconcileDebug({
      event: 'external_off_hold_cleared', deviceId, capabilityId, cause: 'observed_on',
    });
    return 'cleared';
  }

  if (params.pelsEcho) {
    pendingActivityOff?.delete(deviceId);
    return 'none';
  }

  // Note the ordering: the device is off, and we go straight to the start gates
  // WITHOUT first asking `isHeld`. While the persisted state is unavailable
  // `isHeld` answers a fail-closed guess for every opted-in device, and gating on
  // it would swallow a genuine ON→OFF transition arriving in that window — the
  // guess then evaporates when the read recovers and the device is resumed. The
  // gates make the short-circuit unnecessary anyway: a duplicate off observation
  // carries no ON→OFF transition, and `startHold` is itself idempotent, so an
  // already-recorded hold reports `none` and triggers no write and no rebuild.
  if (!sawOutsideOff(params, device, capabilityId, pendingActivityOff)) return 'none';
  if (!policy.startHold(deviceId)) return 'none';

  emitReconcileDebug({ event: 'external_off_hold_started', deviceId, capabilityId });
  return 'started';
}

/**
 * Pull-path release sweep: drops any hold whose device is currently observed ON.
 *
 * Detection is push-only (a full snapshot refresh never dispatches
 * `observed_control_state_changed`), and that is the safe direction for STARTING a hold. Release
 * is the opposite: if the ON that should have released a hold arrives while the
 * live feed is down — or is swallowed because a pull already wrote `on: true`, so
 * the realtime event carries no change — the hold would survive on a running
 * device and strand it at the next capacity shed, under a reason line that reads
 * like the feature working. Sweeping every plan cycle closes that. O(holds), which
 * is zero for everyone who has not opted in.
 */
/**
 * Affirmative ON evidence for RELEASING a hold.
 *
 * Deliberately not `isBinaryOnOrUnknown`, which answers the weaker "not known to
 * be off" and so reads absent binary state as ON. Starting a hold may lean on
 * inference; ending one may not — absence must not fabricate consent, so this
 * asks `isBinaryObservedOn`.
 *
 * The parameter used to redeclare the snapshot shape locally as
 * `binaryControl?: { on?: boolean }`, one field weaker than the contract
 * (`packages/contracts/src/types.ts`) and than the shared readers, and then
 * guarded the `{ on: undefined }` the producer cannot emit. A consumer that
 * models a state its supplier cannot produce makes its own guard look
 * necessary; take the canonical shape and the canonical reader instead.
 */
export const isAffirmativelyOn = (
  device: (BinaryControlObserved & {
    evCharging?: boolean;
    evChargingState?: unknown;
  }) | undefined,
): boolean => (
  device?.evChargingState !== undefined
    ? device.evCharging === true
    : isBinaryObservedOn(device)
);

export function releaseExternalOffHoldsForObservedOn(params: {
  policy: ExternalOffHoldPolicy | undefined;
  /**
   * Every device this home is about to plan. Swept ALONGSIDE the recorded holds
   * rather than instead of them: while the persisted state cannot be read the
   * store has no ids to enumerate, so a hold released in that window would leave
   * no trace and the recovered read would revive it — on a device PELS may have
   * legitimately limited by then, which the observed-ON sweep can no longer
   * reach. "Observed ON ⇒ not held" is true regardless of what we can read, and
   * clearing an absent hold is a no-op.
   */
  deviceIds: readonly string[];
  isObservedOn: (deviceId: string) => boolean;
  onObservedOn?: (deviceId: string) => void;
}): string[] {
  const {
    policy, deviceIds, isObservedOn, onObservedOn,
  } = params;
  if (!policy) return [];
  const released = policy.releaseObservedOnHolds((held) => {
    const observedOn = Array.from(new Set([...held, ...deviceIds])).filter(isObservedOn);
    for (const deviceId of observedOn) onObservedOn?.(deviceId);
    return observedOn;
  });
  for (const deviceId of released) {
    emitReconcileDebug({ event: 'external_off_hold_cleared', deviceId, cause: 'observed_on_sweep' });
  }
  return released;
}
