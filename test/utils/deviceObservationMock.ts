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
 * as `getSnapshot`, so test mocks for `DeviceTransport` stay in sync with the
 * production interface without each call site having to wire the accessors manually.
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
} => {
  const deviceConfigurationStore = new DeviceConfigurationStore();
  // Resolved through the fixture identity helper: an ad-hoc stub's snapshots
  // often omit the identity facts the parser always sets (the class first).
  deviceConfigurationStore.replace(
    transportSnapshotFixtures(mock.getSnapshot() as unknown as TransportDeviceSnapshot[]),
  );
  return {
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
    ...mock,
    getSnapshotByDeviceId: (deviceId: string) => mock.getSnapshot().find((entry) => entry.id === deviceId) as
      | (TargetDeviceSnapshot & TransportControlBindingProbe)
      | undefined,
  };
};
