import type { DeferredDecorationBundle } from '../../packages/planner-types/src/deferredDecoration';
import type { BinaryPlanInputKind } from '../../packages/planner-types/src/planInputDevice';
import { getSteppedLoadHighestStep } from '../../packages/shared-domain/src/deviceControlProfiles';
import { isRestoreAdmissionHoldReason } from '../planContract/planDecisionSemantics';
import type { PlannedBinaryCommand } from '../planContract/executionPlan';
import { isWaitingAfterRefusal } from './admission/binaryCommandReachability';
import { isBinaryPlanDevice } from './planBinaryDevice';
import { isMeteredPlanDevice } from './planMeteredDevice';
import { toInstallationSwitch } from './chargingInstallationSwitchDecision';
import { isSteppedLoadDevice } from './planSteppedLoad';
import type { DevicePlan, DevicePlanDevice, PlanInputDevice } from './planTypes';
import { resolveHeldChargeTarget } from './shedding/chargeTargetHold';
import { isStartPolicyHeldDevice } from './shedding/startPolicyHold';
import { membersOf } from '../utils/membersOf';

const installationOf = (device: PlanInputDevice | DevicePlanDevice) => device.controlAdapter?.chargingInstallation;

const memberHeld = (device: PlanInputDevice): boolean => (
  device.externalOffHoldActive === true || resolveHeldChargeTarget(device) !== null
  || device.deferredHold !== undefined || device.carCurrentRangeUnavailable === true || isStartPolicyHeldDevice(device)
);

function withoutDraw(device: PlanInputDevice): PlanInputDevice {
  if (!isMeteredPlanDevice(device)) return device;
  const { currentDrawKw: _draw, ...remaining } = device;
  return remaining;
}

function installationFootprint(
  device: PlanInputDevice, members: readonly PlanInputDevice[],
): PlanInputDevice['phaseFootprint'] {
  const main = device.phaseFootprint;
  const matchesMain = members.every(({ phaseFootprint }) => phaseFootprint.kind === main.kind
    && (main.kind !== 'single' || (phaseFootprint.kind === 'single' && phaseFootprint.phase === main.phase)));
  return matchesMain ? main : { kind: 'unknown' };
}

function installationHasOneWriter(device: PlanInputDevice): boolean {
  const installation = installationOf(device);
  return installation?.memberIds.length === 1 && installation.memberIds[0] === device.id;
}

function installationStepBounds(device: PlanInputDevice, ownCurrent: boolean): Partial<PlanInputDevice> {
  if (!ownCurrent) return {};
  const { maximumStepId, maximumStepPowerW } = device;
  return {
    ...(maximumStepId === undefined ? {} : { maximumStepId }),
    ...(maximumStepPowerW === undefined ? {} : { maximumStepPowerW }),
  };
}

function planInstallationLoad(
  device: PlanInputDevice, members: readonly PlanInputDevice[], borrowedAuthority: boolean,
): PlanInputDevice {
  const load = device.chargingInstallationLoad;
  if (!load) return withoutDraw(device);
  const { externalOffHoldActive: _ownerHold, deferredHold: _taskHold, waitingForTaskPlan: _taskPending,
    carCurrentRangeUnavailable: _carRange, startPolicyHoldLifted: _taskLift, usesAvailablePower: _availablePower,
    maximumStepId: _stepLimit, maximumStepPowerW: _powerLimit, ...base } = withoutDraw(device);
  // A member's task can authorize its switch. It proves nothing about a
  // shared current command whose draw can reach other configured members.
  const ownCurrent = installationHasOneWriter(device);
  const level = load.level;
  const canStep = load.control === 'step';
  const currentOn = load.running && level?.watts !== 0;
  const reachable = members.filter((member) => member.commandableNow && !memberHeld(member));
  const eligible = reachable.filter((member) => !member.waitingForTaskPlan);
  const capacityDevice = {
    ...base,
    ...(!ownCurrent && borrowedAuthority ? { control: { ...base.control, commandAuthority: false } } : {}),
    // A command range may exclude the current rung. Keep the separately
    // observed level so a required correction is still recognized as a descent.
    ...(level ? { selectedStepId: level.stepId, planningPowerKw: level.watts / 1000 } : {}),
    reportedStepId: level?.stepId,
    currentOn,
    currentState: currentOn ? 'on' as const : 'off' as const,
    available: members.some((member) => member.available),
    phaseFootprint: installationFootprint(device, members),
    commandableNow: reachable.length > 0,
    // The current writer can be held off while another charger needs the shared current.
    startPolicyInForce: members.every(isStartPolicyHeldDevice) ? 'pels_only' as const : 'unrestricted' as const,
    ...(reachable.length > 0 && eligible.length === 0 ? { waitingForTaskPlan: true as const } : {}),
    ...installationClaims(eligible, canStep && isSteppedLoadDevice(device), ownCurrent),
    ...installationStepBounds(device, ownCurrent),
    chargeTargetHold: { kind: 'none' as const },
    confirmedNotDrawing: false,
    ...(load.currentDrawKw !== undefined ? { currentDrawKw: load.currentDrawKw } : {}),
  };
  return canStep ? capacityDevice : planSwitchOnlyInstallation(capacityDevice, members);
}

