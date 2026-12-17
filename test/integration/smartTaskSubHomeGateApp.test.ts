import type { DeviceDiagnosticsPlanObservation } from '../../lib/diagnostics/deviceDiagnosticsServiceTypes';
import type { AppContext } from '../../lib/app/appContext';
// Integration-tier app-lane battery for the multi-home v1 smart-task scope
// gate (moved from the e2e spec per the repo test taxonomy: these cases call
// app methods directly and sanity-read the membership service, so they are
// one-layer app-surface tests, not SDK-boundary observations). Membership is
// still DRIVEN through the SDK seams (`homes_config` /
// `device_home_assignments` settings writes through the real serialized
// settings handler); the real diagnostics service is fed through its
// production observe API for the starved-list case.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockHomeyInstance, resetMockHomey, setMockZones } from '../mocks/homey';
import { cleanupApps } from '../utils/appTestUtils';
import {
  initAppWithSubHome,
  rescueCandidate,
  SUB_HOME_ZONES,
  settleAsyncSeams,
  tempCandidate,
} from '../utils/smartTaskSubHomeHarness';
import { readAllObjectives } from '../../lib/objectives/deferredObjectives';
import { DEVICE_HOME_ASSIGNMENTS, PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';
import { updateSettingsUiSmartTask } from '../../setup/settingsUiSmartTaskApi';

describe('smart-task sub-home gate (app lanes)', () => {
  beforeEach(() => {
    resetMockHomey();
    setMockZones({ ...SUB_HOME_ZONES });
    vi.clearAllTimers();
  });

  afterEach(async () => {
    await cleanupApps();
    setMockZones(null);
    vi.clearAllTimers();
  });

  it('rejects every app write lane for the sub-home device and keeps the main-home device fully working', async () => {
    const app = await initAppWithSubHome({ assertMembership: true });
    // The serialized settings recompute immediately starts its fenced
    // rebuild/reconcile; callers must not sit in the backoff-only generation
    // gap after the semantic homes/pins state is already authoritative.
    expect((app as AppContext).homeMembership?.hasPendingOwnershipGeneration()).toBe(false);
    expect(app.timers.has('mainOwnershipRecovery')).toBe(false);

    // Widget create lane.
    expect(app.createDeferredObjective('heater-sub', tempCandidate(60)))
      .toEqual({ ok: false, reason: 'device_in_sub_home' });
    // Rescue lane (funnels through the same create engine).
    expect(app.rescueDeviceWithBudgetExemption('heater-sub', rescueCandidate(60)))
      .toEqual({ ok: false, reason: 'device_in_sub_home' });
    // Nothing persisted for the sub-home device.
    expect(readAllObjectives(app.readUserObjectiveStore()).objectivesByDeviceId['heater-sub'])
      .toBeUndefined();

    // Candidate list excludes the sub-home device but keeps the main one.
    const candidates = app.getCreateSmartTaskCandidateDevices();
    expect(candidates.state).toBe('ready');
    expect(candidates.state === 'ready'
      ? candidates.devices.map((device) => device.id)
      : []).toEqual(['heater-main']);

    // Main-home device: unaffected — the create persists.
    expect(app.createDeferredObjective('heater-main', tempCandidate(60))).toEqual({ ok: true });
    expect(readAllObjectives(app.readUserObjectiveStore()).objectivesByDeviceId['heater-main'])
      .toMatchObject({ enabled: true, kind: 'temperature', targetTemperatureC: 60 });
  });

  it('creates, replaces and cancels canonical goals without writing legacy objective keys', async () => {
    const app = await initAppWithSubHome({ assertMembership: true });
    const settings = mockHomeyInstance.settings;
    const set = vi.spyOn(settings, 'set');
    const unset = vi.spyOn(settings, 'unset');
    const id = 'heater-main';
    expect(app.createDeferredObjective(id, tempCandidate(55))).toEqual({ ok: true });
    expect(app.createDeferredObjective(id, tempCandidate(60))).toEqual({ ok: true });
    expect(app.readUserObjectiveStore().readGoal(id)).toMatchObject({
      state: 'present', entry: { targetTemperatureC: 60 },
    });
    expect(app.cancelDeferredObjective(id)).toEqual({ ok: true });
    expect(app.readUserObjectiveStore().readGoal(id)).toEqual({ state: 'none' });
    expect([...set.mock.calls, ...unset.mock.calls].map(([key]) => key)
      .filter((key) => key.startsWith(PER_DEVICE_OBJECTIVE_KEY_PREFIX))).toEqual([]);
  });

  it('the starved rescue list excludes sub-home devices (the rescue is a main-home smart-task create)', async () => {
    const app = await initAppWithSubHome({ assertMembership: true });
    // Feed the REAL diagnostics service through its production observe API:
    // both heaters budget-starved past the 15-minute entry latency. The service,
    // the rescue-entry computation, and the app's join+filter all run for real.
    const observation = (deviceId: string, name: string): DeviceDiagnosticsPlanObservation => ({
      deviceId,
      name,
      demand: {
        includeDemandMetrics: true,
        unmetDemand: true,
        blockCause: 'headroom',
        targetDeficitActive: true,
        desiredStateSummary: '65.0C',
        appliedStateSummary: '50.0C',
        expectedPowerKw: 2,
        budgetPressureDenied: true,
        budgetUnservedDenied: false,
        budgetDemandRecovered: false,
      },
      starvation: {
        eligibleForStarvation: true,
        heldBackScope: 'candidate',
        currentTemperatureC: 50,
        intendedTarget: { kind: 'temperature', targetTemperatureC: 65 },
        commandedTargetC: 50,
        targetStepC: 0.5,
        pelsCommandsTurnOffShed: false,
        // Commanded 50 against a 65 mode target — what the producer resolves for
        // this shape.
        pelsHoldsBelowTarget: true,
        suppressionState: 'counting',
        countingCause: 'daily_budget',
        pauseReason: null,
      },
    });
    const start = Date.now();
    for (const offsetMinutes of [0, 9, 16]) {
      app.deviceDiagnosticsService.observePlanSample({
        nowTs: start + offsetMinutes * 60 * 1000,
        observations: [
          observation('heater-sub', 'Cabin heater'),
          observation('heater-main', 'Hall heater'),
        ],
      });
    }
    const rescueIds = app.getStarvedRescueDevices().map((device: { deviceId: string }) => device.deviceId);
    expect(rescueIds).toEqual(['heater-main']);
  });

  it('a task created while main-home stays clearable after the device is pinned into the sub-home', async () => {
    const app = await initAppWithSubHome({ assertMembership: true });

    expect(app.createDeferredObjective('heater-main', tempCandidate(55))).toEqual({ ok: true });

    // Relocate the device by pin — the same SDK settings seam a user's
    // assignment edit rides.
    mockHomeyInstance.settings.set(DEVICE_HOME_ASSIGNMENTS, {
      'heater-sub': 'h_cabin',
      'heater-main': 'h_cabin',
    });
    await settleAsyncSeams();
    expect((app as AppContext).homeMembership?.getHomeIdForDevice('heater-main')).toBe('h_cabin');

    // Editing (a re-create) is now refused with the typed reason…
    expect(app.createDeferredObjective('heater-main', tempCandidate(70)))
      .toEqual({ ok: false, reason: 'device_in_sub_home' });
    // …including through the settings-UI edit lane (its own validation path:
    // task-exists gate passes, then the create engine rejects and the lane's
    // reason mapper must keep the typed reason for the editor's copy).
    expect(updateSettingsUiSmartTask({
      homey: mockHomeyInstance as never,
      body: { deviceId: 'heater-main', kind: 'temperature', target: 70, readyByLocalTime: '23:59' },
    })).toEqual({ ok: false, reason: 'device_in_sub_home' });
    // …but clearing the existing task still works: the cancel lane is ungated.
    expect(app.cancelDeferredObjective('heater-main')).toEqual({ ok: true });
    expect(readAllObjectives(app.readUserObjectiveStore()).objectivesByDeviceId['heater-main'])
      .toBeUndefined();
  });
});
