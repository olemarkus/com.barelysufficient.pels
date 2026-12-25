/*
 * Native-wiring flow-conflict detection (notes/native-wiring/).
 *
 * Two steps. `readNativeWiringFlowFacts` reads the owner's configured Homey
 * Flows once and logs the read. `classifyNativeWiringConflicts` is pure: it
 * classifies per-device conflicts against what PELS would natively write and
 * returns the toggle-gated devices (Hoiax max_power_*, Easee charger current)
 * that are safe to auto-enable native wiring for (eligible candidates with no
 * conflicting Flow and no verified stepped Flow pair). The caller keeps the
 * accepted Flow facts and classifies them again when its devices change, with
 * no second read. This module computes and structured-logs the decision; the
 * caller applies it.
 *
 * Fail-closed: an unreadable flow list (`status: 'unknown'`) yields no facts,
 * so the caller makes no decisions and a transient Web API failure never flips
 * native wiring on over a real conflict. target_power steppers are already
 * default-on and are intentionally not part of the auto-enable set; only the
 * toggle-gated population is (`isToggleGatedNativeWriteSet`).
 *
 * Best-effort by design: the read fails closed (see readUserFlows) and the
 * caller invokes it fire-and-forget, so a slow or failing Web API never
 * blocks or fails app startup.
 */
import {
  readStreamedFlowCapabilityWrites, type FlowInventoryReader, type FlowReadResult,
} from '../flowApi/readUserFlows';
import { classifyFlowConflicts, type FlowConflict } from '../flowApi/flowConflict';
import type { NativeFlowConflicts } from '../flowApi/acceptedFlowConflictStore';
import type { UserFlowFacts } from '../flowApi/userFlows';
import { isToggleGatedNativeWriteSet } from './nativeSteppedLoadWiring';
import type { DeviceDescriptorRead } from '../../packages/contracts/src/types';

// Minimal sink for the probe's log lines. Narrower than a full pino logger
// (the probe only emits `.info`), which lets the caller hand in a guarded sink
// that drops the line once the app is uninitializing, so a flow read that
// resolves after teardown does not log into a closing worker rpc.
export type FlowConflictLog = { info: (obj: Record<string, unknown>) => void };

export type FlowConflictDescriptor = Pick<DeviceDescriptorRead, 'id' | 'nativeWriteCapabilities'>;

export type NativeWiringFlowConflict = {
  deviceId: string;
  conflictingCapabilities: string[];
  // The single named Flow responsible for the conflict, when there is exactly
  // one; undefined otherwise (UI falls back to generic copy).
  flowName?: string;
};

export type NativeWiringClassification = {
  autoEnableDeviceIds: string[];
  conflicts: NativeWiringFlowConflict[];
};

/** Reads the Flows once; an unreadable list logs the `unknown` outcome and yields no facts. */
export async function readNativeWiringFlowFacts(
  reader: FlowInventoryReader,
  log: FlowConflictLog,
): Promise<FlowReadResult> {
  const result = await readStreamedFlowCapabilityWrites(
    reader, (metrics) => log.info({ event: 'flow_inventory_read', ...metrics }),
  );
  if (result.status === 'unknown') {
    log.info({
      event: 'flow_conflict_detection',
      outcome: 'unknown',
      reason: result.reason,
    });
  }
  return result;
}

/**
 * Stepped-load candidate devices, with the capabilities PELS would natively
 * write: the candidate set the conflict classifier runs against. Reads the
 * producer-resolved `nativeWriteCapabilities` (the snapshot's `capabilities`
 * has the native control caps stripped); it is populated for candidates even
 * when native wiring is off, so devices the conflict gate exists for are
 * included regardless of activation state.
 */
