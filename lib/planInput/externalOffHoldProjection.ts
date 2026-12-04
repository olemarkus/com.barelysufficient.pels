import { resolveCurrentOn } from '../observer/observedState';
import type { ObservedCurrentStateInput } from '../observer/observedState';
import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import type { ExternalOffHoldPolicy } from '../observer/externalOffHold';
import { isAffirmativelyOn, releaseExternalOffHoldsForObservedOn } from '../observer/externalOffHoldDetection';
import type { ObservedDeviceReads } from '../observer/observedDeviceStateProjection';
import { isBinaryObservedOn } from '../../packages/shared-domain/src/binaryControlState';
import type { PlanInputSnapshotDevice } from './runtimeDeviceRead';

/** Shared planner/executor resolution for the stored "leave off" posture. */
export const resolveExternalOffHoldActive = (
  readStoredHold: () => boolean,
  device: ObservedCurrentStateInput,
): boolean => (
  device.binaryControl !== undefined
  && !resolveCurrentOn(device)
  && readStoredHold()
);

/** An absent observation preserves the executor's hold conservatively. */
export const isExternalOffHeldForObservedDevice = (
  readStoredHold: () => boolean,
  observed: ProjectedObservedDeviceState | undefined,
): boolean => observed === undefined
  ? readStoredHold()
  : resolveExternalOffHoldActive(readStoredHold, observed);

/**
 * Releases any external-off hold whose device is observed back ON, before a
 * home builds its plan input from `snapshot`. Detection is push-driven, which is
 * the safe direction for starting a hold but the wrong one for ending it: a
 * device whose ON arrived while the live feed was down, or whose realtime event
 * carried no change because a pull had already written `on: true`, would stay
 * held and be stranded by the next capacity shed. O(active holds), zero for
 * everyone who has not opted a device in.
 *
 * Release needs affirmative ON evidence from the observer (`isAffirmativelyOn`):
 * silence must not count as consent. A device seen ON also ends the owning
 * home's attribution of its earlier OFF to PELS, dated by that ON.
 */
export const releaseExternalOffHoldsForPlanInput = (
  policy: ExternalOffHoldPolicy | undefined,
  snapshot: readonly PlanInputSnapshotDevice[],
  observer: Pick<ObservedDeviceReads, 'getObservedRecord'>,
  clearRecentBinaryOffCommand: (deviceId: string, observedOnAtMs: number) => void,
): void => {
  releaseExternalOffHoldsForObservedOn({
    policy,
    deviceIds: snapshot.map((device) => device.id),
    isObservedOn: (deviceId) => isAffirmativelyOn(observer.getObservedRecord(deviceId)),
    onObservedOn: (deviceId) => {
      const device = snapshot.find((entry) => entry.id === deviceId);
      const observedOnAtMs = device?.binaryControlObservation?.observedAtMs;
      if (!device || !isBinaryObservedOn(device) || observedOnAtMs === undefined) return;
      clearRecentBinaryOffCommand(deviceId, observedOnAtMs);
    },
  });
};
