import { createTestDeviceActivityRecorder } from './deviceActivityRecorder';
import { noPlanServiceObservedReads } from './observedDeviceReadsDouble';
import type { PlanServiceDeps } from '../../lib/plan/planServiceDeps';
import { SnapshotWarmupGate } from '../../lib/plan/snapshotWarmupGate';
import { PlanStatusWriter } from '../../lib/plan/planStatusWriter';
import { PriceLevel } from '../../lib/price/priceLevels';
import { testLogger } from '../utils/testLogger';

type PlanServiceWiring = Pick<PlanServiceDeps,
  | 'getAssociatedCarChargingState'
  | 'isCarNotTakingPower'
  | 'isCarDrawingBelowOffer'
  | 'getCarIdentificationState'
  | 'getCarAssociationCarIds'
  | 'observed'
  | 'getSteppedLoadProfileById'
  | 'schedulePostActuationRefresh'
  | 'structuredLog'
  | 'deviceOverviewLogRecorder'
  | 'emitsUiRealtime'
  | 'readStarvationRescuableDeviceIds'
  | 'snapshotWarmupGate'>;

/**
 * The plan-service deps `createPlanService` always wires, for a spec that is
 * not about them: nothing observed, no associated car, no stepped profiles, no
 * structured logger, the Main home's realtime channel, no rescuable device, and
 * a warmup gate that has already released. A spec about one of them overrides
 * it. Debug topics are the process-wide set: a spec reading a debug event
 * captures it with `captureLogger(level, topics)`.
 */
export const planServiceWiring = (): PlanServiceWiring => ({
  getAssociatedCarChargingState: () => undefined,
  isCarNotTakingPower: () => false,
  isCarDrawingBelowOffer: () => false,
  getCarIdentificationState: () => 'not_waiting',
  getCarAssociationCarIds: () => [],
  observed: noPlanServiceObservedReads,
  getSteppedLoadProfileById: () => new Map(),
  schedulePostActuationRefresh: () => undefined,
  structuredLog: testLogger,
  deviceOverviewLogRecorder: createTestDeviceActivityRecorder(),
  emitsUiRealtime: true,
  readStarvationRescuableDeviceIds: () => [],
  snapshotWarmupGate: new SnapshotWarmupGate({ timeoutMs: 0 }),
});

/**
 * The status writer `createPlanService` builds from the home's reads, for a spec
 * that is not about `pels_status`: a live, unpriced home with a fixed last power
 * update that publishes nowhere. A spec about the status passes the reads it pins.
 */
export const testPlanStatusWriter = (
  reads: Partial<ConstructorParameters<typeof PlanStatusWriter>[0]> = {},
): PlanStatusWriter => new PlanStatusWriter({
  publishPelsStatus: () => undefined,
  getCurrentHourPriceLevel: () => PriceLevel.UNKNOWN,
  getLastPowerUpdate: () => 1_745_000_000_000,
  getCapacityDryRun: () => false,
  ...reads,
});
