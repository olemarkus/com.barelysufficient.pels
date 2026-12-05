// Public entry for device-transport observation accounting. The implementation
// is split across cohesive sibling modules; this file re-exports every symbol
// that external callers consume so import paths stay stable.
export {
    createObservationState,
    type DeviceDebugObservedSource,
    type DeviceDebugObservedSources,
} from './observationState';

export { TemperatureRecoveryService } from './temperatureRecovery';

export {
    getDebugObservedSources,
    recordSnapshotRefreshObservations,
    recordDeviceUpdateObservation,
} from './observationDebugSources';

export {
    mergeFresherCapabilityObservations,
    retainUnreadHomeyEnergyPower,
    mergeTemperatureRejectionsIntoDeviceUpdate,
} from './observationMerge';

export {
    recordLocalWriteObservation,
    recordSnapshotCapabilityObservations,
    recordCapabilityObservation,
} from './observationRecord';
