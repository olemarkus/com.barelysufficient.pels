import { StorageDischargeBudget } from './storageDischargeBudget';
import { resolveStorageSpend, storageCandidateBelow } from './storageCandidate';
import { isOverShortfallThreshold } from '../../power/capacityGuard';
import { applyShortfallPeriodCoverage } from './shortfallAvailability';
import type { PlanInputCapacityStateSummary } from '../../power/capacityStateSummary';
import { splitControlledUsageKwFor } from '../../power/usageAttribution';
import type { MeasuredPower, PlanContext } from '../planContext';
import { countPlanInputDevices } from '../planLogging';
import {
  sumRemainingSheddableLoadKw,
  toInputRemainingSheddableDevice,
} from '../planRemainingSheddableLoad';
import type { PlanEngineState } from '../planState';
import { toMeteredUsageDevices } from '../planUsage';
import { isMeteredPlanDevice } from '../planMeteredDevice';
import { buildShedCandidateParams, buildSheddingCandidates } from './candidates';
import {
  isReliefRefused, NO_STORAGE_SHED_TERM, type PlanSheddingResult, type ShedCandidate, type SheddingDeps,
} from './types';
import type { StorageRelief } from '../battery/storageRelief';

/**
 * What one build tells the capacity guard about its reading. Over the hard-cap
 * threshold, the build's verdict: the capacity state it decided from, whose
 * actionable load says whether any shed candidate could still relieve the
 * breach, and whether shed relief already decided is still on its way. At or
 * under it, only the reading.
 *
 * It lives beside selection because the verdict IS a question about selection's
 * candidates. The rebuild throttle once answered it without them, from a rebuild
 * that changed nothing — the planner also changes nothing while it waits out a
 * shed grace — and opened incidents, firing the owner's Flow, with kilowatts
 * still reducible. A separate count of "load on managed devices" fails the other
 * way: it credits devices the candidate walk skips (on/off not writable, a limit
 * that would add demand, no lower step), and holds a genuine incident shut.
 */
export async function reportShortfallToGuard(
  context: PlanContext,
  power: MeasuredPower,
  state: PlanEngineState,
  selection: PlanSheddingResult,
  deps: SheddingDeps,
  /** This cycle's storage stage: the holds a battery's candidate is priced from. */
  storage: StorageRelief,
  lastResortCutId?: string,
): Promise<void> {
  // The capacity axis owns both its pace and shortfall threshold. An off axis
  // has no hard-cap question to ask.
  if (context.capacity.kind === 'off') return;
  const { shortfallThresholdKw } = context.capacity;
  if (!applyShortfallPeriodCoverage(deps.capacityGuard, context.capacityPeriodCoverageComplete)) return;
  if (awaitsReadingAfterFailedShed(power, state)) return;
  if (!isOverShortfallThreshold(power.drawKw, shortfallThresholdKw)) {
    await deps.capacityGuard.recordCompletePeriodReading(power.drawKw, shortfallThresholdKw);
    return;
  }
  await deps.capacityGuard.recordPlanVerdict(
    power.drawKw,
    shortfallThresholdKw,
    // Walked only over the threshold, not on every rebuild.
    buildShortfallCapacityStateSummary(context, power, state, selection, deps, storage, lastResortCutId),
  );
}

/**
 * The previous verdict counted relief from a failed dispatch. Its measurement cannot
 * establish that the house still needs those watts after the failure.
 */
function awaitsReadingAfterFailedShed(power: MeasuredPower, state: PlanEngineState): boolean {
  const afterMs = state.relayShedVerdictAfterMs;
  return afterMs !== undefined
    && (power.sampledAtMs <= afterMs || !state.isNewRelayMeterDecision(power.sampledAtMs));
}

/**
 * The house is over a whole-home limit (the peak demand target's trajectory, or
 * the grid import target) and PELS has nothing left to turn down or wait for, so
 * only the owner can bring it under. Read after `reportShortfallToGuard`: an
 * active hard-cap incident settles it, so the Overview never looks calm while
 * the alert is out. Short of one, a thermostat PELS can still lower counts as
 * something left, although its relief is never banked.
 */
