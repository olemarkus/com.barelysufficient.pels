import { getDeviceAdapter } from './deviceAdapterRegistry';
import type { HomeyDeviceLike } from '../utils/types';
import type { HomeyFlowAction } from './transport/homeyActionAccess';
import { resolveDeviceActionCard, type FlowActionCardIds } from './flowActionCards';

import type { ChargingCurrentBinding } from './deviceAdapter';
import { toCapabilityTimestampMs, type DeviceCapabilityMap } from './managerControl';
import type { SteppedLoadProfile, TargetPowerSteppedLoadConfig } from '../../packages/contracts/src/types';
import { resolveTargetPowerPresetPhaseCount } from '../../packages/shared-domain/src/targetPowerStepping';

import { hasUsableSteppedLoadLadder } from '../../packages/shared-domain/src/deviceControlProfiles';
import {
  buildEvTargetPowerCandidateProfile, isEvTargetPowerConfig, withoutTargetPowerReachability,
  type TargetPowerConfigWithReachability,
} from './targetPowerReachability';

export function resolveChargingCurrentAdapter(device: HomeyDeviceLike): ChargingCurrentBinding | undefined {
  return getDeviceAdapter(device).currentBindings(device)[0];
}

/**
 * Whether the installed app gives PELS a way to set the current: a capability its
 * metadata marks writable, or an app action PELS runs. A saved built-in choice
 * without either sets nothing.
 */
export function canSetChargingCurrent(adapter: ChargingCurrentBinding): boolean {
  return isWritableCapability(adapter) || adapter.supportsAppAction;
}

/** The current is a capability PELS writes directly, with no app action or key. */
export function isWritableCapability(adapter: ChargingCurrentBinding): boolean {
  return adapter.current.kind === 'capability' && adapter.current.writable;
}

/**
 * Exact device-owned driver card, resolved from installed Homey metadata;
 * `undefined` when the cards do not list it.
 */
export function resolveChargingCurrentAction(
  adapter: ChargingCurrentBinding,
  cards: FlowActionCardIds,
  currentA: number,
): HomeyFlowAction | undefined {
  if (!Number.isInteger(currentA) || currentA < 6 || currentA > 32) throw new Error('Charging current must be 6–32 A.');
  if (!adapter.supportsAppAction) throw new Error('The device does not support built-in current actions.');
  return resolveDeviceActionCard(cards, adapter.appUri, {
    deviceId: adapter.deviceId, actionId: adapter.actionId, args: adapter.currentArguments(currentA),
  });
}

export function hasSharedChargingInstallation(
  adapter: ChargingCurrentBinding,
  devices: readonly HomeyDeviceLike[],
): boolean {
  const { scope } = adapter;
  return scope.kind === 'installation' && devices.some((device) => device.id !== adapter.deviceId
    && adapter.sharesInstallation(device));
}

/** Which chargers share one installation, as a support report lists them. */
export type ChargingInstallationGroup = {
  /** Numbers the installations in the order their first charger is listed, from 1. */
  group: number;
  /** How many listed chargers take their current from it. */
  chargers: number;
};

/**
 * The chargers whose current is set for their installation, each with the
 * installation it shares. Installations are numbered rather than
 * named, so a report shows which chargers share one without the vendor's id.
 */
export function chargingInstallationGroups(
  installationByDeviceId: ReadonlyMap<string, string>,
): ReadonlyMap<string, ChargingInstallationGroup> {
  const numbers = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const installationId of installationByDeviceId.values()) {
    if (!numbers.has(installationId)) numbers.set(installationId, numbers.size + 1);
    counts.set(installationId, (counts.get(installationId) ?? 0) + 1);
  }
  return new Map([...installationByDeviceId].map(([deviceId, installationId]) => [deviceId, {
    group: numbers.get(installationId) ?? 0,
    chargers: counts.get(installationId) ?? 0,
  }]));
}

/** Translate an installation-current observation onto its configured watt ladder. */
export function resolveInstallationCurrentTargetPowerObservation(
  config: TargetPowerSteppedLoadConfig,
  current: DeviceCapabilityMap[string],
): { value: number; observedAt?: DeviceCapabilityMap[string]['lastUpdated'] } | undefined {
  const wattsPerAmp = installationPresetWattsPerAmp(config);
  if (!wattsPerAmp || typeof current.value !== 'number' || !Number.isFinite(current.value)) return undefined;
  return {
    value: Math.round(current.value * wattsPerAmp),
    observedAt: current.lastUpdated,
  };
}

