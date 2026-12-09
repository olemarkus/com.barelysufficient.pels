/**
 * The stepped axis's settle sweep — the twin of `syncPendingBinaryCommands`
 * (`lib/observer/pendingBinaryCommands.ts`), and called from the same two places.
 *
 * WHY THIS EXISTS: a stepped command used to settle inside
 * `decorateSnapshotWithDeviceControl`, the plan-input producer. Three things
 * were wrong with that. A command confirmed because the PLANNER asked for its
 * devices rather than because the executor observed the command materialize, so
 * settle timing rode on plan-build cadence. Reading the plan input had side
 * effects, which is why `getPlanInputSnapshot` — a getter that decorates on
 * every access — could not be used by anything that needed a pure read;
 * `setup/appInit/wireHomeMembership.ts` and `createGenerationPollSource.ts` both
 * route around it in so many words. And it carried the commanded axis to the
 * planner with no import edge for `no-plan-to-executor` to object to.
 *
 * The device owner resolves the ladder and admits the reported rung before
 * Observer projects confirmation evidence. This sweep consumes that evidence
 * without selecting a profile or validating the report again.
 */
import type { SteppedCommandStore } from './steppedCommandStore';
import type { SteppedCommandConfirmation, SteppedSettleDevice } from '../observer/steppedSettleSnapshot';
import type { SteppedReportedStepStore } from '../observer/steppedReportedStep';


type OnReportedSteppedCommand = (
  deviceId: string, report: Extract<SteppedCommandConfirmation, { state: 'observed' }>,
) => void;

export type SyncSteppedCommandsParams = {
  store: SteppedCommandStore;
  devices: readonly SteppedSettleDevice[];
  nowMs?: number;
  onReportedStep?: OnReportedSteppedCommand;
};

/**
 * Advance every tracked stepped command against what the devices now say.
 *
 * Ordering matters and is the decorator's, preserved: expire the ended
 * on-session first (a device that went off has no live command to confirm),
 * then note the device's echo of its accepted setting (the commanded rung
 * acknowledges the command, a later different one contradicts that), then
 * settle against the reported rung (the commanded rung confirms the
 * command, and any rung reported after it answers it), then reconcile the
 * initialization latch against the ladder in force. The stale sweep runs once
 * for the whole pass rather than per device, because it is a timeout over the
 * whole store.
 *
 * Returns whether anything changed, so the caller can decide whether the plan
 * snapshot is worth refreshing — the same contract `syncPendingBinaryCommands`
 * offers.
 */
export const syncSteppedCommands = (params: SyncSteppedCommandsParams): boolean => {
  const {
    store, devices, nowMs = Date.now(), onReportedStep,
  } = params;
  let changed = store.pruneStale(nowMs);

  for (const device of devices) {
    const before = store.getDesired(device.id);
    const rejectionBefore = store.getRejectedStepCommands(device.id);
    store.expireConfirmedDesiredOnBinaryOff(device.id, device.observedOn);

    // Acknowledgement first, so a settled report in the same pass still wins:
    // a confirmed command ignores a later echo of its own step.
    const acknowledgement = device.steppedCommandAcknowledgement;
    if (acknowledgement.state === 'observed') {
      store.noteAcknowledgedStep(device.id, acknowledgement.acknowledgedStepId, acknowledgement.observedAtMs);
    }

    const confirmation = device.steppedCommandConfirmation;
    if (confirmation.state === 'observed') {
      store.noteReportedStep(device.id, confirmation.observedStepId, confirmation.observedAtMs);
      onReportedStep?.(device.id, confirmation);
    }

    store.reconcileInitializationLatch(device.id, device.lowestActiveStepId);
    if (!changed && (store.getDesired(device.id) !== before
      || store.getRejectedStepCommands(device.id) !== rejectionBefore)) changed = true;
  }

  return changed;
};

/**
 * The sweep a rebuild or a live sync runs: only when a command is tracked or a
 * rung has been reported, because with neither there is nothing to settle.
 * The devices come as a thunk so an empty store costs nothing: resolving the
 * settle devices decorates the snapshot.
 */
export const syncTrackedSteppedCommands = (
  store: SteppedCommandStore,
  reported: SteppedReportedStepStore,
  getDevices: () => readonly SteppedSettleDevice[],
  onReportedStep?: OnReportedSteppedCommand,
): boolean => {
  if (!store.hasTrackedState() && !reported.hasAny()) return false;
  return syncSteppedCommands({ store, devices: getDevices(), onReportedStep });
};
