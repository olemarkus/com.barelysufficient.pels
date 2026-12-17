import { isUnknownRecord } from '../recordGuards';

/** Per-device temperature authority. Explicit entries override the legacy disable toggle. */
export type TemperatureControlMode = 'mode' | 'external' | 'update_mode' | 'hold_until_change';
export type TemperatureControlModes = Record<string, TemperatureControlMode>;

/** These policies reserve the setpoint outside the normal temperature plan. */
export const blocksTemperatureSmartTasks = (mode: TemperatureControlMode): boolean => (
  mode === 'external' || mode === 'update_mode'
);

export function readTemperatureControlModes(value: unknown): TemperatureControlModes | null {
  if (!isUnknownRecord(value)) return null;
  const entries = Object.entries(value);
  if (!entries.every((entry): entry is [string, TemperatureControlMode] => entry[0].length > 0
    && (entry[1] === 'mode' || entry[1] === 'external'
      || entry[1] === 'update_mode' || entry[1] === 'hold_until_change'))) return null;
  return Object.fromEntries(entries);
}

export function resolveTemperatureControlMode(
  modes: TemperatureControlModes,
  legacyDisabled: Record<string, boolean>,
  deviceId: string,
): TemperatureControlMode {
  return modes[deviceId] ?? (legacyDisabled[deviceId] === true ? 'external' : 'mode');
}

export function temperatureControlDisabledDevices(
  modes: TemperatureControlModes,
  legacyDisabled: Record<string, boolean>,
): Record<string, boolean> {
  const ids = new Set([...Object.keys(legacyDisabled), ...Object.keys(modes)]);
  return Object.fromEntries([...ids].map((id) => [
    id, resolveTemperatureControlMode(modes, legacyDisabled, id) === 'external',
  ]));
}

/** Effective offsets preserve the owner's saved preferences while manual targets are followed. */
export function temperaturePolicyPriceSettings<T extends { enabled: boolean; surplusWilling: boolean }>(
  settings: Record<string, T>,
  allowsAdjustments: (deviceId: string) => boolean,
): Record<string, T> {
  return Object.fromEntries(Object.entries(settings).map(([id, config]) => [
    id, allowsAdjustments(id) ? config : { ...config, enabled: false, surplusWilling: false },
  ]));
}
