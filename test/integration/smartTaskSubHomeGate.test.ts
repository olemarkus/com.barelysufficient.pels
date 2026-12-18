import { buildDeferredObjectiveDebugPayload } from '../../lib/objectives/deferredObjectives/diagnosticDebugPayload';
import { bindLegacyUserObjectiveRepository } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { taskSourceDefaults } from '../helpers/taskEvaluationDefaults';
import { CurrentPeriodNeedChecks } from '../../lib/objectives/deferredObjectives/currentPeriodNeed';
import { noBatteryEvStrategy } from '../helpers/batteryEvHoldFixture';
import { TaskAllocationRoster } from '../../lib/objectives/deferredObjectives/taskAllocationRoster';
import { captureDebugTopic } from '../utils/loggerCapture';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import { inactiveTaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { observedDeviceReadsDouble } from '../helpers/observedDeviceReadsDouble';
import { resolveObjectiveTargetValue } from '../../packages/shared-domain/src/deferredObjectiveValues';
import { noReservationSuppression } from '../helpers/deferredObjectiveWiringFixtures';
import { createFixturePriorityQuery } from '../helpers/modePriorityFixtures';
import { noDeliveredEnergy, noStallEvidence } from '../helpers/deferredObjectiveWiringFixtures';
// Integration coverage for the multi-home v1 smart-task scope gate
// (`device_in_sub_home` / `objective_device_in_sub_home`):
// - the device-scoped write op refuses an UPSERT for a sub-home device with the
//   typed reason (no write, no notify/rebuild) while clear stays ungated, and
//   behaves identically when the membership dep is absent or resolves main;
// - the diagnostics bridge resolves an EXISTING task whose device is in a
//   sub-home to the dedicated `objective_device_in_sub_home` unknown code —
//   never the misleading `objective_missing_device` — and admission then treats
//   the task as inactive (it never governs the device);
// - the decoration controller threads its `isDeviceInSubHome` dep into the
//   per-cycle evaluation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockSettings } from '../mocks/homey';
import { updateSettingsUiSmartTask } from '../../setup/settingsUiSmartTaskApi';
import {
  handleDeferredDeadlineReached,
} from '../helpers/deferredDeadlineFixture';
import {
  buildStarvedRescueDevices,
  hasMainHomeSmartTaskAuthority,
  isSmartTaskDeviceInMainHome,
  readCreateSmartTaskCandidateDevices,
  resolveSmartTaskHomeScope,
} from '../../setup/appInit/smartTaskHomeScope';
import { createAppContextMock } from '../helpers/appContextTestHelpers';
import type { AppContext } from '../../lib/app/appContext';
import { DeferredObjectiveDecorationController } from '../../lib/objectives/deferredObjectives';
import { buildFixtureDiagnostics } from '../helpers/taskEvaluationFixture';
import { objectiveRosterFor } from '../utils/objectiveRoster';
import { applyDeferredObjectiveAdmission } from '../../lib/objectives/deferredObjectives/admission';
import {
  clearUserObjectiveForDevice,
  writeObjective,
  type DeferredObjectiveDeviceWriteDeps,
} from '../../lib/objectives/deferredObjectives/objectiveWrite';
import {
  readObjectiveForDevice,
  type ObjectiveSettingsStore,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';
import type { DeferredObjectiveActivePlanRecorder } from '../../lib/objectives/deferredObjectives/activePlanRecorder';
import type { DeferredObjectivePlanHistoryRecorder } from '../../lib/objectives/deferredObjectives/planHistory';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import type { SmartTaskHomeScope } from '../../packages/contracts/src/smartTaskHomeScope';
import {
  withBinaryDiscriminant,
  withTemperatureDiscriminant,
  type MeteredPlanInputDevice,
  type PlanInputDevice,
} from '../../lib/plan/planTypes';
import { createPendingBinaryCommandStore } from '../../lib/observer/pendingBinaryCommands';
import { fixtureControlPosture, withFixtureResidualKw } from '../utils/planTestUtils';
import { transportSnapshotFixture, transportSnapshotFixtures } from '../utils/deviceSnapshotFixture';
import { capacityOnlyPowerLimits } from '../helpers/powerLimitSettings';
import { fixedConfirmationWindows } from '../helpers/confirmationWindows';
// Deliberately non-binding: a rate no plan in these cases can reach, so the
// reserved-headroom forecast never selects a lower rung than the case intends.
// (Omission was NOT equivalent — an absent forecast pins `resolveStepForBucket`
// to the FLOOR rung, so a high rate is what preserves these cases' behaviour.)
const TEST_PLANNING_CEILING_KW = 100;

const NOW_MS = Date.UTC(2026, 0, 1, 12, 0, 0);
const DEADLINE_MS = NOW_MS + 6 * 60 * 60 * 1000;

const heaterEntry: DeferredObjectiveSettingsEntry = {
  enabled: true,
  kind: 'temperature',
  enforcement: 'soft',
  targetTemperatureC: 60,
  deadlineAtMs: DEADLINE_MS,
};

const keyFor = (deviceId: string): string => `${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${deviceId}`;

// In-memory store standing in for `homey.settings` (structurally an
// ObjectiveSettingsStore).
const buildStore = (
  seed: Record<string, DeferredObjectiveSettingsEntry> = {},
): ObjectiveSettingsStore & { raw: Map<string, unknown> } => {
  const raw = new Map<string, unknown>();
  for (const [deviceId, entry] of Object.entries(seed)) raw.set(keyFor(deviceId), entry);
  return {
    raw,
    get: (key) => raw.get(key),
    set: (key, value) => { raw.set(key, value); },
    unset: (key) => { raw.delete(key); },
    getKeys: () => [...raw.keys()],
  };
};

const buildDeviceDeps = (
  store: ObjectiveSettingsStore,
  resolveDeviceHomeScope?: (deviceId: string) => SmartTaskHomeScope,
) => {
  const activePlanRecorder = {
    markPending: vi.fn(),
    clearForDevice: vi.fn(),
    flushIfDirty: vi.fn(),
  } as unknown as DeferredObjectiveActivePlanRecorder;
  const planHistoryRecorder = {
    finalizeForUserChange: vi.fn(),
    finalizeElapsedDeadline: vi.fn(),
    flushIfDirty: vi.fn(),
  } as unknown as DeferredObjectivePlanHistoryRecorder;
  const deps: DeferredObjectiveDeviceWriteDeps = {
    store: bindLegacyUserObjectiveRepository(store),
    activePlanRecorder,
    planHistoryRecorder,
    nowMs: NOW_MS,
    resolveDeviceHomeScope: () => 'main',
    hoursRemaining: { forgetDevice: vi.fn() },
    validateUserGoal: (_deviceId, entry) => ({ accepted: true, entry }),
    readCurrentTaskEvaluation: (deviceId, objective) => inactiveTaskEvaluation(
      deviceId, objective.deadlineAtMs, resolveObjectiveTargetValue(objective),
    ),
    ...(resolveDeviceHomeScope ? { resolveDeviceHomeScope } : {}),
  };
  return { deps, activePlanRecorder, planHistoryRecorder };
};

describe('device-scoped write op: sub-home gate', () => {
  it('upsert refuses a sub-home device with the typed reason — no write, no notify/rebuild', () => {
    const objectiveDebug = captureDebugTopic('deferred_objectives');
    const store = buildStore();
    const h = buildDeviceDeps(store, (deviceId) => (
      deviceId === 'heater-sub' ? 'sub_home' : 'main'
    ));
    const outcome = writeObjective(h.deps, { intent: 'deadline', deviceId: 'heater-sub', deviceName: 'Cabin heater', entry: heaterEntry });
    expect(outcome).toEqual({ persisted: false, reason: 'device_in_sub_home' });
    expect(readObjectiveForDevice(store, 'heater-sub')).toBeUndefined();
    expect(h.activePlanRecorder.markPending).not.toHaveBeenCalled();
    expect(h.activePlanRecorder.flushIfDirty).not.toHaveBeenCalled();
    // The refusal leaves a topic-gated debug breadcrumb like the transient ones.
    expect(objectiveDebug.events()).toContainEqual(expect.objectContaining({
      event: 'objective_write_refused',
      deviceId: 'heater-sub',
      reason: 'device_in_sub_home',
    }));
  });

  it('upsert persists unchanged for a main-home device and when the dep is absent (single-home identity)', () => {
    const persisted = {
      ...heaterEntry, goalIdentity: { version: 1, id: expect.any(String), revision: 1, startsAtMs: NOW_MS },
    };
    const gatedStore = buildStore();
    const gated = buildDeviceDeps(gatedStore, () => 'main');
    expect(writeObjective(gated.deps, { intent: 'deadline', deviceId: 'heater-main', deviceName: 'Hall heater', entry: heaterEntry })).toEqual({ persisted: true });
    expect(readObjectiveForDevice(gatedStore, 'heater-main')).toEqual(persisted);

    const bareStore = buildStore();
    const bare = buildDeviceDeps(bareStore);
    expect(writeObjective(bare.deps, { intent: 'deadline', deviceId: 'heater-main', deviceName: 'Hall heater', entry: heaterEntry })).toEqual({ persisted: true });
    expect(readObjectiveForDevice(bareStore, 'heater-main')).toEqual(persisted);
  });

  it('clear stays UNGATED: a task on a device relocated to a sub-home can still be removed', () => {
    const store = buildStore({ 'heater-sub': heaterEntry });
    const h = buildDeviceDeps(store, () => 'sub_home');
    clearUserObjectiveForDevice(h.deps, { deviceId: 'heater-sub', deviceName: 'Cabin heater' });
    expect(readObjectiveForDevice(store, 'heater-sub')).toBeUndefined();
  });

  it('upsert refuses provisional authority as retryable ownership_unavailable', () => {
    const objectiveDebug = captureDebugTopic('deferred_objectives');
    const store = buildStore();
    const h = buildDeviceDeps(store, () => 'unavailable');
    const outcome = writeObjective(h.deps, { intent: 'deadline', deviceId: 'heater-main', deviceName: 'Hall heater', entry: heaterEntry });
    expect(outcome).toEqual({ persisted: false, reason: 'ownership_unavailable' });
    expect(readObjectiveForDevice(store, 'heater-main')).toBeUndefined();
    expect(h.activePlanRecorder.flushIfDirty).not.toHaveBeenCalled();
    expect(objectiveDebug.events()).toContainEqual(expect.objectContaining({
      event: 'objective_write_refused',
      deviceId: 'heater-main',
      reason: 'ownership_unavailable',
    }));
  });

  it('upsert durably refuses an active meter source as device_not_planned', () => {
    const objectiveDebug = captureDebugTopic('deferred_objectives');
    const store = buildStore();
    const h = buildDeviceDeps(store, () => 'source_device');
    const outcome = writeObjective(h.deps, { intent: 'deadline', deviceId: 'meter-main', deviceName: 'Whole-home meter', entry: heaterEntry });
    expect(outcome).toEqual({ persisted: false, reason: 'device_not_planned' });
    expect(readObjectiveForDevice(store, 'meter-main')).toBeUndefined();
    expect(h.activePlanRecorder.flushIfDirty).not.toHaveBeenCalled();
    expect(objectiveDebug.events()).toContainEqual(expect.objectContaining({
      event: 'objective_write_refused',
      deviceId: 'meter-main',
      reason: 'device_not_planned',
    }));
  });
});

// ─── Diagnostics honesty for an existing task on a relocated device ──────────

const buildHeaterDevice = (): MeteredPlanInputDevice & { thermalDirection: 'heating' } => withTemperatureDiscriminant(withBinaryDiscriminant(withFixtureResidualKw({ control: fixtureControlPosture({ controllable: true }), available: true, currentDrawKw: 0,
  id: 'heater-sub',
  expectedPowerKw: 1, expectedPowerSource: 'default',
  name: 'Cabin heater',
  commandableNow: true,
  objectiveSessionInactive: false, waitingForCarAssociation: false,
  boostSupported: false,
  boostRequested: false,
  hasStandingDemand: true,
  surplusTracking: false,
  confirmedNotDrawing: false,
  targets: [{ id: 'target_temperature', value: 55, unit: 'C', min: 0, max: 95, step: 0.5 }],
  binaryControl: { on: false },
  deviceType: 'temperature' as const,
  isEvCharger: false,
  isBatteryOrSolar: false,
  controlCapabilityId: 'onoff' as const,
  currentTemperature: 40,
  lastFreshDataMs: NOW_MS,
  thermalDirection: 'heating',
}))) as MeteredPlanInputDevice & { thermalDirection: 'heating' };

const buildDiagnosticsParams = (overrides: {
  devices: Array<MeteredPlanInputDevice & { thermalDirection: 'heating' }>;
  isDeviceInSubHome?: (deviceId: string) => boolean;
}) => ({
  powerLimits: capacityOnlyPowerLimits(TEST_PLANNING_CEILING_KW),
  hasSolarProduction: false,
  nowMs: NOW_MS,
  timeZone: 'UTC',
  devices: overrides.devices,
  getPrioritiesForDevices: createFixturePriorityQuery(overrides.devices),
  settings: objectiveRosterFor({
    objectivesByDeviceId: { 'heater-sub': heaterEntry },
  }),
  powerTracker: { lastTimestamp: NOW_MS },
  dailyBudgetSnapshot: null,
  buildPriceHorizon: () => [],
  priceOptimizationEnabled: true,
  activePlans: createEmptyActivePlans(),
  getStallClassification: noStallEvidence,
  hasObservedTask: () => false,
  isReservationSuppressed: noReservationSuppression,
  getDeliveredEnergyKWh: noDeliveredEnergy,
  resolveDeviceExclusion: (deviceId: string) => (
    overrides.isDeviceInSubHome?.(deviceId) === true ? 'sub_home' as const : null
  ),
});

describe('diagnostics: existing task whose device is in a sub-home', () => {
  it('resolves the dedicated objective_device_in_sub_home unknown code when the device is present', () => {
    const diagnostics = buildFixtureDiagnostics({
      ...buildDiagnosticsParams({
        devices: [buildHeaterDevice()],
        isDeviceInSubHome: (deviceId) => deviceId === 'heater-sub',
      }),
      settings: objectiveRosterFor({
        objectivesByDeviceId: { 'heater-sub': {
          ...heaterEntry, rescue: { limitLowerPriorityDevices: 'always' },
        } },
      }),
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].trajectory).toEqual({
      kind: 'unavailable',
      reasonCode: 'objective_device_in_sub_home',
    });
    expect(diagnostics[0].reasonCode).toBe('objective_device_in_sub_home');
    expect(buildDeferredObjectiveDebugPayload(diagnostics[0])).toMatchObject({
      rescueLimitMode: 'always', limitLowerPriorityApplied: false,
    });
  });

  it('beats the misleading objective_missing_device even when main-only planner scoping dropped the device', () => {
    const diagnostics = buildFixtureDiagnostics(buildDiagnosticsParams({
      devices: [],
      isDeviceInSubHome: () => true,
    }));
    expect(diagnostics[0].reasonCode).toBe('objective_device_in_sub_home');
  });

  it('without the predicate (no sub-homes) the diagnostic never carries the sub-home code', () => {
    const diagnostics = buildFixtureDiagnostics(buildDiagnosticsParams({
      devices: [buildHeaterDevice()],
    }));
    expect(diagnostics[0].reasonCode).not.toBe('objective_device_in_sub_home');
  });

  it('admission treats the sub-home diagnostic as inactive — the task never governs the device', () => {
    const devices = [buildHeaterDevice()];
    const diagnostics = buildFixtureDiagnostics(buildDiagnosticsParams({
      devices,
      isDeviceInSubHome: () => true,
    }));
    const decisions = applyDeferredObjectiveAdmission((diagnostics).map((diagnostic) => diagnostic.evaluation), devices);
    expect(decisions.get('heater-sub')?.kind).toBe('inactive');
  });
});

// ─── Settings-UI smart-task edit lane (its own validation path) ─────────────
//
// The settings-UI surface is edit-only (`gateEditableTask` requires an
// existing task) and applies the same public main-home membership predicate
// before calling the create engine. Cover it end-to-lane so a sub-home
// rejection reaches the editor typed, never collapsed into
// `invalid_candidate`, and no stale task update is attempted.
describe('settings-UI smart-task edit lane: sub-home rejection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('update rejects through the shared membership gate before calling the create engine', () => {
    const settings = new MockSettings();
    settings.set('capacity_limit_kw', 10);
    // Existing, enabled, future-deadline task — the device moved to a sub-home
    // AFTER creation, so the edit gate passes and the membership gate rejects.
    settings.set('deferred_objective.heater-sub', heaterEntry);
    const createDeferredObjective = vi.fn(() => ({ ok: true as const }));
    const homey = {
      app: {
        createDeferredObjective,
        readUserObjectiveStore: () => bindLegacyUserObjectiveRepository(settings),
        resolveSmartTaskHomeScope: (deviceId: string) => (
          deviceId === 'heater-sub' ? 'sub_home' : 'main'
        ),
      },
      clock: { getTimezone: () => 'UTC' },
      settings,
    } as never;
    const result = updateSettingsUiSmartTask({
      homey,
      body: { deviceId: 'heater-sub', kind: 'temperature', target: 65, readyByLocalTime: '17:00' },
    });
    expect(createDeferredObjective).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: 'device_in_sub_home' });
  });

  it('update rejects through the producer gate while Main ownership is unresolved', () => {
    const settings = new MockSettings();
    settings.set('capacity_limit_kw', 10);
    settings.set('deferred_objective.heater-sub', heaterEntry);
    const createDeferredObjective = vi.fn(() => ({ ok: true as const }));
    const ctx = createAppContextMock({
      homeMembership: {
        getHomeIdForDevice: () => 'main',
        isOwnershipReady: () => true,
        hasPendingOwnershipGeneration: () => false,
        isMainHomeActuationFenced: () => true,
        isDeviceZoneUnknown: () => false,
        getConfiguredMeterSources: () => ({ state: 'resolved', deviceIds: new Set() }),
      } as unknown as AppContext['homeMembership'],
    });
    const homey = {
      app: {
        createDeferredObjective,
        readUserObjectiveStore: () => bindLegacyUserObjectiveRepository(settings),
        resolveSmartTaskHomeScope: (deviceId: string) => resolveSmartTaskHomeScope(ctx, deviceId),
      },
      clock: { getTimezone: () => 'UTC' },
      settings,
    } as never;

    expect(updateSettingsUiSmartTask({
      homey,
      body: { deviceId: 'heater-sub', kind: 'temperature', target: 65, readyByLocalTime: '17:00' },
    })).toEqual({ ok: false, reason: 'unavailable' });
    expect(createDeferredObjective).not.toHaveBeenCalled();
  });
});

