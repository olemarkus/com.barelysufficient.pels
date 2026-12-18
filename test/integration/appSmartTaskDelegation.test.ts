import { readUserPlanView } from '../../setup/appInit/deferredRecorders';
import { bindLegacyUserObjectiveRepository } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { readHomeOperatingMode } from '../../lib/app/mainControlMode';
import { createEmptyActivePlans } from '../../lib/objectives/deferredObjectives/activePlanSettings';
import type MyApp from '../../app.ts';
import { partialDouble } from '../helpers/partialDouble';
import { createInertEnergyDelivery } from '../helpers/deferredObjectiveWiringFixtures';
/**
 * The smart-task surface `PelsApp` exposes to the widget host API and the
 * settings-UI handlers is a set of thin stubs delegating to two collaborators
 * (`lib/objectives/deferredObjectives/smartTaskRequests.ts` for write/preview lanes,
 * `setup/appSmartTaskPayloads.ts` for the read payloads). A stub wired to the
 * wrong collaborator, or to the wrong method, would compile and fail silently —
 * these assert each one reaches the intended body through the real app object.
 *
 * The deferred-objective recorders (the outward seam), plus preview-only boot
 * dependencies in the invariant tests, are stubbed; the app instance and both
 * collaborators are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetMockHomey } from '../mocks/homey';

import type {
  DeferredObjectiveActivePlansV2,
  DeferredObjectiveActivePlanV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  DeferredObjectivePlanHistoryRecord,
  DeferredObjectivePlanHistoryV7,
} from '../../packages/contracts/src/deferredObjectivePlanHistory';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { DeviceConfigurationStore } from '../../lib/device/deviceConfiguration';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';

const DEVICE_ID = 'dev-1';

const buildActivePlan = (): DeferredObjectiveActivePlanV1 => ({
  liveCompletion: { kind: 'unavailable' },
  deviceId: DEVICE_ID,
  deviceName: 'Connected 300',
  objectiveKind: 'temperature',
  targetValue: 65,
  deadlineAtMs: 5_000,
  startedAtMs: 1_000,
  pending: false,
  objectiveSignature: 'sig-1',
  original: null,
  latest: null,
});

const buildHistoryEntry = (
  overrides: Partial<DeferredObjectivePlanHistoryRecord> = {},
): DeferredObjectivePlanHistoryRecord => ({
  deliveryExplanation: { kind: 'legacy_unrecorded' },
  id: 'entry-1',
  deviceId: DEVICE_ID,
  targetValue: 65,
  deadlineAtMs: 5_000,
  startedAtMs: 1_000,
  finalizedAtMs: 4_000,
  startProgressValue: 40,
  finalProgressValue: 65,
  initialEnergyNeededKWh: 2,
  outcome: 'met',
  metAtMs: 3_900,
  usedDeadlineReserve: false,
  observedIntervals: [],
  discoveredFrom: 'observation',
  originalPlan: null,
  finalPlan: null,
  ...overrides,
});

const buildAppWithRecorders = (options: {
  activePlans?: DeferredObjectiveActivePlansV2;
  history?: DeferredObjectivePlanHistoryV7;
} = {}) => {
  const app = createApp();
  vi.spyOn(app, 'readUserObjectiveStore').mockReturnValue(bindLegacyUserObjectiveRepository(app.homey.settings));
  app.deviceManager = partialDouble<MyApp['deviceManager']>({
    getSnapshot: () => [],
    getSnapshotByDeviceId: () => undefined,
    isBatteryDevice: () => false,
    isSolarDevice: () => false,
    readHomeBatteryDevices: () => ({ status: 'resolved', deviceIds: new Set<string>() }),
    deviceConfigurationStore: new DeviceConfigurationStore(),
  });
  if (options.history) {
    Object.defineProperty(app, 'getDeviceSurfaces', {
      value: () => [{
        id: DEVICE_ID,
        name: 'Connected 300',
        deviceClass: 'thermostat',
        deviceType: 'temperature',
        targets: [],
        available: true,
        temperature: {
          currentTemperature: 50,
          target: { id: 'target_temperature', value: 65 },
        },
      }],
      configurable: true,
    });
  }
  app.deferredObjectiveActivePlanRecorder = partialDouble<MyApp['deferredObjectiveActivePlanRecorder']>({
    getActivePlansSnapshot: () => options.activePlans ?? createEmptyActivePlans(),
    getPlanningSnapshot: () => options.activePlans ?? createEmptyActivePlans(),
    getLiveReport: () => readUserPlanView(app, options.activePlans ?? createEmptyActivePlans())?.view,
  });
  app.deferredObjectivePlanHistoryRecorder = partialDouble<MyApp['deferredObjectivePlanHistoryRecorder']>({
    getHistorySnapshot: () => options.history as DeferredObjectivePlanHistoryV7,
    getUserHistoryEntries: () => options.history?.entries ?? [],
    getInProgressTrajectory: () => null,
    hasObservedTask: () => false,
  });
  app.deferredObjectiveEnergyDelivery = createInertEnergyDelivery();
  return app;
};

beforeEach(resetMockHomey);

afterEach(async () => {
  await cleanupApps();
});

describe('PelsApp smart-task delegation stubs', () => {
  it('routes getDeferredObjectiveActivePlansUiPayload to the payload assembler', () => {
    const app = buildAppWithRecorders({
      activePlans: { version: 2, plansByDeviceId: { [DEVICE_ID]: buildActivePlan() } },
    });
    app.homey.settings.set(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${DEVICE_ID}`, {
      kind: 'temperature', enabled: true, deadlineAtMs: 5000, enforcement: 'soft', targetTemperatureC: 65,
    });
    const payload = app.getDeferredObjectiveActivePlansUiPayload();
    // The resolved (unit-agnostic) view is the assembler's output, not the raw snapshot.
    expect(payload?.plansByDeviceId[DEVICE_ID]?.targetValue).toBe(65);
  });

  it('returns null from getDeferredObjectiveActivePlansUiPayload before the active-plan recorder exists', () => {
    const app = buildAppWithRecorders();
    app.deferredObjectiveActivePlanRecorder = undefined;
    expect(app.getDeferredObjectiveActivePlansUiPayload()).toBeNull();
  });

  it('routes getDeferredObjectivePlanHistoryUiPayload to the unbounded history payload', () => {
    const app = buildAppWithRecorders({
      history: {
        version: 7,
        entries: [buildHistoryEntry({ id: 'old', finalizedAtMs: 1_000 }), buildHistoryEntry({ id: 'new' })],
      },
    });
    const payload = app.getDeferredObjectivePlanHistoryUiPayload();
    expect(payload.entriesByDeviceId[DEVICE_ID].map((entry: { id: string }) => entry.id))
      .toEqual(['new', 'old']);
  });

  it('routes getDeferredObjectivePlanHistoryRecentUiPayload to the BOUNDED variant', () => {
    // The bounded stub must not resolve to the unbounded one: the stale entry
    // proves the `sinceMs` cutoff was actually applied.
    const app = buildAppWithRecorders({
      history: {
        version: 7,
        entries: [buildHistoryEntry({ id: 'stale', finalizedAtMs: 1_000 }), buildHistoryEntry({ id: 'recent' })],
      },
    });
    const payload = app.getDeferredObjectivePlanHistoryRecentUiPayload(3_000);
    expect(payload.entriesByDeviceId[DEVICE_ID].map((entry: { id: string }) => entry.id)).toEqual(['recent']);
  });

  it('routes hasDeferredObjectiveForDevice to the open-task store predicate', () => {
    // No objective is persisted for this device in the mock settings store.
    expect(buildAppWithRecorders().hasDeferredObjectiveForDevice(DEVICE_ID)).toBe(false);
  });
});

describe('AppSmartTaskApi boot-window invariants', () => {
  const wirePreviewDependencies = (
    app: ReturnType<typeof buildAppWithRecorders>,
  ): ReturnType<typeof buildAppWithRecorders> => Object.assign(app, {
    priceCoordinator: {
      getPriceUnitLabel: () => 'NOK/kWh',
      getPriceOptimizationEnabled: () => true,
      getNativeTaskPriceRevision: () => 'published',
    },
    dailyBudgetService: { getSnapshot: () => null },
    planService: { getOperatingMode: () => readHomeOperatingMode(app.homey.settings),
      getPlanDevices: () => [], getStallEvidence: () => undefined,
      readChargingPhaseEnvelopes: () => new Map() },
  });

  it('keeps a readable preparation entry out of user cancellation', () => {
    const app = buildAppWithRecorders();
    const key = `${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${DEVICE_ID}`;
    const deadlineAtMs = Date.now() + 60_000;
    const preparation = { scheduleId: 'morning', occurrenceKey: '2026-01-01|06:00', atMs: deadlineAtMs, mode: 'Home' };
    const entry = { kind: 'temperature', enabled: true, enforcement: 'soft',
      targetTemperatureC: 21, deadlineAtMs, preparation };
    app.homey.settings.set(key, entry);
    expect(app.cancelDeferredObjective(DEVICE_ID)).toEqual({ ok: false, reason: 'task_not_found' });
    expect(app.homey.settings.get(key)).toEqual(entry);
  });

  it.each(['deferredObjectiveActivePlanRecorder', 'deferredObjectivePlanHistoryRecorder'] as const)(
    'rejects writes as retryable unavailable while %s is not wired',
    (recorder) => {
      const app = buildAppWithRecorders();
      Object.assign(app, { [recorder]: undefined });
      const writes: string[] = [];
      app.homey.settings.on('set', (key: string) => writes.push(`set:${key}`));
      app.homey.settings.on('unset', (key: string) => writes.push(`unset:${key}`));
      const candidate = {
        kind: 'temperature' as const, enforcement: 'soft' as const,
        targetTemperatureC: 65, deadlineAtMs: Date.now() + 60_000,
      };
      expect(app.createDeferredObjective(DEVICE_ID, candidate)).toEqual({ ok: false, reason: 'unavailable' });
      expect(app.createNewDeferredObjective(DEVICE_ID, candidate)).toEqual({ ok: false, reason: 'unavailable' });
      expect(app.rescueDeviceWithBudgetExemption(DEVICE_ID, {
        ...candidate, rescue: { exemptFromBudget: 'always' },
      })).toEqual({ ok: false, reason: 'unavailable' });
      expect(app.cancelDeferredObjective(DEVICE_ID)).toEqual({ ok: false, reason: 'unavailable' });
      expect(writes).toEqual([]);
    },
  );

  // `AppContext` types `dailyBudgetService` optional while `PelsApp` declares it
  // definite, so the `?.getSnapshot() ?? null` that came across from `app.ts`
  // turned from vestigial into load-bearing on extraction. `getSnapshot()`
  // legitimately returns `null`, so defaulting would make "no daily budget" and
  // "service not wired yet" indistinguishable and let a preview quote an
  // estimate that silently ignores a configured budget. Per `setup/AGENTS.md`,
  // an extracted body re-asserts a boot-window invariant by throwing.
  //
  // The window is real: `startApp` runs `initPriceCoordinator` before
  // `initDailyBudgetService`. Reproduce exactly that — price coordinator wired,
  // daily budget not — so the assertion is proven on its own and not by whichever
  // sibling read the preview's object literal happens to evaluate first.
  it('throws instead of previewing against a defaulted daily-budget snapshot', () => {
    const app = buildAppWithRecorders();
    app.priceCoordinator = partialDouble<MyApp['priceCoordinator']>({
      getPriceUnitLabel: () => 'NOK/kWh',
      getPriceOptimizationEnabled: () => false,
    });
    expect(app.dailyBudgetService).toBeUndefined();
    expect(() => app.previewDeferredObjectivePlan(DEVICE_ID, {
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 65,
      deadlineAtMs: 5_000,
    })).toThrow(/DailyBudgetService must be initialized/);
  });

  it('previews a prices-only home before the daily budget service exists', () => {
    const app = wirePreviewDependencies(buildAppWithRecorders());
    app.homey.settings.set('main_power_control_mode', { mode: 'price_only', generation: 1 });
    const readMode = vi.spyOn(app.planService!, 'getOperatingMode');
    const readLive = vi.spyOn(app.deferredObjectiveActivePlanRecorder!, 'getLiveReport');
    Object.assign(app, { dailyBudgetService: undefined });
    const estimate = app.previewDeferredObjectivePlan(DEVICE_ID, {
      kind: 'temperature', enforcement: 'soft', targetTemperatureC: 65, deadlineAtMs: Date.now() + 5_000,
    });
    expect(readMode).toHaveBeenCalledTimes(1);
    expect(readLive).not.toHaveBeenCalled();
    expect(estimate).toMatchObject({ status: 'unavailable', unavailableReason: 'missing_device' });
  });

  it('returns settings unavailable for an unreadable mode with an otherwise readable objective store', () => {
    const app = wirePreviewDependencies(buildAppWithRecorders());
    app.homey.settings.set('main_power_control_mode', { mode: 'price_only' });
    const candidate = {
      kind: 'temperature' as const, enforcement: 'soft' as const,
      targetTemperatureC: 65, deadlineAtMs: Date.now() + 5_000,
    };
    expect(app.previewDeferredObjectivePlan(DEVICE_ID, candidate)).toMatchObject({
      status: 'unavailable', unavailableReason: 'settings_unavailable',
    });
    expect(app.createNewDeferredObjective(DEVICE_ID, candidate)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('does not run settings migration or write markers while previewing', () => {
    const app = wirePreviewDependencies(buildAppWithRecorders());
    app.homey.settings.set('unrelated_setting', true);
    const writes: string[] = [];
    app.homey.settings.on('set', (key: string) => writes.push(`set:${key}`));
    app.homey.settings.on('unset', (key: string) => writes.push(`unset:${key}`));

    const estimate = app.previewDeferredObjectivePlan(DEVICE_ID, {
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 65,
      deadlineAtMs: Date.now() + 5_000,
    });

    expect(estimate).toMatchObject({ status: 'unavailable', unavailableReason: 'missing_device' });
    expect(writes).toEqual([]);
  });

  it('throws instead of previewing without the live plan service', () => {
    const app = wirePreviewDependencies(buildAppWithRecorders());
    Object.assign(app, { planService: undefined });

    expect(() => app.previewDeferredObjectivePlan(DEVICE_ID, {
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 65,
      deadlineAtMs: Date.now() + 5_000,
    })).toThrow(/PlanService must be initialized/);
  });

  it('throws instead of previewing without the active-plan recorder', () => {
    const app = wirePreviewDependencies(buildAppWithRecorders());
    app.deferredObjectiveActivePlanRecorder = undefined;

    expect(() => app.previewDeferredObjectivePlan(DEVICE_ID, {
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 65,
      deadlineAtMs: Date.now() + 5_000,
    })).toThrow(/DeferredObjectiveActivePlanRecorder must be initialized/);
  });

  it('reports a missing active-plan recorder even when the roster read is unavailable', () => {
    const app = wirePreviewDependencies(buildAppWithRecorders());
    app.deferredObjectiveActivePlanRecorder = undefined;
    app.homey.settings.set(`deferred_objective.${DEVICE_ID}`, {
      enabled: true,
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 60,
      deadlineAtMs: Date.now() + 60_000,
    });
    app.homey.settings.getKeys = () => [];

    expect(() => app.previewDeferredObjectivePlan(DEVICE_ID, {
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 65,
      deadlineAtMs: Date.now() + 5_000,
    })).toThrow(/DeferredObjectiveActivePlanRecorder must be initialized/);
  });

  it('fails closed when the objective key list cannot be read', () => {
    const app = wirePreviewDependencies(buildAppWithRecorders());
    app.homey.settings.set(`deferred_objective.${DEVICE_ID}`, {
      enabled: true,
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 60,
      deadlineAtMs: Date.now() + 60_000,
    });
    app.homey.settings.getKeys = () => { throw new Error('sdk unavailable'); };
    const writes: string[] = [];
    app.homey.settings.on('set', (key: string) => writes.push(`set:${key}`));
    app.homey.settings.on('unset', (key: string) => writes.push(`unset:${key}`));

    const estimate = app.previewDeferredObjectivePlan(DEVICE_ID, {
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 65,
      deadlineAtMs: Date.now() + 5_000,
      rescue: {
        exemptFromBudget: 'always',
        limitLowerPriorityDevices: 'always',
        pauseLowerPriorityDevices: 'always',
      },
    });

    expect(estimate).toMatchObject({ status: 'unavailable', unavailableReason: 'settings_unavailable' });
    expect(estimate.grantedRescuePermissions).toBeUndefined();
    expect(writes).toEqual([]);
  });
});
