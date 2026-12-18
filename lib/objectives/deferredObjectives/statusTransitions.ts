import type { DeferredObjectiveDiagnostic } from './diagnosticsBridge';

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
  diagnostics: DeferredObjectiveDiagnostic[],
  knownDeviceIds: ReadonlySet<string>,
  nowMs: number,
  hooks: DeferredObjectiveLifecycleHooks,
): Set<string> => {
  const { onDeadlineReached, onFallbackInactive } = hooks;
  const seen = new Set<string>();
  const preparationDevices = new Set<string>();
  for (const diagnostic of diagnostics) {
    if (diagnostic.preparation) {
      preparationDevices.add(diagnostic.deviceId);
      continue;
    }
    seen.add(diagnostic.deviceId);
    const deadlineAtMs = diagnostic.evaluation.deadlineAtMs;
    if (deadlineAtMs !== null && nowMs >= deadlineAtMs) {
      onDeadlineReached?.(diagnostic.deviceId, deadlineAtMs, nowMs);
    } else {
      onFallbackInactive?.(diagnostic.deviceId);
    }
  }
  for (const known of knownDeviceIds) {
    if (!seen.has(known) && !preparationDevices.has(known)) onFallbackInactive?.(known);
  }
  return seen;
};
