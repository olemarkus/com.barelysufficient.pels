import type {
  CapabilityWrite, DeviceAdapter, NativeCurrentControl, DeviceReadRules, SwitchWrite,
} from '../deviceAdapter';
import type { TransportDeviceSnapshot } from '../transportDeviceSnapshot';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import { isEaseeDevice, resolveEaseePhaseReport } from './phases';
import { isEaseeChargerDevice, isEaseeChargerCurrentCandidate, EASEE_CHARGER_CURRENT_CAPABILITY_ID,
  EASEE_CHARGER_CURRENT_FLOW_CARD_ID, EASEE_MIN_CHARGING_CURRENT_A, resolveReportedCurrentStep } from './current';
import { isEaseeUnderBuiltInControl, resolveEaseeRealtimeUpdates, withEaseeObservedCharging,
  resolveEaseeSwitchWrite, recoverEaseeSwitchWrite, type EaseeSwitchWrite } from './switch';
import { EASEE_CHARGER_STATUS, withEaseeChargingState } from './chargingState';
import { EaseeChargingSession } from './session';
import { easeeCircuitBinding, EASEE_CIRCUIT_CURRENT } from './circuit';
import { resolveEaseeAutomaticProfile } from './automaticProfile';

const currentControl: NativeCurrentControl = {
  capabilityId: EASEE_CHARGER_CURRENT_CAPABILITY_ID,
  writeCapabilities: [EASEE_CHARGER_CURRENT_CAPABILITY_ID, EASEE_CHARGER_CURRENT_FLOW_CARD_ID],
  minimumChargingA: EASEE_MIN_CHARGING_CURRENT_A,
  stepObservations: (profile, values) => {
    const step = resolveReportedCurrentStep(profile, values);
    return step === undefined ? [] : [step];
  },
  accepts: isEaseeChargerCurrentCandidate,
  automaticProfile: resolveEaseeAutomaticProfile,
};

// Under built-in control the switch is read from the plug state and the current,
// so PELS's own write to it is no observation of it (`withEaseeObservedCharging`).
const toSwitchWrite = (
  snapshot: TransportDeviceSnapshot, resolved: EaseeSwitchWrite, plain: CapabilityWrite,
): SwitchWrite => {
  if (resolved.kind === 'none') return resolved;
  return { kind: 'write', write: resolved.kind === 'current' ? resolved.write : plain,
    readBackAsWritten: !isEaseeUnderBuiltInControl(snapshot) };
};

export const easeeAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: (device) => isEaseeDevice(device) || isEaseeChargerDevice(device),
  matchesCapabilities: (capabilities) => capabilities.includes(EASEE_CHARGER_CURRENT_CAPABILITY_ID),
  overlay: (_device, capabilities, values) => ({
    kind: 'standard', capabilities, capabilityObj: withEaseeChargingState(capabilities, values),
  }),
  observation: (device) => withEaseeChargingState(device.capabilities, standardDeviceAdapter.observation(device)),
  normalize: (snapshot, capabilityId, value, device) => isEaseeUnderBuiltInControl(snapshot)
    ? resolveEaseeRealtimeUpdates(snapshot, capabilityId, value, device) : [{ capabilityId, value }],
  finalizeObservation: (control, capabilities, values) => isEaseeUnderBuiltInControl({
    controlAdapter: control, capabilities,
  })
    ? withEaseeObservedCharging(values) : values,
  readRules: (device): DeviceReadRules => isEaseeChargerDevice(device)
    ? {
      [EASEE_CHARGER_CURRENT_CAPABILITY_ID]: (value) => (
        typeof value === 'number' && Number.isFinite(value) && value >= 0
      ),
      [EASEE_CIRCUIT_CURRENT]: (value) => (
        typeof value === 'number' && Number.isFinite(value) && value >= 0
      ),
      ...(device.capabilities.includes(EASEE_CHARGER_STATUS)
        // Any mode name: a full read with one this adapter does not know carries the app's own plug state.
        ? { [EASEE_CHARGER_STATUS]: 'string' } : {}),
    } : {},
  currentBindings: easeeCircuitBinding,
  createSession: () => new EaseeChargingSession(),
  phaseReport: (device) => isEaseeDevice(device) ? resolveEaseePhaseReport(device.settings) : { kind: 'not_reported' },
  nativeCurrentControls: [currentControl],
  switchWrite: (snapshot, request) => {
    const plain = standardDeviceAdapter.switchWrite(snapshot, request);
    if (typeof request.value !== 'boolean' || plain.kind === 'none') return plain;
    return toSwitchWrite(snapshot, resolveEaseeSwitchWrite(snapshot, request.value), plain.write);
  },
  recoverSwitchWrite: (snapshot, raw, request) => {
    const plain = standardDeviceAdapter.switchWrite(snapshot, request);
    if (typeof request.value !== 'boolean' || plain.kind === 'none') return plain;
    return toSwitchWrite(snapshot, recoverEaseeSwitchWrite(snapshot, raw, request.value), plain.write);
  },
};
