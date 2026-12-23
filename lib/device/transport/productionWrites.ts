import type { InverterControlBinding, InverterWattSurface } from '../../../packages/contracts/src/inverterControl';
import { inverterBindingsMatch, inverterRestorationLimitW } from '../../planContract/inverterDecision';
import type { InverterCommand, InverterReleaseTarget } from '../../ports/inverterControl';
import { resolveInverterControl } from './solarInverterObservation';
import type { TransportSnapshotStore } from './transportSnapshotStore';

type WriteCapability = (deviceId: string, capabilityId: string, value: unknown) => Promise<unknown>;

/** Native solar production caps and their hand-back, written through the device write service. */
export async function requestProductionWrite(
  snapshotStore: TransportSnapshotStore,
  command: Extract<InverterCommand, { kind: 'production_limit' | 'production_release' }>,
  write: WriteCapability,
): Promise<void> {
  const { deviceId } = command;
  const snapshot = snapshotStore.getSnapshotByDeviceId(deviceId);
  if (!snapshot) throw new Error('Inverter no longer exists.');
  const surface = snapshot.inverterControl?.kind === 'watts' ? snapshot.inverterControl : undefined;
  if (command.kind === 'production_release') {
    await releaseProduction(snapshotStore, deviceId, surface, command.target, write);
    return;
  }
  if (!surface || surface.authority !== 'limit_and_release' || snapshot.available === false) {
    throw new Error('Inverter is unavailable for production limits.');
  }
  const observed = snapshot.inverterObservation;
  const controlled = observed?.kind === 'watts' && observed.mode.kind === 'controlled';
  if (surface.mode === 'switchable' && !controlled) await write(deviceId, 'target_power_mode', 'homey');
  await write(deviceId, 'target_power', command.limitW);
}

async function releaseProduction(
  snapshotStore: TransportSnapshotStore,
  deviceId: string,
  current: InverterWattSurface | undefined,
  target: InverterReleaseTarget,
  write: WriteCapability,
): Promise<void> {
  if (target.kind === 'watts_and_mode') requireInverterBinding(snapshotStore, deviceId, target.binding);
  if (target.kind === 'watts_and_mode' && target.mode.kind === 'autonomous') {
    // In its own mode the saved target_power may be a dormant zero. Written
    // first, while PELS's mode still applies, it would cap production at
    // that value, and stay so if the mode write then failed. The mode alone
    // returns the inverter to its own control and confirms the hand-back.
    await write(deviceId, 'target_power_mode', target.mode.value);
    return;
  }
  if (current?.authority === 'limit_and_release'
    && inverterRestorationLimitW(target.limitW, current) !== target.limitW) {
    throw new Error('The inverter production range changed before hand-back.');
  }
  await write(deviceId, 'target_power', target.limitW);
  if (target.kind === 'watts_and_mode') {
    requireInverterBinding(snapshotStore, deviceId, target.binding);
    await write(deviceId, 'target_power_mode', target.mode.value);
  }
}

function requireInverterBinding(
  snapshotStore: TransportSnapshotStore, deviceId: string, expected: InverterControlBinding,
): void {
  const raw = snapshotStore.getTrackedRawDevice(deviceId);
  const current = raw?.capabilitiesObj ? resolveInverterControl(raw, raw.capabilitiesObj) : null;
  if (!current || !inverterBindingsMatch(expected, current)) {
    throw new Error('The inverter control binding changed before hand-back.');
  }
}
