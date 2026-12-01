/**
 * Records WHY a controlled device did not become a shed candidate.
 *
 * Candidate gathering has a dozen exits that each drop a device with a bare
 * `continue` / `return null`. None of them left a trace, so a cycle that shed
 * nothing was indistinguishable from a cycle with nothing to shed. The
 * `hard_cap_shortfall_detected` record made that worse by reporting only
 * RESTORE-side holds (`blockedByCooldownDevices`, `blockedByPenaltyDevices`,
 * `blockedByInvariantDevices`) — all three read zero while a 2.9 kW water heater
 * sat unshed through a hard-cap breach on 2026-08-05 (`inc_26449fb9`), which
 * read as "nothing was in the way" when the truth was "the one device that
 * mattered was never a candidate".
 *
 * There is no counter anywhere for a shed-candidacy skip. This module is it.
 *
 * Deliberately a per-cycle ROLL-UP rather than one event per device: a home's
 * controlled-device count bounds the payload, a sustained overshoot rebuilds
 * every 10-30 s, and the `plan` debug topic is on in production. One line per
 * cycle carrying every skip is both quieter and easier to read than a dozen
 * scattered ones.
 *
 * Devices that are not controllable at all are out of scope rather than skipped,
 * and are not recorded — matching `controlledDevices` in the capacity summary,
 * which counts the same set.
 */
import { getDebugEmitter, isDebugTopicEnabled } from '../../logging/logger';
import type { MeteredPlanInputDevice } from '../planTypes';

const debug = getDebugEmitter('plan', 'plan');

export type ShedCandidateSkipReason =
  | 'binary_confirmed_off'
  | 'relay_no_ack_waiting_for_meter'
  | 'control_not_writable'
  | 'binary_command_refused'
  | 'zero_current_draw'
  | 'already_at_shed_temperature'
  | 'limit_would_add_demand'
  | 'no_temperature_target'
  | 'stepped_zero_draw'
  | 'no_lower_step_reachable'
  | 'zero_step_relief'
  | 'budget_exempt_daily_only'
  // A home battery whose limit is on but PELS may not drive it now (not
  // admissible, a hand-back deferred, not responding or sign-inverted), or
  // whose ladder releases nothing it could visibly answer.
  | 'storage_not_drivable'
  | 'storage_nothing_to_release';

type SkippedDeviceRecord = {
  deviceId: string;
  deviceName?: string;
  reasonCode: ShedCandidateSkipReason;
  rungsTried?: string[];
} & (
  | { currentDrawKw: number }
  // A home battery's own signed power, W: positive charging, negative
  // discharging. Never a load's draw.
  | { batterySignedPowerW: number }
);

/** A home battery that was not a storage candidate, and why. */
export type StorageCandidateSkipRecord = {
  device: { id: string; name: string };
  batterySignedPowerW: number;
  reasonCode: Extract<ShedCandidateSkipReason, 'storage_not_drivable' | 'storage_nothing_to_release'>;
};

export type ShedCandidateSkipRecorder = {
  record: (
    device: Pick<MeteredPlanInputDevice, 'id' | 'name' | 'currentDrawKw'>,
    reasonCode: ShedCandidateSkipReason,
    rungsTried?: string[],
  ) => void;
  recordStorage: (params: StorageCandidateSkipRecord) => void;
  recordRecentRestore: (device: { id: string; name?: string }, sinceRestoreMs: number, neededKw: number) => void;
  emit: () => void;
};

/** Gather once; only the selection pass emits. The shortfall probe stays quiet. */
export function createShedCandidateSkipRecorder(): ShedCandidateSkipRecorder {
  const recentRestores: Array<{
    event: 'plan_shed_deprioritized_recent_restore';
    deviceId: string; deviceName?: string; sinceRestoreSec: number; overshootKw: number;
  }> = [];
  const skipped: SkippedDeviceRecord[] = [];
  const counts = new Map<ShedCandidateSkipReason, number>();
  return {
    /* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
    record: (device, reasonCode, rungsTried) => {
      if (!isDebugTopicEnabled('plan')) return;
      skipped.push({
        deviceId: device.id,
        deviceName: device.name,
        reasonCode,
        currentDrawKw: device.currentDrawKw,
        ...(rungsTried ? { rungsTried } : {}),
      });
      counts.set(reasonCode, (counts.get(reasonCode) ?? 0) + 1);
    },
    recordStorage: ({ device, batterySignedPowerW, reasonCode }) => {
      if (!isDebugTopicEnabled('plan')) return;
      skipped.push({ deviceId: device.id, deviceName: device.name, reasonCode, batterySignedPowerW });
      counts.set(reasonCode, (counts.get(reasonCode) ?? 0) + 1);
    },
    recordRecentRestore: (device, sinceRestoreMs, neededKw) => {
      if (!isDebugTopicEnabled('plan')) return;
      recentRestores.push({
        event: 'plan_shed_deprioritized_recent_restore',
        deviceId: device.id, deviceName: device.name,
        sinceRestoreSec: Math.round(sinceRestoreMs / 1000), overshootKw: neededKw,
      });
    },
    /* eslint-enable functional/immutable-data */
    emit: () => {
      if (!isDebugTopicEnabled('plan')) return;
      for (const restored of recentRestores) debug(restored);
      if (skipped.length === 0) return;
      debug({
        event: 'plan_shed_candidates_skipped',
        skippedCandidateCount: skipped.length,
        skippedCandidateReasons: [...counts.entries()].map(([reason, count]) => ({ reason, count })),
        devices: skipped,
      });
    },
  };
}
