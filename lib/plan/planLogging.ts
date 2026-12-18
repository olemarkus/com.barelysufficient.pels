import type { PlanLimitSource } from './planContext';
import { hasStorageDecision } from '../planContract/storageDecision';
import { isMeteredPlanDevice } from './planMeteredDevice';
import {
  buildEmptyCapacityStateSummary,
  type CapacityStateSummarySource,
  type PlanInputCapacityStateSummary,
  type PlanCapacityStateSummary,
} from '../power/capacityStateSummary';
import {
  buildComparableDeviceReason,
  PLAN_REASON_CODES,
} from '../../packages/shared-domain/src/planReasonSemantics';
import { isBinaryPlanDevice } from './planBinaryDevice';
import type { PublishedPlan } from './publishedPlan';
import type { SoftLimitSource } from '../../packages/contracts/src/settingsUi/plan';
import { isPlanDeviceObservedOn, isSteppedLoadDevice } from './planSteppedLoad';
import { isTemperaturePlanDevice } from './planTemperatureDevice';
import type {
  DevicePlan,
  DevicePlanDevice,
  PlanInputDevice,
  PlanMeasuredMetaFields,
  PlanMetaBase,
  PlanUnmeasuredMetaFields,
} from './planTypes';
import {
  isActivationPenaltyBlockedReason,
  isCooldownBlockedReason,
  isShedInvariantBlockedReason,
} from '../planContract/planDecisionSemantics';
import {
  resolveRemainingSheddableLoadKw,
  toPlanRemainingSheddableDevice,
} from './planRemainingSheddableLoad';
import { compareTextByCodeUnits } from '../../packages/shared-domain/src/textOrder';
import { isSteppedLoadCommandInFlight } from '../ports/steppedCommand';

export type { PlanCapacityStateSummary } from '../power/capacityStateSummary';

type CapacityStateSummaryMetadata = {
  summarySource: CapacityStateSummarySource;
  summarySourceAtMs: number;
};

/**
 * Unwinnable plan state: the last plan proved there is nothing left to shed AND
 * nothing left to reduce, so a full rebuild cannot change any device action.
 * Owns this resolution for every consumer (rebuild throttling, convergence) —
 * do not re-derive it from summary fields at call sites.
 */
export function isPlanUnactionable(summary: PlanCapacityStateSummary): boolean {
  return !summary.remainingActionableControlledLoad && !summary.remainingReducibleControlledLoad;
}

/**
 * The summary's input is narrowed to exactly what it reads: the device list, and
 * the managed/background split off `meta`. It used to take a whole `DevicePlan`,
 * which let a caller satisfy the type while omitting the only two meta fields
 * this function touches — and one did. `planBuilderOvershoot` synthesised
 * `{ totalKw, softLimitKw, headroomKw }`, none of which is read here, so every
 * `overshoot_entered` log recorded a null `controlledPowerW` /
 * `uncontrolledPowerW`. Asking for what is used makes that a compile error
 * instead of a silently empty diagnostic.
 */
export type PlanCapacityStateSummaryInput = Pick<DevicePlan, 'devices'> & {
  meta: Pick<PlanMetaBase, 'totalKw' | 'softLimitKw' | 'capacitySoftLimitKw' | 'softLimitSource'>
    & (PlanMeasuredMetaFields | PlanUnmeasuredMetaFields);
};

/**
 * The published plan's capacity state, or none when nothing has been published
 * yet — the one place "no plan" becomes the absence of a summary.
 */
