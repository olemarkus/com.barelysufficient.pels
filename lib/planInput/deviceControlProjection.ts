import type {
  DeviceControlAdapterSnapshot,
  DeviceControlModel,
  MeasuredPowerObservedProbe,
  ObservedDeviceState,
  ReportedStepObservedProbe,
  SteppedLoadProfile,
} from '../../packages/contracts/src/types';
import {
  getSteppedLoadStep,
  resolveSteppedLoadPlanningPowerKw,
} from '../../packages/shared-domain/src/deviceControlProfiles';
import { resolveCurrentActionStep } from '../executor/currentActionStep';
import type { SteppedCommandStore } from '../executor/steppedCommandStore';
import { resolveCurrentOn, resolveSelectedStepId } from '../observer/observedState';
import { resolveTemperatureDeniedControlModel } from './temperatureControlDenial';
import type { DeviceConfiguration } from '../device/deviceConfiguration';
import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import { readRuntimeDevice, type DeviceControlDecoration } from './runtimeDeviceRead';
import { projectLifecycleFallbackDevice } from './lifecycleFallbackDeviceProjection';

/**
 * What the decorator reads: the chosen control axis and the accepted step
 * report. Declared as exactly that, not as an inventory snapshot, so planner
 * input (configuration joined with the Observer record, no inventory metadata)
 * passes without claiming fields it does not carry.
 */
export type DeviceControlProjectionSource = Pick<ObservedDeviceState, 'id' | 'binaryControl'>
  & ReportedStepObservedProbe & MeasuredPowerObservedProbe
  & {
    controlAdapter?: DeviceControlAdapterSnapshot;
    controlModel?: DeviceControlModel;
    steppedLoadProfile?: SteppedLoadProfile;
  };


/** Pure composition: the device owner has already chosen the profile and admitted its report. */
export function decorateSnapshotWithDeviceControl<T extends DeviceControlProjectionSource>(
  snapshot: T,
  store: SteppedCommandStore,
  temperatureControlDisabled: boolean,
  temperatureAdjustmentsDisabled: boolean,
): T & DeviceControlDecoration {
  const device = {
    ...snapshot,
    temperatureControlDisabled: temperatureControlDisabled ? true as const : undefined,
    temperatureAdjustmentsDisabled: temperatureAdjustmentsDisabled ? true as const : undefined,
  };
  const profile = device.steppedLoadProfile;
  if (!profile) {
    return { ...device, controlModel: temperatureControlDisabled
      ? resolveTemperatureDeniedControlModel(device.controlModel) : device.controlModel };
  }
  return projectSteppedDeviceControl(device, profile, store);
}

function projectSteppedDeviceControl<T extends DeviceControlProjectionSource>(
  device: T, profile: SteppedLoadProfile, store: SteppedCommandStore,
): T & DeviceControlDecoration {
  const currentDesired = store.getDesired(device.id);
  const actionStep = device.binaryControl?.on === true
    ? resolveCurrentActionStep(currentDesired, device.controlAdapter, profile, device) : undefined;
  const selectedStepId = resolveSelectedStepId(profile, device.reportedStepId) ?? actionStep;
  return {
    ...device,
    desiredStepId: getSteppedLoadStep(profile, currentDesired?.stepId)?.id,
    selectedStepId,
    controlModel: 'stepped_load',
    previousStepId: currentDesired?.previousStepId,
    planningPowerKw: resolveSteppedLoadPlanningPowerKw(profile, selectedStepId),
    binaryControl: { on: resolveCurrentOn({
      binaryControl: device.binaryControl,
      steppedLoadProfile: profile,
      selectedStepId,
    }) },
    lastStepCommandIssuedAt: currentDesired?.lastIssuedAtMs,
    stepCommandRetryCount: currentDesired?.retryCount,
    nextStepCommandRetryAtMs: currentDesired?.nextRetryAtMs,
    stepCommandPending: store.isStepCommandPending(device.id),
    stepCommandStatus: currentDesired?.status ?? 'idle',
  };
}

export type DeviceControlProjectionPurpose = 'runtime_control' | 'smart_task_eligibility';

export class DeviceControlProjection {
  constructor(
    private readonly store: SteppedCommandStore,
    private readonly configuration: Pick<DeviceConfiguration, 'get'>,
    private readonly getObservedRecord: (deviceId: string) => ProjectedObservedDeviceState | undefined,
    private readonly isTemperatureControlDisabled: (deviceId: string) => boolean,
    private readonly allowsTemperatureAdjustments: (deviceId: string) => boolean,
  ) {}

  getLifecycleFallbackDevice(deviceId: string) {
    const device = readRuntimeDevice(this.configuration.get(deviceId), this.getObservedRecord(deviceId));
    if (!device) return undefined;
    return projectLifecycleFallbackDevice(decorateSnapshotWithDeviceControl(device, this.store,
      this.isTemperatureControlDisabled(deviceId), false));
  }

  decorateTargetSnapshotList<T extends DeviceControlProjectionSource>(
    devices: T[], purpose: DeviceControlProjectionPurpose,
  ): (T & DeviceControlDecoration)[] {
    return devices.map((device) => decorateSnapshotWithDeviceControl(
      device, this.store, this.isTemperatureControlDisabled(device.id),
      purpose === 'smart_task_eligibility' && !this.allowsTemperatureAdjustments(device.id),
    ));
  }
}
