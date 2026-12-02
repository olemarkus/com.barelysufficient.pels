import type { DeviceDescriptorRead, SteppedLoadProfile } from '../../packages/contracts/src/types';

/** The device owner's setup guidance for an unmetered on/off device. */
export type DevicePowerSetupRequirement =
  | { kind: 'homey_energy' }
  /** The assigned socket is listed and eligible; its Homey name, which may be blank. */
  | { kind: 'metering_socket'; socketName: string }
  /** The assigned socket is missing from Homey or can no longer measure this device. */
  | { kind: 'metering_socket_unavailable' };

/** Resolved configuration needed by planner and executor runtime inputs. */
type DeviceConfigurationFields = {
  inverterControl?: DeviceDescriptorRead['inverterControl'];
  id: string;
  name: string;
  controlAdapter?: DeviceDescriptorRead['controlAdapter'];
  binaryControllable: DeviceDescriptorRead['binaryControllable'];
  // Resolved from the inventory class by the device layer, so planner and
  // executor inputs never re-read the class. All required: "absent" must not
  // be able to stand in for "no".
  isBatteryOrSolar: boolean;
  isEvCharger: DeviceDescriptorRead['isEvCharger'];
  /** A thermostat-family class whose "held below target" PELS reports as starvation. */
  starvationSupported: boolean;
  /** Power information is required before this native on/off device can be limited. */
  powerSetupRequirement: DevicePowerSetupRequirement | null;
  /**
   * The lowest heating limit PELS sheds this device's setpoint to when the
   * setpoint is its only way to shed (no on/off, no steps). The device's
   * configured target minimum, with a class-specific fallback when unreported.
   */
  setpointShedFloorC: number;
  capabilities?: DeviceDescriptorRead['capabilities'];
  canSetControl?: DeviceDescriptorRead['canSetControl'];
  powerCapable?: DeviceDescriptorRead['powerCapable'];
  controllable?: DeviceDescriptorRead['controllable'];
  managed: DeviceDescriptorRead['managed'];
  budgetExempt?: DeviceDescriptorRead['budgetExempt'];
  priority?: DeviceDescriptorRead['priority'];
  expectedPowerKw: number;
  expectedPowerSource: DeviceDescriptorRead['expectedPowerSource'];
  targetPowerConfig?: DeviceDescriptorRead['targetPowerConfig'];
  /** The identified car authorizes no active charging range on this charger. */
  carCurrentRangeUnavailable?: true;
};

/** Distinguishes an unlisted device from a configured device with no setup requirement. */
export type DevicePowerSetupRequirementRead =
  | { kind: 'unlisted' }
  | { kind: 'configured'; requirement: DevicePowerSetupRequirement | null };

/** The device owner resolves the control identity and usable ladder together. */
export type DeviceConfigurationRead = DeviceConfigurationFields & (
  | {
    controlModel: 'stepped_load';
    steppedLoadProfile: SteppedLoadProfile;
    manualFlowSteppedLoad: boolean;
    builtInSteppedLoadControl: boolean;
  }
  | {
    controlModel: 'temperature_target' | 'binary_power';
    manualFlowSteppedLoad?: never;
    builtInSteppedLoadControl?: never;
  }
);
