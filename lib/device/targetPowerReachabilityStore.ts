import type { TargetPowerReachabilityState, TargetPowerSteppedLoadConfig } from '../../packages/contracts/src/types';
import { getComponentLogger } from '../logging/logger';
import { isAbsentSetting } from '../utils/settingsKeyList';
import { DEVICE_TARGET_POWER_REACHABILITY } from '../utils/settingsKeys';
import { normalizeCompleteTargetPowerReachabilityByDevice } from '../utils/targetPowerConfig';
import type { SetupSettingsPort } from './deviceSetupSettings';
import {
  resolveSavedTargetPowerReachability,
  type DeviceTargetPowerConfigsWithReachability,
  type TargetPowerConfigWithReachability,
} from './targetPowerReachability';

/** What became of a write to `device_target_power_reachability`. */
export type TargetPowerReachabilityPersistenceResult = 'persisted' | 'unchanged' | 'unavailable';

/**
 * What became of a probe's reachability (`DeviceControlSettings.updateTargetPowerReachability`):
 * whether the held configuration took it, and whether the saved map holds it.
 * `invalid` reachability does not fit the device's configuration and is
 * neither held nor written.
 */
export type TargetPowerReachabilityApplyResult = {
  applied: boolean;
  persistence: TargetPowerReachabilityPersistenceResult | 'invalid';
};

/** A probe's reachability resolved against a held config, and whether it differs from what that config holds. */
export type TargetPowerReachabilityResolution = {
  reachability: TargetPowerReachabilityState;
  changed: boolean;
};

const logger = getComponentLogger('devices');

/**
 * The runtime-owned `device_target_power_reachability` map: EV probe evidence
 * by charger, for that charger's saved `device_target_power_configs` entry.
 * This store is the key's only reader and writer; `DeviceControlSettings`
 * constructs it and holds the evidence joined into each charger's config.
 */
export class TargetPowerReachabilityStore {
  constructor(private readonly settings: SetupSettingsPort) {}

  /**
   * Join the saved evidence into freshly read configs. Evidence already held
   * wins over the saved map, evidence that does not fit its config is not
   * joined, and a map that cannot be used joins nothing. A read that throws
   * throws, so the caller keeps its previous configs.
   */
  join(
    configs: Record<string, TargetPowerSteppedLoadConfig>,
    held: DeviceTargetPowerConfigsWithReachability,
  ): DeviceTargetPowerConfigsWithReachability {
    const saved = this.read() ?? {};
    return Object.fromEntries(Object.entries(configs).map(([deviceId, config]) => {
      const reachability = held[deviceId]?.reachability ?? saved[deviceId];
      if (!reachability) return [deviceId, config];
      const joined = { ...config, reachability };
      return resolveSavedTargetPowerReachability(joined) ? [deviceId, joined] : [deviceId, config];
    }));
  }

  /** Resolve a probe's reachability against the held config; `undefined` when it does not fit. */
  resolve(
    config: TargetPowerConfigWithReachability,
    reachability: TargetPowerReachabilityState,
  ): TargetPowerReachabilityResolution | undefined {
    const resolved = resolveSavedTargetPowerReachability({ ...config, reachability });
    if (!resolved) return undefined;
    return {
      reachability: resolved,
      changed: !isSameTargetPowerReachability(resolveSavedTargetPowerReachability(config), resolved),
    };
  }

  /**
   * Merge one charger's resolved reachability into a fresh read of the saved
   * map, so another charger's evidence is never lost. A map that cannot be
   * read is not written over: the write is `unavailable` and the caller retries.
   */
  write(deviceId: string, reachability: TargetPowerReachabilityState): TargetPowerReachabilityPersistenceResult {
    let saved: Record<string, TargetPowerReachabilityState> | undefined;
    try {
      saved = this.read();
    } catch {
      return 'unavailable';
    }
    if (!saved || !this.settings.set) return 'unavailable';
    if (isSameTargetPowerReachability(saved[deviceId], reachability)) return 'unchanged';
    try {
      this.settings.set(DEVICE_TARGET_POWER_REACHABILITY, { ...saved, [deviceId]: reachability });
    } catch (error) {
      logger.error({ event: 'target_power_reachability_write_failed', deviceId, err: error });
      return 'unavailable';
    }
    return 'persisted';
  }

  /**
   * The saved map, or `undefined` when it cannot be used: a malformed value, a
   * malformed entry, or an empty value on a listed key. A key the list does
   * not hold was never written and reads as an empty map.
   */
  private read(): Record<string, TargetPowerReachabilityState> | undefined {
    const raw = this.settings.get(DEVICE_TARGET_POWER_REACHABILITY);
    return normalizeCompleteTargetPowerReachabilityByDevice(raw)
      ?? (isAbsentSetting(this.settings, DEVICE_TARGET_POWER_REACHABILITY, raw) ? {} : undefined);
  }
}

/** Whether two reachability states agree on every field the saved map holds. */
function isSameTargetPowerReachability(
  current: TargetPowerReachabilityState | undefined,
  next: TargetPowerReachabilityState,
): boolean {
  return current?.profileFingerprint === next.profileFingerprint
    && current.maxReachedPowerW === next.maxReachedPowerW
    && current.probeFailureCount === next.probeFailureCount
    && current.nextProbeAtMs === next.nextProbeAtMs;
}