function planSwitchOnlyInstallation(device: PlanInputDevice, members: readonly PlanInputDevice[]): PlanInputDevice {
  const withoutInstallationDraw = withoutDraw(device);
  if (!isSteppedLoadDevice(withoutInstallationDraw)) return device;
  const {
    steppedLoadProfile, selectedStepId: _selected, planningPowerKw: _planning, reportedStepId: _reported,
    desiredStepId: _desired, previousStepId: _previous, targetPowerClaimNeeded: _claim,
    lastStepCommandIssuedAt: _issued, nextStepCommandRetryAtMs: _nextRetry,
    stepCommandStatus: _status, ...base
  } = withoutInstallationDraw;
  const available = members.filter((member) => member.available);
  const draw = available.filter(isMeteredPlanDevice).map(({ currentDrawKw }) => currentDrawKw);
  const currentDrawKw = draw.reduce((total, kw) => total + kw, 0);
  const retainedW = device.chargingInstallationLoad?.level?.watts;
  const eligibleIds = device.chargingInstallationLoad?.eligibleMemberIds;
  const currentOn = retainedW !== 0 && available.some((member) => (
    isBinaryPlanDevice(member) && member.currentOn && eligibleIds?.includes(member.id)
  ));
  const maximumW = getSteppedLoadHighestStep(steppedLoadProfile)?.planningPowerW ?? device.expectedPowerKw * 1000;
  const restoreKw = (retainedW ?? maximumW) / 1000;
  const switchOnly = {
    ...base,
    ...(draw.length > 0 ? { currentDrawKw } : {}),
    controlModel: 'binary_power',
    currentOn,
    currentState: currentOn ? 'on' : 'off',
    commandableNow: device.commandableNow && (currentOn || (retainedW ?? 0) > 0),
    expectedPowerKw: restoreKw,
    residualKw: { shed: currentDrawKw, restore: { kw: restoreKw, source: 'planning' } },
  } satisfies PlanInputDevice & BinaryPlanInputKind;
  return switchOnly;
}

function installationClaims(members: readonly PlanInputDevice[], stepped: boolean, ownCurrent: boolean) {
  const authorizer = ownCurrent ? members[0] : undefined;
  return {
    boostSupported: stepped && members.length > 0,
    boostRequested: members.some((member) => member.boostRequested),
    forceBoostActive: authorizer?.forceBoostActive === true,
    // Exempt energy still belongs to each member's separate usage reading.
    budgetExempt: authorizer?.budgetExempt === true,
    reservesStartupPower: authorizer?.reservesStartupPower === true,
    ...(members.length > 0 && members.every((member) => member.usesAvailablePower === true)
      ? { usesAvailablePower: true as const } : {}),
  };
}

export class ChargingInstallationPlan {
  private readonly members: ReadonlyMap<string, PlanInputDevice>;

  constructor(private readonly decoration: DeferredDecorationBundle) {
    this.members = new Map(decoration.admittedDevices.filter(installationOf).map((device) => [device.id, device]));
  }

  /** Usage uses each charger's own draw and exemption. Capacity uses the shared lever below. */
  get usageDevices(): PlanInputDevice[] {
    return this.decoration.admittedDevices;
  }

