import type { TaskDeadlineObservation } from './diagnosticTypes';

export type DeferredObjectiveLifecycleHooks = {
  onDeadlineReached?: (
    deviceId: string,
    deadlineAtMs: number,
    nowMs: number,
  ) => void;
  onFallbackInactive?: (deviceId: string) => void;
};

/** Execute lifecycle transitions without coupling them to optional UI state. */
export const emitDeferredObjectiveLifecycleTransitions = (
  observations: readonly TaskDeadlineObservation[],
  knownDeviceIds: ReadonlySet<string>,
  nowMs: number,
  hooks: DeferredObjectiveLifecycleHooks,
): Set<string> => {
  const { onDeadlineReached, onFallbackInactive } = hooks;
  const seen = new Set<string>();
  const preparationDevices = new Set<string>();
  for (const { preparation, evaluation: { deviceId, deadlineAtMs } } of observations) {
    if (preparation) {
      preparationDevices.add(deviceId);
      continue;
    }
    seen.add(deviceId);
    if (nowMs >= deadlineAtMs) {
      onDeadlineReached?.(deviceId, deadlineAtMs, nowMs);
    } else {
      onFallbackInactive?.(deviceId);
    }
  }
  for (const known of knownDeviceIds) {
    if (!seen.has(known) && !preparationDevices.has(known)) onFallbackInactive?.(known);
  }
  return seen;
};