// ─── Membership predicate fail-safes ─────────────────────────────────────────
describe('smart-task membership and authority predicates', () => {
  const ctxWithHomeId = (
    homeId: unknown,
    fenced = false,
    meterDeviceIds = new Set<string>(),
  ) => createAppContextMock({
    homeMembership: {
      getHomeIdForDevice: () => homeId,
      isOwnershipReady: () => homeId !== null && homeId !== undefined,
      hasPendingOwnershipGeneration: () => false,
      isMainHomeActuationFenced: () => fenced,
      isDeviceZoneUnknown: () => false,
      getConfiguredMeterSources: () => ({
        state: 'resolved',
        deviceIds: meterDeviceIds,
      }),
    } as unknown as AppContext['homeMembership'],
  });

  it('keeps provisional membership distinct from authority', () => {
    expect(isSmartTaskDeviceInMainHome(ctxWithHomeId('main'), 'd1')).toBe(true);
    expect(isSmartTaskDeviceInMainHome(ctxWithHomeId('main', true), 'd1')).toBe(true);
    expect(hasMainHomeSmartTaskAuthority(ctxWithHomeId('main', true), 'd1')).toBe(false);
    expect(resolveSmartTaskHomeScope(ctxWithHomeId('main', true), 'd1')).toBe('unavailable');
    expect(isSmartTaskDeviceInMainHome(ctxWithHomeId(null), 'd1')).toBe(true);
    expect(readCreateSmartTaskCandidateDevices(ctxWithHomeId(null), () => null)).toEqual({ state: 'unavailable' });
    expect(isSmartTaskDeviceInMainHome(createAppContextMock({}), 'd1')).toBe(true);
    expect(hasMainHomeSmartTaskAuthority(createAppContextMock({}), 'd1')).toBe(false);
    expect(resolveSmartTaskHomeScope(createAppContextMock({}), 'd1')).toBe('unavailable');
    expect(isSmartTaskDeviceInMainHome(ctxWithHomeId('h_cabin'), 'd1')).toBe(false);
    expect(hasMainHomeSmartTaskAuthority(ctxWithHomeId('h_cabin'), 'd1')).toBe(false);
    expect(resolveSmartTaskHomeScope(ctxWithHomeId('h_cabin'), 'd1')).toBe('sub_home');
  });

  it('excludes a configured meter from smart-task authority and candidates', () => {
    const ctx = ctxWithHomeId('main', false, new Set(['meter-1']));
    ctx.latestTargetSnapshot.push(transportSnapshotFixture({
      available: true,
      id: 'meter-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Main meter',
      managed: true,
      measuredPowerKw: 0,
      // Planner input is projected from the Observer record, which reads the
      // capability list.
      targets: [],
    }));
    ctx.latestTargetSnapshot.push(transportSnapshotFixture({
      available: true,
      id: 'heater-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Hall heater',
      managed: true,
      measuredPowerKw: 0,
      // Planner input is projected from the Observer record, which reads the
      // capability list.
      targets: [],
    }));

    expect(resolveSmartTaskHomeScope(ctx, 'meter-1')).toBe('source_device');
    expect(hasMainHomeSmartTaskAuthority(ctx, 'meter-1')).toBe(false);
    expect(readCreateSmartTaskCandidateDevices(ctx, () => null)).toEqual({
      state: 'ready',
      devices: [expect.objectContaining({ id: 'heater-1', chargingPhaseControl: { kind: 'unsupported' } })],
    });
  });

  it('offers no smart task on a device held out of every home, and offers it again once placed', () => {
    let heldOut = true;
    const ctx = createAppContextMock({
      homeMembership: {
        getHomeIdForDevice: () => 'main',
        isOwnershipReady: () => true,
        hasPendingOwnershipGeneration: () => false,
        isMainHomeActuationFenced: () => false,
        isDeviceZoneUnknown: (deviceId: string) => heldOut && deviceId === 'heater-moved',
        getConfiguredMeterSources: () => ({ state: 'resolved', deviceIds: new Set<string>() }),
      } as unknown as AppContext['homeMembership'],
    });
    for (const [id, name] of [['heater-1', 'Hall heater'], ['heater-moved', 'Moved heater']] as const) {
      ctx.latestTargetSnapshot.push(transportSnapshotFixture({
        available: true,
        id,
        expectedPowerKw: 1, expectedPowerSource: 'default',
        name,
        managed: true,
        measuredPowerKw: 0,
        targets: [],
      }));
    }

    expect(isSmartTaskDeviceInMainHome(ctx, 'heater-moved')).toBe(true);
    expect(resolveSmartTaskHomeScope(ctx, 'heater-moved')).toBe('unavailable');
    expect(readCreateSmartTaskCandidateDevices(ctx, () => null)).toEqual({
      state: 'ready',
      devices: [expect.objectContaining({ id: 'heater-1' })],
    });

    heldOut = false;
    expect(resolveSmartTaskHomeScope(ctx, 'heater-moved')).toBe('main');
    expect(readCreateSmartTaskCandidateDevices(ctx, () => null)).toEqual({
      state: 'ready',
      devices: [expect.objectContaining({ id: 'heater-1' }), expect.objectContaining({ id: 'heater-moved' })],
    });
  });

  it('keeps authoritative source identity durable across sub-home membership and a Main collision fence', () => {
    expect(resolveSmartTaskHomeScope(
      ctxWithHomeId('h_cabin', false, new Set(['meter-1'])),
      'meter-1',
    )).toBe('source_device');
    expect(resolveSmartTaskHomeScope(
      ctxWithHomeId('main', true, new Set(['meter-1'])),
      'meter-1',
    )).toBe('source_device');
  });

  it.each(['authority', 'task'] as const)('keeps a Main held-back row visible with unavailable %s', (gap) => {
    const ctx = createAppContextMock({
      homeMembership: {
        getHomeIdForDevice: () => 'main',
        isOwnershipReady: () => true,
        hasPendingOwnershipGeneration: () => false,
        isMainHomeActuationFenced: () => gap === 'authority',
        isDeviceZoneUnknown: () => false,
        getConfiguredMeterSources: () => ({ state: 'resolved', deviceIds: new Set() }),
      } as unknown as AppContext['homeMembership'],
      latestTargetSnapshot: transportSnapshotFixtures([{
        available: true,
        id: 'd1',
        expectedPowerKw: 1, expectedPowerSource: 'default',
        name: 'Hall heater',
        targets: [],
        binaryControl: { on: false },
      }]),
      deviceDiagnosticsService: {
        getStarvedRescueEntries: () => [{
          deviceId: 'd1',
          starvation: { isStarved: true, accumulatedMs: 20 * 60_000 },
          intendedTarget: { kind: 'temperature', targetTemperatureC: 60 },
        }],
      } as unknown as AppContext['deviceDiagnosticsService'],
    });

    if (gap === 'task') vi.spyOn(ctx.readUserObjectiveStore(), 'readGoal').mockReturnValue({ state: 'unavailable' });
    expect(buildStarvedRescueDevices(ctx)).toEqual([
      expect.objectContaining({
        deviceId: 'd1',
        smartTaskHomeScope: 'unavailable',
      }),
    ]);
  });

  it('omits an active meter source from held-back rescue rows', () => {
    const ctx = ctxWithHomeId('main', false, new Set(['meter-1']));
    ctx.latestTargetSnapshot.push(transportSnapshotFixture({
      available: true,
      id: 'meter-1',
      expectedPowerKw: 1, expectedPowerSource: 'default',
      name: 'Whole-home meter',
      managed: true,
      targets: [],
      binaryControl: { on: false },
    }));
    ctx.deviceDiagnosticsService = {
      getStarvedRescueEntries: () => [{
        deviceId: 'meter-1',
        starvation: { isStarved: true, accumulatedMs: 20 * 60_000 },
        intendedTarget: { kind: 'temperature', targetTemperatureC: 60 },
      }],
    } as unknown as AppContext['deviceDiagnosticsService'];

    expect(buildStarvedRescueDevices(ctx)).toEqual([]);
  });
});

