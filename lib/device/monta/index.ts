import type { HomeyDeviceLike } from '../../utils/types';
import type { DeviceAdapter, DeviceAdapterSession } from '../deviceAdapter';
import type { DeviceCapabilityMap } from '../managerControl';
import { standardDeviceAdapter } from '../standardDeviceAdapter';
import { newestDate, readBoolean } from '../switchedChargerReadings';

const DRIVER = 'homey:app:se.oxiecloud.monta:monta-ev-charger';
const SWITCH = 'evcharger_charging';
const PLUG_STATE = 'evcharger_charging_state';
const CONNECTED = 'connected';
const CHARGER_STATE = 'charger_state';
const CHARGE_STATE = 'charging_state';
const AVAILABLE = 'available';
const CHARGING = 'busy-charging';
const CHARGER_STATES = new Set([AVAILABLE, 'busy', CHARGING, 'busy-scheduled', 'disconnected', 'error']);
const CHARGE_STATES = new Set([
  'reserved', 'starting', 'charging', 'stopping', 'paused', 'scheduled', 'stopped', 'completed',
]);
// A start receipt only covers its own transition, never a later manual charge.
const START_CONFIRMATION_MS = 120_000;

const matches = (device: HomeyDeviceLike): boolean => device.driverId === DRIVER;
const isChargerState = (value: unknown): value is string => typeof value === 'string' && CHARGER_STATES.has(value);
const isChargeState = (value: unknown): value is string => typeof value === 'string' && CHARGE_STATES.has(value);

function observe(values: DeviceCapabilityMap): DeviceCapabilityMap {
  const { [SWITCH]: toggle, [PLUG_STATE]: _plugState, ...reported } = values;
  const connected = readBoolean(values, CONNECTED);
  const state = values[CHARGER_STATE];
  const charging = state?.value === CHARGING;
  const pluggedInState = charging ? 'plugged_in_charging' : 'plugged_in';
  const plugState = connected && (connected.value ? pluggedInState : 'plugged_out');
  return {
    ...reported,
    ...(typeof toggle?.value === 'boolean' && isChargerState(state?.value)
      ? { [SWITCH]: { ...toggle, value: charging, lastUpdated: state?.lastUpdated } } : {}),
    ...(plugState ? { [PLUG_STATE]: {
      value: plugState, lastUpdated: newestDate(connected.value && state ? [connected, state] : [connected]),
    } } : {}),
  };
}

type SessionEvidence = {
  connected?: boolean;
  chargerState?: string;
  readAtMs: number;
  sessionLostAtMs?: number;
  start?: { kind: 'awaiting_charge'; acceptedAtMs: number } | { kind: 'charging' };
};

const canControl = (evidence: SessionEvidence | undefined): boolean => evidence?.connected === true
  && (evidence.chargerState === AVAILABLE
    || (evidence.chargerState === CHARGING && evidence.start?.kind === 'charging'));