  forCapacity(): DeferredDecorationBundle {
    if (this.members.size === 0) return this.decoration;
    const { admittedDevices, decisionsByDeviceId } = this.decoration;
    const capacityDecisions = new Map(decisionsByDeviceId);
    // A member's task may only pause that member's switch.
    for (const id of this.members.keys()) {
      const decision = decisionsByDeviceId.get(id);
      if (decision?.forceShed || decision?.releaseIntent) {
        const { forceShed: _shed, releaseIntent: _release, ...capacity } = decision;
        capacityDecisions.set(id, capacity);
      }
    }
    return {
      ...this.decoration,
      admittedDevices: admittedDevices.map((device) => {
        const installation = installationOf(device);
        if (!installation) return device;
        if (installation.role === 'secondary') return withoutDraw(device);
        const members = membersOf(installation.memberIds, this.members);
        return planInstallationLoad(device, members, decisionsByDeviceId.get(device.id)?.lentAuthority === true);
      }),
      decisionsByDeviceId: capacityDecisions,
    };
  }

  withSwitches(plan: DevicePlan): DevicePlan {
    if (this.members.size === 0) return plan;
    const mayStart = plan.meta.powerIsMeasured || plan.meta.operatingMode === 'price_only';
    const switches = new Map(plan.devices.flatMap((device) => {
      const member = this.members.get(device.id);
      if (!member?.chargingInstallationLoad) return [];
      const switchDecision = toInstallationSwitch(device, member, mayStart);
      return [[device.id, switchDecision] as const];
    }));
    return {
      ...plan,
      devices: plan.devices.map((device) => {
        const installation = installationOf(device);
        const member = this.members.get(device.id);
        if (!installation || !member || !isBinaryPlanDevice(member) || !member.control.commandAuthority) return device;
        const groupSwitch = switches.get(installation.mainId) ?? null;
        const memberSwitch = this.switchOf(member.id, installation.mainId, groupSwitch, mayStart);
        const command = this.planMemberSwitch(member, memberSwitch, device);
        if (!command) return device;
        const orderedPause = !mayStart && groupSwitch === false;
        // The charger refused its last stop. The hold stands and keeps its
        // reason; the stop waits for the backoff. Other members still pause.
        // The silent-meter pass does not wait: it ends once every member took its pause.
        const stopWithheld = !orderedPause && !command.desiredOn && isWaitingAfterRefusal(member);
        const chargingInstallationSwitch = orderedPause
          ? { ...command, meterSilencePausePrimaryId: installation.mainId } : command;
        // When the group already asks for off, retain its reason on the shared
        // power writer. Otherwise the member's target can explain its pause.
        const chargeTargetHeld = groupSwitch === false ? null : resolveHeldChargeTarget(member);
        return {
          ...device,
          ...(stopWithheld ? {} : { chargingInstallationSwitch }),
          ...(isStartPolicyHeldDevice(member) ? { startPolicyHoldActive: true as const } : {}),
          ...(chargeTargetHeld ? { chargeTargetHeld } : {}),
        };
      }),
    };
  }

  /**
   * The group's switch for one member. A finished car draws nothing: its charger keeps its current on offer, as
   * a charger with a circuit of its own does, and gets no pause. The silent-meter pass (`mayStart` false) pauses
   * every member.
   */
  private switchOf(
    memberId: string, mainId: string, groupSwitch: boolean | null, mayStart: boolean,
  ): boolean | null {
    const load = this.members.get(mainId)?.chargingInstallationLoad;
    const isIdle = load?.eligibleMemberIds.includes(memberId) === false;
    return mayStart && groupSwitch === false && isIdle ? null : groupSwitch;
  }

  private planMemberSwitch(
    member: PlanInputDevice, groupSwitch: boolean | null, device: DevicePlanDevice,
  ): PlannedBinaryCommand | undefined {
    const task = this.decoration.decisionsByDeviceId.get(member.id);
    const ownHold = memberHeld(member) || task?.forceShed || task?.releaseIntent === 'binary_release';
    const mayStart = !member.waitingForTaskPlan && member.commandableNow
      && device.plannedState === 'keep' && !isRestoreAdmissionHoldReason(device.reason);
    if (!ownHold && (groupSwitch === null || (groupSwitch && !mayStart))) return undefined;
    return {
      deviceId: member.id, name: member.name, desiredOn: !ownHold && groupSwitch === true,
      source: 'controlled', binarySwitchGeneration: member.binarySwitchGeneration,
      ...(ownHold ? {} : { chargingInstallationId: installationOf(device)?.id }),
    };
  }
}
