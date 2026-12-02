import { describe, expect, it } from 'vitest';
import { decorateSnapshotWithDeviceControl } from '../../lib/planInput/deviceControlProjection';
import type { RuntimeDeviceRead } from '../../lib/planInput/runtimeDeviceRead';
import { steppedStoresForTest } from '../helpers/steppedStores';

// Planner input as production hands it to the decorator: configuration joined
// with the Observer record, so resolved identity facts and no inventory class.
const snapshot: RuntimeDeviceRead = {
  available: true,
  id: 'dev-1',
  name: 'Water heater',
  targets: [],
  binaryControllable: true,
  isBatteryOrSolar: false,
  isEvCharger: false,
  starvationSupported: false,
  powerSetupRequirement: null,
  setpointShedFloorC: 10,
  managed: true,
  controlModel: 'stepped_load',
  manualFlowSteppedLoad: false,
  builtInSteppedLoadControl: false,
  binaryControl: { on: false },
  expectedPowerKw: 1,
  expectedPowerSource: 'default',
  steppedLoadProfile: {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'low', planningPowerW: 1250 },
      { id: 'max', planningPowerW: 3000 },
    ],
  },
};

describe('resolved device control projection', () => {
  it('retains owner-admitted step truth while the binary axis is off', () => {
    const { store } = steppedStoresForTest();
    store.markDesiredStepIssued({ deviceId: 'dev-1', desiredStepId: 'low', issuedAtMs: 1_000 });

    const decorated = decorateSnapshotWithDeviceControl({
      ...snapshot,
      reportedStepId: 'max', reportedStepPowerW: 3000, reportedStepObservedAtMs: 1500,
      expectedPowerKw: 2.2, expectedPowerSource: 'manual' as const,
    }, store, false, false);

    expect(decorated).toMatchObject({
      reportedStepId: 'max', selectedStepId: 'max', desiredStepId: 'low',
      binaryControl: { on: false }, planningPowerKw: 3,
      stepCommandPending: true, stepCommandStatus: 'pending',
      expectedPowerKw: 2.2, expectedPowerSource: 'manual',
    });
    expect(store.getDesired('dev-1')?.status).toBe('pending');
  });

  it('uses the lowest active resolved rung when telemetry supplies no step', () => {
    const { store } = steppedStoresForTest();
    const decorated = decorateSnapshotWithDeviceControl({
      ...snapshot, binaryControl: { on: true }, measuredPowerKw: 3, selectedStepId: 'max',
    }, store, false, false);

    expect(decorated).toMatchObject({ selectedStepId: 'low', planningPowerKw: 1.25 });
    expect(decorated.reportedStepId).toBeUndefined();
  });

  it('does not turn accepted current actions into selected or reported steps', () => {
    const { store } = steppedStoresForTest();
    store.markDesiredStepIssued({
      deviceId: 'dev-1', desiredStepId: 'max', issuedAtMs: 1000,
      currentActionReceipt: { epoch: 3, acknowledgedAtMs: 1100, planningPowerW: 3000 },
    });
    const decorated = decorateSnapshotWithDeviceControl({
      ...snapshot, binaryControl: { on: true }, controlAdapter: {
        kind: 'capability_adapter', activationRequired: false, activationEnabled: true, currentActionEpoch: 3,
      },
    }, store, false, false);
    expect(decorated).toMatchObject({ selectedStepId: 'low', planningPowerKw: 1.25, binaryControl: { on: true } });
    expect(decorated.reportedStepId).toBeUndefined();
  });

  it('keeps a device with no resolved ladder on its owner-selected control axis', () => {
    const { store } = steppedStoresForTest();
    const decorated = decorateSnapshotWithDeviceControl({
      ...snapshot, steppedLoadProfile: undefined, controlModel: 'binary_power',
    }, store, false, false);

    expect(decorated.controlModel).toBe('binary_power');
    expect(decorated.steppedLoadProfile).toBeUndefined();
    expect(decorated.selectedStepId).toBeUndefined();
  });
});
