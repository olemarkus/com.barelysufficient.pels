import type { HomeOperatingModeState, MeteredHandoffRefusal } from '../../packages/contracts/src/homeOperatingMode';
import type { PlanServiceDeps } from './planServiceDeps';
import { buildExecutionPlan } from './planExecutionProjection';
import type { DeviceExecutionState } from '../planContract/deviceExecutionState';
import type { DevicePlan } from './planTypes';
import { isPowerSampleRebuild, isPriceControlTrigger, type PlanRebuildTrigger } from './planRebuildTrigger';

export function acceptsOperatingModeTrigger(mode: HomeOperatingModeState | null, trigger: PlanRebuildTrigger): boolean {
  if (!mode) return false;
  return mode.mode === 'price_only'
    ? !isPowerSampleRebuild(trigger) && trigger !== 'freshness_heartbeat'
    : !isPriceControlTrigger(trigger);
}

/** Keep targets, batteries and pending releases moving between native price changes. */
export function needsPriceClockRebuild(last: DevicePlan | null, hasTasks: boolean): boolean {
  if (hasTasks || last?.meta.operatingMode !== 'price_only') return true;
  return last.devices.some(device => device.priceOnlyControl !== undefined || device.isBatteryOrSolar)
    || last.storageReleases.length > 0 || last.inverterDecisions.length > 0 || last.chargingPhaseDecisions.length > 0;
}

type Engine = PlanServiceDeps['planEngine'];

/** A household limit must release or finish its last command before its controller stands down. */
export function readMeteredHandoff(
  engine: Engine, plan: DevicePlan | null, applying: boolean, dryRun: boolean,
): MeteredHandoffRefusal | 'degraded' | null {
  const pending = applying || engine.hasPendingBinaryCommands() || engine.hasPendingTargetCommands();
  if (pending) return 'metered_command_pending';
  const { shedDecisions, actuation } = engine.state;
  if (shedDecisions.standingShedIds.size || engine.hasLastResortOffOwnership?.()) return 'metered_load_limited';
  const controlledIds = new Set(Object.keys(actuation.lastDeviceControlledMs));
  const governed = (id: string) => !dryRun || controlledIds.has(id);
  if (plan?.devices.some(device => device.surplusAbsorbActive && governed(device.id))) return 'solar_control_active';
  const capacityHold = [...shedDecisions.lastPlannedShedIds].some(id => (
    !shedDecisions.lastPlannedNonCapacityHoldIds.has(id) && governed(id)
  ));
  if (capacityHold) return 'metered_load_limited';
  return readStorageLimitHandoff(engine) ?? readLoadCommandHandoff(engine, plan, controlledIds);
}

function readStorageLimitHandoff(engine: Engine): 'metered_load_limited' | 'degraded' | null {
  for (const [id, lever] of Object.entries(engine.state.storageLeverByDevice)) {
    if (lever.purpose !== 'limit') continue;
    const held = engine.readStorageClaimHeld(id);
    if (held === null) return 'degraded';
    if (held) return 'metered_load_limited';
  }
  return null;
}

function readLoadCommandHandoff(
  engine: Engine, plan: DevicePlan | null, controlledIds: ReadonlySet<string>,
): MeteredHandoffRefusal | null {
  if (controlledIds.size === 0) return null;
  if (!plan?.meta.powerIsMeasured) return 'live_metered_plan_required';
  const execution = engine.getDeviceExecutionStates(buildExecutionPlan(plan));
  for (const id of controlledIds) {
    if (hasUnsettledCommand(execution.get(id))) return 'metered_command_pending';
  }
  return null;
}

function hasUnsettledCommand(device: DeviceExecutionState | undefined): boolean {
  if (!device) return false;
  return [device.binaryProgress, device.stepProgress, device.targetProgress]
    .some(progress => progress === 'pending' || progress === 'unmet' || progress === 'unobserved');
}