function resolveStepCandidates(
  // Descriptors: the probe asks what a device natively WRITES, which is config,
  // not what it is currently doing.
  descriptors: readonly FlowConflictDescriptor[],
): Array<{ deviceId: string; ownedCapabilities: readonly string[] }> {
  return descriptors.flatMap((device) => {
    const ownedCapabilities = device.nativeWriteCapabilities ?? [];
    if (ownedCapabilities.length === 0) return [];
    return [{ deviceId: device.id, ownedCapabilities }];
  });
}

/** Whether two declared native-write sets differ; an undeclared set is empty. */
export function nativeWritesDiffer(
  left: readonly string[] | undefined, right: readonly string[] | undefined,
): boolean {
  const a = new Set(left ?? []);
  const b = new Set(right ?? []);
  return a.size !== b.size || [...a].some((capabilityId) => !b.has(capabilityId));
}

/**
 * A saved conflict of a device no classification has seen holds while a Flow
 * still writes one of its conflicting capabilities. The saved conflict already
 * passed the toggle gate, so it is not applied again.
 */
function classifyUnseenConflicts(
  flowFacts: UserFlowFacts, unseenConflicts: NativeFlowConflicts,
): FlowConflict[] {
  return classifyFlowConflicts(flowFacts.writes, Object.entries(unseenConflicts).map(
    ([deviceId, conflict]) => ({ deviceId, ownedCapabilities: conflict.conflictingCapabilities }),
  ));
}

const toNativeWiringConflict = (conflict: FlowConflict): NativeWiringFlowConflict => (
  conflict.flowName === undefined
    ? { deviceId: conflict.deviceId, conflictingCapabilities: conflict.conflictingCapabilities }
    : {
      deviceId: conflict.deviceId,
      conflictingCapabilities: conflict.conflictingCapabilities,
      flowName: conflict.flowName,
    }
);

/**
 * Turns accepted Flow facts and the devices into auto-enable decisions and
 * conflicts. A listed device answers for its declared writes; a device in
 * `unseenConflicts` (no descriptor) keeps its saved conflict only while a Flow
 * still writes it, and never gets an auto-enable decision. A device whose
 * stepped Flow pair is verified keeps its Flow route instead of auto-enabling.
 */
export function classifyNativeWiringConflicts(
  flowFacts: UserFlowFacts,
  descriptors: readonly FlowConflictDescriptor[],
  unseenConflicts: NativeFlowConflicts,
  log: FlowConflictLog,
): NativeWiringClassification {
  const candidates = resolveStepCandidates(descriptors);
  // Scope conflicts AND auto-enable to the toggle-gated population the gate
  // governs. target_power steppers are always default-on with their toggle
  // hidden, so surfacing a conflict for them would render a banner claiming
  // control was "left off" with a switch that does not exist.
  const gatedCandidates = candidates.filter(
    (candidate) => isToggleGatedNativeWriteSet(candidate.ownedCapabilities),
  );
  const listedConflicts = classifyFlowConflicts(flowFacts.writes, gatedCandidates);
  const conflictedIds = new Set(listedConflicts.map((conflict) => conflict.deviceId));
  const conflicts = [...listedConflicts, ...classifyUnseenConflicts(flowFacts, unseenConflicts)];

  const autoEnableDeviceIds = gatedCandidates
    .filter((candidate) => !conflictedIds.has(candidate.deviceId)
      && flowFacts.steppedLoadCards[candidate.deviceId] !== 'both')
    .map((candidate) => candidate.deviceId);

  log.info({
    event: 'flow_conflict_detection',
    outcome: 'ok',
    candidateCount: candidates.length,
    gatedCandidateCount: gatedCandidates.length,
    conflictCount: conflicts.length,
    autoEnableCount: autoEnableDeviceIds.length,
    conflicts: conflicts.map((conflict) => ({
      deviceId: conflict.deviceId,
      capabilities: conflict.conflictingCapabilities,
      flowName: conflict.flowName,
    })),
  });

  return { autoEnableDeviceIds, conflicts: conflicts.map(toNativeWiringConflict) };
}
