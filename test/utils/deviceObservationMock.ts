import type { ChargeSessionEvidence } from '../../packages/contracts/src/evCarLink';
import type {
  AssociatedCarSnapshot,
  TargetDeviceSnapshot,
} from '../../packages/contracts/src/types';
import type { TransportControlBindingProbe } from '../../lib/device/transportDeviceSnapshot';
import type { DeviceTransport } from '../../lib/device/deviceTransport';
import { DeviceConfigurationStore } from '../../lib/device/deviceConfiguration';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import { partialDouble } from '../helpers/partialDouble';
import { transportSnapshotFixtures } from './deviceSnapshotFixture';

/**
 * Adds `getSnapshotByDeviceId` derived from the same backing snapshot source
 * as `getSnapshot`, plus a no-op `dispatchObservedStateForDevice`, so test mocks
 * for `DeviceTransport` stay in sync with the production
 * interface without each call site having to wire the accessors manually.
 *
 * `dispatchObservedStateForDevice` exists on the live transport so wiring paths
 * that mutate a snapshot in place (e.g. flow-backed freshness sync) can push the
 * change into the observer projection; a default no-op keeps ad-hoc stubs from
 * throwing on that call. A caller that wants to assert on it can pass its own.
 *
 * Use this whenever a test builds an ad-hoc deviceManager stub. Snapshot
 * mutations made through the same backing array are visible to both
 * accessors, matching the live DeviceTransport contract.
 */
export const withGetSnapshotByDeviceId = <T extends { getSnapshot: () => TargetDeviceSnapshot[] }>(
  mock: T,
): T & {
  deviceConfigurationStore: DeviceConfigurationStore;
  getSnapshotByDeviceId: (deviceId: string) => (TargetDeviceSnapshot & TransportControlBindingProbe) | undefined;
  getAssociatedCar: (deviceId: string) => AssociatedCarSnapshot | undefined;
  getNativeRelayBinding: DeviceTransport['getNativeRelayBinding'];
  isWaitingForCarAssociation: (deviceId: string) => boolean;
  chargerHandoffs: DeviceTransport['chargerHandoffs'];
  readChargerConnectedAtMs: (deviceId: string) => number | undefined;
  readChargeSession: (deviceId: string) => ChargeSessionEvidence | undefined;
  getTargetPowerControlClaim: (deviceId: string) => 'needed' | 'refused' | undefined;
  isTargetPowerControlRefused: (deviceId: string) => boolean;
  isLastResortAvailable: (deviceId: string) => boolean;
  chargingCurrentControl: DeviceTransport['chargingCurrentControl'];
  dispatchObservedStateForDevice: (deviceId: string, capabilityId?: string) => void;
  isFlowBackedCapability: (deviceId: string, capabilityId: string) => boolean;
} => {
  const deviceConfigurationStore = new DeviceConfigurationStore();
  // Resolved through the fixture identity helper: an ad-hoc stub's snapshots
  // often omit the identity facts the parser always sets (the class first).
  deviceConfigurationStore.replace(
    transportSnapshotFixtures(mock.getSnapshot() as unknown as TransportDeviceSnapshot[]),
  );
  return {
    dispatchObservedStateForDevice: () => {},
    deviceConfigurationStore,
    getAssociatedCar: () => undefined,
    getNativeRelayBinding: () => undefined,
    isWaitingForCarAssociation: () => false,
    chargerHandoffs: partialDouble<DeviceTransport['chargerHandoffs']>({ read: () => undefined }),
    readChargerConnectedAtMs: () => undefined,
    readChargeSession: () => undefined,
    getTargetPowerControlClaim: () => undefined,
    isTargetPowerControlRefused: () => false,
    isLastResortAvailable: () => false,
    chargingCurrentControl: partialDouble<DeviceTransport['chargingCurrentControl']>({
      unusedBuiltInControl: () => 'none',
    }),
    isFlowBackedCapability: (deviceId, capabilityId) => {
    const snapshot = mock.getSnapshot().find((entry) => entry.id === deviceId) as
      | (TargetDeviceSnapshot & TransportControlBindingProbe)
      | undefined;
    return snapshot?.flowBackedCapabilityIds?.includes(capabilityId) === true;
    },
    ...mock,
    getSnapshotByDeviceId: (deviceId: string) => mock.getSnapshot().find((entry) => entry.id === deviceId) as
      | (TargetDeviceSnapshot & TransportControlBindingProbe)
      | undefined,
  };
};

/**
 * The same enriched stub, widened to `DeviceTransport` for direct assignment to
 * `app.deviceManager`. The members provided are typechecked against the real
 * transport; the rest are absent — see `partialDouble`.
 */
export const deviceTransportDouble = <T extends { getSnapshot: () => TargetDeviceSnapshot[] }>(
  mock: T,
): DeviceTransport => partialDouble<DeviceTransport>(withGetSnapshotByDeviceId(mock));