export function isReliefExhausted(
  context: PlanContext,
  power: MeasuredPower,
  state: PlanEngineState,
  selection: PlanSheddingResult,
  deps: SheddingDeps,
  storage: StorageRelief,
  lastResortCutId?: string,
): boolean {
  const { capacity } = context;
  const overThreshold = capacity.kind === 'on' && isOverShortfallThreshold(power.drawKw, capacity.shortfallThresholdKw);
  if (!overThreshold && !power.gridBreached) return false;
  if (capacity.kind === 'on'
    && deps.capacityGuard.isShortfallAlertConditionActive(power.drawKw, capacity.shortfallThresholdKw)) return true;
  if (awaitsReadingAfterFailedShed(power, state)) return false;
  const left = resolveReliefLeft(context, power, state, selection, deps, storage, lastResortCutId);
  return !left.actionable && !left.inFlight && !left.canLowerThermostat;
}

type ReliefLeft = {
  actionableW: number;
  actionable: boolean;
  /** Relief already decided that the meter has yet to show. */
  inFlight: boolean;
  canLowerThermostat: boolean;
};

/** What PELS can still take off the meter, from the candidates selection sheds from. */
function resolveReliefLeft(
  context: PlanContext,
  power: MeasuredPower,
  state: PlanEngineState,
  selection: PlanSheddingResult,
  deps: SheddingDeps,
  storage: StorageRelief,
  lastResortCutId: string | undefined,
): ReliefLeft {
  const { devices } = context;
  const candidates = walkShedCandidates(context, power, state, deps, storage);
  const actionableW = roundPowerW(sumActionableReliefKw(
    candidates, selection, new StorageDischargeBudget(context, power, storage),
  ));
  return {
    actionableW,
    actionable: actionableW > 0 || devices.some((device) => (
      device.lastResort && device.control.commandAuthority && device.commandableNow && device.currentState === 'on'
      && !state.lastResortShedAttempts.has(device.id)
    )),
    // Over the actual-cap projection a requested temperature target is not
    // electrical relief in flight, even while its command awaits confirmation.
    inFlight: lastResortCutId !== undefined || hasElectricalReliefInFlight(selection, candidates)
      || devices.some((device) => device.lastResort && deps.pendingBinaryCommandStore.hasActiveTurnOff(device.id)),
    canLowerThermostat: candidates.some(({ kind, unconfirmedRelief }) => kind === 'temperature' && !unconfirmedRelief),
  };
}

function buildShortfallCapacityStateSummary(
  context: PlanContext,
  power: MeasuredPower,
  state: PlanEngineState,
  selection: PlanSheddingResult,
  deps: SheddingDeps,
  storage: StorageRelief,
  lastResortCutId: string | undefined,
): PlanInputCapacityStateSummary {
  const { devices } = context;
  const { shedSet } = selection;
  // The published split, bounded by the total, so the incident record cannot
  // claim more managed usage than the house drew.
  const { controlledKw, uncontrolledKw } = splitControlledUsageKwFor({
    devices: toMeteredUsageDevices(devices),
    totalKw: power.drawKw,
  }, (device) => device.control.commandAuthority);
  const bindingSource = context.binding.kind === 'bound' ? context.binding.source : 'none';
  const remainingReducibleControlledLoadW = roundPowerW(sumRemainingSheddableLoadKw(
    // Only a device with a power axis has reducible load to count.
    devices.filter(isMeteredPlanDevice)
      .filter((device) => !device.relayShedNoAck)
      .map(toInputRemainingSheddableDevice),
    (device) => shedSet.has(device.id),
    state.capacityPeriodSpentFor(context) ? 'daily' : bindingSource,
    // Capacity only: the hard-cap incident is a capacity question.
    power.capacityBreached,
  ));
  const left = resolveReliefLeft(context, power, state, selection, deps, storage, lastResortCutId);

  return {
    // Any direction: the incident record counts devices mid-actuation, and a
    // turn-OFF in flight is as much in flight as a turn-ON.
    ...countPlanInputDevices(devices, shedSet, (deviceId) => deps.pendingBinaryCommandStore.hasActiveCommand(deviceId)),
    controlledPowerW: roundPowerW(controlledKw),
    uncontrolledPowerW: roundPowerW(uncontrolledKw),
    remainingReducibleControlledLoadW,
    remainingReducibleControlledLoad: remainingReducibleControlledLoadW > 0,
    remainingActionableControlledLoadW: left.actionableW,
    remainingActionableControlledLoad: left.actionable,
    shedReliefInFlight: left.inFlight,
    summarySource: 'plan_input',
    summarySourceAtMs: context.nowTs,
  };
}

