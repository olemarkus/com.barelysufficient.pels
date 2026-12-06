import { AsyncLocalStorage } from 'node:async_hooks';
import type { HomeOperatingModeState } from '../../packages/contracts/src/homeOperatingMode';

const decisionScope = new AsyncLocalStorage<HomeOperatingModeState>();

/** Any old decision, including one waiting inside a device adapter, carries its original generation. */
export function withHomeOperatingMode<T>(state: HomeOperatingModeState, operation: () => T): T {
  return decisionScope.run(state, operation);
}

export function withoutHomeOperatingMode<T>(operation: () => T): T {
  return decisionScope.exit(operation);
}

export const currentHomeOperatingMode = (): HomeOperatingModeState | undefined => decisionScope.getStore();
