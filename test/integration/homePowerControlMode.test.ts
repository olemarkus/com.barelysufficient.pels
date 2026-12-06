import { buildPlanDevice, buildPlanMeta } from '../utils/planTestUtils';
import { isOperatingModeDecisionSuperseded, withHomeOperatingMode } from '../../lib/plan/operatingModeDecisionScope';
import { hasLiveMeterForControl } from '../../lib/power/lastTotalPower';
import { readMeteredHandoff } from '../../lib/plan/planOperatingMode';
import type { PlanServiceDeps } from '../../lib/plan/planServiceDeps';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import type { StorageLeverState, PlanEngineState } from '../../lib/plan/planState';
import { ShedDecisions } from '../../lib/plan/shedDecisions';
import { ActuationRecord } from '../../lib/executor/actuationRecord';
import {
  readHomeOperatingMode,
  saveHomeOperatingMode,
} from '../../lib/app/mainControlMode';
import { POWER_SAMPLE_STALE_THRESHOLD_MS } from '../../lib/power/sampleFreshness';
import { mockHomeyInstance, resetMockHomey } from '../mocks/homey';
import { MAIN_POWER_CONTROL_MODE } from '../../lib/utils/settingsKeys';
import { assertDeviceWriteCurrent } from '../../lib/utils/deviceWriteFence';
import { createFencedActuator } from '../../setup/appInit/createPlanEngine';
import type { Actuator } from '../../lib/actuator/deviceActuator';
import { partialDouble } from '../helpers/partialDouble';

const settings = mockHomeyInstance.settings;
const change = (mode: 'price_only' | 'metered', expectedGeneration: number, live = false) => saveHomeOperatingMode(
  settings, { op: 'set_operating_mode', mode, expectedGeneration },
  { hasLiveMeter: () => live, readMeteredHandoff: () => null },
);

