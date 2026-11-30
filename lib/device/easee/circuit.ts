import type { HomeyDeviceLike } from '../../utils/types';
import type { ChargingCurrentBinding, ChargingInstallationMembership } from '../deviceAdapter';
import {
  EASEE_CHARGER_CURRENT_CAPABILITY_ID, EASEE_MIN_CHARGING_CURRENT_A, isEaseeChargerDevice,
} from './current';

export const EASEE_CIRCUIT_CURRENT = 'target_circuit_current';
const CIRCUIT_CURRENT_ACTION = 'circuitCurrentControl';

export function easeeCircuitId(device: HomeyDeviceLike): string | undefined {
  if (!isEaseeChargerDevice(device) || device.class !== 'evcharger') return undefined;
  const { siteId, circuitId } = device.settings;
  if (typeof siteId !== 'string' || !siteId.trim() || typeof circuitId !== 'string' || !circuitId.trim()) {
    return undefined;
  }
  return JSON.stringify(['easee', siteId.trim(), circuitId.trim()]);
}

export function readEaseeCircuits(devices: readonly HomeyDeviceLike[]) {
  const byCircuit = new Map<string, HomeyDeviceLike[]>();
  const membershipSettings = new Map<string, string>();
  for (const device of devices) {
    const id = easeeCircuitId(device);
    if (!id) continue;
    membershipSettings.set(device.id, easeeCircuitMembershipSettings(device, id));
    const members = byCircuit.get(id) ?? [];
    // eslint-disable-next-line functional/immutable-data -- This map owns the new inventory groups.
    members.push(device);
    byCircuit.set(id, members);
  }
  const shared = new Map<string, readonly string[]>();
  const installations = new Map<string, ChargingInstallationMembership>();
  for (const [id, members] of byCircuit) {
    if (members.length < 2) continue;
    const memberIds = members.map((member) => member.id).sort();
    shared.set(id, memberIds);
    const masters = members.filter((member) => member.settings.nodeType === 'Master');
    const main = masters.length === 1 ? masters[0] : undefined;
    if (main && agreesOnCircuit(members, main)) installations.set(id, { id, mainId: main.id, memberIds });
  }
  return { shared, installations, membershipSettings };
}

export function easeeCircuitMembershipSettings(device: HomeyDeviceLike, id: string): string {
  return JSON.stringify([id, device.settings.nodeType === 'Master', readLimit(device.settings.circuitFuse),
    readCircuitWattsPerAmp(device), easeeMemberCurrentCeiling(device)]);
}

export function easeeCircuitBinding(device: HomeyDeviceLike): ChargingCurrentBinding[] {
  const installationId = easeeCircuitId(device);
  if (!installationId) return [];
  const capability = device.capabilitiesObj[EASEE_CIRCUIT_CURRENT];
  const fuse = readLimit(device.settings.circuitFuse);
  const max = readLimit(capability?.max);
  const wattsPerAmp = readCircuitWattsPerAmp(device);
  const maxA = fuse === undefined || max === undefined ? 0 : Math.min(fuse, max, 40);
  const sharedCircuit = wattsPerAmp !== undefined && maxA >= EASEE_MIN_CHARGING_CURRENT_A
    && capability?.min === 0 && capability.step === 1 ? { maxA, wattsPerAmp } : undefined;
  return [{
    deviceId: device.id,
    current: { kind: 'capability', capabilityId: EASEE_CIRCUIT_CURRENT,
      writable: device.settings.nodeType === 'Master'
        && capability?.setable === true && device.capabilities.includes(EASEE_CIRCUIT_CURRENT)
        && sharedCircuit !== undefined },
    appUri: 'homey:app:no.easee',
    actionId: CIRCUIT_CURRENT_ACTION,
    additionalFlowWrites: ['circuitCurrentControlPerPhase', 'decreaseCircuitCurrent', 'increaseCircuitCurrent',
      'setDynamicChargerCurrent', 'target_charger_current'],
    scope: { kind: 'installation', installationId },
    sharedCircuit: sharedCircuit ? { kind: 'available', ...sharedCircuit } : { kind: 'unavailable' },
    sharesInstallation: (other) => easeeCircuitId(other) === installationId,
    supportsAppAction: false,
    currentArguments: (currentA) => ({ current: currentA }),
  }];
}

function agreesOnCircuit(members: readonly HomeyDeviceLike[], main: HomeyDeviceLike): boolean {
  const fuse = readLimit(main.settings.circuitFuse);
  const wattsPerAmp = readCircuitWattsPerAmp(main);
  return fuse !== undefined && wattsPerAmp !== undefined && members.every((member) =>
    readLimit(member.settings.circuitFuse) === fuse && readCircuitWattsPerAmp(member) === wattsPerAmp
    && easeeMemberCurrentCeiling(member) !== undefined);
}

function readCircuitWattsPerAmp(device: HomeyDeviceLike): number | undefined {
  const grid = device.settings.detectedPowerGridType;
  if (typeof grid !== 'string') return undefined;
  // Use the detected wiring, independently of a car or charger phase lock.
  if (/^(TN|IT)_1_PHASE(?:_|$)/u.test(grid)) return 230;
  if (grid === 'TN_3_PHASE') return 690;
  if (grid === 'IT_3_PHASE') return Math.sqrt(3) * 230;
  return undefined;
}

export function easeeMemberCurrentCeiling(device: HomeyDeviceLike): number | undefined {
  const target = device.capabilitiesObj[EASEE_CHARGER_CURRENT_CAPABILITY_ID];
  const max = readLimit(target?.max);
  const chargerLimit = readLimit(device.settings.maxChargerCurrent);
  if (!device.capabilities.includes(EASEE_CHARGER_CURRENT_CAPABILITY_ID)
    || target?.setable !== true || max === undefined || chargerLimit === undefined) return undefined;
  const limit = Math.min(max, chargerLimit);
  return limit >= EASEE_MIN_CHARGING_CURRENT_A ? limit : undefined;
}

function readLimit(value: unknown): number | undefined {
  const amps = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof amps === 'number' && Number.isInteger(amps) && amps > 0 ? amps : undefined;
}
