import { isUnknownRecord } from '../recordGuards';

/** Per-device temperature authority. Explicit entries override the legacy disable toggle. */
export type TemperatureControlMode = 'mode' | 'external' | 'update_mode' | 'hold_until_change';
export type TemperatureControlModes = Record<string, TemperatureControlMode>;

/**
 * "Keep the new temperature" leaves PELS no setpoint to write, so a temperature
 * Smart task cannot run under it. Every other policy lets the task hold its
 * setpoint while it claims the device.
 */
export const blocksTemperatureSmartTasks = (mode: TemperatureControlMode): boolean => mode === 'external';

export const isTemperatureControlMode = (value: unknown): value is TemperatureControlMode => (
  value === 'mode' || value === 'external' || value === 'update_mode' || value === 'hold_until_change'
);

export function readTemperatureControlModes(value: unknown): TemperatureControlModes | null {
  if (!isUnknownRecord(value)) return null;
  const entries = Object.entries(value);
  if (!entries.every((entry): entry is [string, TemperatureControlMode] => entry[0].length > 0
    && isTemperatureControlMode(entry[1]))) return null;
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