export function buildPublishedPlanCapacityStateSummary(
  published: PublishedPlan | null,
): PlanCapacityStateSummary | null {
  if (published === null || published.plan.meta.operatingMode === 'price_only') return null;
  return buildPlanCapacityStateSummary({ devices: published.plan.devices, meta: published.plan.meta }, {
    summarySource: 'plan_snapshot',
    summarySourceAtMs: published.publishedAtMs,
  });
}

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function buildPlanCapacityStateSummary(
  plan: PlanCapacityStateSummaryInput,
  metadata: CapacityStateSummaryMetadata,
): PlanCapacityStateSummary {

  const summary = buildEmptyCapacityStateSummary();
  for (const device of plan.devices) {
    if (device.control.commandAuthority === false) continue;
    summary.controlledDevices += 1;
    const plannedShedCounts = buildPlannedShedCounts(
      device.plannedState === 'shed', hasPendingCommand(device), isPlanDeviceObservedOn(device),
    );
    summary.plannedShedDevices += plannedShedCounts.plannedShedDevices;
    summary.pendingPlannedShedDevices += plannedShedCounts.pendingPlannedShedDevices;
    summary.activePlannedShedDevices += plannedShedCounts.activePlannedShedDevices;
    summary.activeControlledDevices += Number(isPlanDeviceObservedOn(device));
    summary.zeroDrawControlledDevices += Number(isZeroDrawDevice(device));
    summary.pendingControlledDevices += Number(hasPendingCommand(device));
    summary.blockedByCooldownDevices += Number(isBlockedByCooldown(device));
    summary.blockedByPenaltyDevices += Number(isBlockedByPenalty(device));
    summary.blockedByInvariantDevices += Number(isBlockedByInvariant(device));
  }
  const remainingContext = resolvePlanRemainingSheddableContext(plan);
  const remaining = sumRemainingSheddableLoadKw(plan.devices, remainingContext);
  const remainingReducibleControlledLoadW = roundPowerW(remaining.reducibleKw);
  const remainingActionableControlledLoadW = roundPowerW(remaining.actionableKw);
  return {
    ...summary,
    // The managed/background split exists only on a measured meta; the
    // unmeasured build logs the pair as null, never as a stand-in figure.
    controlledPowerW: plan.meta.powerIsMeasured ? roundPowerW(plan.meta.controlledKw) : null,
    uncontrolledPowerW: plan.meta.powerIsMeasured ? roundPowerW(plan.meta.uncontrolledKw) : null,
    remainingReducibleControlledLoadW,
    remainingReducibleControlledLoad: remainingReducibleControlledLoadW > 0,
    remainingActionableControlledLoadW,
    remainingActionableControlledLoad: remainingActionableControlledLoadW > 0,
    actuationInFlight: summary.pendingControlledDevices > 0,
    summarySource: metadata.summarySource,
    summarySourceAtMs: metadata.summarySourceAtMs,
  };
}
/* eslint-enable functional/immutable-data */

/**
 * The device-count half of the plan input's capacity state
 * (`PlanInputCapacityStateSummary`): what the device list alone answers. The
 * power split and the remaining load are the shortfall verdict's to compose
 * (`lib/plan/shedding/shortfallVerdict.ts`), and the restore-side hold counts are
 * not here at all, because a plan input carries no reasons to count them from.
 */
export type PlanInputDeviceCounts = Pick<
  PlanInputCapacityStateSummary,
  'controlledDevices'
  | 'plannedShedDevices'
  | 'pendingPlannedShedDevices'
  | 'activePlannedShedDevices'
  | 'activeControlledDevices'
  | 'zeroDrawControlledDevices'
  | 'pendingControlledDevices'
  | 'actuationInFlight'
