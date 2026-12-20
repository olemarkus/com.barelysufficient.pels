import { currentBeforeStartOverlay } from '../currentBeforeStartOverlay';
import type { DeviceAdapter, DeviceAdapterSession, DeviceEvOverlay, SwitchWrite } from '../deviceAdapter';
import { toCapabilityTimestampMs, type DeviceCapabilityMap } from '../managerControl';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import {
  readChargerCurrentA, withInstallationCurrentReading, withInstallationCurrentReport,
} from '../switchedChargerReadings';
import type { EvChargingState } from '../../../packages/contracts/src/types';
import type { HomeyDeviceLike } from '../../utils/types';

const APP = 'homey:app:com.softblockrefinery.garo-charger-meter';
const MODE = 'mode';
const CONNECTOR = 'connector';
const CURRENT = 'current_limit';
const CHARGING = 'evcharger_charging';
const PLUG = 'evcharger_charging_state';
const ON = 'ALWAYS_ON';
const OFF = 'ALWAYS_OFF';
const SCHEDULED = 'SCHEMA';
const plugStates = new Map<unknown, EvChargingState>([
  ['NOT_CONNECTED', 'plugged_out'],
  ['CONNECTED', 'plugged_in'],
  ['CHARGING', 'plugged_in_charging'],
  ['CHARGING_FINISHED', 'plugged_in_finished'],
]);

function matches(device: HomeyDeviceLike): boolean {
  return device.driverId === `${APP}:glbdc`;
}

function manualMode(value: unknown): boolean | undefined {
  if (value === ON) return true;
  if (value === OFF) return false;
  return undefined;
}

function observations(values: DeviceCapabilityMap): DeviceCapabilityMap {
  const mode = values[MODE];
  const connector = values[CONNECTOR];
  const limit = values[CURRENT];
  const enabled = manualMode(mode?.value);
  const state = plugStates.get(connector?.value);
  const currentA = readChargerCurrentA(limit?.value);
  return withInstallationCurrentReading({
    ...values,
    ...(enabled === undefined || mode === undefined ? {} : { [CHARGING]: { ...mode, value: enabled } }),
    ...(state === undefined ? {} : { [PLUG]: { value: state, lastUpdated: connector?.lastUpdated } }),
  }, currentA === undefined ? undefined : { currentA, lastUpdated: limit?.lastUpdated });
}

type ModeAuthority = 'manual' | 'scheduled' | 'unavailable';

function modeAuthority(value: unknown): ModeAuthority {
  if (value === SCHEDULED) return 'scheduled';
  return manualMode(value) === undefined ? 'unavailable' : 'manual';
}

type ModeRead = {
  authority: ModeAuthority;
  observedAtMs?: number;
  receivedAtMs: number;
};

type ConnectorRead = {
  plug: { value: EvChargingState; observedAtMs: number };
  disabled: boolean;
  observedAtMs: number;
  receivedAtMs: number;
};

function unavailableStatus(authority: Exclude<ModeAuthority, 'manual'>) {
  return {
    kind: authority === 'scheduled' ? 'manual' as const : 'unavailable' as const,
    factText: null,
    reasonText: authority === 'scheduled'
      ? 'Set the charger to Always available or Not available in the Garo app'
      : 'Waiting for the Garo charging mode',
  };
}

function overlay(_device: HomeyDeviceLike, capabilities: string[], values: DeviceCapabilityMap): DeviceEvOverlay {
  const view = currentBeforeStartOverlay(capabilities, observations(values), MODE);
  const authority = modeAuthority(values[MODE]?.value);
  if (view.kind !== 'adapted' || authority === 'manual') return view;
  return { ...view, controlAdapter: { ...view.controlAdapter, unavailableStatus: unavailableStatus(authority) } };
}

