import type { SettingsUiLogRequest } from '../packages/contracts/src/settingsUi/bootstrap';
import type { SettingsUiCallFailure } from '../packages/contracts/src/types';

export const isValidLogRequest = (value: unknown): value is SettingsUiLogRequest => {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<SettingsUiLogRequest>;
  return typeof entry.level === 'string' && typeof entry.message === 'string';
};

const CALL_FAILURE_NUMBER_FIELDS = [
  'attempts', 'elapsedMs', 'lastAttemptMs', 'failedAt', 'pageAgeMs',
] as const;

// The page's failed-call facts, kept only when their shape holds; the log
// line itself never depends on them.
export const parseCallFailure = (value: unknown): SettingsUiCallFailure | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const isFiniteNumber = (field: unknown): field is number => typeof field === 'number' && Number.isFinite(field);
  if (typeof raw.method !== 'string' || typeof raw.uri !== 'string') return undefined;
  if (raw.visibility !== 'visible' && raw.visibility !== 'hidden') return undefined;
  if (!CALL_FAILURE_NUMBER_FIELDS.every((field) => isFiniteNumber(raw[field]))) return undefined;
  return {
    method: raw.method,
    uri: raw.uri,
    attempts: raw.attempts as number,
    elapsedMs: raw.elapsedMs as number,
    lastAttemptMs: raw.lastAttemptMs as number,
    failedAt: raw.failedAt as number,
    pageAgeMs: raw.pageAgeMs as number,
    visibility: raw.visibility,
    ...(isFiniteNumber(raw.sinceVisibleMs) ? { sinceVisibleMs: raw.sinceVisibleMs } : {}),
    ...(typeof raw.online === 'boolean' ? { online: raw.online } : {}),
    ...(isFiniteNumber(raw.sinceApiSuccessMs) ? { sinceApiSuccessMs: raw.sinceApiSuccessMs } : {}),
  };
};
