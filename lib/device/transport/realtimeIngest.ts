/**
 * What the realtime handlers (`deviceUpdateHandling.ts`,
 * `realtimeCapabilityHandling.ts` and their helpers) read from the transport's
 * realtime ingestion: its collaborators, and the two publications they ask it
 * for. `RealtimeIngestService` (`transportServices.ts`) is the one producer;
 * it hands itself to the handlers it dispatches to.
 */
import type { HomeyDeviceLike } from '../../utils/types';
import type { ObservationProducers } from '../observationProducers';
import type { BinarySettleEvidenceService } from './binarySettleEvidence';
import type { DeviceSnapshotReader } from './deviceSnapshotReader';
import type { ObservationBridge } from './observationBridge';
import type { TemperatureRecoveryService } from './temperatureRecovery';
import type { TransportNotifications } from './transportNotifications';

export type RealtimeIngest = {
  readonly binaryEvidence: BinarySettleEvidenceService;
  readonly observationBridge: ObservationBridge;
  readonly observationProducers: ObservationProducers;
  readonly temperatureRecovery: TemperatureRecoveryService;
  readonly reader: DeviceSnapshotReader;
  readonly notifications: TransportNotifications;
  /** Only a complete, accepted device read may update integration session evidence. */
  observeChargingDevice(device: HomeyDeviceLike): void;
  /** Publish the same accepted snapshot before its observation reaches consumers. */
  publishDeviceConfiguration(deviceId: string): void;
};
