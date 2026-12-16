import {
  applyBinaryLifecycleRelease,
  applyBinarySheddingToDevice,
  applyDeferredBinaryCommand,
} from '../../lib/executor/binaryExecutor';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { createDeviceActuator } from '../../lib/actuator/deviceActuator';
import type { TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import type { ExecutableReleaseIntent } from '../../lib/executor/executablePlan';
import { noStorageTransport } from '../helpers/storageTransportStub';
import { createTestExecutorCommandContext } from '../helpers/executorCommandContext';

// Dispatch-level coverage for the binary lifecycle-disable path. Accounting is
// intentionally absent here: every binary transport remains pending until the
// PlanExecutor receives observer confirmation (covered in planExecutor.test.ts).
const buildCtx = (snapshot: TargetDeviceSnapshot) => {
  const state = createPlanEngineState();
  const setCapabilityCalls: { capabilityId: string; value: boolean }[] = [];
  const observation = {
    getSnapshot: () => [snapshot],
    getSnapshotByDeviceId: (id: string) => (id === snapshot.id ? snapshot : undefined),
  };

  // Mirror PlanExecutor.recordShedActuation: a capacity shed stamps both markers.
  const recordShedActuation = vi.fn((deviceId: string, _name: string, now: number) => {
    state.restoreBackoff.lastInstabilityMs = now;
    state.actuation.lastDeviceShedMs[deviceId] = now;
  });
  // Mirror PlanExecutor.recordReleaseShedActuation: diagnostic-only, no marker stamp.
  const recordReleaseShedActuation = vi.fn();

  let capacityDryRun = false;
  const ctx = createTestExecutorCommandContext(state, {
    readDevice: observation.getSnapshotByDeviceId,
    getObservedState: observation.getSnapshotByDeviceId,
    getCapacityDryRun: () => capacityDryRun,
    // Binary writes route through the actuator over a recording `setCapability`,
    // so the native-path assertions still observe the onoff/evcharger writes.
    actuator: createDeviceActuator({
requestCarWake: async () => false,
requestChargingPhaseControl: async () => false,
requestProductionControl: async () => { throw new Error('Unexpected inverter control'); },
requestTargetPowerControlClaim: async () => ({ kind: 'not_sent' as const }),
      canTurnOnDevice: () => true,
      resolveTemperatureTarget: (_deviceId, desired) => desired,
      requestSteppedLoadStep: async () => ({ requested: false, reason: 'command_unavailable' }),
      ...noStorageTransport,
      requestBinaryControl: async (_deviceId: string, desired: boolean) => {
        setCapabilityCalls.push({ capabilityId: 'onoff', value: desired });
        return undefined;
      },
      requestTemperatureTarget: (_deviceId, desired) => Promise.resolve(desired),
    }),
    recordShedActuation,
    recordReleaseShedActuation,
  });
  const setCapacityDryRun = (value: boolean): void => { capacityDryRun = value; };
  return { ctx, state, recordShedActuation, recordReleaseShedActuation, setCapabilityCalls, setCapacityDryRun };
};

const onoffSnapshot: TargetDeviceSnapshot = {
  id: 'dev-1',
  binaryCapabilityId: 'onoff',
  capabilities: ['onoff'],
  canSetControl: true,
  binaryControl: { on: true },
  available: true,
  isEvCharger: false,
} as unknown as TargetDeviceSnapshot;

const evSnapshot: TargetDeviceSnapshot = {
  id: 'ev-1',
  binaryCapabilityId: 'evcharger_charging',
  capabilities: ['evcharger_charging'],
  canSetControl: true,
  binaryControl: { on: true },
  available: true,
  deviceClass: 'evcharger',
  isEvCharger: true,
  evChargingState: 'plugged_in_charging',
} as unknown as TargetDeviceSnapshot;

describe('binary lifecycle-disable marker routing (direct paths)', () => {
  it('non-EV direct: lifecycleRelease stays pending without accounting at SDK acceptance', async () => {
    const h = buildCtx(onoffSnapshot);
    const applied = await applyBinaryLifecycleRelease(h.ctx, 'dev-1', 'Heater', undefined, false);
    expect(applied).toBe(true);
    expect(h.setCapabilityCalls).toEqual([{ capabilityId: 'onoff', value: false }]);
    expect(h.recordReleaseShedActuation).not.toHaveBeenCalled();
    expect(h.recordShedActuation).not.toHaveBeenCalled();
    expect(h.state.pendingBinaryCommands['dev-1']).toMatchObject({ desired: false, lifecycleRelease: true });
    expect(h.state.restoreBackoff.lastInstabilityMs).toBeNull();
    expect(h.state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
  });

  it('non-EV direct: a capacity shed stays pending without accounting at SDK acceptance', async () => {
    const h = buildCtx(onoffSnapshot);
    const applied = await applyBinarySheddingToDevice(h.ctx, 'dev-1', 'Heater');
    expect(applied).toBe(true);
    expect(h.recordShedActuation).not.toHaveBeenCalled();
    expect(h.recordReleaseShedActuation).not.toHaveBeenCalled();
    expect(h.state.actuation.lastDeviceShedMs['dev-1']).toBeUndefined();
    expect(h.state.pendingBinaryCommands['dev-1']).toMatchObject({ desired: false });
  });

  it('binary_release uses the same semantic binary path for a charger', async () => {
    const h = buildCtx(evSnapshot);
    const intent: ExecutableReleaseIntent = { kind: 'binary_release', deviceId: 'ev-1', name: 'Charger' };
    const applied = await applyDeferredBinaryCommand(h.ctx, intent, undefined);
    expect(applied).toBe(true);
    expect(h.setCapabilityCalls).toEqual([{ capabilityId: 'onoff', value: false }]);
    expect(h.recordReleaseShedActuation).not.toHaveBeenCalled();
    expect(h.recordShedActuation).not.toHaveBeenCalled();
    expect(h.state.pendingBinaryCommands['ev-1']).toMatchObject({ desired: false, lifecycleRelease: true });
    expect(h.state.restoreBackoff.lastInstabilityMs).toBeNull();
    expect(h.state.actuation.lastDeviceShedMs['ev-1']).toBeUndefined();
  });

  it('lifecycle release bypasses capacity dry-run while an ordinary capacity shed still honors it', async () => {
    const lifecycle = buildCtx(onoffSnapshot);
    lifecycle.setCapacityDryRun(true);
    expect(await applyBinaryLifecycleRelease(lifecycle.ctx, 'dev-1', 'Heater', undefined, false)).toBe(true);
    expect(lifecycle.setCapabilityCalls).toEqual([{ capabilityId: 'onoff', value: false }]);

    const ordinary = buildCtx(onoffSnapshot);
    ordinary.setCapacityDryRun(true);
    expect(await applyBinarySheddingToDevice(ordinary.ctx, 'dev-1', 'Heater')).toBe(false);
    expect(ordinary.setCapabilityCalls).toEqual([]);
  });
});
