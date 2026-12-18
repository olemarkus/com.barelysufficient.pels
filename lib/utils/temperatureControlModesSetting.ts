import { TEMPERATURE_CONTROL_MODES } from './settingsKeys';
import { isAbsentSetting } from './settingsKeyList';
import {
  readTemperatureControlModes, type TemperatureControlModes,
} from '../../packages/shared-domain/src/settings/temperatureControl';

export type TemperatureControlModesRead =
  | { state: 'resolved'; modes: TemperatureControlModes }
  | { state: 'unavailable' };

/**
 * Each device's "When the temperature changes outside PELS" choice, read at
 * the settings boundary. An empty read is no choice only when the resolved
 * key list lacks the key: the SDK answers an unset key with `null`, so a
 * listed key that reads empty, an unreadable key list, a malformed value or a
 * throw is unavailable, and each caller keeps its own last-good policy.
 */
export function readTemperatureControlModesSetting(
  settings: { get(key: string): unknown; getKeys(): unknown },
): TemperatureControlModesRead {
  try {
    const raw = settings.get(TEMPERATURE_CONTROL_MODES);
    const modes = readTemperatureControlModes(raw);
    if (modes) return { state: 'resolved', modes };
    if (isAbsentSetting(settings, TEMPERATURE_CONTROL_MODES, raw)) return { state: 'resolved', modes: {} };
  } catch {
    // The SDK could not answer; the policy is unavailable.
  }
  return { state: 'unavailable' };
}