>;

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
export function countPlanInputDevices(
  devices: PlanInputDevice[],
  shedSet: ReadonlySet<string>,
  /**
   * "Is a binary command in flight for this device", answered by
   * `PendingBinaryCommandStore` (`lib/observer/pendingBinaryCommands`). Passed
   * in because in-flight command state does not ride on `PlanInputDevice`.
   *
   * ANY direction counts here, unlike the plan device's `binaryCommandPending`
   * (a pending turn-ON only). The two are different questions — this one asks
   * whether the house is mid-actuation, which a turn-OFF answers just as much
   * as a turn-ON — and answering both with one field is what let the meaning
   * drift between a fresh build and a republish.
   */
  isBinaryCommandPending: (deviceId: string) => boolean,
): PlanInputDeviceCounts {
  const counts = {
    controlledDevices: 0,
    plannedShedDevices: 0,
    pendingPlannedShedDevices: 0,
    activePlannedShedDevices: 0,
    activeControlledDevices: 0,
    zeroDrawControlledDevices: 0,
    pendingControlledDevices: 0,
  };
  for (const device of devices) {
    if (device.control.commandAuthority === false) continue;
    counts.controlledDevices += 1;
    // Resolved once: the reader reaches the command store, and asking it twice
    // per device was the shape this summary had before the store owned the
    // question.
    const pending = hasPendingInputCommand(device, isBinaryCommandPending);
    const plannedShedCounts = buildPlannedShedCounts(shedSet.has(device.id), pending, isPlanDeviceObservedOn(device));
    counts.plannedShedDevices += plannedShedCounts.plannedShedDevices;
    counts.pendingPlannedShedDevices += plannedShedCounts.pendingPlannedShedDevices;
    counts.activePlannedShedDevices += plannedShedCounts.activePlannedShedDevices;
    counts.activeControlledDevices += Number(isPlanDeviceObservedOn(device));
    counts.zeroDrawControlledDevices += Number(isZeroDrawDevice(device));
    counts.pendingControlledDevices += Number(pending);
  }
  return { ...counts, actuationInFlight: counts.pendingControlledDevices > 0 };
}
/* eslint-enable functional/immutable-data */

function buildPlannedShedCounts(
  plannedShed: boolean,
  pending: boolean,
  active: boolean,
): Pick<
  ReturnType<typeof buildEmptyCapacityStateSummary>,
  'plannedShedDevices' | 'pendingPlannedShedDevices' | 'activePlannedShedDevices'
> {
  return {
    plannedShedDevices: Number(plannedShed),
    pendingPlannedShedDevices: Number(plannedShed && pending),
    activePlannedShedDevices: Number(plannedShed && active),
  };
}

/**
 * The load the plan could still shed, in kW, and the part of it on devices that
 * count as actionable for a shortfall: one walk, each device priced once.
 */
function sumRemainingSheddableLoadKw(
  devices: DevicePlanDevice[],
  context: RemainingSheddableContext,
): { reducibleKw: number; actionableKw: number } {
  let reducibleKw = 0;
  let actionableKw = 0;
  for (const sourceDevice of devices) {
    // Only a device with a power axis has sheddable load to count.
    if (!isMeteredPlanDevice(sourceDevice)) continue;
    const power = resolveRemainingSheddableLoadKw({
      device: toPlanRemainingSheddableDevice(sourceDevice),
      alreadyShed: sourceDevice.plannedState === 'shed',
      limitSource: context.limitSource,
      breachOverridesExemption: context.physicalLimitBreached,
    });
    if (power <= 0) continue;
    reducibleKw += power;
    if (isActionableShortfallCandidate(sourceDevice)) actionableKw += power;
  }
  return { reducibleKw, actionableKw };
}

function roundPowerW(powerKw: number): number {
  return Math.round(Math.max(0, powerKw * 1000));
}

type RemainingSheddableContext = {
  limitSource: PlanLimitSource | 'none';
  physicalLimitBreached: boolean;
};

