import type {
  HomeOperatingMode, HomeOperatingModeState, MeteredHandoffRefusal,
} from '../../packages/contracts/src/homeOperatingMode';
import type {
  SettingsUiHomesSaveRequest, SettingsUiHomesSaveResponse,
} from '../../packages/contracts/src/settingsUiHomes';
import { asUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { currentHomeOperatingMode } from '../ports/mainControlDecision';
import type { SettingsPort } from '../ports/homeyRuntime';
import { readSettingsKeyList } from '../utils/settingsKeyList';
import { MAIN_POWER_CONTROL_MODE } from '../utils/settingsKeys';

type SettingsRead = Pick<SettingsPort, 'get' | 'getKeys'>;
const legacyMode: HomeOperatingModeState = { mode: 'metered', generation: 0 };

export function isHomeOperatingMode(value: unknown): value is HomeOperatingMode {
  return value === 'metered' || value === 'price_only';
}

export function readHomeOperatingMode(settings: SettingsRead): HomeOperatingModeState | null {
  try {
    const raw = settings.get(MAIN_POWER_CONTROL_MODE);
    if (raw === null || raw === undefined) {
      const list = readSettingsKeyList(settings);
      return list.status === 'resolved' && !list.keys.includes(MAIN_POWER_CONTROL_MODE) ? legacyMode : null;
    }
    const record = asUnknownRecord(raw);
    if (!record || !isHomeOperatingMode(record.mode)
      || typeof record.generation !== 'number' || !Number.isSafeInteger(record.generation)
      || record.generation < 1) return null;
    return { mode: record.mode, generation: record.generation };
  } catch {
    return null;
  }
}

/** Main decisions keep their captured authority across a mode change. Other callers read settings directly. */
export function readMainDecisionMode(settings: SettingsRead): HomeOperatingModeState | null {
  return currentHomeOperatingMode() ?? readHomeOperatingMode(settings);
}

export function usesHouseholdMeter(settings: SettingsRead): boolean {
  return readHomeOperatingMode(settings)?.mode === 'metered';
}

export function isOperatingModeDecisionSuperseded(settings: SettingsRead): boolean {
  const captured = currentHomeOperatingMode();
  if (!captured) return false;
  const active = readHomeOperatingMode(settings);
  return active?.generation !== captured.generation || active.mode !== captured.mode;
}

/** Called synchronously through the home-settings mutation route. One write commits mode and generation. */
export function saveHomeOperatingMode(
  settings: SettingsPort,
  request: Extract<SettingsUiHomesSaveRequest, { op: 'set_operating_mode' }>,
  authority: {
    hasLiveMeter(): boolean;
    readMeteredHandoff(): MeteredHandoffRefusal | 'degraded' | null;
  },
): SettingsUiHomesSaveResponse {
  const current = readHomeOperatingMode(settings);
  if (!current) return { ok: false, reason: 'degraded' };
  if (request.expectedGeneration !== current.generation) return { ok: false, reason: 'operating_mode_changed' };
  if (current.mode === request.mode) return { ok: true };
  try {
    if (request.mode === 'metered' && !authority.hasLiveMeter()) return { ok: false, reason: 'fresh_meter_required' };
    if (request.mode === 'price_only') {
      const refusal = authority.readMeteredHandoff();
      if (refusal !== null) return { ok: false, reason: refusal };
    }
    if (current.generation === Number.MAX_SAFE_INTEGER) return { ok: false, reason: 'degraded' };
    settings.set(MAIN_POWER_CONTROL_MODE, { mode: request.mode, generation: current.generation + 1 });
    return { ok: true };
  } catch {
    return { ok: false, reason: 'degraded' };
  }
}
