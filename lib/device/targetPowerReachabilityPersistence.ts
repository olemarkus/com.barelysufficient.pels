import type { TargetPowerReachabilityState } from '../../packages/contracts/src/types';
import type { TimerRegistry } from '../utils/timerRegistry';
import type { DeviceControlSettings } from './deviceControlSettings';

const PERSISTENCE_RETRY_MS = 60 * 1000;

/**
 * Keeps held reachability evidence pending until the device settings owner
 * could write it, retrying every minute while the saved map is unreadable.
 */
export function createTargetPowerReachabilityPersistence(
  timers: TimerRegistry,
  settings: Pick<DeviceControlSettings, 'updateTargetPowerReachability'>,
  onApplied: (deviceId: string) => void,
): (deviceId: string, state: TargetPowerReachabilityState) => boolean {
  const pendingPersistenceByDevice = new Map<string, TargetPowerReachabilityState>();
  let persistenceTimer: ReturnType<typeof setTimeout> | undefined;

  const schedulePersistenceRetry = (): void => {
    if (persistenceTimer || pendingPersistenceByDevice.size === 0) return;
    const timer = setTimeout(() => {
      if (persistenceTimer !== timer) return;
      timers.clear('targetPowerReachabilityPersistence');
      persistenceTimer = undefined;
      for (const [deviceId, reachability] of pendingPersistenceByDevice) {
        const result = settings.updateTargetPowerReachability(deviceId, reachability);
        if (result.persistence !== 'unavailable') {
          pendingPersistenceByDevice.delete(deviceId);
        }
      }
      schedulePersistenceRetry();
    }, PERSISTENCE_RETRY_MS);
    persistenceTimer = timers.registerTimeout('targetPowerReachabilityPersistence', timer);
  };

  const updateTargetPowerReachability = (
    deviceId: string,
    state: TargetPowerReachabilityState,
  ): boolean => {
    const result = settings.updateTargetPowerReachability(deviceId, state);
    if (result.persistence === 'unavailable') {
      pendingPersistenceByDevice.set(deviceId, state);
      schedulePersistenceRetry();
    } else {
      pendingPersistenceByDevice.delete(deviceId);
    }
    if (result.applied) onApplied(deviceId);
    return result.applied;
  };

  return updateTargetPowerReachability;
}