function resolvePlanRemainingSheddableContext(
  plan: PlanCapacityStateSummaryInput,
): RemainingSheddableContext {
  // No `?? plan.meta.softLimitKw` and no `?? 'capacity'`: both are required on
  // the plan meta, so the fallbacks defended against a state the planner cannot
  // produce — and the `softLimitSource` one silently answered "capacity" for a
  // budget-bound cycle if it ever had fired.
  return {
    limitSource: plan.meta.softLimitSource ?? 'none',
    // The producer's own answer (`MeasuredPower.physicalLimitBreached`, published
    // on the measured meta): over the capacity pace or the grid import target,
    // the same breach that let shedding spend a budget-exempt device. Re-deriving
    // it here from the meta's figures was capacity-only, so with a grid breach
    // under a daily source this summary counted an exempt device's load as not
    // reducible while shedding would limit it. An unmeasured plan has no breach.
    physicalLimitBreached: plan.meta.powerIsMeasured && plan.meta.physicalLimitBreached,
  };
}

function buildPlanSignatureDevice(device: DevicePlanDevice): Record<string, unknown> {
  return {
    id: device.id,
    controlKind: isSteppedLoadDevice(device) ? 'stepped_load' : undefined,
    plannedState: device.plannedState,
    plannedTarget: isTemperaturePlanDevice(device) ? device.plannedTarget : undefined,
    desiredStepId: device.desiredStepId,
    shedAction: device.shedAction,
    deferredReleaseIntent: device.deferredReleaseIntent,
    // No `targetCommand`: its `desired` is `plannedTarget` and its `purpose`
    // follows from `plannedState` and `shedAction`, all signed above. What it adds
    // is only whether the command exists, and `buildPlannedTargetCommand` leaves
    // it out under a restore-admission hold or a swap waiting for its target. A
    // device held at the same setpoint whose hold reason flips (restore cooldown,
    // then insufficient headroom) made no new decision; signing the command's
    // presence turned that into an action change, which bypasses the
    // observation-revision gate in `shouldApplyPlan`. A lifted hold against a
    // drifted setpoint is still applied: the target-drift predicate in
    // `hasExecutionWorkOutstanding` sees the command and the observed setpoint.
    // `restoreFromTarget` and the restore classification are read from the
    // observed setpoint, so they never belonged here either.
    commandAuthority: device.control.commandAuthority,
    // A home battery's setpoint, own mode or hand-back is an action like any other: a
    // changed one must reach the executor (`lib/executor/batteryExecutor.ts`).
    storageDecision: hasStorageDecision(device) ? device.storageDecision : undefined,
  };
}

export function buildPlanSignature(plan: DevicePlan): string {
  return JSON.stringify(
    [
      ...(plan.activeEvTask ? [{ activeEvTask: true }] : []),
      ...plan.devices.map((device) => buildPlanSignatureDevice(device)),
      ...plan.inverterDecisions.map((decision) => decision.kind === 'limit'
        ? { kind: decision.kind, deviceId: decision.deviceId, limitW: decision.limitW } : decision),
      ...plan.storageReleases.map((intent) => ({
        id: intent.deviceId, storageDecision: { kind: 'release', reason: intent.reason },
      })),
    ],
  );
}

// "Active" = on (`isPlanDeviceObservedOn`), in both summaries. Kind-aware: a
// binary device via `currentOn`, a step-only stepper via its (active) step — so
// step-only steppers are counted too.
//
// "Zero draw" is a measured fact: a device without a power reading is not
// counted here, because nothing says what it draws.
function isZeroDrawDevice(device: DevicePlanDevice | PlanInputDevice): boolean {
  return isMeteredPlanDevice(device) && isPlanDeviceObservedOn(device) && device.currentDrawKw <= 0;
}

function isActionableShortfallCandidate(device: DevicePlanDevice): boolean {
  if (device.control.commandAuthority === false) return false;
  if (isBinaryPlanDevice(device) && !device.currentOn) return false;
  if (device.plannedState === 'shed') return false;
  if (isBlockedByCooldown(device) || isBlockedByPenalty(device)) {
    return false;
  }
  return true;
}

function hasPendingCommand(device: DevicePlanDevice): boolean {
  return device.binaryCommandPending === true
    || isSteppedLoadCommandInFlight(device.stepCommandStatus)
    || device.pendingTargetCommand !== undefined;
}

