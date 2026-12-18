import { LogThrottle } from '../logging/logDedupe';

const OBJECTIVE_PROFILE_REJECTION_LOG_THROTTLE_MS = 15 * 60 * 1000;
const ROUTINE_PROFILE_REJECTION_REASONS = new Set([
  'objective_profile_progress_too_small',
  'objective_profile_value_moved_against_direction',
]);
const rejectedProfileLogThrottle = new LogThrottle(OBJECTIVE_PROFILE_REJECTION_LOG_THROTTLE_MS);

export function shouldEmitRejectedProfileSample(params: {
  deviceId?: string;
  rejectionReason: string;
}): boolean {
  const { deviceId, rejectionReason } = params;
  if (!deviceId) return true;
  const key = ROUTINE_PROFILE_REJECTION_REASONS.has(rejectionReason)
    ? `routine:${rejectionReason}`
    : `${deviceId}:${rejectionReason}`;
  return rejectedProfileLogThrottle.claim(key, Date.now());
}