function createSession(home: Parameters<DeviceAdapter['createSession']>[0]): DeviceAdapterSession {
  const modes = new Map<string, ModeRead>();
  const connectors = new Map<string, ConnectorRead>();
  let trust: string | undefined;
  let changedAtMs = 0;
  function observeConnector(
    id: string, value: unknown, observedAtMs: number | undefined, receivedAtMs: number,
  ): void {
    const previous = connectors.get(id);
    if (previous && (previous.receivedAtMs > receivedAtMs
      || (observedAtMs !== undefined && previous.observedAtMs > observedAtMs))) return;
    if (observedAtMs === undefined) {
      connectors.delete(id);
      return;
    }
    const plug = plugStates.get(value);
    if (plug !== undefined) {
      connectors.set(id, { plug: { value: plug, observedAtMs }, disabled: false, observedAtMs, receivedAtMs });
    } else if (value === 'DISABLED' && previous) {
      connectors.set(id, { plug: previous.plug, disabled: true, observedAtMs, receivedAtMs });
    }
  }

  return {
    ...standardDeviceAdapter.createSession(home),
    observeDevice: (device, readAtMs) => {
      if (!matches(device) || readAtMs < changedAtMs) return;
      const connector = device.capabilitiesObj[CONNECTOR];
      observeConnector(device.id, connector?.value, toCapabilityTimestampMs(connector?.lastUpdated), readAtMs);
      const reading = device.capabilitiesObj[MODE];
      const observedAtMs = toCapabilityTimestampMs(reading?.lastUpdated);
      const previous = modes.get(device.id);
      if (previous && (previous.receivedAtMs > readAtMs
        || (observedAtMs !== undefined && previous.observedAtMs !== undefined
          && previous.observedAtMs > observedAtMs))) return;
      modes.set(device.id, {
        authority: observedAtMs === undefined ? 'unavailable' : modeAuthority(reading?.value),
        observedAtMs,
        receivedAtMs: readAtMs,
      });
    },
    observeCapability: (id, capabilityId, value, pelsEcho) => {
      if (pelsEcho || !modes.has(id)) return;
      const now = Date.now();
      if (capabilityId === CONNECTOR) observeConnector(id, value, now, now);
      if (capabilityId === MODE) {
        modes.set(id, { authority: modeAuthority(value), observedAtMs: now, receivedAtMs: now });
      }
    },
    setTrustEpoch: (epoch) => {
      if (trust === epoch) return;
      if (trust !== undefined) {
        changedAtMs = Date.now();
        connectors.clear();
        modes.forEach((_mode, id) => modes.set(id, {
          authority: 'unavailable', receivedAtMs: changedAtMs,
        }));
      }
      trust = epoch;
    },
    retainDevices: (devices, inventory) => {
      if (inventory !== 'complete') return;
      const present = new Set(devices.filter(matches).map((device) => device.id));
      for (const id of modes.keys()) if (!present.has(id)) {
        modes.delete(id);
        connectors.delete(id);
      }
    },
    controls: (snapshot) => modes.has(snapshot.id),
    project: (snapshot) => {
      const control = snapshot.controlAdapter;
      if (!control) return snapshot;
      const { unavailableStatus: _previous, ...rest } = control;
      const authority = modes.get(snapshot.id)?.authority ?? 'unavailable';
      const connector = connectors.get(snapshot.id);
      const plug = connector?.disabled ? connector.plug : undefined;
      // A deactivated connector can hide a still-attached car in every poll
      // while the charger is paused. Preserve the last actual cable evidence.
      const retainPlug = plug && snapshot.evChargingState === undefined;
      return {
        ...snapshot,
        ...(retainPlug ? { evChargingState: plug.value, evChargingStateObservedAtMs: plug.observedAtMs } : {}),
        controlAdapter: authority === 'manual' ? rest : { ...rest, unavailableStatus: unavailableStatus(authority) },
      };
    },
    assertAllowed: (device, _setup, connected) => {
      if (matches(device) && (!connected || modes.get(device.id)?.authority !== 'manual')) {
        throw new Error('Garo charging control requires a current manual mode reading.');
      }
    },
  };
}

function switchWrite(request: Parameters<DeviceAdapter['switchWrite']>[1]): SwitchWrite {
  if (typeof request.value !== 'boolean') return { kind: 'none' };
  return {
    kind: 'write',
    write: { capabilityId: MODE, value: request.value ? ON : OFF },
    readBackAsWritten: false,
  };
}

export const garoAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches,
  identity: (device) => ({ ...device, class: 'evcharger', virtualClass: 'evcharger' }),
  matchesCapabilities: (capabilities) => [MODE, CONNECTOR, CURRENT].every((id) => capabilities.includes(id)),
  readRules: () => ({
    [MODE]: (value) => manualMode(value) !== undefined || value === SCHEDULED,
    [CONNECTOR]: (value) => plugStates.has(value) || value === 'DISABLED',
    [CURRENT]: (value) => readChargerCurrentA(value) !== undefined,
  }),
  overlay,
  observation: (device) => observations(standardDeviceAdapter.observation(device)),
  normalize: (_snapshot, capabilityId, value) => {
    const report = { capabilityId, value };
    if (capabilityId === CURRENT) return withInstallationCurrentReport(report, readChargerCurrentA(value));
    if (capabilityId === MODE) {
      const enabled = manualMode(value);
      return enabled === undefined ? [report] : [report, { capabilityId: CHARGING, value: enabled }];
    }
    if (capabilityId === CONNECTOR) {
      // Deactivated says nothing about whether the car is still plugged in.
      const state = plugStates.get(value);
      return state === undefined ? [report] : [report, { capabilityId: PLUG, value: state }];
    }
    return [report];
  },
  currentBindings: (device) => device.capabilities.includes(CURRENT) ? [{
    deviceId: device.id,
    current: { kind: 'capability', capabilityId: CURRENT, writable: device.capabilitiesObj[CURRENT]?.setable === true },
    appUri: APP,
    actionId: 'currentLimitControl',
    additionalFlowWrites: ['modeControl'],
    scope: { kind: 'charger' },
    sharesInstallation: () => false,
    supportsAppAction: false,
    currentArguments: () => ({}),
  }] : [],
  readBackAfterWrite: false,
  stepActivationOrder: 'current_before_start',
  switchWrite: (_snapshot, request) => switchWrite(request),
  recoverSwitchWrite: (_snapshot, device, request) => device.capabilitiesObj[MODE]?.setable === true
    ? switchWrite(request) : { kind: 'none' },
  createSession,
};
