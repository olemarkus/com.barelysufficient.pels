import type { ChargingInstallation, DeviceControlAdapterSnapshot } from '../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from './transportDeviceSnapshot';
import type { ChargingCurrentRead, ChargingCurrentSetup } from '../../packages/contracts/src/chargingControl';
import type { ChargingCurrentBinding } from './deviceAdapter';

export function projectedInstallationRole(installation: ChargingInstallation | undefined, deviceId: string) {
  if (!installation) return undefined;
  return installation.mainId === deviceId ? 'main' : 'secondary';
}

export function describeCurrentBinding(adapter: ChargingCurrentBinding | undefined, builtIn: boolean): Pick<
  ChargingCurrentRead, 'scope' | 'capabilityWritable' | 'supportsAppAction' | 'usesHomeyApiKey'
> {
  const capabilityWritable = adapter?.current.kind === 'capability' && adapter.current.writable;
  const supportsAppAction = adapter?.supportsAppAction === true;
  return {
    scope: adapter?.scope.kind ?? 'installation',
    capabilityWritable, supportsAppAction,
    usesHomeyApiKey: builtIn && supportsAppAction && !capabilityWritable,
  };
}

export function describeCurrentFlowCheck(
  names: ReadonlyMap<string, string> | undefined,
): Pick<ChargingCurrentRead, 'flowCheck' | 'flowNames'> {
  if (!names) return { flowCheck: 'unavailable', flowNames: [] };
  return { flowCheck: names.size > 0 ? 'conflict' : 'clear', flowNames: [...names.values()] };
}

export function withChargingInstallation(
  source: TransportDeviceSnapshot, chargingInstallation: ChargingInstallation | undefined,
): TransportDeviceSnapshot {
  if (!chargingInstallation) {
    if (source.controlAdapter?.chargingInstallation === undefined) return source;
    const { chargingInstallation: _dropped, ...controlAdapter } = source.controlAdapter;
    return { ...source, controlAdapter };
  }
  return { ...source, controlAdapter: withInstallationControl(source.controlAdapter, chargingInstallation) };
}

export function withInstallationControl(
  control: DeviceControlAdapterSnapshot | undefined, chargingInstallation: ChargingInstallation | undefined,
): DeviceControlAdapterSnapshot | undefined {
  return chargingInstallation ? {
    kind: 'capability_adapter', activationRequired: false, activationEnabled: false,
    ...control, chargingInstallation,
  } : control;
}

export function describeInstallationCurrent(
  main: { id: string; name: string }, deviceId: string, automatic: boolean,
): NonNullable<ChargingCurrentRead['chargingInstallation']> {
  const role = deviceId === main.id ? 'main' : 'secondary';
  return { role, mainName: main.name, automaticWatts: role === 'main' && automatic };
}

// A retained snapshot (one whose refresh read was rejected) is projected again
// as it is, so a route that is now held back must lose the flag it carried.
export function withCurrentRoute(source: TransportDeviceSnapshot, builtIn: boolean): TransportDeviceSnapshot {
  if (builtIn) {
    return { ...source, controlAdapter: {
      kind: 'capability_adapter', activationRequired: false, activationEnabled: false,
      ...source.controlAdapter, currentControl: 'built_in',
    } };
  }
  if (!source.controlAdapter) return source;
  if (source.controlAdapter.currentControl === undefined) return source;
  const { currentControl: _heldBack, ...controlAdapter } = source.controlAdapter;
  return { ...source, controlAdapter };
}

export function withCurrentActionHold(
  source: TransportDeviceSnapshot, reason: string | undefined,
): TransportDeviceSnapshot {
  const { controlAdapter } = source;
  // A charging charger stays commandable so the planner can stop it; the
  // transport still refuses its starts and current writes (`assertControlAllowed`).
  if (reason === undefined || !controlAdapter || controlAdapter.unavailableStatus || source.evCharging === true) {
    return source;
  }
  return { ...source, controlAdapter: {
    ...controlAdapter, unavailableStatus: { kind: 'idle', factText: null, reasonText: reason },
  } };
}

export function readChargingCurrentSetup(value: unknown): ChargingCurrentSetup | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (!('method' in value) || (value.method !== 'flow' && value.method !== 'built_in')) return undefined;
  if (!('confirmation' in value)) return undefined;
  const { confirmation } = value;
  if (confirmation !== 'none' && confirmation !== 'vehicle' && confirmation !== 'single_charger') return undefined;
  return { method: value.method, confirmation };
}

export function lazyChargingCurrentSetup(read: () => ChargingCurrentSetup): () => ChargingCurrentSetup {
  let setup: ChargingCurrentSetup | undefined;
  return () => setup ??= read();
}

export function trustEpochOf(trust: { connected: boolean; revision: number }): string {
  return `${trust.connected}:${trust.revision}`;
}

export const SECONDARY_CURRENT_ERROR
  = 'This charger shares its installation current; PELS sets it through another charger.';

export function assertBuiltInActivationAllowed(
  device: ChargingCurrentRead, setup: ChargingCurrentSetup, keyReady: boolean,
): void {
  if (device.flowCheck !== 'clear') {
    throw new Error('Remove the current-setting Flow action and check again before enabling built-in control.');
  }
  if (device.chargingInstallation?.role === 'secondary') {
    throw new Error(SECONDARY_CURRENT_ERROR);
  }
  if (device.scope === 'installation' && device.chargingInstallation?.role !== 'main'
    && (setup.confirmation !== 'single_charger' || device.sharedInstallation)) {
    throw new Error('Built-in current control requires a single-charger installation.');
  }
  if (!device.capabilityWritable && !device.supportsAppAction) {
    throw new Error('Update the charger app or use a Flow to set charging current.');
  }
  if (!device.capabilityWritable && !keyReady) {
    throw new Error('Check the Homey API key before enabling built-in control.');
  }
}

/** The confirmation a save carries must be the one the device's control scope asks for. */
export function assertSaveScopeAndFlowInventory(device: ChargingCurrentRead, setup: ChargingCurrentSetup): void {
  if ((device.scope === 'vehicle' && setup.confirmation === 'single_charger')
    || (device.scope === 'installation' && setup.confirmation === 'vehicle')
    || (device.scope === 'charger' && setup.confirmation !== 'none')) {
    throw new Error('Confirm the control scope shown for this device.');
  }
  // With neither confirmation, charger-scoped routes and shared primaries can
  // still enable current writes. Other scopes can use this save to revoke consent.
  if (device.flowCheck === 'unavailable' && setup.method === 'built_in' && setup.confirmation === 'none'
    && (device.scope === 'charger' || device.chargingInstallation?.role === 'main')) {
    throw new Error('PELS could not read Homey Flows. Try again before enabling built-in control.');
  }
}