function hasPendingInputCommand(
  device: PlanInputDevice,
  isBinaryCommandPending: (deviceId: string) => boolean,
): boolean {
  return isBinaryCommandPending(device.id) || isSteppedLoadCommandInFlight(device.stepCommandStatus);
}

function isBlockedByCooldown(device: DevicePlanDevice): boolean {
  return isCooldownBlockedReason(device.reason);
}

function isBlockedByPenalty(device: DevicePlanDevice): boolean {
  return isActivationPenaltyBlockedReason(device.reason);
}

function isBlockedByInvariant(device: DevicePlanDevice): boolean {
  return isShedInvariantBlockedReason(device.reason);
}

// The kind-cluster slices of the comparable record, split out so the signature
// mapper stays under the complexity cap.
function buildComparableKindFields(d: DevicePlan['devices'][number]): {
  controlKind: 'stepped_load' | undefined;
  selectedStepId: string | undefined;
  planningPowerKw: number | undefined;
  plannedTarget: number | undefined;
  currentTarget: number | null;
} {
  return {
    controlKind: isSteppedLoadDevice(d) ? 'stepped_load' : undefined,
    selectedStepId: isSteppedLoadDevice(d) ? d.selectedStepId : undefined,
    planningPowerKw: isSteppedLoadDevice(d) ? d.planningPowerKw : undefined,
    plannedTarget: isTemperaturePlanDevice(d) ? d.plannedTarget : undefined,
    currentTarget: isTemperaturePlanDevice(d) ? d.currentTarget : null,
  };
}

export function buildPlanDetailSignature(plan: DevicePlan): string {
  return JSON.stringify(
    [...plan.devices.map((d) => ({
      id: d.id,
      priority: d.priority,
      ...buildComparableKindFields(d),
      plannedState: d.plannedState,
      surplusAbsorbActive: d.surplusAbsorbActive === true,
      desiredStepId: d.desiredStepId,
      lastDesiredStepId: d.lastDesiredStepId,
      currentState: d.currentState,
      reason: buildComparableDeviceReason(d.reason),
      manualTemperatureHold: d.manualTemperatureHold,
      modePreparation: d.modePreparation,
      shedAction: d.shedAction,
      commandAuthority: d.control.commandAuthority,
      stepCommandStatus: d.stepCommandStatus ?? null,
      pendingTargetDesired: d.pendingTargetCommand?.desired ?? null,
      pendingTargetRetryCount: d.pendingTargetCommand?.retryCount ?? null,
      pendingTargetNextRetryAtMs: d.pendingTargetCommand?.nextRetryAtMs ?? null,
      pendingTargetStatus: d.pendingTargetCommand?.status ?? null,
      storageDecision: hasStorageDecision(d) ? d.storageDecision : null,
      storageHold: d.storageHold,
    })), ...plan.storageReleases],
  );
}

export type PlanReasonGroup = {
  reasonCode: string;
  // Only the `inactive` code carries one, and it is shared-domain copy the device
  // card renders (`commandableNowReason.ts`) — it discriminates WHICH
  // commandability cause, which the code alone cannot.
  detail?: string;
  count: number;
};

export type PlanDebugSummaryEvent = {
  event: 'plan_debug_summary';
  totalKw: number | null;
  softLimitKw: number | null;
  capacitySoftLimitKw: number | null;
  dailySoftLimitKw: number | null;
  softLimitSource: SoftLimitSource;
  headroomKw: number | null;
  phase: PhaseStateSummary;
  restoreBlockedCount: number;
  restoreBlockedReasons: PlanReasonGroup[];
  inactiveCount: number;
  inactiveReasons: PlanReasonGroup[];
};

type PhaseStateSummary =
  | { kind: 'off' }
  | {
    kind: 'on';
    phases: { phase: string; drawKw: number | null; roomKw: number | null; breached: boolean }[];
    unrelievedPhase: string | null;
  };

