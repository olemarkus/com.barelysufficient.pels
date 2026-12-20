import {
  AVAILABLE_INSTALLATION_CURRENT_CAPABILITY_ID, whileBuiltInControlEnabled, type DeviceAdapter,
} from '../deviceAdapter';
import type { HomeyDeviceLike } from '../../utils/types';
import { carChargeLimitBinding } from '../carChargeLimit';
import { bindCarCapabilities } from '../carCapabilityProjection';
import { carCoordinateBindings } from '../carPresence';
import { standardDeviceAdapter } from '../standardDeviceAdapter';

import {
  configureTessieTargetPower, hasTessieChargingSurface, TESSIE_CURRENT, TESSIE_POWER, TESSIE_STATE,
  TESSIE_SWITCH, tessieChargingObservations, tessieChargingOverlay, tessieChargingRules, tessieMaximumCurrent,
  isTessieChargingPower, resolveTessiePlugState, tessieRunningCurrent,
} from './charging';
import { createTessieSession } from './session';

const TESSIE_APP_URI = 'homey:app:com.adamnoren.tessie';

const STANDARD_STATE = 'ev_charging_state';
const car = bindCarCapabilities([
  carChargeLimitBinding('charge_limit', (value) => (
    typeof value === 'number' && value >= 0.5 && value <= 1 ? Math.round(value * 1_000) / 10 : undefined
  )),
  ...carCoordinateBindings('measure_latitude', 'measure_longitude'),
]);

const isTessieCar = (device: HomeyDeviceLike): boolean => device.driverId === `${TESSIE_APP_URI}:car`
  || (device.driverId === 'car' && device.ownerUri === TESSIE_APP_URI);

/** Add the car-link state while retaining the distinct vehicle charging states. */
const readsVendorState = (device: HomeyDeviceLike): boolean => (
  device.capabilities.includes(TESSIE_STATE) && !device.capabilities.includes(STANDARD_STATE)
);

function projectTessieRead(device: HomeyDeviceLike): HomeyDeviceLike {
  if (!readsVendorState(device)) return device;
  const state = device.capabilitiesObj[TESSIE_STATE];
  return {
    ...device,
    capabilities: [...device.capabilities, STANDARD_STATE],
    capabilitiesObj: { ...device.capabilitiesObj, [STANDARD_STATE]: state && {
      ...state, id: STANDARD_STATE, value: resolveTessiePlugState(state.value),
    } },
  };
}

export const tessieCarAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches: isTessieCar,
  matchesCapabilities: (capabilities) => capabilities.includes(TESSIE_CURRENT)
    && capabilities.includes(TESSIE_SWITCH),
  identity: (device) => hasTessieChargingSurface(device)
    ? { ...device, class: 'evcharger', virtualClass: 'evcharger' } : device,
  readRules: () => tessieChargingRules,
  currentBindings: (device) => hasTessieChargingSurface(device) ? [{
    deviceId: device.id,
    current: { kind: 'capability', capabilityId: TESSIE_CURRENT, writable: true },
    appUri: TESSIE_APP_URI,
    actionId: 'set_charging_amps',
    additionalFlowWrites: [TESSIE_SWITCH, 'start_charging', 'stop_charging'],
    supportsAppAction: false,
    currentArguments: (amps) => ({ amps }),
    scope: { kind: 'vehicle' },
    sharesInstallation: () => false,
  }] : [],
  readBackAfterWrite: false,
  recoverSwitchWrite: (snapshot, device, request) => {
    if (request.value === true) {
      const current = device.capabilitiesObj[TESSIE_CURRENT]?.value;
      const ceiling = tessieMaximumCurrent(device);
      const prepared = snapshot.steppedLoadProfile?.steps.find(({ id }) => id === snapshot.reportedStepId);
      if (typeof current !== 'number' || ceiling === undefined || current < 6 || current > ceiling
        || prepared?.planningCurrentA !== current || prepared.planningPowerW !== snapshot.reportedStepPowerW) {
        throw new Error('Prepare the car’s charging current before resuming.');
      }
    }
    return { kind: 'write', write: { capabilityId: TESSIE_SWITCH, value: request.value }, readBackAsWritten: false };
  },
  overlay: tessieChargingOverlay,
  configureTargetPower: configureTessieTargetPower,
  observation: (device) => hasTessieChargingSurface(device)
    ? tessieChargingObservations(standardDeviceAdapter.observation(device))
    : standardDeviceAdapter.observation(device),
  capabilityWrite: (device, request) => {
    if (request.capabilityId !== TESSIE_CURRENT) return request;
    const max = tessieMaximumCurrent(device);
    if (max === undefined || typeof request.value !== 'number'
      || !Number.isInteger(request.value) || request.value < 6 || request.value > max) {
      throw new Error('Charging current is outside the car’s supported range.');
    }
    return request;
  },
  normalize: whileBuiltInControlEnabled((snapshot, id, value, device) => {
    if (id === TESSIE_SWITCH) {
      return typeof value === 'boolean' ? [{ capabilityId: 'evcharger_charging', value }] : [];
    }
    if (id === TESSIE_STATE) {
      const state = resolveTessiePlugState(value);
      return state ? [{ capabilityId: 'evcharger_charging_state', value: state }] : [];
    }
    if (id === TESSIE_POWER) {
      if (!isTessieChargingPower(value) || snapshot.controlAdapter?.unavailableStatus) return [];
      const current = tessieRunningCurrent(device.capabilitiesObj, snapshot.targetPowerConfig);
      return [{ capabilityId: 'measure_power', value: value * 1000 },
        ...(current ? [{ capabilityId: AVAILABLE_INSTALLATION_CURRENT_CAPABILITY_ID, value: current.amps }] : [])];
    }
    return [{ capabilityId: id, value }];
  }),
  vehicleCurrentHandoff: (device) => {
    const current = device.capabilitiesObj[TESSIE_CURRENT]?.value;
    const max = tessieMaximumCurrent(device);
    return hasTessieChargingSurface(device) && typeof current === 'number' && max !== undefined && current < max
      ? { capabilityId: TESSIE_CURRENT, value: max } : undefined;
  },
  carWakeAction: (device) => ({
    kind: 'app_action', appUri: TESSIE_APP_URI,
    step: { deviceId: device.id, actionId: 'wake', args: {} },
  }),
  projectRead: (device) => [car.project(projectTessieRead(device))],
  routeReport: (device, capabilityId, value) => (
    capabilityId === TESSIE_STATE && !hasTessieChargingSurface(device)
      ? { deviceId: device.id, capabilityId: STANDARD_STATE, value: resolveTessiePlugState(value) }
      : car.route(device, capabilityId, value)
  ),
  createSession: (home) => createTessieSession(home, isTessieCar),
};