function createSession(...args: Parameters<DeviceAdapter['createSession']>): DeviceAdapterSession {
  const devices = new Map<string, SessionEvidence>();
  let trustEpoch: string | undefined;

  function record(id: string, evidence: SessionEvidence): void {
    const { connected, chargerState, start } = evidence;
    const movedOutOfOwnedCharge = start?.kind === 'charging' && chargerState !== undefined
      && chargerState !== CHARGING;
    if (connected === false || movedOutOfOwnedCharge) {
      devices.set(id, { ...evidence, sessionLostAtMs: evidence.readAtMs, start: undefined });
    } else if (connected === true && chargerState === CHARGING && start?.kind === 'awaiting_charge') {
      devices.set(id, { ...evidence, start: Date.now() - start.acceptedAtMs <= START_CONFIRMATION_MS
        ? { kind: 'charging' } : undefined });
    } else {
      devices.set(id, evidence);
    }
  }

  return {
    ...standardDeviceAdapter.createSession(...args),
    observeDevice: (device, readAtMs) => {
      if (!matches(device)) return;
      const previous = devices.get(device.id);
      if (previous && readAtMs < previous.readAtMs) return;
      const connected = device.capabilitiesObj[CONNECTED]?.value;
      const state = device.capabilitiesObj[CHARGER_STATE]?.value;
      record(device.id, {
        connected: typeof connected === 'boolean' ? connected : undefined,
        chargerState: isChargerState(state) ? state : undefined,
        readAtMs,
        sessionLostAtMs: previous?.sessionLostAtMs,
        start: previous?.start,
      });
    },
    observeCapability: (id, capability, value) => {
      const previous = devices.get(id);
      if (!previous) return;
      const readAtMs = Date.now();
      if (capability === CONNECTED) record(id, {
        ...previous, connected: typeof value === 'boolean' ? value : undefined, readAtMs,
      });
      if (capability === CHARGER_STATE) record(id, {
        ...previous, chargerState: isChargerState(value) ? value : undefined, readAtMs,
      });
    },
    observeAcceptedWrite: (id, write, startedAtMs) => {
      const evidence = devices.get(id);
      if (!evidence || evidence.connected !== true || write.capabilityId !== SWITCH || write.value !== true
          || (evidence.sessionLostAtMs !== undefined && startedAtMs <= evidence.sessionLostAtMs)) {
        return false;
      }
      record(id, { ...evidence, start: { kind: 'awaiting_charge', acceptedAtMs: Date.now() } });
      return true;
    },
    retainDevices: (inventory, coverage) => {
      if (coverage !== 'complete') return;
      const present = new Set(inventory.map((device) => device.id));
      for (const id of devices.keys()) if (!present.has(id)) devices.delete(id);
    },
    setTrustEpoch: (epoch) => {
      if (trustEpoch === epoch) return;
      trustEpoch = epoch;
      const now = Date.now();
      for (const id of devices.keys()) devices.set(id, { readAtMs: now, sessionLostAtMs: now });
    },
    controls: (snapshot) => devices.has(snapshot.id),
    project: (snapshot) => {
      if (!snapshot.controlAdapter) return snapshot;
      const evidence = devices.get(snapshot.id);
      const { unavailableStatus: _previous, ...controlAdapter } = snapshot.controlAdapter;
      if (canControl(evidence)) return { ...snapshot, controlAdapter };
      return { ...snapshot, controlAdapter: { ...controlAdapter,
        unavailableStatus: evidence?.chargerState === CHARGING
          ? { kind: 'manual', factText: null, reasonText: 'Charging started outside PELS' }
          : { kind: 'idle', factText: null, reasonText: null },
      } };
    },
    assertAllowed: (device, _setup, connected) => {
      if (matches(device) && (!connected || !canControl(devices.get(device.id)))) {
        throw new Error('Monta must be ready to start or charging in a session started by PELS.');
      }
    },
  };
}

const switchWrite: DeviceAdapter['switchWrite'] = (_snapshot, write) => ({
  kind: 'write', write, readBackAsWritten: false,
});

export const montaAdapter: DeviceAdapter = {
  ...standardDeviceAdapter,
  matches,
  matchesCapabilities: (capabilities) => [SWITCH, CONNECTED, CHARGER_STATE, CHARGE_STATE]
    .every((id) => capabilities.includes(id)),
  readRules: () => ({ [CONNECTED]: 'boolean', [CHARGER_STATE]: isChargerState, [CHARGE_STATE]: isChargeState }),
  overlay: (_device, capabilities, values) => {
    const capabilityObj = observe(values);
    return {
      kind: 'adapted',
      capabilities: [...capabilities.filter((id) => id !== SWITCH && id !== PLUG_STATE),
        ...[SWITCH, PLUG_STATE].filter((id) => capabilityObj[id] !== undefined)],
      capabilityObj,
      controlAdapter: { activationEnabled: true },
      binaryTarget: { kind: 'canonical' },
    };
  },
  observation: (device) => observe(standardDeviceAdapter.observation(device)),
  normalize: (_snapshot, capabilityId, value, device) => {
    if (capabilityId === SWITCH || capabilityId === PLUG_STATE) return [];
    if (capabilityId !== CONNECTED && capabilityId !== CHARGER_STATE) return [{ capabilityId, value }];
    const values = observe(standardDeviceAdapter.observation(device));
    return [
      { capabilityId, value },
      ...(capabilityId === CHARGER_STATE && values[SWITCH]
        ? [{ capabilityId: SWITCH, value: values[SWITCH].value }] : []),
      ...(values[PLUG_STATE] ? [{ capabilityId: PLUG_STATE, value: values[PLUG_STATE].value }] : []),
    ];
  },
  readBackAfterWrite: false,
  switchWrite,
  recoverSwitchWrite: (snapshot, _raw, write) => switchWrite(snapshot, write),
  createSession,
};
