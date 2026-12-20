import type { SmartTaskHomeScope } from '../../../packages/contracts/src/smartTaskHomeScope';
import type { StoredObjectiveEntry } from './goalIdentity';
import type { ObjectiveForDeviceRead } from './objectiveStore';
import {
  isEndingUserGoal, resolveDeadlineAction, resolveDeadlineFallbackResult,
  type DeadlineControl, type DeadlineFallbackResult,
} from './deadlineLifecycle';

/** Bind the goal store and the device owners to the deadline policy. */
type DeadlineLifecyclePorts = {
  readGoal(deviceId: string): ObjectiveForDeviceRead;
  readScope(deviceId: string): SmartTaskHomeScope;
  isManaged(deviceId: string): boolean;
  hasManualControl(deviceId: string): boolean;
  hasStandingControl(deviceId: string): boolean | undefined;
  readPreparationContinuation?(deviceId: string, nowMs: number): 'continues' | 'none' | 'unavailable';
  convergeFallback(deviceId: string): DeadlineFallbackResult;
  abandonFallback(deviceId: string): void;
  expireGoal(deviceId: string, expected: StoredObjectiveEntry, nowMs: number): void;
};

export function createDeadlineLifecycle(ports: DeadlineLifecyclePorts) {
  const fallbacks = new Map<string, StoredObjectiveEntry>();
  const onFallbackInactive = (deviceId: string): void => {
    fallbacks.delete(deviceId);
    ports.abandonFallback(deviceId);
  };

  function onDeadlineReached(deviceId: string, expected: StoredObjectiveEntry, nowMs: number): void {
    const current = ports.readGoal(deviceId);
    const previousFallback = fallbacks.get(deviceId);
    if (current.state !== 'present' || !isEndingUserGoal(expected, current.entry, nowMs)) {
      if (previousFallback && isEndingUserGoal(expected, previousFallback, nowMs)) onFallbackInactive(deviceId);
      return;
    }
    const scope = ports.readScope(deviceId);
    const managed = scope === 'main' && ports.isManaged(deviceId);
    const control = resolveFallbackControl(ports, deviceId, managed, nowMs);
    const action = resolveDeadlineAction(current.entry, { scope, managed, control }, nowMs);
    if (action.kind === 'attempt_fallback') {
      if (previousFallback && !isEndingUserGoal(expected, previousFallback, nowMs)) onFallbackInactive(deviceId);
      fallbacks.set(deviceId, current.entry);
      const result = resolveDeadlineFallbackResult(action, ports.convergeFallback(deviceId));
      if (result === 'wait_with_fallback') return;
      onFallbackInactive(deviceId);
      if (result === 'disarm') ports.expireGoal(deviceId, expected, nowMs);
      return;
    }
    onFallbackInactive(deviceId);
    if (action.kind === 'disarm_without_fallback') ports.expireGoal(deviceId, expected, nowMs);
  }

  return { onDeadlineReached, onFallbackInactive };
}

function resolveFallbackControl(
  ports: DeadlineLifecyclePorts,
  deviceId: string,
  managed: boolean,
  nowMs: number,
): DeadlineControl {
  if (!managed) return 'unavailable';
  if (ports.hasManualControl(deviceId)) return 'manual';
  const standing = ports.hasStandingControl(deviceId);
  if (standing === undefined) return 'unavailable';
  if (standing) return 'standing';
  const preparation = ports.readPreparationContinuation?.(deviceId, nowMs);
  if (preparation === 'unavailable') return 'unavailable';
  return preparation === 'continues' ? 'preparation' : 'needs_fallback';
}
