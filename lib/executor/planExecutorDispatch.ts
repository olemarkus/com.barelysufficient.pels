import { applyChargerCurrentHandoff, resolveChargerCurrentHandoff } from './chargerCurrentHandoff';
import {
  hasPlannedStep, hasTargetPowerClaim, type ExecutionPlan, type PlannedDeviceCommands, type PlannedDeviceExecution,
  type PlannedBinaryCommand, type PlannedStepBaseline,
} from '../planContract/executionPlan';
import { applyTargetPowerClaim } from './targetPowerClaim';
import { isBinaryDrivenIntent } from './executableDesiredState';
import {
  hasBinaryCommand,
  hasReleaseCommand,
  hasTargetCommand,
} from './executablePlan';
import { shouldSkipUnavailable } from './executorSupport';
import { getDebugEmitter, getLogger } from '../logging/logger';
import type {
  ExecutableBinaryIntent,
  ExecutableObservedDeviceState,
  ExecutableReleaseIntent,
  ExecutableSteppedLoadDevice,
  ExecutableSteppedLoadIntent,
  ExecutableTargetIntent,
  ExecutorDeviceSnapshot,
} from './executablePlan';
import type { ExecutorDeviceRead } from './executorDeviceRead';
import type { ExecutorCommandContext } from './executorCommandContext';
import type { DeviceCommand } from '../actuator/deviceCommand';
import { withDeviceWriteFence } from '../utils/deviceWriteFence';
import { getSteppedLoadStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import { applyShedTemperaturePlan, applyTargetUpdate } from './targetExecutor';
import {
  applySteppedLoadCommand,
  applySteppedLoadRestore,
  applySteppedLoadShedOff,
} from './steppedLoadExecutor';
import {
  applyBinaryRestore,
  applyBinarySheddingToDevice,
  applyDeferredBinaryCommand,
  applyUncontrolledBinaryRestore,
} from './binaryExecutor';
import { applyShedReleaseIntent } from './shedReleaseActuation';
import { buildExecutableObservedDeviceState } from './executablePlanProjection';
import {
  buildExecutableSteppedLoadDevice,
} from './executableSteppedLoadProjection';
import {
  buildExecutableTargetCommand,
  buildExecutableTargetUpdate,
} from './executableTargetProjection';
import { isSteppedLoadRestoreFromOff } from './planExecutorPredicates';
import { isRequestedStepMaterialized } from './steppedLoadActuation';
import type { PlanActuationResult } from '../planContract/planActuationResult';
import type { StorageLane } from './batteryExecutor';
import type { ChargingPhaseExecutor } from './chargingPhaseExecutor';
import { withChargingPhaseControl } from './chargingPhaseDispatch';

const logger = getLogger('executor/plan');
/**
 * Command decisions go to the `plan` debug topic: a skip is the executor half of
 * the shed/restore decision the owner already enables that topic to read, so it
 * should not need a second switch. Resolved here rather than through the module
 * logger, whose `.debug` the `info` root discards — which is why every
 * `*_command_skipped` event was absent from production.
 */
const emitExecutorDebug = getDebugEmitter('executor', 'plan');

/**
 * One device's contribution. Deliberately NOT `PlanActuationResult`: that is the
 * plan-wide total, which also counts apply failures a per-device delta cannot
 * know. Aliasing the two is what let a plan-wide "something was written" answer
 * be attributed to every device in a batch.
 */
type DispatchDelta = {
  deviceWriteCount: number;
  commandRequestCount: number;
};
type DispatchOutcome = { ok: true; delta: DispatchDelta } | { ok: false };

const delta = (deviceWriteCount: number, commandRequestCount: number): DispatchDelta => ({
  deviceWriteCount,
  commandRequestCount,
});

const ZERO_DELTA: DispatchDelta = { deviceWriteCount: 0, commandRequestCount: 0 };

/**
 * The per-device dispatch context: the device's observation, the plan-wide shed
 * flag, and the intent's commands resolved ONCE through the `has*Command` guards. Downstream branches read these locals
 * instead of re-narrowing the intent at each of ~14 call sites; `undefined`
 * here means the plan does not drive that axis, which the appliers treat as a
 * no-op.
 */
type ResolvedDeviceIntent = {
  observed: ExecutableObservedDeviceState | undefined;
  snapshot: ExecutorDeviceSnapshot | undefined;
  hasShedDevices: boolean;
  steppedAction: ExecutableSteppedLoadDevice | null;
  targetCommand: ExecutableTargetIntent | undefined;
  binaryCommand: ExecutableBinaryIntent | undefined;
  releaseCommand: ExecutableReleaseIntent | undefined;
  steppedCommand: ExecutableSteppedLoadIntent | undefined;
};

const resolveDeviceCommands = (intent: PlannedDeviceCommands): Pick<
  ResolvedDeviceIntent,
  'targetCommand' | 'binaryCommand' | 'releaseCommand' | 'steppedCommand'
> => ({
  targetCommand: hasTargetCommand(intent) ? intent.target : undefined,
  binaryCommand: hasBinaryCommand(intent) ? intent.binary : undefined,
  releaseCommand: hasReleaseCommand(intent) ? intent.release : undefined,
  steppedCommand: hasPlannedStep(intent) ? intent.steppedLoad : undefined,
});

const resolveLatestObservedDevice = (
  ctx: ExecutorCommandContext,
  deviceId: string,
  observed: ExecutableObservedDeviceState | undefined,
): ExecutableObservedDeviceState | undefined => {
  const device = ctx.readDevice(deviceId);
  return device ? buildExecutableObservedDeviceState(device, undefined) : observed;
};

const applyShedTemperatureIntent = async (
  ctx: ExecutorCommandContext,
  intent: ExecutableTargetIntent,
  observed: ExecutableObservedDeviceState | undefined,
): Promise<boolean> => {
  const command = buildExecutableTargetCommand(intent, observed);
  if (ctx.getCapacityDryRun()) {
    logger.info({ event: 'executor_plan_log', msg: 'Capacity (dry run): would set '
      + `${command ? 'temperature' : 'target'} for ${intent.name} to ${intent.desired}°C (shedding)` });
    return false;
  }
  if (!command) return false;
  if (Object.is(command.observedValue, command.desired)) {
    emitExecutorDebug({ event: 'executor_plan_log_debug', msg: `Capacity: skip setting temperature `
      + `for ${intent.name}, already at ${intent.desired}°C` });
    return false;
  }
  return applyShedTemperaturePlan(ctx, command, intent.purpose === 'task_release' ? 'shed_release' : 'shedding');
};

const applyTargetIntent = async (
  ctx: ExecutorCommandContext,
  intent: ExecutableTargetIntent | undefined,
  observed: ExecutableObservedDeviceState | undefined,
): Promise<boolean> => {
  if (!intent) return false;
  const latestObserved = resolveLatestObservedDevice(ctx, intent.deviceId, observed);
  if (intent.purpose !== 'target_update') {
    return applyShedTemperatureIntent(ctx, intent, latestObserved);
  }
  const update = buildExecutableTargetUpdate(intent, latestObserved);
  return update ? applyTargetUpdate(ctx, update) : false;
};

const applyBinaryShedIntent = async (
  ctx: ExecutorCommandContext,
  intent: ExecutableBinaryIntent | undefined,
): Promise<boolean> => {
  if (!intent || intent.desiredOn) return false;
  // The PLAN decided this end state, so the apply path must not decide it again.
  // A binary shed intent exists only when `plannedShedTargetKind` is not
  // `target_value` (`buildExecutableBinaryShedIntent`), so re-reading the owner's
  // configured behaviour here could only ever contradict the plan — and did: a
  // thermostat with an on/off handle and a `set_temperature` floor was written to
  // its setback and left running under a plan that said off, which is how the
  // start-policy hold failed to turn one off at all.
  return applyBinarySheddingToDevice(ctx, intent.deviceId, intent.name, intent);
};

const dispatchSteppedLoadCommand = async (
  ctx: ExecutorCommandContext,
  action: ExecutableSteppedLoadDevice | null,
  snapshot: ExecutorDeviceSnapshot | undefined,
): Promise<boolean> => (action ? applySteppedLoadCommand(ctx, action, snapshot) : false);

function applyIndependentBinaryIntent(
  ctx: ExecutorCommandContext,
  device: ResolvedDeviceIntent,
): Promise<boolean> {
  const command = device.binaryCommand;
  if (!command) return Promise.resolve(false);
  if (command.meterSilencePausePrimaryId !== undefined && !ctx.isAuthorityCurrent()) return Promise.resolve(false);
  return command.desiredOn
    ? applyBinaryRestore(ctx, command, device.observed)
    : applyBinaryShedIntent(ctx, command);
}

const applyUncontrolledDeviceIntent = async (
  ctx: ExecutorCommandContext,
  device: ResolvedDeviceIntent,
): Promise<DispatchDelta> => {
  const { observed, snapshot, steppedAction, targetCommand, binaryCommand, releaseCommand, steppedCommand } = device;
  let deviceWriteCount = 0;
  let commandRequestCount = 0;
  // Cap-off + deferred release is the lifecycle-end path: the deferred objective
  // was the only reason PELS was driving this device, and it just transitioned out
  // of plannable status. Fire the device's configured release posture and skip the
  // uncontrolled-restore so we don't immediately re-enable what we just released.
  if (releaseCommand?.kind === 'binary_release') {
    if (await dispatchSteppedLoadCommand(ctx, steppedAction, snapshot)) commandRequestCount += 1;
    if (await applyDeferredBinaryCommand(ctx, releaseCommand, observed)) deviceWriteCount += 1;
    return delta(deviceWriteCount, commandRequestCount);
  }
  if (releaseCommand?.kind === 'shed_release') {
    if (await applyShedReleaseIntent(ctx, releaseCommand, steppedCommand, observed)) deviceWriteCount += 1;
    return delta(deviceWriteCount, commandRequestCount);
  }
  if (await dispatchSteppedLoadCommand(ctx, steppedAction, snapshot)) commandRequestCount += 1;
  if (await applyUncontrolledBinaryRestore(ctx, binaryCommand, observed)) deviceWriteCount += 1;
  if (await applyTargetIntent(ctx, targetCommand, observed)) deviceWriteCount += 1;
  return delta(deviceWriteCount, commandRequestCount);
};

const applySteppedRestoreFromOffIntent = async (
  ctx: ExecutorCommandContext,
  device: ResolvedDeviceIntent,
): Promise<DispatchDelta> => {
  const { observed, snapshot, steppedAction, hasShedDevices, targetCommand } = device;
  let deviceWriteCount = 0;
  let commandRequestCount = 0;
  if (steppedAction === null || !isBinaryDrivenIntent(steppedAction.intent) || !steppedAction.intent.desiredOn) {
    if (await applyTargetIntent(ctx, targetCommand, observed)) deviceWriteCount += 1;
    return delta(deviceWriteCount, commandRequestCount);
  }
  const prepareCurrentFirst = steppedAction.intent.controlAdapter?.activationOrder === 'current_before_start';
  if (prepareCurrentFirst && !isRequestedStepMaterialized(steppedAction.stepActuation)) {
    const requested = await applySteppedLoadCommand(ctx, steppedAction, snapshot);
    return delta(deviceWriteCount, Number(requested));
  }
  const stepRestore = await applySteppedLoadRestore(ctx, steppedAction, snapshot, hasShedDevices);
  if (
    stepRestore.ready
    && !prepareCurrentFirst
    && (
      stepRestore.wroteBinary
      || !isRequestedStepMaterialized(steppedAction.stepActuation)
    )
    && await applySteppedLoadCommand(ctx, steppedAction, snapshot, {
      recordPlanActuation: false,
      // The activation cycle must reassert even a matching observed step.
      // Later OFF-echo cycles may reconcile a contradictory report, but keep
      // normal pending/backoff dampening so they cannot churn the same Flow.
      force: stepRestore.wroteBinary,
      preserveMaterializedConfirmation: true,
      commandPurpose: 'post_activation_step',
    })
  ) commandRequestCount += 1;
  if (stepRestore.wroteBinary) deviceWriteCount += 1;
  if (await applyTargetIntent(ctx, targetCommand, observed)) deviceWriteCount += 1;
  return delta(deviceWriteCount, commandRequestCount);
};

const applySteppedShedRestoreIntent = async (
  ctx: ExecutorCommandContext,
  device: ResolvedDeviceIntent,
): Promise<DispatchDelta> => {
  const { observed, snapshot, steppedAction, hasShedDevices, targetCommand } = device;
  let deviceWriteCount = 0;
  let commandRequestCount = 0;
  if (steppedAction) {
    if (await applySteppedLoadCommand(ctx, steppedAction, snapshot)) commandRequestCount += 1;
    const { intent } = steppedAction;
    if (intent.controlAdapter?.chargingInstallation?.mainId === intent.id) {
      return delta(Number(await applyIndependentBinaryIntent(ctx, device)), commandRequestCount);
    }
    if (await applySteppedLoadShedOff(ctx, steppedAction, snapshot)) deviceWriteCount += 1;
    const restored = await applySteppedLoadRestore(ctx, steppedAction, snapshot, hasShedDevices);
    if (restored.wroteBinary) deviceWriteCount += 1;
  }
  if (await applyTargetIntent(ctx, targetCommand, observed)) deviceWriteCount += 1;
  return delta(deviceWriteCount, commandRequestCount);
};

const applyDefaultBinaryIntent = async (
  ctx: ExecutorCommandContext,
  device: ResolvedDeviceIntent,
): Promise<DispatchDelta> => {
  const { observed, targetCommand, releaseCommand } = device;
  let deviceWriteCount = 0;
  if (await applyDeferredBinaryCommand(ctx, releaseCommand, observed)) {
    return delta(1, 0);
  }
  if (await applyIndependentBinaryIntent(ctx, device)) deviceWriteCount += 1;
  if (await applyTargetIntent(ctx, targetCommand, observed)) deviceWriteCount += 1;
  return delta(deviceWriteCount, 0);
};

const applyDeviceIntent = async (
  ctx: ExecutorCommandContext,
  intent: PlannedDeviceCommands,
  observed: ExecutableObservedDeviceState | undefined,
  hasShedDevices: boolean,
  steppedFallback: PlannedStepBaseline | undefined,
): Promise<DispatchDelta> => {
  if (intent.projection === 'failed') throw intent.error;
  if (shouldSkipUnavailable(observed?.snapshot, intent.name, 'actuation')) return ZERO_DELTA;
  // Homey's control of the watt target first: a step that follows is written under it.
  const claimed = hasTargetPowerClaim(intent) && await applyTargetPowerClaim(ctx, intent.targetPowerClaim);
  const applied = ctx.isAuthorityCurrent()
    ? await applyDecidedCommands(ctx, intent, observed, hasShedDevices, steppedFallback) : ZERO_DELTA;
  return claimed ? delta(applied.deviceWriteCount, applied.commandRequestCount + 1) : applied;
};

const applyDecidedCommands = async (
  ctx: ExecutorCommandContext,
  intent: PlannedDeviceCommands,
  observed: ExecutableObservedDeviceState | undefined,
  hasShedDevices: boolean,
  steppedFallback: PlannedStepBaseline | undefined,
): Promise<DispatchDelta> => {
  const commands = resolveDeviceCommands(intent);
  const { steppedCommand } = commands;
  const steppedAction = buildExecutableSteppedLoadDevice(
    steppedCommand,
    observed,
    steppedFallback,
    ctx.getSteppedLoadCommandSession(intent.id),
  );
  const snapshot = observed?.snapshot;
  const device: ResolvedDeviceIntent = {
    observed, snapshot, hasShedDevices, steppedAction, ...commands,
  };
  if (intent.commandAuthority === false) return applyUncontrolledDeviceIntent(ctx, device);
  if (isSteppedLoadRestoreFromOff(steppedCommand, steppedAction)) {
    return applySteppedRestoreFromOffIntent(ctx, device);
  }
  if (steppedCommand) return applySteppedShedRestoreIntent(ctx, device);
  if (device.targetCommand && device.targetCommand.purpose !== 'target_update') {
    return (await applyTargetIntent(ctx, device.targetCommand, observed))
      ? delta(1, 0)
      : ZERO_DELTA;
  }
  if (device.binaryCommand?.desiredOn === false) {
    return (await applyIndependentBinaryIntent(ctx, device)) ? delta(1, 0) : ZERO_DELTA;
  }
  return applyDefaultBinaryIntent(ctx, device);
};

/**
 * Carries out a plan against the executor's current read of every device, then
 * the storage lane's decisions.
 */
export type SharedChargingPauses = {
  isCurrent: () => boolean;
  wasAcknowledged: (command: PlannedBinaryCommand) => boolean;
  acknowledge: (command: PlannedBinaryCommand, issuedAtMs: number) => void;
};

const hasIndependentSafetyLimit = ({ deviceLimit, independentCapacityReduction }: PlannedDeviceCommands): boolean => (
  independentCapacityReduction === true
  || deviceLimit?.reason === 'main_fuse' || deviceLimit?.reason === 'meter_unavailable'
);

function isSafetyReduction(
  ctx: ExecutorCommandContext, intent: PlannedDeviceCommands, command: DeviceCommand,
): boolean {
  if (!hasIndependentSafetyLimit(intent)) return false;
  if (command.kind === 'binary') return !command.desired;
  if (command.kind === 'target') return command.purpose === 'limit';
  if (command.kind !== 'step' || !hasPlannedStep(intent)) return false;
  if (intent.steppedLoad.stepDirection === 'down_only') return true;
  const live = ctx.readDevice(intent.id);
  const reported = getSteppedLoadStep(command.profile, live?.reportedStepId);
  return reported !== null && command.planningPowerW < reported.planningPowerW;
}

function withPlanAuthority(
  ctx: ExecutorCommandContext,
  plan: ExecutionPlan,
  intent: PlannedDeviceCommands,
): ExecutorCommandContext {
  if (plan.authorityValidUntilMs === undefined && !intent.temperatureGoalControl) return ctx;
  return {
    ...ctx,
    ...(intent.temperatureGoalControl === 'borrowed' ? { requiresExactTemperatureTarget: true as const } : {}),
    actuator: {
      ...ctx.actuator,
      apply: (command) => {
        if (isSafetyReduction(ctx, intent, command)) return ctx.actuator.apply(command);
        if (!isPlanAuthorityCurrent(plan)) return Promise.resolve({ requested: false, reason: 'command_unavailable' });
        const authorized = intent.temperatureGoalControl
          ? { ...command, requiresTemperatureGoalControl: true as const } : command;
        return withDeviceWriteFence(() => !isPlanAuthorityCurrent(plan), () => ctx.actuator.apply(authorized));
      },
    },
  };
}

export function isPlanAuthorityCurrent(plan: ExecutionPlan): boolean {
  return plan.authorityValidUntilMs === undefined || Date.now() < plan.authorityValidUntilMs;
}

export { hasChargerCurrentHandoffWork } from './chargerCurrentHandoff';

export const dispatchPlanActions = async (
  ctx: ExecutorCommandContext,
  plan: ExecutionPlan,
  devices: ExecutorDeviceRead[],
  storage: StorageLane,
  chargingPhases: ChargingPhaseExecutor,
  sharedPauses: SharedChargingPauses,
): Promise<PlanActuationResult> => {
  const phaseIntents = new Map(plan.chargingPhaseDecisions.map((decision) => [decision.deviceId, decision]));
  const observedMap = new Map(devices.map((device) => [
    device.id,
    buildExecutableObservedDeviceState(device, undefined),
  ]));
  for (const dropped of plan.droppedSteppedSheds) {
    emitExecutorDebug({ event: 'stepped_load_shed_intent_dropped', reasonCode: 'underspecified_set_step', ...dropped });
  }
  // Devices are independent decisions: a slow write must not delay another
  // device's shed. Keep each device's command sequence intact and settle all
  // devices before storage runs or the caller flushes batched persistence.
  const results = await dispatchInSharedPauseOrder(plan.devices, async (device) => {
    const { commands } = device;
    if (!isPlanAuthorityCurrent(plan) && !hasIndependentSafetyLimit(commands)) {
      return { ok: true, delta: ZERO_DELTA };
    }
    const fencedContext = withPlanAuthority(ctx, plan, commands);
    const pause = hasBinaryCommand(commands) && commands.binary.meterSilencePausePrimaryId !== undefined
      ? commands.binary : undefined;
    if (pause && (!sharedPauses.isCurrent() || sharedPauses.wasAcknowledged(pause))) {
      return { ok: true, delta: ZERO_DELTA };
    }
    const commandContext: ExecutorCommandContext = pause ? {
      ...fencedContext,
      isAuthorityCurrent: () => fencedContext.isAuthorityCurrent() && sharedPauses.isCurrent(),
      onBinaryAcknowledged: ({ capacityShed, startedAtMs }) => {
        if (capacityShed === pause) sharedPauses.acknowledge(pause, startedAtMs);
      },
    } : fencedContext;
    try {
      const phaseIntent = phaseIntents.get(commands.id);
      const handoff = phaseIntent || plan.meterSilenceStamp !== undefined ? undefined
        : resolveChargerCurrentHandoff(device, commandContext.actuator);
      const applied = await withChargingPhaseControl(chargingPhases, commands,
        observedMap.get(commands.id), phaseIntent, () => {
          const outcome = applyDeviceIntent(
            commands.deviceLimit ? { ...commandContext, deviceLimit: commands.deviceLimit } : commandContext,
            commands, observedMap.get(commands.id), plan.hasShedDevices, device.stepBaseline,
          );
          return handoff
            ? outcome.then(async (result) => result.commandRequestCount === 0 && result.deviceWriteCount === 0
              && await applyChargerCurrentHandoff(commandContext, commands.name, handoff) ? delta(0, 1) : result)
            : outcome;
        }, ZERO_DELTA);
      return { ok: true as const, delta: applied };
    } catch (error) {
      logger.error({
        event: 'executor_plan_error',
        msg: `Failed to apply action for ${device.commands.name}; continuing with remaining devices`,
        err: error,
      });
      return { ok: false as const };
    }
  });
  let deviceWriteCount = 0;
  let commandRequestCount = 0;
  let deviceApplyFailureCount = 0;
  logInstallationSwitches(plan, results);
  for (const result of results) {
    if (result.ok) {
      deviceWriteCount += result.delta.deviceWriteCount;
      commandRequestCount += result.delta.commandRequestCount;
    } else deviceApplyFailureCount += 1;
  }
  // Batteries after every shed: a slow cloud battery must never delay one.
  const storageResult = await dispatchStorageDecisions(storage, plan);
  return {
    deviceWriteCount,
    pendingInverterReleaseCount: 0,
    commandRequestCount: commandRequestCount + storageResult.commandRequestCount,
    deviceApplyFailureCount: deviceApplyFailureCount + storageResult.failureCount,
  };
};

function sharedPausePrimary({ commands }: PlannedDeviceExecution): string | undefined {
  return hasBinaryCommand(commands) ? commands.binary.meterSilencePausePrimaryId : undefined;
}

/** Other devices proceed in parallel; each member waits only for its own primary's attempt. */
function dispatchInSharedPauseOrder(
  devices: readonly PlannedDeviceExecution[], dispatch: (device: PlannedDeviceExecution) => Promise<DispatchOutcome>,
): Promise<DispatchOutcome[]> {
  const isFirst = (device: PlannedDeviceExecution) => {
    const primary = sharedPausePrimary(device);
    return primary === undefined || primary === device.commands.id;
  };
  if (devices.every(isFirst)) return Promise.all(devices.map(dispatch));
  const first = new Map(devices.filter(isFirst).map((device) => [device.commands.id, dispatch(device)]));
  return Promise.all(devices.map(async (device) => {
    const running = first.get(device.commands.id);
    if (running) return running;
    const primary = sharedPausePrimary(device);
    if (primary !== undefined) await first.get(primary);
    return dispatch(device);
  }));
}

function logInstallationSwitches(plan: ExecutionPlan, results: readonly DispatchOutcome[]): void {
  const installations = new Map<string, {
    value: boolean;
    members: { memberId: string; outcome: 'requested' | 'not_requested' | 'failed' }[];
  }>();
  for (const [index, { commands }] of plan.devices.entries()) {
    if (!hasBinaryCommand(commands) || !commands.binary.chargingInstallationId) continue;
    const { chargingInstallationId, desiredOn, deviceId } = commands.binary;
    const result = results[index]!;
    let outcome: 'requested' | 'not_requested' | 'failed' = 'not_requested';
    if (!result.ok) outcome = 'failed';
    else if (result.delta.deviceWriteCount > 0) outcome = 'requested';
    const entry = installations.get(chargingInstallationId) ?? { value: desiredOn, members: [] };
    // eslint-disable-next-line functional/immutable-data -- Local log accumulator.
    entry.members.push({ memberId: deviceId, outcome });
    installations.set(chargingInstallationId, entry);
  }
  for (const [installationId, entry] of installations) {
    if (entry.members.every(({ outcome }) => outcome === 'not_requested')) continue;
    logger.info({ event: 'charging_installation_switch', installationId, ...entry });
  }
}

function preservesStorageSafety(device: ExecutionPlan['storageDevices'][number]): boolean {
  const decision = device.storageDecision;
  return decision.kind === 'release' || (decision.kind === 'setpoint' && decision.failClosed === true);
}

/** The plan's home-battery decisions, through the storage lane. */
const dispatchStorageDecisions = async (
  storage: StorageLane,
  plan: ExecutionPlan,
): Promise<{ commandRequestCount: number; failureCount: number }> => {
  let commandRequestCount = 0;
  let failureCount = 0;
  for (const device of plan.storageDevices) {
    const independent = preservesStorageSafety(device);
    if (!independent && !isPlanAuthorityCurrent(plan)) continue;
    try {
      const apply = () => storage.apply(device, plan.storageDevices);
      const requested = independent || plan.authorityValidUntilMs === undefined ? await apply()
        : await withDeviceWriteFence(() => !isPlanAuthorityCurrent(plan), apply);
      if (requested) commandRequestCount += 1;
    } catch (error) {
      failureCount += 1;
      logger.error({
        event: 'executor_plan_error',
        reasonCode: 'storage_decision_failed',
        deviceId: device.id,
        deviceName: device.name,
        err: error,
      });
    }
  }
  for (const intent of plan.storageReleases) {
    try {
      if (await storage.releaseAbsent(intent)) commandRequestCount += 1;
    } catch (error) {
      failureCount += 1;
      logger.error({
        event: 'executor_plan_error', reasonCode: 'storage_release_failed', deviceId: intent.deviceId, err: error,
      });
    }
  }
  return { commandRequestCount, failureCount };
};