describe('Main operating mode', () => {
  beforeEach(resetMockHomey);

  it('preserves the legacy metered home and suspends control on unreadable state', () => {
    expect(readHomeOperatingMode(settings)).toEqual({ mode: 'metered', generation: 0 });
    settings.set(MAIN_POWER_CONTROL_MODE, null);
    expect(readHomeOperatingMode(settings)).toBeNull();
    expect(change('price_only', 0)).toEqual({ ok: false, reason: 'degraded' });
    settings.set(MAIN_POWER_CONTROL_MODE, { mode: 'price_only', generation: 0 });
    expect(readHomeOperatingMode(settings)).toBeNull();
  });

  it('requires the active generation and fresh meter evidence before restoring metered control', () => {
    expect(change('price_only', 0)).toEqual({ ok: true });
    expect(change('price_only', 1)).toEqual({ ok: true });
    expect(change('metered', 0, true)).toEqual({ ok: false, reason: 'operating_mode_changed' });
    expect(change('metered', 1)).toEqual({ ok: false, reason: 'fresh_meter_required' });
    expect(change('metered', 1, true)).toEqual({ ok: true });
    expect(readHomeOperatingMode(settings)).toEqual({ mode: 'metered', generation: 2 });
  });

  it('keeps the metered generation while a device is limited or an accepted command is pending', () => {
    const engine = partialDouble<PlanServiceDeps['planEngine']>({
      state: createPlanEngineState(),
      hasPendingBinaryCommands: () => false, hasPendingTargetCommands: () => false,
    });
    const changeToPrices = () => saveHomeOperatingMode(settings, {
      op: 'set_operating_mode', mode: 'price_only', expectedGeneration: 0,
    }, { hasLiveMeter: () => false, readMeteredHandoff: () => readMeteredHandoff(engine, null, false, false) });
    engine.state.shedDecisions.standingShedIds = new Set(['heater']);
    expect(changeToPrices()).toEqual({ ok: false, reason: 'metered_load_limited' });
    engine.state.shedDecisions.standingShedIds = new Set();
    engine.state.shedDecisions.lastPlannedShedIds = new Set(['stepped-heater']);
    expect(changeToPrices()).toEqual({ ok: false, reason: 'metered_load_limited' });
    expect(readMeteredHandoff(engine, null, false, true)).toBeNull();
    engine.state.shedDecisions.lastPlannedNonCapacityHoldIds = new Set(['stepped-heater']);
    expect(readMeteredHandoff(engine, null, false, false)).toBeNull();
    engine.hasPendingTargetCommands = () => true;
    expect(changeToPrices()).toEqual({ ok: false, reason: 'metered_command_pending' });
    engine.hasPendingTargetCommands = () => false;
    expect(changeToPrices()).toEqual({ ok: true });
  });

  it('keeps metered control until the battery owner hands a capacity hold back', () => {
    const state = createPlanEngineState();
    const readClaim = vi.fn<() => boolean | null>(() => false);
    const engine = partialDouble<PlanServiceDeps['planEngine']>({
      state, readStorageClaimHeld: readClaim,
      hasPendingBinaryCommands: () => false, hasPendingTargetCommands: () => false,
    });
    const changeMode = (dryRun: boolean) => saveHomeOperatingMode(settings, {
      op: 'set_operating_mode', mode: 'price_only', expectedGeneration: 0,
    }, { hasLiveMeter: () => false, readMeteredHandoff: () => readMeteredHandoff(engine, null, false, dryRun) });
    const hold = partialDouble<StorageLeverState>({ purpose: 'limit', setpointW: 0 });
    state.storageLeverByDevice = { battery: hold };
    // A simulated cap still exists after simulation turns off, until the next metered plan.
    expect(readMeteredHandoff(engine, null, false, true)).toBeNull();
    expect(readMeteredHandoff(engine, null, false, false)).toBeNull();
    readClaim.mockReturnValue(true);
    expect(changeMode(false)).toEqual({ ok: false, reason: 'metered_load_limited' });
    expect(changeMode(true)).toEqual({ ok: false, reason: 'metered_load_limited' });
    readClaim.mockReturnValue(null);
    expect(changeMode(false)).toEqual({ ok: false, reason: 'degraded' });
    readClaim.mockReturnValue(true);
    state.storageLeverByDevice = { battery: { ...hold, purpose: 'continuous' } };
    expect(readMeteredHandoff(engine, null, false, false)).toBeNull();
    state.storageLeverByDevice = {};
    expect(changeMode(false)).toEqual({ ok: true });
  });

  it('waits for a live solar load or lifted target to return to its ordinary posture', () => {
    const actuation = new ActuationRecord();
    const engine = partialDouble<PlanServiceDeps['planEngine']>({
      state: partialDouble<PlanEngineState>({ shedDecisions: new ShedDecisions(), actuation, storageLeverByDevice: {} }),
      hasPendingBinaryCommands: () => false, hasPendingTargetCommands: () => false,
      getDeviceExecutionStates: () => new Map(),
    });
    const device = buildPlanDevice({ id: 'pump', surplusAbsorbActive: true, plannedState: 'keep' });
    const plan = { meta: buildPlanMeta(), devices: [device], storageReleases: [],
      inverterDecisions: [], chargingPhaseDecisions: [] };
    expect(readMeteredHandoff(engine, plan, false, false)).toBe('solar_control_active');
    expect(readMeteredHandoff(engine, plan, false, true)).toBeNull();
    actuation.markControlled(device.id, 100);
    expect(readMeteredHandoff(engine, plan, false, true)).toBe('solar_control_active');
    expect(readMeteredHandoff(engine, { ...plan, devices: [{ ...device, surplusAbsorbActive: false }] },
      false, false)).toBeNull();
  });

  it('accepts a live zero-watt meter and refuses restored, missing, future and stale samples', () => {
    const now = 100_000;
    const tracker = { lastPowerW: 0, lastTimestamp: now };
    expect(hasLiveMeterForControl(tracker, false, now)).toBe(true);
    expect(hasLiveMeterForControl(tracker, true, now)).toBe(false);
    expect(hasLiveMeterForControl({}, false, now)).toBe(false);
    expect(hasLiveMeterForControl(tracker, false, now - 1)).toBe(false);
    expect(hasLiveMeterForControl(tracker, false, now + POWER_SAMPLE_STALE_THRESHOLD_MS)).toBe(false);
  });

  it('fences a delayed transport write even after switching back to its original mode', async () => {
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => { resume = resolve; });
    const sent = vi.fn();
    const actuator = createFencedActuator(partialDouble<Actuator>({
      canTurnOnDevice: () => true, resolveTemperatureTarget: (_id, value) => value,
      apply: async () => {
        await waiting;
        assertDeviceWriteCurrent();
        sent();
        return { requested: true, kind: 'target', requestedTargetValue: 20 };
      },
    }), () => isOperatingModeDecisionSuperseded(() => readHomeOperatingMode(settings)));
    const pending = withHomeOperatingMode({ mode: 'metered', generation: 0 }, () => actuator.apply({
      kind: 'target', target: 'temperature', deviceId: 'heater', value: 20, purpose: 'plan',
    }));
    change('price_only', 0);
    change('metered', 1, true);
    resume();
    await expect(pending).resolves.toEqual({ requested: false, reason: 'command_unavailable' });
    expect(sent).not.toHaveBeenCalled();
  });
});
