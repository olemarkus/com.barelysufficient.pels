import type { ProjectedObservedDeviceState } from '../../packages/contracts/src/types';
import type { TransportDeviceSnapshot } from './transportDeviceSnapshot';

/**
 * Pure projection from the full transport snapshot down to the observed-state
 * surface (`ObservedDeviceState`). Stage 4a of the snapshot decomposition
 * (`notes/state-management/snapshot-decomposition.md`).
 *
 * Lives in `lib/device/` rather than `packages/contracts/src/` because it is a
 * runtime *function*, and `packages/contracts/src/**` is deploy-excluded source
 * that Homey runtime code may only `import type` from (enforced by
 * `test/integration/runtimePackaging.test.ts`). Transport is the only runtime caller — it
 * builds the decided observed value here before pushing it onto the observer
 * emitter — so transport's own layer is the honest home.
 *
 * It returns a NEW top-level record carrying only the `ObservedDeviceState`
 * fields, and shares every nested object (`targets`, `stateOfCharge`,
 * `temperature`, the battery and inverter bags, the acknowledged step, the
 * stepped profile) with the transport snapshot by reference. Transport writes
 * a snapshot's top-level
 * fields in place, which this record does not see, but it never writes into a
 * published nested object: a change replaces the object (`withTargetValue`,
 * `updateTemperatureTarget`, `withLevel`). The Observer freezes what it stores,
 * so a write into a shared nested object fails loudly instead of changing a
 * recorded value underneath its readers.
 */
/* eslint-disable functional/immutable-data, no-param-reassign -- Each fills the record `projectObservedState`
   is building; nothing else holds it yet. */
export function projectObservedState(snapshot: TransportDeviceSnapshot): ProjectedObservedDeviceState {
    const projected: ProjectedObservedDeviceState = {
        id: snapshot.id,
        name: snapshot.name,
        targets: snapshot.targets,
        available: snapshot.available,
    };
    copyControlFields(snapshot, projected);
    copyPowerFields(snapshot, projected);
    copyStateFields(snapshot, projected);
    if (snapshot.measuredPowerKw !== undefined) {
        projected.measuredPowerKw = snapshot.measuredPowerKw;
        projected.measuredPowerIsDirectMeasurement = snapshot.measuredPowerSource === 'measure_power'
            || snapshot.measuredPowerSource === 'homey_energy';
    }
    return projected;
}

function copyControlFields(snapshot: TransportDeviceSnapshot, projected: ProjectedObservedDeviceState): void {
    if (snapshot.binaryControl !== undefined) projected.binaryControl = snapshot.binaryControl;
    if (snapshot.binarySwitchGeneration !== undefined) {
        projected.binarySwitchGeneration = snapshot.binarySwitchGeneration;
    }
    if (snapshot.binaryControlObservation !== undefined) {
        projected.binaryControlObservation = snapshot.binaryControlObservation;
    }
    if (snapshot.reportedStepId !== undefined) projected.reportedStepId = snapshot.reportedStepId;
    if (snapshot.reportedStepPowerW !== undefined) projected.reportedStepPowerW = snapshot.reportedStepPowerW;
    if (snapshot.reportedStepObservedAtMs !== undefined) {
        projected.reportedStepObservedAtMs = snapshot.reportedStepObservedAtMs;
    }
    if (snapshot.acknowledgedStep !== undefined) projected.acknowledgedStep = snapshot.acknowledgedStep;
    if (snapshot.steppedLoadProfile !== undefined) projected.steppedLoadProfile = snapshot.steppedLoadProfile;
}

function copyPowerFields(snapshot: TransportDeviceSnapshot, projected: ProjectedObservedDeviceState): void {
    if (snapshot.measuredPowerObservedAtMs !== undefined) {
        projected.measuredPowerObservedAtMs = snapshot.measuredPowerObservedAtMs;
    }
    if (snapshot.nativeRelayMeter !== undefined) projected.nativeRelayMeter = snapshot.nativeRelayMeter;
    if (snapshot.batteryPower !== undefined) projected.batteryPower = snapshot.batteryPower;
    if (snapshot.batteryClaim !== undefined) projected.batteryClaim = snapshot.batteryClaim;
    if (snapshot.batteryLevel !== undefined) projected.batteryLevel = snapshot.batteryLevel;
    if (snapshot.chargerPhaseCurrentsA !== undefined) projected.chargerPhaseCurrentsA = snapshot.chargerPhaseCurrentsA;
    if (snapshot.chargerSessionDrawPhases !== undefined) {
        projected.chargerSessionDrawPhases = snapshot.chargerSessionDrawPhases;
    }
    if (snapshot.inverterObservation !== undefined) projected.inverterObservation = snapshot.inverterObservation;
}

function copyStateFields(snapshot: TransportDeviceSnapshot, projected: ProjectedObservedDeviceState): void {
    if (snapshot.evCharging !== undefined) projected.evCharging = snapshot.evCharging;
    if (snapshot.evChargingObservedAtMs !== undefined) {
        projected.evChargingObservedAtMs = snapshot.evChargingObservedAtMs;
    }
    if (snapshot.evChargingState !== undefined) projected.evChargingState = snapshot.evChargingState;
    if (snapshot.evChargingStateObservedAtMs !== undefined) {
        projected.evChargingStateObservedAtMs = snapshot.evChargingStateObservedAtMs;
    }
    if (snapshot.thermostatMode !== undefined) projected.thermostatMode = snapshot.thermostatMode;
    if (snapshot.stateOfCharge !== undefined) projected.stateOfCharge = snapshot.stateOfCharge;
    if (snapshot.temperature !== undefined) projected.temperature = snapshot.temperature;
    if (snapshot.lastFreshDataMs !== undefined) projected.lastFreshDataMs = snapshot.lastFreshDataMs;
    if (snapshot.lastUpdated !== undefined) projected.lastUpdated = snapshot.lastUpdated;
}
/* eslint-enable functional/immutable-data, no-param-reassign */