function summarizePhaseState(plan: DevicePlan): PhaseStateSummary {
  if (!plan.meta.powerIsMeasured || plan.meta.phase.kind === 'off') return { kind: 'off' };
  return {
    kind: 'on',
    phases: plan.meta.phase.phases.map(({ phase, drawKw, roomKw, breached }) => ({
      phase, drawKw: roundPlanDebugNumber(drawKw), roomKw: roundPlanDebugNumber(roomKw), breached,
    })),
    unrelievedPhase: plan.meta.unrelievedPhase,
  };
}

export function buildPlanDebugSummaryEvent(plan: DevicePlan): PlanDebugSummaryEvent {
  const categories = categorizePlanDebugDevices(plan.devices);
  return {
    event: 'plan_debug_summary',
    totalKw: roundPlanDebugNumber(plan.meta.totalKw),
    softLimitKw: roundPlanDebugNumber(plan.meta.softLimitKw),
    capacitySoftLimitKw: roundPlanDebugNumber(plan.meta.capacitySoftLimitKw),
    dailySoftLimitKw: roundPlanDebugNumber(plan.meta.dailySoftLimitKw),
    softLimitSource: plan.meta.softLimitSource ?? null,
    headroomKw: plan.meta.powerIsMeasured ? roundPlanDebugNumber(plan.meta.headroomKw) : null,
    phase: summarizePhaseState(plan),
    restoreBlockedCount: categories.restoreBlockedCount,
    restoreBlockedReasons: categories.restoreBlockedReasons,
    inactiveCount: categories.inactiveCount,
    inactiveReasons: categories.inactiveReasons,
  };
}

export function buildPlanDebugSummarySignatureFromEvent(event: PlanDebugSummaryEvent): string {
  return JSON.stringify(event);
}

// Grouped by the reason CODE. This used to group by a rendered label
// (`getPlanReasonLabel`), which put prose in a structured field and made the
// group key un-joinable against the `reasonCode` every other plan event carries.
function buildPlanReasonGroups(devices: DevicePlanDevice[]): PlanReasonGroup[] {
  const counts = new Map<string, number>();
  for (const device of devices) {
    const { reason } = device;
    const detail = reason.code === PLAN_REASON_CODES.inactive ? reason.detail : undefined;
    const key = detail ? `${reason.code}\u0000${detail}` : reason.code;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([key, count]) => {
      const [reasonCode, detail] = key.split('\u0000');
      return detail === undefined
        ? { reasonCode: reasonCode ?? '', count }
        : { reasonCode: reasonCode ?? '', detail, count };
    })
    .sort((a, b) => b.count - a.count || compareTextByCodeUnits(a.reasonCode, b.reasonCode));
}

/* eslint-disable functional/immutable-data -- In-place update avoids another state or accumulator copy. */
function categorizePlanDebugDevices(devices: DevicePlanDevice[]): {
  restoreBlockedCount: number;
  restoreBlockedReasons: PlanReasonGroup[];
  inactiveCount: number;
  inactiveReasons: PlanReasonGroup[];
} {
  const restoreBlockedDevices: DevicePlanDevice[] = [];
  const inactiveDevices: DevicePlanDevice[] = [];
  for (const device of devices) {
    if (device.plannedState === 'inactive') {
      inactiveDevices.push(device);
      continue;
    }
    if (device.plannedState === 'shed' && device.currentState === 'off' && device.control.commandAuthority) {
      restoreBlockedDevices.push(device);
    }
  }
  return {
    restoreBlockedCount: restoreBlockedDevices.length,
    restoreBlockedReasons: buildPlanReasonGroups(restoreBlockedDevices),
    inactiveCount: inactiveDevices.length,
    inactiveReasons: buildPlanReasonGroups(inactiveDevices),
  };
}
/* eslint-enable functional/immutable-data */

function roundPlanDebugNumber(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}
