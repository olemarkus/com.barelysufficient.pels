import { AsyncLocalStorage } from 'node:async_hooks';
import type { HomeOperatingModeState } from '../../packages/contracts/src/homeOperatingMode';

const decisionScope = new AsyncLocalStorage<HomeOperatingModeState>();

/** A queued Main decision keeps its generation through every await, including transport dispatch.
 * A mode change revokes its writes through the live fence and leaves this captured decision intact. */
export function withHomeOperatingMode<T>(state: HomeOperatingModeState, operation: () => T): T {
  return decisionScope.run(state, operation);
}

export function withoutHomeOperatingMode<T>(operation: () => T): T {
  return decisionScope.exit(operation);
}

export const currentHomeOperatingMode = (): HomeOperatingModeState | undefined => decisionScope.getStore();

export function isOperatingModeDecisionSuperseded(readLive: () => HomeOperatingModeState | null): boolean {
  const captured = currentHomeOperatingMode();
  if (!captured) return false;
  const active = readLive();
  return active?.generation !== captured.generation || active.mode !== captured.mode;
}