// ─── Terminal-release (lifecycle) lane: no wrong-meter actuation ─────────────
//
// The clock-driven deadline ending returns a cap-off device to its fallback
// posture via the transport. A device relocated to a sub-home is outside
// PELS's main-home control scope, so the terminal command must be suppressed
// and the task must end via the same immediate-disarm path as cap-on.
describe('handleDeferredDeadlineReached: sub-home device gets no terminal actuation', () => {
  const DEADLINE = 1_000_000;

  const buildLifecycleCtx = (
    homeIdForDevice: string,
    initiallyFenced = false,
    meterDeviceIds = new Set<string>(),
    capacityControlEnabled = false,
  ) => {
    const settingsStore = new Map<string, unknown>([
      ['deferred_objective.d1', {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 21,
        deadlineAtMs: DEADLINE,
      }],
    ]);
    const forgetDevice = vi.fn();
    const setCapability = vi.fn().mockResolvedValue(undefined);
    const applyDeviceTargets = vi.fn().mockResolvedValue(undefined);
    const pendingBinaryCommandStore = createPendingBinaryCommandStore({}, fixedConfirmationWindows);
    let fenced = initiallyFenced;
    let deviceOn = true;
    let lifecycleOwnsTarget = true;
    const convergeLifecycleFallback = vi.fn(() => ({ settled: !deviceOn }));
    const abandonLifecycleFallback = vi.fn(() => { lifecycleOwnsTarget = false; });
    const homey = {
      settings: {
        get: vi.fn((key: string) => settingsStore.get(key)),
        set: vi.fn((key: string, value: unknown) => { settingsStore.set(key, value); }),
        unset: vi.fn((key: string) => { settingsStore.delete(key); }),
        getKeys: vi.fn(() => [...settingsStore.keys()]),
        on: vi.fn(),
        off: vi.fn(),
      },
    } as unknown as AppContext['homey'];
    const ctx = createAppContextMock({
      homey,
      isCapacityControlEnabled: () => capacityControlEnabled,
      homeMembership: {
        getHomeIdForDevice: () => homeIdForDevice,
        isOwnershipReady: () => true,
        hasPendingOwnershipGeneration: () => false,
        isMainHomeActuationFenced: () => fenced,
        isDeviceZoneUnknown: () => false,
        getConfiguredMeterSources: () => ({
          state: 'resolved',
          deviceIds: meterDeviceIds,
        }),
      } as unknown as AppContext['homeMembership'],
      deviceManager: { setCapability, applyDeviceTargets } as unknown as AppContext['deviceManager'],
      planEngine: { pendingBinaryCommandStore } as unknown as AppContext['planEngine'],
      lifecycleFallback: { converge: convergeLifecycleFallback, abandon: abandonLifecycleFallback },
      deviceControlHelpers: {
        getLifecycleFallbackDevice: () => ({
          id: 'd1',
          name: 'Cabin heater',
          binaryAxis: {
            state: 'writable',
            descriptor: { controlCapabilityId: 'onoff' },
          },
          targetAxis: { state: 'unavailable' },
          stepAxis: { state: 'unavailable' },
        }),
      } as unknown as AppContext['deviceControlHelpers'],
      observer: observedDeviceReadsDouble(undefined, {
        getObservedState: () => ({
          id: 'd1',
          name: 'Cabin heater',
          available: true,
          binaryControl: { on: deviceOn },
          targets: [],
          measuredPowerKw: 0,
        }),
      }),
      // Present, available, metered, ON binary device — the exact fixture that
      // WOULD actuate a binary-off terminal release without the sub-home gate
      // (the control test below proves it).
      planService: {
        getOperatingMode: () => ({ mode: 'metered', generation: 0 }),
        getPlanDevices: () => [withBinaryDiscriminant(withFixtureResidualKw({ currentDrawKw: 0,
          id: 'd1',
          expectedPowerKw: 1, expectedPowerSource: 'default',
          name: 'Cabin heater',
          commandableNow: true,
          objectiveSessionInactive: false, waitingForCarAssociation: false,
          boostSupported: false,
          boostRequested: false,
          hasStandingDemand: true,
          surplusTracking: false,
          confirmedNotDrawing: false,
          available: true,
          control: fixtureControlPosture({ controllable: true }),
          controlCapabilityId: 'onoff',
          binaryControl: { on: deviceOn },
          targets: [],
          deviceType: 'onoff',
          isEvCharger: false,
          isBatteryOrSolar: false,
        })) as PlanInputDevice],
      } as unknown as AppContext['planService'],
      deferredObjectiveHoursRemainingTracker: { observe: vi.fn(), forgetDevice },
      deferredObjectiveActivePlanRecorder: {
        flushIfDirty: vi.fn(),
        clearForDevice: vi.fn(),
        getActivePlansSnapshot: () => ({ version: 2, plansByDeviceId: {} }),
      } as unknown as AppContext['deferredObjectiveActivePlanRecorder'],
    });
    return {
      ctx,
      settingsStore,
      forgetDevice,
      setCapability,
      applyDeviceTargets,
      pendingBinaryCommandStore,
      convergeLifecycleFallback,
      abandonLifecycleFallback,
      setFenced: (next: boolean) => { fenced = next; },
      setDeviceOn: (next: boolean) => { deviceOn = next; },
      ordinarySameTargetCanDispatch: () => !lifecycleOwnsTarget,
    };
  };

  // Lifecycle fallback dispatch is fire-and-forget, so actuation assertions
  // flush the microtask queue first.
  const settleActuation = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  it('control: a main-home device DOES receive the terminal release command', async () => {
    const h = buildLifecycleCtx('main');
    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 60_000);
    expect(h.convergeLifecycleFallback).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'binary_off',
      observed: expect.objectContaining({ id: 'd1' }),
    }));
  });

  it('abandons lifecycle ownership when capacity control becomes authoritative', () => {
    const h = buildLifecycleCtx('main', false, new Set(), true);

    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 60_000);

    expect(h.convergeLifecycleFallback).not.toHaveBeenCalled();
    expect(h.abandonLifecycleFallback).toHaveBeenCalledWith('d1');
  });

  it('disarms immediately when the fallback is nonretryable or already settled', () => {
    const h = buildLifecycleCtx('main');
    h.setDeviceOn(false);

    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 60_000);

    expect(h.convergeLifecycleFallback).toHaveReturnedWith({ settled: true });
    expect(h.abandonLifecycleFallback).toHaveBeenCalledWith('d1');
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(false);
    expect(h.forgetDevice).toHaveBeenCalledWith('d1');
  });

  it('a sub-home device gets NO device command and the task ends via the immediate disarm', async () => {
    const h = buildLifecycleCtx('h_cabin');
    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 60_000);
    await settleActuation();
    // No wrong-meter actuation of any kind.
    expect(h.setCapability).not.toHaveBeenCalled();
    expect(h.applyDeviceTargets).not.toHaveBeenCalled();
    // Honest existing ending: disarmed immediately (cap-on-style), status forgotten.
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(false);
    expect(h.forgetDevice).toHaveBeenCalledWith('d1');
  });

  it('a configured meter gets no terminal command and its stale task disarms immediately', async () => {
    const h = buildLifecycleCtx('main', false, new Set(['d1']));

    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 60_000);
    await settleActuation();

    expect(h.setCapability).not.toHaveBeenCalled();
    expect(h.applyDeviceTargets).not.toHaveBeenCalled();
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(false);
    expect(h.forgetDevice).toHaveBeenCalledWith('d1');
  });

  it('a configured meter still disarms without a command during a Main collision fence', async () => {
    const h = buildLifecycleCtx('main', true, new Set(['d1']));

    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 60_000);
    await settleActuation();

    expect(h.setCapability).not.toHaveBeenCalled();
    expect(h.applyDeviceTargets).not.toHaveBeenCalled();
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(false);
    expect(h.forgetDevice).toHaveBeenCalledWith('d1');
  });

  it('retains a Main task without writes during a transient fence and retries after recovery', async () => {
    const h = buildLifecycleCtx('main', true);

    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 60_000);
    await settleActuation();
    expect(h.setCapability).not.toHaveBeenCalled();
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(true);
    expect(h.forgetDevice).not.toHaveBeenCalled();
    // A global fence is not durable relocation and must not produce the
    // sub-home diagnostic predicate.
    expect(isSmartTaskDeviceInMainHome(h.ctx, 'd1')).toBe(true);
    expect(hasMainHomeSmartTaskAuthority(h.ctx, 'd1')).toBe(false);

    h.setFenced(false);
    handleDeferredDeadlineReached(
      h.ctx,
      'd1',
      DEADLINE,
      DEADLINE + 2 * 60_000,
    );
    await settleActuation();
    expect(h.convergeLifecycleFallback).toHaveBeenCalledTimes(1);
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(true);
    expect(h.forgetDevice).not.toHaveBeenCalled();

    // Once the next observation confirms the requested off posture, the next
    // pre-grace tick settles and disarms normally.
    h.setDeviceOn(false);
    handleDeferredDeadlineReached(
      h.ctx,
      'd1',
      DEADLINE,
      DEADLINE + 2.5 * 60_000,
    );
    await settleActuation();
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(false);
    expect(h.forgetDevice).toHaveBeenCalledWith('d1');
  });

  it('gives up on a fence that outlives the grace window instead of retrying forever', async () => {
    const h = buildLifecycleCtx('main', true);

    // Inside the 5 min grace the fence is assumed transient: keep the task.
    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 60_000);
    await settleActuation();
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(true);
    expect(h.forgetDevice).not.toHaveBeenCalled();

    // But a fence can also persist: a Main whole-home meter that is also a
    // meter area's meter holds it until the owner changes one of the two
    // selections. Without a grace bail the objective would stay enabled past
    // its deadline forever, never filing the run — unlike every sibling arm,
    // which gives up after the same grace. No actuation either way: the fence
    // exists precisely because a Main write cannot be trusted.
    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 6 * 60_000);
    await settleActuation();
    expect(h.setCapability).not.toHaveBeenCalled();
    expect(h.applyDeviceTargets).not.toHaveBeenCalled();
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(false);
    expect(h.forgetDevice).toHaveBeenCalledWith('d1');
  });

  it('deadline grace disarm abandons lifecycle ownership before ordinary same-target control resumes', () => {
    const h = buildLifecycleCtx('main');

    handleDeferredDeadlineReached(h.ctx, 'd1', DEADLINE, DEADLINE + 6 * 60_000);

    expect(h.convergeLifecycleFallback).toHaveBeenCalledTimes(1);
    expect(h.abandonLifecycleFallback).toHaveBeenCalledWith('d1');
    expect(h.ordinarySameTargetCanDispatch()).toBe(true);
    expect((h.settingsStore.get('deferred_objective.d1') as { enabled: boolean }).enabled).toBe(false);
  });
});