function hasElectricalReliefInFlight(selection: PlanSheddingResult, candidates: readonly ShedCandidate[]): boolean {
  if (selection.pendingReliefKw > 0) return true;
  const electrical = candidates.filter((candidate) => candidate.kind !== 'temperature'
    && !isReliefRefused(candidate));
  return electrical.some((candidate) => candidate.unconfirmedRelief)
    || (selection.outcome.kind === 'shed' && (selection.storageSetpoints.size > 0
      || electrical.some((candidate) => selection.shedSet.has(candidate.id))));
}

/**
 * The candidates selection sheds from. Walked again rather than taken from the
 * selection pass, which does not walk at all while a grace defers the shed —
 * the very cycle the verdict must still get right. Quiet, so the skip roll-up
 * stays the selection's own log line.
 */
function walkShedCandidates(
  context: PlanContext,
  power: MeasuredPower,
  state: PlanEngineState,
  deps: SheddingDeps,
  storage: StorageRelief,
): ShedCandidate[] {
  return buildSheddingCandidates(
    // The verdict reads the measurement alone: no battery credit or debit. A
    // held battery is still priced from its hold.
    buildShedCandidateParams(context, power, state, deps, { ...storage, shed: NO_STORAGE_SHED_TERM }),
  ).availableCandidates;
}

/** Count only relief that remains selectable within the same battery bounds as the planner. */
function sumActionableReliefKw(
  candidates: readonly ShedCandidate[], selection: PlanSheddingResult, dischargeBudget: StorageDischargeBudget,
): number {
  for (const [deviceId, chosen] of selection.storageSetpoints) dischargeBudget.reserve(deviceId, chosen.setpointW);
  let availableKw = 0;
  for (const candidate of candidates) {
    if (candidate.kind !== 'storage') {
      availableKw += resolveLoadReliefLeftKw(candidate, selection);
      continue;
    }
    if (candidate.unconfirmedRelief) continue;
    const chosen = selection.storageSetpoints.get(candidate.id);
    const remaining = chosen === undefined ? candidate : storageCandidateBelow(candidate, chosen.setpointW);
    const spend = resolveStorageSpend(remaining, remaining.effectivePower, dischargeBudget.roomW(remaining));
    if (spend === null) continue;
    dischargeBudget.reserve(candidate.id, spend.setpointW);
    availableKw += spend.reliefKw;
  }
  return availableKw;
}

function resolveLoadReliefLeftKw(
  candidate: Exclude<ShedCandidate, { kind: 'storage' }>, selection: PlanSheddingResult,
): number {
  if (candidate.kind === 'temperature' || isReliefRefused(candidate)) return 0;
  if (!selection.shedSet.has(candidate.id)) return candidate.effectivePower;
  if (candidate.kind !== 'stepped') return 0;
  const parkedAt = selection.shedStepTargets.get(candidate.id);
  const chosenRung = candidate.rungs.find((rung) => rung.toStepId === parkedAt);
  if (chosenRung === undefined) return 0;
  const deepestReliefKw = Math.max(...candidate.rungs.map((rung) => rung.reliefKw));
  return Math.max(0, deepestReliefKw - chosenRung.reliefKw);
}

function roundPowerW(powerKw: number): number {
  return Math.round(Math.max(0, powerKw * 1000));
}