export function installationPresetWattsPerAmp(config: TargetPowerSteppedLoadConfig): number | undefined {
  const phases = resolveTargetPowerPresetPhaseCount(config.preset);
  return phases ? 230 * phases : undefined;
}

export function assertCurrentActionCeiling(device: HomeyDeviceLike | undefined, currentA: number): void {
  const confirmation = device && resolveChargingCurrentAdapter(device)?.actionConfirmation;
  if (confirmation?.kind !== 'available' || currentA > confirmation.ceilingA) {
    throw new Error('Charging-current ceiling changed.');
  }
}

type ActionCurrentLadder =
  | { kind: 'not_applicable' }
  | { kind: 'withdrawn' }
  | { kind: 'ladder'; steppedLoadProfile: SteppedLoadProfile; targetPowerConfig: TargetPowerSteppedLoadConfig };

/** The available current settings for an action with a device-reported ceiling. */
export function resolveActionCurrentLadder(
  device: HomeyDeviceLike, config: TargetPowerConfigWithReachability, routesBuiltIn: () => boolean,
): ActionCurrentLadder {
  const confirmation = resolveChargingCurrentAdapter(device)?.actionConfirmation;
  if (confirmation?.kind !== 'available' || !isEvTargetPowerConfig(config) || !routesBuiltIn()) {
    return { kind: 'not_applicable' };
  }
  const wattsPerAmp = installationPresetWattsPerAmp(config);
  if (wattsPerAmp === undefined) return { kind: 'withdrawn' };
  const ceilingW = confirmation.ceilingA * wattsPerAmp;
  const targetPowerConfig = {
    ...withoutTargetPowerReachability(config), max: Math.min(config.max ?? ceilingW, ceilingW),
  };
  const steppedLoadProfile = buildEvTargetPowerCandidateProfile(targetPowerConfig);
  return hasUsableSteppedLoadLadder(steppedLoadProfile)
    ? { kind: 'ladder', steppedLoadProfile, targetPowerConfig } : { kind: 'withdrawn' };
}

type SharedCircuit = Extract<ChargingCurrentBinding['sharedCircuit'], { kind: 'available' }>;
const MIN_CIRCUIT_CURRENT_A = 6;

function readCircuitLevelW(
  circuit: SharedCircuit, current: DeviceCapabilityMap[string] | undefined,
): number | undefined {
  if (typeof current?.value !== 'number') return undefined;
  return current.value < MIN_CIRCUIT_CURRENT_A ? 0 : Math.round(current.value * circuit.wattsPerAmp);
}

export function sharedCircuitLadder(circuit: SharedCircuit, current: DeviceCapabilityMap[string] | undefined) {
  const { maxA, wattsPerAmp } = circuit;
  const off = { id: 'off', planningCurrentA: 0, planningPowerW: 0 };
  const active = Array.from({ length: maxA - MIN_CIRCUIT_CURRENT_A + 1 }, (_, index) => {
    const amps = MIN_CIRCUIT_CURRENT_A + index;
    return { id: amps + 'a', planningCurrentA: amps, planningPowerW: Math.round(amps * wattsPerAmp) };
  });
  const amps = current?.value;
  const step = typeof amps === 'number' ? circuitStep(off, active, amps, maxA) : undefined;
  return { profile: { steps: [off, ...active] }, step,
    observedAtMs: step === undefined ? undefined : toCapabilityTimestampMs(current?.lastUpdated) };
}

function circuitStep(off: SteppedLoadProfile['steps'][number], active: SteppedLoadProfile['steps'],
  amps: number, maxA: number): SteppedLoadProfile['steps'][number] | undefined {
  return amps < MIN_CIRCUIT_CURRENT_A ? off : active[Math.min(Math.floor(amps), maxA) - MIN_CIRCUIT_CURRENT_A];
}

export function builtInInstallationLevelW(
  device: HomeyDeviceLike, config: TargetPowerSteppedLoadConfig | undefined,
): number | undefined {
  const binding = resolveChargingCurrentAdapter(device);
  if (binding?.current.kind !== 'capability') return undefined;
  const current = device.capabilitiesObj[binding.current.capabilityId];
  if (binding.sharedCircuit?.kind === 'available') return readCircuitLevelW(binding.sharedCircuit, current);
  if (!current || !config) return undefined;
  const level = resolveInstallationCurrentTargetPowerObservation(config, current);
  if (!level) return undefined;
  return typeof current.value === 'number' && current.value < MIN_CIRCUIT_CURRENT_A ? 0 : level.value;
}