describe('decoration controller: resolveDeviceExclusion dep threading', () => {
  it('consults the resolver per task during decorate and leaves the task un-admitted', () => {
    const resolveDeviceExclusion = vi.fn(
      (deviceId: string) => (deviceId === 'heater-sub' ? 'sub_home' as const : null),
    );
    const controller = new DeferredObjectiveDecorationController({
      evSmartTaskSettings: () => undefined,
      prefersContinuousCharging: () => false,
      ...taskSourceDefaults,
      getChargingPhaseEnvelopes: () => new Map(),
      state: {
        allocationRoster: new TaskAllocationRoster(() => new Date()),
        currentPeriodNeedChecks: new CurrentPeriodNeedChecks(),
      },
      hasSolarProduction: () => false,
      getThermalDirection: () => 'heating',
      getPrioritiesForDevices: createFixturePriorityQuery(),
      getTimeZone: () => 'UTC',
      getPowerTracker: () => ({ lastTimestamp: NOW_MS }),
      getPriceOptimizationEnabled: () => true,
      buildPriceHorizon: () => [],
      getGrossBackgroundKwh: () => undefined,
      getCapacitySettings: () => capacityOnlyPowerLimits(10),
      resolveDeviceExclusion,
      getDeferredObjectiveActivePlans: createEmptyActivePlans,
      getStallClassification: noStallEvidence,
      hasObservedTask: () => false,
      isReservationSuppressed: noReservationSuppression,
      getDeliveredEnergyKWh: noDeliveredEnergy,
    }, () => objectiveRosterFor({
      objectivesByDeviceId: { 'heater-sub': heaterEntry },
    }), () => false);
    const bundle = controller.decorate({
      temperatureHolds: new Map(), storageDischargeObservations: new Map(), devices: [buildHeaterDevice()],
      dailyBudgetSnapshot: null,
      nowTs: NOW_MS,
    }, noBatteryEvStrategy);
    expect(resolveDeviceExclusion).toHaveBeenCalledWith('heater-sub');
    expect(bundle.decisionsByDeviceId.get('heater-sub')?.control).toBeUndefined();
    expect([...bundle.decisionsByDeviceId.values()].some(decision => decision.forceShed)).toBe(false);
  });
});
