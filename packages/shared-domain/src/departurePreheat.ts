import type { ChargingPhaseRead } from '../../contracts/src/chargingPhases.js';
import type { DeviceDescriptor, SteppedLoadDescriptorProbe, SteppedLoadStep } from '../../contracts/src/types.js';
import { getSteppedLoadLowestActiveStep } from './deviceControlProfiles.js';

type DeparturePreheatDevice = Pick<DeviceDescriptor, 'isEvCharger' | 'controlAdapter'> & SteppedLoadDescriptorProbe & {
  chargingPhaseControl?: ChargingPhaseRead;
};

type DeparturePreheatSupport =
  | { kind: 'supported'; step: SteppedLoadStep }
  | { kind: 'unavailable' }
  | { kind: 'unavailable_route'; step: SteppedLoadStep }
  | { kind: 'incompatible' };

/** A live 6 A control setting for an independent, non-phase-managed charger. */
export function resolveDeparturePreheatSupport(device: DeparturePreheatDevice): DeparturePreheatSupport {
  const phase = device.chargingPhaseControl;
  if (!device.isEvCharger || device.controlAdapter?.chargingInstallation
    || (phase?.kind === 'supported' && phase.mode !== 'charger')) return { kind: 'incompatible' };
  if (!device.steppedLoadProfile) return { kind: 'unavailable' };
  const minimum = getSteppedLoadLowestActiveStep(device.steppedLoadProfile);
  if (!minimum) return { kind: 'unavailable' };
  if (minimum.planningCurrentA !== 6) return { kind: 'incompatible' };
  if (device.controlAdapter?.currentControl !== 'built_in') {
    return { kind: 'unavailable_route', step: minimum };
  }
  return { kind: 'supported', step: minimum };
}

export function resolveDeparturePreheatStep(device: DeparturePreheatDevice): SteppedLoadStep | null {
  const support = resolveDeparturePreheatSupport(device);
  return support.kind === 'supported' ? support.step : null;
}
