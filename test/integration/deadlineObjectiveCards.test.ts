import { bindLegacyUserObjectiveRepository } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { updateUserObjectivePermission } from '../../lib/objectives/deferredObjectives/objectiveWrite';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import type { DeferredObjectiveDeviceWriteDeps } from '../../lib/objectives/deferredObjectives/objectiveWrite';
import type { DeferredObjectiveSettingsEntry } from '../../packages/contracts/src/deferredObjectiveSettings';
import { inactiveTaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import { resolveObjectiveTargetValue } from '../../packages/shared-domain/src/deferredObjectiveValues';
import { resolveActivePlanFixtures } from '../helpers/activePlanFixtures';
import { createTestCapacityGuard } from '../helpers/createTestCapacityGuard';
import { registerDeadlineObjectiveCards } from '../../flowCards/deadlineObjectiveCards';
import {
  clearUserObjectiveForDevice,
  createDeferredObjectiveEndedBus,
  createDeferredObjectiveHoursRemainingBus,
  createDeferredObjectiveHoursRemainingTracker,
  createDeferredObjectivePlanRevisionBus,
  writeObjective,
  type DeferredObjectiveActivePlanRecorder,
  type DeferredObjectiveEndedBus,
  type DeferredObjectiveEndedEvent,
  type DeferredObjectiveHoursRemainingBus,
  type DeferredObjectiveHoursRemainingTracker,
  type DeferredObjectivePlanHistoryRecorder,
  type DeferredObjectivePlanRevisionWrittenEvent,
  type DeferredObjectivePlanRevisionBus,
  type DeferredObjectiveRoster,
} from '../../lib/objectives/deferredObjectives';
import { PER_DEVICE_OBJECTIVE_KEY_PREFIX } from '../../lib/utils/settingsKeys';
import type { DeferredObjectiveDiagnostic } from '../../lib/objectives/deferredObjectives/diagnosticsBridge';
import type {
  DeferredObjectiveActivePlanStatusV1,
  DeferredObjectiveActivePlanV1,
  DeferredObjectiveActivePlansV2,
  DeferredObjectiveActivePlanRevisionV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type { TargetDeviceSnapshot } from '../../packages/contracts/src/types';
import { resolveFixtureDescriptorIdentity } from '../utils/deviceSnapshotFixture';
import type { SmartTaskHomeScope } from '../../packages/contracts/src/smartTaskHomeScope';
import type { FlowCardDeps } from '../../flowCards/registerFlowCards';
import { readAllObjectives, readObjectiveForDeviceState } from '../../lib/objectives/deferredObjectives/objectiveStore';
import { goalRunFor } from '../../lib/objectives/deferredObjectives/goalRun';
import type { HeadroomForDeviceDecision } from '../../lib/plan/planHeadroomDevice';

// Fixed clock for deterministic deadlineAtMs assertions. 2026-01-01 05:00 UTC.
const MOCK_NOW_MS = Date.UTC(2026, 0, 1, 5, 0, 0);
const HH_MM_TO_UTC_MS = (hh: number, mm: number, dayOffset = 0): number => (
  Date.UTC(2026, 0, 1 + dayOffset, hh, mm, 0)
);

type CardListeners = {
  run?: (args: unknown, state?: unknown) => Promise<boolean> | boolean | void;
  autocomplete?: (query: string, args?: Record<string, unknown>) => Promise<Array<{ id: string; name: string }>> | Array<{ id: string; name: string }>;
  trigger: ReturnType<typeof vi.fn>;
};

type CardRegistry = Map<string, CardListeners>;

const buildCard = (registry: CardRegistry, id: string) => {
  const listeners: CardListeners = { trigger: vi.fn().mockResolvedValue(undefined) };
  registry.set(id, listeners);
  return {
    registerRunListener: (fn: CardListeners['run']) => { listeners.run = fn; },
    registerArgumentAutocompleteListener: (
      _arg: string,
      fn: CardListeners['autocomplete'],
    ) => { listeners.autocomplete = fn; },
    trigger: listeners.trigger,
  };
};

const createMockHomey = () => {
  const settings = new Map<string, unknown>();
  const actions: CardRegistry = new Map();
  const triggers: CardRegistry = new Map();
  const conditions: CardRegistry = new Map();
  const homey = {
    flow: {
      getActionCard: (id: string) => buildCard(actions, id),
      getTriggerCard: (id: string) => buildCard(triggers, id),
      getConditionCard: (id: string) => buildCard(conditions, id),
    },
    settings: {
      get: (key: string) => settings.get(key),
      set: (key: string, value: unknown) => { settings.set(key, value); },
      unset: (key: string) => { settings.delete(key); },
      getKeys: () => [...settings.keys()],
    },
  };
  return { homey, settings, actions, triggers, conditions };
};

// Per-device-key helpers. Objectives now live under `deferred_objective.<id>`.
const seedObjectives = (
  settings: Map<string, unknown>,
  byDeviceId: DeferredObjectiveRoster['objectivesByDeviceId'],
): void => {
  for (const [deviceId, entry] of Object.entries(byDeviceId)) {
    settings.set(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${deviceId}`, entry);
  }
};
const withoutGoalIdentity = (row: unknown): unknown => {
  if (!isUnknownRecord(row)) return row;
  const { goalIdentity: _identity, ...fields } = row;
  return fields;
};

const readObjective = (
  settings: Map<string, unknown>,
  deviceId: string,
): unknown => withoutGoalIdentity(settings.get(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}${deviceId}`));
const readObjectivesMap = (
  settings: Map<string, unknown>,
): DeferredObjectiveRoster['objectivesByDeviceId'] => {
  const out: DeferredObjectiveRoster['objectivesByDeviceId'] = {};
  for (const [key, value] of settings.entries()) {
    if (!key.startsWith(PER_DEVICE_OBJECTIVE_KEY_PREFIX)) continue;
    out[key.slice(PER_DEVICE_OBJECTIVE_KEY_PREFIX.length)] = withoutGoalIdentity(value) as never;
  }
  return out;
};

// The cards read the producer-resolved identity (`isEvCharger`), never the
// class, so a fixture's charger class is resolved the way the parse producer
// resolves it.
const buildDevice = (overrides: Partial<TargetDeviceSnapshot> & { id: string; name: string }): TargetDeviceSnapshot => {
  const fixture = { capabilities: [], targets: [], ...overrides };
  return { ...fixture, ...resolveFixtureDescriptorIdentity(fixture) } as TargetDeviceSnapshot;
};

const buildActivePlanRevision = (
  planStatus: DeferredObjectiveActivePlanStatusV1,
  overrides: Partial<DeferredObjectiveActivePlanRevisionV1> = {},
): DeferredObjectiveActivePlanRevisionV1 => ({
  revision: 1,
  revisedAtMs: MOCK_NOW_MS,
  computedFromPricesUpTo: null,
  reason: 'flow_card',
  hours: [],
  energyNeededKWh: 1,
  planStatus,
  ...overrides,
});

const buildActivePlan = (overrides: {
  deviceId?: string;
  deviceName?: string | null;
  planStatus?: DeferredObjectiveActivePlanStatusV1;
  pending?: boolean;
  latest?: DeferredObjectiveActivePlanRevisionV1 | null;
  deadlineAtMs?: number;
  pendingReason?: DeferredObjectiveActivePlanV1['pendingReason'];
  diagnosticReasonCode?: DeferredObjectiveActivePlanV1['diagnosticReasonCode'];
} = {}): DeferredObjectiveActivePlanV1 => {
  const deviceId = overrides.deviceId ?? 'heater-1';
  const pending = overrides.pending ?? false;
  const latest = overrides.latest ?? (pending ? null : buildActivePlanRevision(overrides.planStatus ?? 'on_track'));
  return {
    liveCompletion: { kind: 'unavailable' },
    deviceId,
    deviceName: overrides.deviceName ?? 'Boiler',
    objectiveKind: 'temperature',
    targetValue: 55,
    deadlineAtMs: overrides.deadlineAtMs ?? HH_MM_TO_UTC_MS(7, 0),
    startedAtMs: MOCK_NOW_MS,
    pending,
    ...(overrides.pendingReason !== undefined ? { pendingReason: overrides.pendingReason } : {}),
    ...(overrides.diagnosticReasonCode !== undefined
      ? { diagnosticReasonCode: overrides.diagnosticReasonCode }
      : {}),
    objectiveSignature: `${deviceId}:sig`,
    original: latest,
    latest,
  };
};

const buildActivePlans = (
  plans: DeferredObjectiveActivePlanV1[],
): DeferredObjectiveActivePlansV2 => ({
  version: 2,
  plansByDeviceId: Object.fromEntries(plans.map((plan) => [plan.deviceId, plan])),
});

const buildPlanRevisionEvent = (
  overrides: Omit<Partial<DeferredObjectivePlanRevisionWrittenEvent>, 'revision'> & {
    planStatus?: DeferredObjectiveActivePlanStatusV1;
    revision?: Partial<DeferredObjectiveActivePlanRevisionV1>;
  } = {},
): DeferredObjectivePlanRevisionWrittenEvent => {
  const {
    planStatus: eventPlanStatus,
    revision: revisionOverrides = {},
    ...eventOverrides
  } = overrides;
  const planStatus = eventPlanStatus ?? revisionOverrides.planStatus ?? 'on_track';
  const revision = buildActivePlanRevision(planStatus, {
    reason: 'schedule_revised',
    ...revisionOverrides,
    planStatus,
  });
  // `revision.reason` widens to `'pending' | DeferredObjectiveActivePlanRevisionReason`,
  // but this builder always produces a `revision_written` event (whose `reason`
  // excludes `'pending'`); assert the union member after construction.
  return {
    eventType: 'revision_written',
    deviceId: 'heater-1',
    deviceName: 'Boiler',
    objectiveKind: 'temperature',
    progressDirection: 'increasing',
    effectivePlanStatus: planStatus,
    reason: revision.reason,
    previousPlanStatus: 'on_track',
    previousWasPending: false,
    allocationChanged: false,
    projectedFinishAtMs: null,
    revision,
    ...eventOverrides,
  } as DeferredObjectivePlanRevisionWrittenEvent;
};

const buildHoursRemainingDiagnostic = (
  { deadlineAtMs, ...overrides }: Partial<DeferredObjectiveDiagnostic> & {
    deviceId: string;
    deadlineAtMs: number;
  },
): DeferredObjectiveDiagnostic => ({
  deviceName: 'Garage charger',
  objectiveId: `${overrides.deviceId}:ev_soc`,
  objectiveKind: 'ev_soc' as const,
  enforcement: 'soft' as const,
  trajectory: { kind: 'resolved', status: 'on_track' } as const,
  reasonCode: 'objective_progress_stale' as const,
  targetValue: 80,
  evaluation: inactiveTaskEvaluation(overrides.deviceId, deadlineAtMs, 80),
  currentValue: 60,
  deadlineLocalTime: '07:00',
  energyNeededKWh: 4,
  kWhPerUnitBanded: 0.2,
  rateConfidence: null,
  displayConfidence: null,
  kwhPerUnitSource: null,
  kwhPerUnitAcceptedSamples: 0,
  kwhPerUnitLastAcceptedAtMs: null,
  planningSpeedKw: 2,
  horizonBucketCount: 2,
  ...overrides,
} as DeferredObjectiveDiagnostic);

type MockRecorders = {
  activePlanRecorder: DeferredObjectiveActivePlanRecorder;
  planHistoryRecorder: DeferredObjectivePlanHistoryRecorder;
};

// Spyable stand-ins for the two recorders the device-scoped write ops notify.
// Only the methods `applyDeferredObjectiveChange` + the ops touch are stubbed.
const buildMockRecorders = (): MockRecorders => ({
  activePlanRecorder: {
    markPending: vi.fn(),
    clearForDevice: vi.fn(),
    flushIfDirty: vi.fn(),
    getActivePlansSnapshot: vi.fn(() => ({ version: 2, plansByDeviceId: {} })),
  } as unknown as DeferredObjectiveActivePlanRecorder,
  planHistoryRecorder: {
    finalizeForUserChange: vi.fn(),
    finalizeElapsedDeadline: vi.fn(),
    flushIfDirty: vi.fn(),
  } as unknown as DeferredObjectivePlanHistoryRecorder,
});

const buildDeps = (overrides: {
  snapshot: TargetDeviceSnapshot[];
  planRevisionBus?: DeferredObjectivePlanRevisionBus;
  endedBus?: DeferredObjectiveEndedBus;
  hoursRemainingBus?: DeferredObjectiveHoursRemainingBus;
  hoursRemainingTracker?: DeferredObjectiveHoursRemainingTracker;
  activePlans?: DeferredObjectiveActivePlansV2 | null;
  isDeviceInMainHome?: (deviceId: string) => boolean;
  hasMainHomeSmartTaskAuthority?: (deviceId: string) => boolean;
  resolveDeviceHomeScope?: (deviceId: string) => SmartTaskHomeScope;
  awaitingPreparation?: boolean;
  recorders?: MockRecorders;
  structuredError?: ReturnType<typeof vi.fn>;
}): { deps: FlowCardDeps; mock: ReturnType<typeof createMockHomey>; recorders: MockRecorders } => {
  const mock = createMockHomey();
  const recorders = overrides.recorders ?? buildMockRecorders();
  // Wire the device-scoped write ops over the mock homey settings + recorders,
  // exactly as appInit does in production — so the cards exercise the real
  // per-device-key write + notify/flush chokepoint.
  const buildWriteDeps = (): DeferredObjectiveDeviceWriteDeps => ({
    store: bindLegacyUserObjectiveRepository(
      mock.homey.settings, undefined, overrides.awaitingPreparation ? () => undefined : undefined,
    ),
    activePlanRecorder: recorders.activePlanRecorder,
    planHistoryRecorder: recorders.planHistoryRecorder,
    nowMs: MOCK_NOW_MS,
    hoursRemaining: overrides.hoursRemainingTracker ?? { forgetDevice: vi.fn() },
    validateUserGoal: (_deviceId, entry) => ({ accepted: true, entry }),
    readCurrentTaskEvaluation: (deviceId: string, objective: DeferredObjectiveSettingsEntry) => (
      inactiveTaskEvaluation(deviceId, objective.deadlineAtMs, resolveObjectiveTargetValue(objective))
    ),
    resolveDeviceHomeScope: overrides.resolveDeviceHomeScope ?? (() => 'main'),
  });
  const deps = {
    homey: mock.homey,
    structuredLog: undefined,
    resolveModeName: (mode: string) => mode,
    getAllModes: () => new Set<string>(),
    getCurrentOperatingMode: () => 'Home',
    handleOperatingModeChange: async () => {},
    getCurrentPriceLevel: () => 'unknown' as never,
    capacityGuard: createTestCapacityGuard({ homeId: 'main' }),
    recordPowerSample: async () => {},
    setCapacityLimit: () => {},
    getHeadroom: () => ({ kind: 'unmeasured' as const }),
    getSnapshot: async () => overrides.snapshot,
    refreshSnapshot: async () => {},
    getHomeyDevicesForFlow: async () => [],
    getHomeyDeviceForFlow: async () => undefined,
    reportFlowBackedCapability: () => ({ kind: 'noop', valueChanged: false, freshnessAdvanced: false }) as never,
    reportSteppedLoadActualStep: () => 'unchanged' as never,
    setExpectedOverride: () => false,
    storeFlowPriceData: () => ({ dateKey: '', storedCount: 0, missingHours: [] }),
    upsertDeferredObjectiveForDevice: ((deviceId, deviceName, entry) => (
      writeObjective(buildWriteDeps(), { intent: 'deadline', deviceId, deviceName, entry })
    )) satisfies FlowCardDeps['upsertDeferredObjectiveForDevice'],
    clearDeferredObjectiveForDevice: (params: Parameters<typeof clearUserObjectiveForDevice>[1]) => (
      clearUserObjectiveForDevice(buildWriteDeps(), params)
    ),
    evaluateHeadroomForDevice: vi.fn<() => HeadroomForDeviceDecision>(),
    getCombinedHourlyPrices: () => null,
    getTimeZone: () => 'UTC',
    getNow: () => new Date(MOCK_NOW_MS),
    getStructuredLogger: () => (
      overrides.structuredError ? { error: overrides.structuredError } : undefined
    ),
    // Production always wires these; a case that does not override them gets a
    // main-home device, and the authority check follows membership.
    isDeviceInMainHome: overrides.isDeviceInMainHome ?? (() => true),
    hasMainHomeSmartTaskAuthority: overrides.hasMainHomeSmartTaskAuthority
      ?? overrides.isDeviceInMainHome
      ?? (() => true),
    getDeferredObjectiveSettings: () => readAllObjectives(mock.homey.settings),
    updateUserObjectivePermission: ((id, key, mode) => (
      updateUserObjectivePermission(buildWriteDeps(), id, key, mode)
    )) satisfies FlowCardDeps['updateUserObjectivePermission'],
    getDeferredObjectiveActivePlans: () => {
      const plans = Object.prototype.hasOwnProperty.call(overrides, 'activePlans')
        ? overrides.activePlans
        : recorders.activePlanRecorder.getActivePlansSnapshot();
      return plans ? resolveActivePlanFixtures(plans.plansByDeviceId) : null;
    },
    deferredObjectivePlanRevisionBus: overrides.planRevisionBus ?? createDeferredObjectivePlanRevisionBus(),
    deferredObjectiveEndedBus: overrides.endedBus ?? createDeferredObjectiveEndedBus(),
    deferredObjectiveHoursRemainingBus: overrides.hoursRemainingBus ?? createDeferredObjectiveHoursRemainingBus(),
  } as unknown as FlowCardDeps;
  return { deps, mock, recorders };
};

describe('deadline objective flow cards', () => {
  it('writes a temperature objective entry on set_temperature_deadline', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_temperature_deadline')!;
    await card.run!({ device: 'heater-1', target_c: 55, ready_by: '07:00' });

    const storedMap = readObjectivesMap(mock.settings);
    expect(storedMap['heater-1']).toEqual({
      enabled: true,
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 55,
      deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
    });
  });

  it('rejects malformed ready_by values', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_temperature_deadline')!;
    await expect(card.run!({ device: 'heater-1', target_c: 55, ready_by: '7am' }))
      .rejects.toThrow(/HH:mm/);
  });

  it('uses the picker bounds when a device reports no setpoint limits', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_temperature_deadline')!;
    await expect(card.run!({ device: 'heater-1', target_c: 96, ready_by: '07:00' }))
      .rejects.toThrow(/between 5 and 95/);
    expect(readObjective(mock.settings, 'heater-1')).toBeUndefined();
  });

  it('rejects target temperatures outside the device capability bounds', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({
        id: 'heater-1',
        name: 'Boiler',
        deviceType: 'temperature',
        targets: [{ id: 'target_temperature', value: 50, min: 30, max: 75, step: 0.5 } as never],
      })],
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_temperature_deadline')!;
    await expect(card.run!({ device: 'heater-1', target_c: 90, ready_by: '07:00' }))
      .rejects.toThrow(/between 30 and 75/);
    await expect(card.run!({ device: 'heater-1', target_c: 60, ready_by: '07:00' }))
      .resolves.toBe(true);
  });

  it('rejects when device is not in the snapshot', async () => {
    const { deps, mock } = buildDeps({ snapshot: [] });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_temperature_deadline')!;
    await expect(card.run!({ device: 'missing-1', target_c: 55, ready_by: '07:00' }))
      .rejects.toThrow(/was not found/);
  });

  it('set_temperature_deadline THROWS (retryable) when the write refuses on an unreadable key list', async () => {
    // A key list that throws cannot confirm the device has no task, so the
    // write refuses. The card must throw so Homey surfaces a retryable failure
    // instead of reporting success while nothing persisted.
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    mock.homey.settings.getKeys = () => { throw new Error('settings unavailable'); };
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_temperature_deadline')!;
    await expect(card.run!({ device: 'heater-1', target_c: 55, ready_by: '07:00' }))
      .rejects.toThrow(/try again/i);
    expect(readObjective(mock.settings, 'heater-1')).toBeUndefined(); // nothing persisted
  });

  it('set_temperature_deadline durably rejects a device used as an electricity meter', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'meter-1', name: 'Whole-home meter', deviceType: 'temperature' })],
      resolveDeviceHomeScope: () => 'source_device',
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_temperature_deadline')!;
    await expect(card.run!({ device: 'meter-1', target_c: 55, ready_by: '07:00' }))
      .rejects.toThrow(/electricity meters/i);
    expect(readObjective(mock.settings, 'meter-1')).toBeUndefined();
  });

  it('clear_deadline removes a listed unreadable key when no preparation owns it', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    const key = `${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater-1`;
    mock.settings.set(key, undefined);
    registerDeadlineObjectiveCards(deps);
    await expect(mock.actions.get('clear_deadline')!.run!({ device: 'heater-1' })).resolves.toBe(true);
    expect(mock.settings.has(key)).toBe(false);
  });

  it('clear_deadline leaves an unreadable slot intact while preparation starts', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      awaitingPreparation: true,
    });
    mock.settings.set(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater-1`, undefined);
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('clear_deadline')!;
    await expect(card.run!({ device: 'heater-1' })).rejects.toThrow('The Smart task could not be read.');
    expect(mock.settings.has(`${PER_DEVICE_OBJECTIVE_KEY_PREFIX}heater-1`)).toBe(true);
  });

  it('keeps preparation tasks out of deadline conditions and clear actions', async () => {
    const preparation = {
      scheduleId: 'morning',
      occurrenceKey: '2026-01-01|07:00',
      atMs: HH_MM_TO_UTC_MS(7, 0),
      mode: 'Home',
    };
    const task: DeferredObjectiveSettingsEntry = {
      enabled: true, kind: 'temperature', enforcement: 'soft',
      targetTemperatureC: 21, deadlineAtMs: preparation.atMs,
    };
    const { deps, mock } = buildDeps({
      snapshot: [
        buildDevice({ id: 'heater-1', name: 'Office', deviceType: 'temperature' }),
        buildDevice({ id: 'heater-2', name: 'Kitchen', deviceType: 'temperature' }),
      ],
    });
    seedObjectives(mock.settings, { 'heater-1': { ...task, preparation }, 'heater-2': task });
    registerDeadlineObjectiveCards(deps);

    const device = { device: 'heater-1' };
    const clear = mock.actions.get('clear_deadline')!;
    expect(await mock.conditions.get('has_active_deadline')!.run!(device)).toBe(false);
    expect(await mock.conditions.get('deadline_status_is')!.run!({ ...device, status: 'waiting' })).toBe(false);
    expect(await clear.autocomplete!('')).toEqual([{ id: 'heater-2', name: 'Kitchen' }]);
    expect(await clear.run!(device)).toBe(true);
    expect(readObjective(mock.settings, 'heater-1')).toEqual({ ...task, preparation });
    expect(await clear.run!({ device: 'heater-2' })).toBe(true);
    expect(await clear.autocomplete!('')).toEqual([{ id: 'heater-2', name: 'Kitchen' }]);
  });

  it('writes an EV objective on set_ev_charge_deadline with normal task behavior', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Charger', deviceClass: 'evcharger' })],
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_ev_charge_deadline')!;
    await card.run!({
      device: { id: 'ev-1' },
      target_percent: 80,
      ready_by: '06:30',
    });
    const storedMap = readObjectivesMap(mock.settings);
    expect(storedMap['ev-1']).toEqual({
      enabled: true,
      kind: 'ev_soc',
      enforcement: 'soft',
      targetPercent: 80,
      deadlineAtMs: HH_MM_TO_UTC_MS(6, 30),
    });
  });

  it('preserves an existing departure preference on an EV deadline command', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Charger', deviceClass: 'evcharger' })],
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_ev_charge_deadline')!;
    await deps.upsertDeferredObjectiveForDevice('ev-1', 'Charger', {
      enabled: true, kind: 'ev_soc', enforcement: 'soft', targetPercent: 70,
      deadlineAtMs: HH_MM_TO_UTC_MS(6, 30), departureMode: 'latest',
    });
    await card.run!({ device: { id: 'ev-1' }, target_percent: 80, ready_by: '07:00' });
    expect(readObjective(mock.settings, 'ev-1')).toMatchObject({ departureMode: 'latest', targetPercent: 80 });
  });

  it('returns a retryable EV deadline write refusal on an unreadable key list', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Charger', deviceClass: 'evcharger' })],
    });
    mock.homey.settings.getKeys = () => { throw new Error('settings unavailable'); };
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_ev_charge_deadline')!;
    await expect(card.run!({ device: 'ev-1', target_percent: 80, ready_by: '07:00' }))
      .rejects.toThrow(/try again/i);
    expect(readObjective(mock.settings, 'ev-1')).toBeUndefined();
  });

  it('ignores any stray enforcement arg and persists soft enforcement', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Charger', deviceClass: 'evcharger' })],
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_ev_charge_deadline')!;
    // The action JSON no longer declares an `enforcement` arg, but a stray
    // value from a stale flow definition must not change the stored entry.
    await card.run!({
      device: { id: 'ev-1' },
      target_percent: 80,
      ready_by: '06:30',
      enforcement: { id: 'hard' },
    });
    const storedMap = readObjectivesMap(mock.settings);
    expect(storedMap['ev-1']?.enforcement).toBe('soft');
  });

  it('rejects set_ev_charge_deadline when the device is not in the snapshot', async () => {
    const { deps, mock } = buildDeps({ snapshot: [] });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_ev_charge_deadline')!;
    await expect(card.run!({
      device: 'missing-1',
      target_percent: 80,
      ready_by: '07:00',
    })).rejects.toThrow(/was not found/);
  });

  it('rejects set_ev_charge_deadline when the device is not an EV charger', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_ev_charge_deadline')!;
    await expect(card.run!({
      device: 'heater-1',
      target_percent: 80,
      ready_by: '07:00',
    })).rejects.toThrow(/not an EV charger/);
  });

  describe('set_energy_deadline', () => {
    // A relay-switched water heater: an on/off axis, no temperature, no battery,
    // and a live power reading, which is all an energy task needs.
    const relay = {
      ...buildDevice({ id: 'relay-1', name: 'Water heater relay', deviceType: 'onoff', binaryControllable: true }),
      measuredPowerKw: 0,
      measuredPowerIsDirectMeasurement: true,
    };
    const meterOnlyRelay = { ...relay, id: 'relay-2', measuredPowerIsDirectMeasurement: false };
    // A thermostat as the producer emits one: the observed temperature facet and
    // the setpoint it was admitted from, which is what makes it one.
    const boilerTarget = { id: 'target_temperature' as const, value: 60, unit: '°C' };
    const thermostat = {
      ...buildDevice({
        id: 'heater-1', name: 'Boiler', deviceType: 'temperature', binaryControllable: true,
        targets: [boilerTarget],
      }),
      temperature: { currentTemperature: 50, target: boilerTarget },
      measuredPowerKw: 0,
      measuredPowerIsDirectMeasurement: true,
    };
    const charger = { ...relay, id: 'ev-1', deviceClass: 'evcharger', isEvCharger: true };

    it('writes an energy objective for an on/off device with a live power reading', async () => {
      const { deps, mock } = buildDeps({ snapshot: [relay] });
      registerDeadlineObjectiveCards(deps);
      const card = mock.actions.get('set_energy_deadline')!;
      await card.run!({ device: { id: 'relay-1' }, target_kwh: 6, ready_by: '06:00' });
      expect(readObjectivesMap(mock.settings)['relay-1']).toEqual({
        enabled: true,
        kind: 'energy',
        enforcement: 'soft',
        targetEnergyKWh: 6,
        deadlineAtMs: HH_MM_TO_UTC_MS(6, 0),
      });
    });

    it.each([false, true])('creates an energy task on a charger with battery data=%s', async (hasBattery) => {
      const device = { ...charger, ...(hasBattery
        ? { stateOfCharge: stateOfChargeFixture({ percent: 80, carId: 'kia' }) } : {}) };
      const { deps, mock } = buildDeps({ snapshot: [device] });
      registerDeadlineObjectiveCards(deps);
      await mock.actions.get('set_ev_charge_deadline')!.run!({
        device: 'ev-1', target_percent: 90, ready_by: '06:00',
      });
      await mock.actions.get('set_energy_deadline')!.run!({
        device: 'ev-1', target_kwh: 20, ready_by: '06:00',
      });
      expect(readObjective(mock.settings, 'ev-1')).toEqual({
        enabled: true, kind: 'energy', enforcement: 'soft',
        targetEnergyKWh: 20, deadlineAtMs: HH_MM_TO_UTC_MS(6, 0),
      });
    });

    it('offers on/off devices and EV chargers with a live power reading', async () => {
      const { deps, mock } = buildDeps({ snapshot: [relay, meterOnlyRelay, thermostat, charger] });
      registerDeadlineObjectiveCards(deps);
      const options = await mock.actions.get('set_energy_deadline')!.autocomplete!('');
      expect(options.map((option) => option.id).sort()).toEqual(['ev-1', 'relay-1']);
    });

    it.each([
      ['a thermostat', thermostat],
      ['a charger reporting only a cumulative meter', { ...charger, measuredPowerIsDirectMeasurement: false }],
      ['a relay reporting only a cumulative meter', meterOnlyRelay],
    ])('refuses %s', async (_label, device) => {
      const { deps, mock } = buildDeps({ snapshot: [device] });
      registerDeadlineObjectiveCards(deps);
      await expect(mock.actions.get('set_energy_deadline')!.run!({
        device: device.id, target_kwh: 6, ready_by: '06:00',
      })).rejects.toThrow(/not an on\/off device or EV charger with a live power reading/);
      expect(readObjective(mock.settings, device.id)).toBeUndefined();
    });

    it("refuses an energy amount outside the card's range", async () => {
      const { deps, mock } = buildDeps({ snapshot: [relay] });
      registerDeadlineObjectiveCards(deps);
      await expect(mock.actions.get('set_energy_deadline')!.run!({
        device: 'relay-1', target_kwh: 500, ready_by: '06:00',
      })).rejects.toThrow(/Energy \(kWh\) must be between/);
    });
  });

  it('clear_deadline resets hours remaining after the clear persists', async () => {
    const hoursRemainingTracker = createDeferredObjectiveHoursRemainingTracker();
    const forgetHours = vi.spyOn(hoursRemainingTracker, 'forgetDevice');
    const { deps, mock } = buildDeps({
      hoursRemainingTracker,
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    await mock.actions.get('clear_deadline')!.run!({ device: 'heater-1' });
    expect(readObjective(mock.settings, 'heater-1')).toBeUndefined();
    expect(forgetHours).toHaveBeenCalledWith('heater-1');
  });

  it('notifies the recorders (replace + reseed) on a set_temperature_deadline update', async () => {
    const initial: DeferredObjectiveRoster = {
      objectivesByDeviceId: {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 55,
          deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
        },
      },
    };
    const { deps, mock, recorders } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    seedObjectives(mock.settings, initial.objectivesByDeviceId);
    registerDeadlineObjectiveCards(deps);
    await mock.actions.get('set_temperature_deadline')!.run!({
      device: 'heater-1', target_c: 60, ready_by: '08:00',
    });
    // The prior future-deadline run is finalized as replaced and a fresh
    // pending plan is seeded — the device-scoped op runs applyDeferredObjectiveChange.
    expect(recorders.planHistoryRecorder.finalizeForUserChange)
      .toHaveBeenCalledWith(
        'heater-1', MOCK_NOW_MS, 'replaced', expect.objectContaining({ completion: { kind: 'inactive' } }),
        initial.objectivesByDeviceId['heater-1'],
      );
    expect(recorders.activePlanRecorder.markPending).toHaveBeenCalledTimes(1);
    const storedMap = readObjectivesMap(mock.settings);
    expect(storedMap['heater-1']).toMatchObject({
      targetTemperatureC: 60,
      deadlineAtMs: HH_MM_TO_UTC_MS(8, 0),
    });
  });

  it('preserves a granted rescue permission when the deadline is updated', async () => {
    const initial: DeferredObjectiveRoster = {
      objectivesByDeviceId: {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 55,
          deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
          rescue: { exemptFromBudget: 'always' },
        },
      },
    };
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    seedObjectives(mock.settings, initial.objectivesByDeviceId);
    registerDeadlineObjectiveCards(deps);
    await mock.actions.get('set_temperature_deadline')!.run!({
      device: 'heater-1', target_c: 60, ready_by: '08:00',
    });
    const storedMap = readObjectivesMap(mock.settings);
    // The deadline/target update must not silently drop the standing rescue permission.
    expect(storedMap['heater-1']).toEqual({
      enabled: true,
      kind: 'temperature',
      enforcement: 'soft',
      targetTemperatureC: 60,
      deadlineAtMs: HH_MM_TO_UTC_MS(8, 0),
      rescue: { exemptFromBudget: 'always' },
    });
  });

  it('notifies the recorders (abandon + drop) on clear_deadline', async () => {
    const initial: DeferredObjectiveRoster = {
      objectivesByDeviceId: {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 55,
          deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
        },
      },
    };
    const { deps, mock, recorders } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    seedObjectives(mock.settings, initial.objectivesByDeviceId);
    registerDeadlineObjectiveCards(deps);
    await mock.actions.get('clear_deadline')!.run!({ device: 'heater-1' });
    // The prior future-deadline run is finalized as abandoned and the active
    // plan dropped — the device-scoped op runs applyDeferredObjectiveChange.
    expect(recorders.planHistoryRecorder.finalizeForUserChange)
      .toHaveBeenCalledWith(
        'heater-1', MOCK_NOW_MS, 'abandoned', expect.objectContaining({ completion: { kind: 'inactive' } }),
        initial.objectivesByDeviceId['heater-1'],
      );
    expect(recorders.activePlanRecorder.clearForDevice).toHaveBeenCalledWith('heater-1');
  });

  it('set_temperature_deadline is per-device-key: leaves a sibling device\'s key untouched', async () => {
    // Per-device-key storage: creating a task on heater-1 writes ONLY its own
    // key; a sibling task under its own key is structurally untouchable.
    const recorders = buildMockRecorders();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      recorders,
    });
    const sibling = {
      enabled: true, kind: 'ev_soc', enforcement: 'soft', targetPercent: 80,
      deadlineAtMs: MOCK_NOW_MS + 60_000,
    };
    seedObjectives(mock.settings, { 'other-1': sibling as never });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_temperature_deadline')!;
    await card.run!({ device: 'heater-1', target_c: 55, ready_by: '07:00' });
    // The new task is written; the sibling's key is byte-for-byte intact.
    expect(readObjective(mock.settings, 'heater-1')).toBeDefined();
    expect(readObjective(mock.settings, 'other-1')).toEqual(sibling);
    expect(recorders.activePlanRecorder.markPending).toHaveBeenCalled();
  });

  it('removes the entry on clear_deadline', async () => {
    const initial: DeferredObjectiveRoster = {
      objectivesByDeviceId: {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 55,
          deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
        },
      },
    };
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    seedObjectives(mock.settings, initial.objectivesByDeviceId);
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('clear_deadline')!;
    await card.run!({ device: 'heater-1' });
    const storedMap = readObjectivesMap(mock.settings);
    expect(storedMap).toEqual({});
  });

  it('temperature autocomplete excludes EV chargers', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [
        buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' }),
        buildDevice({ id: 'ev-1', name: 'Charger', deviceClass: 'evcharger' }),
      ],
    });
    registerDeadlineObjectiveCards(deps);
    const card = mock.actions.get('set_temperature_deadline')!;
    const options = await card.autocomplete!('') as Array<{ id: string }>;
    expect(options.map((opt) => opt.id)).toEqual(['heater-1']);
  });

  it('deadline_status_is matches at-risk as its own smart task status', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: buildActivePlans([buildActivePlan({ planStatus: 'at_risk' })]),
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    expect(await condition.run!({ device: 'heater-1', status: 'at_risk' })).toBe(true);
    expect(await condition.run!({ device: 'heater-1', status: 'on_track' })).toBe(false);
    expect(await condition.run!({ device: 'heater-1', status: 'unachievable' })).toBe(false);
  });

  it('reports device idle as the provisional Flow status and fires again when the task reopens', async () => {
    const idlePlan: DeferredObjectiveActivePlanV1 = {
      ...buildActivePlan({ planStatus: 'cannot_meet' }),
      objectiveKind: 'energy',
      targetValue: 6,
      liveCompletion: { kind: 'device_idle' },
    };
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: buildActivePlans([idlePlan]),
      planRevisionBus,
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true, kind: 'energy', enforcement: 'soft',
        targetEnergyKWh: 6, deadlineAtMs: idlePlan.deadlineAtMs,
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    expect(await condition.run!({ device: 'heater-1', status: 'device_idle' })).toBe(true);
    expect(await condition.run!({ device: 'heater-1', status: 'satisfied' })).toBe(false);

    const trigger = mock.triggers.get('deadline_status_changed')!;
    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: 'cannot_meet', planStatus: 'cannot_meet', effectivePlanStatus: 'device_idle',
    }));
    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: 'device_idle', planStatus: 'on_track',
    }));
    expect(trigger.trigger.mock.calls.map(([tokens]) => tokens.status)).toEqual(['device_idle', 'on_track']);
  });

  it('deadline_status_is reports waiting while a retained schedule needs a new plan', async () => {
    const retained = buildActivePlan({
      planStatus: 'on_track', diagnosticReasonCode: 'objective_waiting_for_plan',
    });
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: buildActivePlans([retained]),
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true, kind: 'temperature', enforcement: 'soft',
        targetTemperatureC: 55, deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    expect(retained.latest?.planStatus).toBe('on_track');
    expect(await condition.run!({ device: 'heater-1', status: 'waiting' })).toBe(true);
    expect(await condition.run!({ device: 'heater-1', status: 'on_track' })).toBe(false);
    expect(await condition.run!({ device: 'heater-1', status: 'at_risk' })).toBe(false);
  });

  it('deadline_status_is matches no public status for a committed task whose device moved to a separate meter', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: buildActivePlans([buildActivePlan({
        planStatus: 'on_track',
        diagnosticReasonCode: 'objective_device_in_sub_home',
      })]),
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    for (const status of ['waiting', 'on_track', 'at_risk', 'unachievable', 'satisfied']) {
      expect(await condition.run!({ device: 'heater-1', status })).toBe(false);
    }
  });

  it('deadline_status_is matches no public status for a committed task whose device is no longer managed', async () => {
    // The plan keeps its cached `on_track` revision until the deadline, so
    // without the exclusion guard a Flow keyed on "is On track" would keep
    // firing for a task PELS is neither planning nor actuating.
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: buildActivePlans([buildActivePlan({
        planStatus: 'on_track',
        diagnosticReasonCode: 'objective_device_unmanaged',
      })]),
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    for (const status of ['waiting', 'on_track', 'at_risk', 'unachievable', 'satisfied']) {
      expect(await condition.run!({ device: 'heater-1', status })).toBe(false);
    }
  });

  it('deadline_status_is rejects a stale on-track plan immediately when live membership is outside main', async () => {
    const isDeviceInMainHome = vi.fn(() => false);
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      // Deliberately stale: the recorder has not yet copied the separate-meter
      // diagnostic onto this otherwise settled on-track revision.
      activePlans: buildActivePlans([buildActivePlan({ planStatus: 'on_track' })]),
      isDeviceInMainHome,
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;

    expect(await condition.run!({ device: 'heater-1', status: 'on_track' })).toBe(false);
    expect(isDeviceInMainHome).toHaveBeenCalledWith('heater-1');
  });

  it('deadline_status_is preserves an existing status during a transient Main authority fence', async () => {
    const isDeviceInMainHome = vi.fn(() => true);
    const hasMainHomeSmartTaskAuthority = vi.fn(() => false);
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: buildActivePlans([buildActivePlan({ planStatus: 'on_track' })]),
      isDeviceInMainHome,
      hasMainHomeSmartTaskAuthority,
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;

    expect(await condition.run!({ device: 'heater-1', status: 'on_track' })).toBe(true);
    expect(isDeviceInMainHome).toHaveBeenCalledWith('heater-1');
    expect(hasMainHomeSmartTaskAuthority).not.toHaveBeenCalled();
  });

  it('deadline_status_is does not call a never-revised separate-meter task waiting', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: buildActivePlans([buildActivePlan({
        pending: true,
        pendingReason: 'device_in_sub_home',
        diagnosticReasonCode: 'objective_device_in_sub_home',
      })]),
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    expect(await condition.run!({ device: 'heater-1', status: 'waiting' })).toBe(false);
  });

  it.each([false, true])('deadline_status_is price pause preserves waiting only before a first plan (pending=%s)', async (pending) => {
    const paused = buildActivePlan({
      pending,
      planStatus: 'on_track',
      pendingReason: pending ? 'price_feature_disabled' : undefined,
      diagnosticReasonCode: 'objective_price_feature_disabled',
    });
    const activePlans = buildActivePlans([paused]);
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans,
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true, kind: 'temperature', enforcement: 'soft',
        targetTemperatureC: 55, deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    expect(await condition.run!({ device: 'heater-1', status: 'waiting' })).toBe(pending);
    for (const status of ['on_track', 'at_risk', 'unachievable', 'satisfied']) {
      expect(await condition.run!({ device: 'heater-1', status })).toBe(false);
    }
    // The task still exists while its saved schedule is not in force.
    expect(await mock.conditions.get('has_active_deadline')!.run!({ device: 'heater-1' })).toBe(true);
    if (!pending) {
      delete paused.diagnosticReasonCode;
      expect(await condition.run!({ device: 'heater-1', status: 'on_track' })).toBe(true);
    }
  });

  it('deadline_status_is returns true for waiting when a task has no status yet', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    seedObjectives(mock.settings, {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 55,
          deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
        },
      });
    expect(await condition.run!({ device: 'heater-1', status: 'waiting' })).toBe(true);
    expect(await condition.run!({ device: 'heater-1', status: 'pending_prices' })).toBe(true);
  });

  it('deadline_status_is returns false when active-plan state is unavailable', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: null,
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });

    expect(await condition.run!({ device: 'heater-1', status: 'waiting' })).toBe(false);
    expect(await condition.run!({ device: 'heater-1', status: 'on_track' })).toBe(false);
  });

  it('deadline_status_is maps compatibility status args to active smart task statuses', async () => {
    const activePlans = buildActivePlans([buildActivePlan({ planStatus: 'cannot_meet' })]);
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans,
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;

    expect(await condition.run!({ device: 'heater-1', status: 'unachievable' })).toBe(true);
    expect(await condition.run!({ device: 'heater-1', status: 'cannot_finish' })).toBe(true);
    expect(await condition.run!({ device: 'heater-1', status: 'missed' })).toBe(false);

    activePlans.plansByDeviceId['heater-1'] = buildActivePlan({ planStatus: 'satisfied' });
    expect(await condition.run!({ device: 'heater-1', status: 'satisfied' })).toBe(true);
    expect(await condition.run!({ device: 'heater-1', status: 'done' })).toBe(true);
  });

  // Backward-compat regression: the initial in-dev `deadline_status_is`
  // dropdown (2026-05-10 → 2026-05-12, never shipped to a published release —
  // v2.7.0 bumped 2026-05-16) exposed 'none' to mean "no active smart task".
  // The `isLegacyNoneStatusMatch` guard keeps any flows carrying that id
  // working — both pre-release test installs from that window and flows that
  // were hand-edited at the JSON level (Homey allows it for advanced users).
  it('deadline_status_is accepts legacy none id as "no active task" from initial release', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;

        expect(await condition.run!({ device: 'heater-1', status: 'none' })).toBe(true);

    seedObjectives(mock.settings, {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 55,
          deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
        },
      });
    expect(await condition.run!({ device: 'heater-1', status: 'none' })).toBe(false);
  });

  it('deadline_status_is returns false for completely unknown status ids', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: buildActivePlans([buildActivePlan({ planStatus: 'on_track' })]),
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    expect(await condition.run!({ device: 'heater-1', status: 'missed' })).toBe(false);
    expect(await condition.run!({ device: 'heater-1', status: 'unknown_future_id' })).toBe(false);
    expect(await condition.run!({ device: 'heater-1', status: '' })).toBe(false);
  });

  it('publishes status_changed from settled active-plan revision events', async () => {
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      planRevisionBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_status_changed')!;

    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: 'on_track',
      planStatus: 'at_risk',
    }));
    expect(trigger.trigger).toHaveBeenCalledTimes(1);
    const [tokens, state] = trigger.trigger.mock.calls[0]!;
    expect(tokens).toEqual({
      device_name: 'Boiler',
      status: 'at_risk',
    });
    expect(state).toEqual({ deviceId: 'heater-1' });
    expect(await trigger.run!({ device: 'heater-1' }, state)).toBe(true);
    expect(await trigger.run!({ device: 'heater-2' }, state)).toBe(false);

    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: 'at_risk',
      planStatus: 'on_track',
    }));
    expect(trigger.trigger).toHaveBeenCalledTimes(2);
    expect(trigger.trigger.mock.calls[1]![0]).toEqual({
      device_name: 'Boiler',
      status: 'on_track',
    });

    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: 'on_track',
      planStatus: 'cannot_meet',
    }));
    expect(trigger.trigger).toHaveBeenCalledTimes(3);
    expect(trigger.trigger.mock.calls[2]![0]).toEqual({
      device_name: 'Boiler',
      status: 'unachievable',
    });
  });

  it('publishes status_changed when a pending task receives its first settled plan', () => {
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      planRevisionBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_status_changed')!;

    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: null,
      previousWasPending: true,
      planStatus: 'on_track',
    }));

    expect(trigger.trigger).toHaveBeenCalledTimes(1);
    const [tokens, state] = trigger.trigger.mock.calls[0]!;
    expect(tokens).toEqual({
      device_name: 'Boiler',
      status: 'on_track',
    });
    expect(state).toEqual({ deviceId: 'heater-1' });
  });

  it('fires for a live off-hold overlay, whose revision status never changes', async () => {
    // The overlay deliberately leaves the settled `planStatus` alone so it
    // recovers the moment the device is switched back on — which means no
    // revision is written, and the revision bus is all this trigger listens to.
    // Reading `revision.planStatus` here would leave the automation on On track
    // while every screen showed At risk.
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      planRevisionBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_status_changed')!;

    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: 'on_track',
      planStatus: 'on_track',
      effectivePlanStatus: 'at_risk',
    }));
    expect(trigger.trigger).toHaveBeenCalledTimes(1);
    expect(trigger.trigger.mock.calls[0]![0]).toEqual({
      device_name: 'Boiler',
      status: 'at_risk',
    });

    // ...and again on the way back, when the user turns the device on.
    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: 'at_risk',
      planStatus: 'on_track',
    }));
    expect(trigger.trigger).toHaveBeenCalledTimes(2);
    expect(trigger.trigger.mock.calls[1]![0]).toEqual({
      device_name: 'Boiler',
      status: 'on_track',
    });
  });

  it('publishes waiting when a settled task is replaced by a pending plan', () => {
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      planRevisionBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_status_changed')!;

    planRevisionBus.publish({
      eventType: 'pending_written',
      deviceId: 'heater-1',
      deviceName: 'Boiler',
      objectiveKind: 'temperature',
      reason: 'pending',
      previousPlanStatus: 'on_track',
      previousWasPending: false,
      allocationChanged: false,
      projectedFinishAtMs: null,
      revision: null,
    });

    expect(trigger.trigger).toHaveBeenCalledTimes(1);
    const [tokens, state] = trigger.trigger.mock.calls[0]!;
    expect(tokens).toEqual({
      device_name: 'Boiler',
      status: 'waiting',
    });
    expect(state).toEqual({ deviceId: 'heater-1' });
  });

  it('does not fire on the first settled revision of a freshly discovered task', () => {
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      planRevisionBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_status_changed')!;

    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: null,
      previousWasPending: false,
      planStatus: 'on_track',
    }));
    expect(trigger.trigger).not.toHaveBeenCalled();

    // Subsequent settled status change now has prior public status.
    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: 'on_track',
      planStatus: 'at_risk',
    }));
    expect(trigger.trigger).toHaveBeenCalledTimes(1);
  });

  it('does not fire when settled raw statuses map to the same public status', () => {
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      planRevisionBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_status_changed')!;

    planRevisionBus.publish(buildPlanRevisionEvent({
      previousPlanStatus: 'cannot_meet',
      planStatus: 'invalid',
    }));
    expect(trigger.trigger).not.toHaveBeenCalled();
  });

  it('deadline_status_is uses settled active-plan status', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans: buildActivePlans([buildActivePlan({ planStatus: 'on_track' })]),
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    expect(await condition.run!({ device: 'heater-1', status: 'on_track' })).toBe(true);
    expect(await condition.run!({ device: 'heater-1', status: 'at_risk' })).toBe(false);
  });

  it('deadline_status_is returns false after the smart-task deadline has passed', async () => {
    const activePlans = buildActivePlans([buildActivePlan({
      planStatus: 'at_risk',
      deadlineAtMs: HH_MM_TO_UTC_MS(4, 0),
    })]);
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      activePlans,
    });
    seedObjectives(mock.settings, {
      'heater-1': {
        enabled: true,
        kind: 'temperature',
        enforcement: 'soft',
        targetTemperatureC: 55,
        deadlineAtMs: HH_MM_TO_UTC_MS(4, 0),
      },
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('deadline_status_is')!;
    expect(await condition.run!({ device: 'heater-1', status: 'at_risk' })).toBe(false);
    expect(await condition.run!({ device: 'heater-1', status: 'waiting' })).toBe(false);

    delete activePlans.plansByDeviceId['heater-1'];
    expect(await condition.run!({ device: 'heater-1', status: 'waiting' })).toBe(false);
  });

  it('publishes deadline_ended with stable outcome and numeric shortfall', async () => {
    const endedBus = createDeferredObjectiveEndedBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      endedBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_ended')!;

    const missedEvent: DeferredObjectiveEndedEvent = {
      deviceId: 'heater-1',
      deviceName: 'Boiler',
      objectiveKind: 'temperature',
      outcome: 'missed',
      targetValue: 55,
      deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      finalizedAtMs: HH_MM_TO_UTC_MS(7, 1),
      metAtMs: null,
      finalProgressValue: 50,
    };
    endedBus.publish(missedEvent);

    expect(trigger.trigger).toHaveBeenCalledTimes(1);
    const [tokens, state] = trigger.trigger.mock.calls[0]!;
    expect(tokens).toEqual({
      device_name: 'Boiler',
      outcome: 'missed',
      shortfall: 5,
      shortfall_known: true,
    });
    expect(state).toEqual({ deviceId: 'heater-1' });
    expect(await trigger.run!({ device: 'heater-1' }, state)).toBe(true);
    expect(await trigger.run!({ device: 'heater-2' }, state)).toBe(false);

    // Succeeded zeroes the shortfall.
    endedBus.publish({
      ...missedEvent,
      outcome: 'succeeded',
      metAtMs: HH_MM_TO_UTC_MS(6, 30),
      finalProgressValue: 55,
    });
    expect(trigger.trigger).toHaveBeenCalledTimes(2);
    expect(trigger.trigger.mock.calls[1]![0]).toEqual({
      device_name: 'Boiler',
      outcome: 'succeeded',
      shortfall: 0,
      shortfall_known: true,
    });
  });

  it('publishes deadline_ended with shortfall_known=false when the device-side delta is unobservable', async () => {
    const endedBus = createDeferredObjectiveEndedBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
      endedBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_ended')!;

    // Missed outcome with no `finalProgressC` sample — the SDK forces a
    // numeric 0 fallback, so `shortfall_known` must signal "unknown".
    endedBus.publish({
      deviceId: 'heater-1',
      deviceName: 'Boiler',
      objectiveKind: 'temperature',
      outcome: 'missed',
      targetValue: 55,
      deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      finalizedAtMs: HH_MM_TO_UTC_MS(7, 1),
      metAtMs: null,
      finalProgressValue: null,
    });
    expect(trigger.trigger).toHaveBeenCalledTimes(1);
    expect(trigger.trigger.mock.calls[0]![0]).toEqual({
      device_name: 'Boiler',
      outcome: 'missed',
      shortfall: 0,
      shortfall_known: false,
    });

    // Abandoned outcome on an EV charger with both target and final-progress
    // samples present — delta is observable, so `shortfall_known` is true.
    endedBus.publish({
      deviceId: 'heater-1',
      deviceName: 'Boiler',
      objectiveKind: 'ev_soc',
      outcome: 'abandoned',
      targetValue: 80,
      deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
      finalizedAtMs: HH_MM_TO_UTC_MS(7, 1),
      metAtMs: null,
      finalProgressValue: 73,
    });
    expect(trigger.trigger).toHaveBeenCalledTimes(2);
    expect(trigger.trigger.mock.calls[1]![0]).toEqual({
      device_name: 'Boiler',
      outcome: 'abandoned',
      shortfall: 7,
      shortfall_known: true,
    });
  });

  it('publishes deadline_plan_changed with kWh, charge hours and projected finish tokens', async () => {
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      planRevisionBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_plan_changed')!;

    const hourStartA = Date.UTC(2026, 0, 1, 1, 0, 0);
    const hourStartB = Date.UTC(2026, 0, 1, 2, 0, 0);
    const hourStartC = Date.UTC(2026, 0, 1, 5, 0, 0);
    // Last bucket fills 36 minutes of its hour (1.5 of 2.5 kWh capacity), so
    // projected finish lands at 05:36 — the producer already resolved the ms.
    const projectedFinishAtMs = hourStartC + Math.round((1.5 / 2.5) * 3600000);
    planRevisionBus.publish({
      eventType: 'revision_written',
      effectivePlanStatus: 'on_track',
      deviceId: 'ev-1',
      deviceName: 'Garage charger',
      objectiveKind: 'ev_soc',
      progressDirection: 'increasing',
      reason: 'prices_revised',
      previousPlanStatus: 'on_track',
      previousWasPending: false,
      allocationChanged: true,
      projectedFinishAtMs,
      revision: {
        revision: 2,
        revisedAtMs: hourStartA,
        computedFromPricesUpTo: hourStartC + 3600000,
        reason: 'prices_revised',
        planStatus: 'on_track',
        energyNeededKWh: 6.5,
        hours: [
          { startsAtMs: hourStartA, endsAtMs: (hourStartA) + 3_600_000, plannedKWh: 2.5 },
          { startsAtMs: hourStartB, endsAtMs: (hourStartB) + 3_600_000, plannedKWh: 2.5 },
          { startsAtMs: hourStartC, endsAtMs: (hourStartC) + 3_600_000, plannedKWh: 1.5 },
        ],
      },
    });

    expect(trigger.trigger).toHaveBeenCalledTimes(1);
    const [tokens, state] = trigger.trigger.mock.calls[0]!;
    expect(tokens).toEqual({
      device_name: 'Garage charger',
      remaining_kwh: 6.5,
      planned_hours: 3,
      projected_finish_local_time: '05:36',
    });
    expect(state).toEqual({ deviceId: 'ev-1' });
    expect(await trigger.run!({ device: 'ev-1' }, state)).toBe(true);
    expect(await trigger.run!({ device: 'ev-2' }, state)).toBe(false);

    // allocationChanged === false should not fire the trigger.
    planRevisionBus.publish({
      eventType: 'revision_written',
      effectivePlanStatus: 'on_track',
      deviceId: 'ev-1',
      deviceName: 'Garage charger',
      objectiveKind: 'ev_soc',
      progressDirection: 'increasing',
      reason: 'rate_refined',
      previousPlanStatus: 'on_track',
      previousWasPending: false,
      allocationChanged: false,
      projectedFinishAtMs,
      revision: {
        revision: 3,
        revisedAtMs: hourStartA,
        computedFromPricesUpTo: hourStartC + 3600000,
        reason: 'rate_refined',
        planStatus: 'on_track',
        energyNeededKWh: 6.5,
        hours: [
          { startsAtMs: hourStartA, endsAtMs: (hourStartA) + 3_600_000, plannedKWh: 2.5 },
          { startsAtMs: hourStartB, endsAtMs: (hourStartB) + 3_600_000, plannedKWh: 2.5 },
          { startsAtMs: hourStartC, endsAtMs: (hourStartC) + 3_600_000, plannedKWh: 1.5 },
        ],
      },
    });
    expect(trigger.trigger).toHaveBeenCalledTimes(1);
  });

  it('emits fractional planned_hours for native quarter-hour bookings', () => {
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({ snapshot: [], planRevisionBus });
    registerDeadlineObjectiveCards(deps);
    const startsAtMs = MOCK_NOW_MS;
    planRevisionBus.publish(buildPlanRevisionEvent({
      allocationChanged: true,
      revision: {
        hours: [
          { startsAtMs, endsAtMs: startsAtMs + 900_000, plannedKWh: 0.5 },
          { startsAtMs: startsAtMs + 1_800_000, endsAtMs: startsAtMs + 2_700_000, plannedKWh: 0.5 },
          { startsAtMs: startsAtMs + 2_700_000, endsAtMs: startsAtMs + 3_600_000, plannedKWh: 0 },
        ],
      },
    }));
    expect(mock.triggers.get('deadline_plan_changed')!.trigger).toHaveBeenCalledWith(
      expect.objectContaining({ planned_hours: 0.5 }),
      expect.any(Object),
    );
  });

  it('emits planned_hours that drops as the schedule shrinks', async () => {
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      planRevisionBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_plan_changed')!;
    const hourStartA = Date.UTC(2026, 0, 1, 1, 0, 0);
    const hourStartB = Date.UTC(2026, 0, 1, 2, 0, 0);
    const hourStartC = Date.UTC(2026, 0, 1, 5, 0, 0);

    // First revision: 3 planned hours.
    planRevisionBus.publish({
      eventType: 'revision_written',
      effectivePlanStatus: 'on_track',
      deviceId: 'ev-1',
      deviceName: 'Garage charger',
      objectiveKind: 'ev_soc',
      progressDirection: 'increasing',
      reason: 'prices_revised',
      previousPlanStatus: 'on_track',
      previousWasPending: false,
      allocationChanged: true,
      projectedFinishAtMs: hourStartC,
      revision: {
        revision: 1,
        revisedAtMs: hourStartA,
        computedFromPricesUpTo: hourStartC + 3600000,
        reason: 'prices_revised',
        planStatus: 'on_track',
        energyNeededKWh: 5.0,
        hours: [
          { startsAtMs: hourStartA, endsAtMs: (hourStartA) + 3_600_000, plannedKWh: 2.0 },
          { startsAtMs: hourStartB, endsAtMs: (hourStartB) + 3_600_000, plannedKWh: 2.0 },
          { startsAtMs: hourStartC, endsAtMs: (hourStartC) + 3_600_000, plannedKWh: 1.0 },
        ],
      },
    });
    expect(trigger.trigger.mock.calls[0]![0]).toMatchObject({ planned_hours: 3 });

    // Later revision: schedule shrunk to a single remaining hour. The token
    // must reflect the current schedule rather than the historic peak.
    planRevisionBus.publish({
      eventType: 'revision_written',
      effectivePlanStatus: 'on_track',
      deviceId: 'ev-1',
      deviceName: 'Garage charger',
      objectiveKind: 'ev_soc',
      progressDirection: 'increasing',
      reason: 'prices_revised',
      previousPlanStatus: 'on_track',
      previousWasPending: false,
      allocationChanged: true,
      projectedFinishAtMs: hourStartC,
      revision: {
        revision: 2,
        revisedAtMs: hourStartC,
        computedFromPricesUpTo: hourStartC + 3600000,
        reason: 'prices_revised',
        planStatus: 'on_track',
        energyNeededKWh: 1.0,
        hours: [
          { startsAtMs: hourStartC, endsAtMs: (hourStartC) + 3_600_000, plannedKWh: 1.0 },
        ],
      },
    });
    expect(trigger.trigger.mock.calls[1]![0]).toMatchObject({ planned_hours: 1 });
  });

  it('swallows token-build errors so a bad plan-revision event cannot crash the publisher', () => {
    const planRevisionBus = createDeferredObjectivePlanRevisionBus();
    const structuredError = vi.fn();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      planRevisionBus,
      structuredError,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('deadline_plan_changed')!;

    expect(() => planRevisionBus.publish({
      eventType: 'revision_written',
      effectivePlanStatus: 'on_track',
      deviceId: 'ev-1',
      deviceName: 'Garage charger',
      objectiveKind: 'ev_soc',
      progressDirection: 'increasing',
      reason: 'prices_revised',
      previousPlanStatus: null,
      previousWasPending: false,
      allocationChanged: true,
      // Force buildSmartTaskPlanChangedTokens to throw by giving it a malformed revision.
      projectedFinishAtMs: 0,
      revision: null as unknown as never,
    })).not.toThrow();
    expect(trigger.trigger).not.toHaveBeenCalled();
    expect(structuredError).toHaveBeenCalledWith(expect.objectContaining({
      event: 'deadline_plan_changed_tokens_build_failed',
      deviceId: 'ev-1',
    }));
  });

  it('has_active_deadline returns true only when an enabled entry exists', async () => {
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'heater-1', name: 'Boiler', deviceType: 'temperature' })],
    });
    registerDeadlineObjectiveCards(deps);
    const condition = mock.conditions.get('has_active_deadline')!;

        expect(await condition.run!({ device: 'heater-1' })).toBe(false);

    seedObjectives(mock.settings, {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 55,
          deadlineAtMs: HH_MM_TO_UTC_MS(7, 0),
        },
      });
    expect(await condition.run!({ device: 'heater-1' })).toBe(true);
  });

  it('re-arms smart_task_hours_remaining after clear_deadline and same-deadline re-add', async () => {
    const hoursRemainingBus = createDeferredObjectiveHoursRemainingBus();
    const hoursRemainingTracker = createDeferredObjectiveHoursRemainingTracker();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      hoursRemainingBus,
      hoursRemainingTracker,
    });
    registerDeadlineObjectiveCards(deps);
    const setCard = mock.actions.get('set_ev_charge_deadline')!;
    const clearCard = mock.actions.get('clear_deadline')!;
    const trigger = mock.triggers.get('smart_task_hours_remaining')!;
    const deadlineAtMs = HH_MM_TO_UTC_MS(7, 0);
    const nowMs = deadlineAtMs - 2 * 60 * 60 * 1000;
    const observeCurrentRun = () => {
      const slot = readObjectiveForDeviceState(mock.homey.settings, 'ev-1');
      if (slot.state !== 'present') throw new Error('Expected the task created by the Flow');
      const run = goalRunFor(slot.entry);
      expect(run).toBeDefined();
      hoursRemainingTracker.observe([
        { ...buildHoursRemainingDiagnostic({ deviceId: 'ev-1', deadlineAtMs }), run },
      ], nowMs, hoursRemainingBus);
    };

    await setCard.run!({ device: 'ev-1', target_percent: 80, ready_by: '07:00' });
    observeCurrentRun();
    expect(trigger.trigger).toHaveBeenCalledTimes(1);
    let state = trigger.trigger.mock.calls[0]![1];
    expect(await trigger.run!({ device: 'ev-1', hours: 2 }, state)).toBe(true);

    await clearCard.run!({ device: 'ev-1' });
    await setCard.run!({ device: 'ev-1', target_percent: 80, ready_by: '07:00' });
    observeCurrentRun();
    expect(trigger.trigger).toHaveBeenCalledTimes(2);
    state = trigger.trigger.mock.calls[1]![1];
    expect(state).toEqual({ deviceId: 'ev-1', hoursRemaining: 2, previousHoursRemaining: null });
    expect(await trigger.run!({ device: 'ev-1', hours: 2 }, state)).toBe(true);

    observeCurrentRun();
    expect(trigger.trigger).toHaveBeenCalledTimes(2);
  });

  it('publishes smart_task_hours_remaining tokens and fires only on its own threshold crossing', async () => {
    const hoursRemainingBus = createDeferredObjectiveHoursRemainingBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      hoursRemainingBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('smart_task_hours_remaining')!;

    hoursRemainingBus.publish({
      deviceId: 'ev-1',
      deviceName: 'Garage charger',
      hoursRemaining: 2,
      previousHoursRemaining: 3,
    });

    expect(trigger.trigger).toHaveBeenCalledTimes(1);
    const [tokens, state] = trigger.trigger.mock.calls[0]!;
    expect(tokens).toEqual({ device_name: 'Garage charger', hours_remaining: 2 });
    expect(state).toEqual({ deviceId: 'ev-1', hoursRemaining: 2, previousHoursRemaining: 3 });

    // Device filter: only the matching device fires.
    expect(await trigger.run!({ device: 'ev-1', hours: 2 }, state)).toBe(true);
    expect(await trigger.run!({ device: 'ev-2', hours: 2 }, state)).toBe(false);

    // Threshold gate: this 3h->2h crossing is the crossing of the "2h" mark
    // only. A "5h" flow already crossed its mark on an earlier (un-published)
    // boundary — `previous (3) <= 5` means this is not its crossing, so it must
    // not fire. A "1h" flow hasn't been reached yet (`2 <= 1` is false).
    expect(await trigger.run!({ device: 'ev-1', hours: 5 }, state)).toBe(false);
    expect(await trigger.run!({ device: 'ev-1', hours: 3 }, state)).toBe(false);
    expect(await trigger.run!({ device: 'ev-1', hours: 1 }, state)).toBe(false);
  });

  it('fires a given threshold exactly once across a multi-boundary descent', async () => {
    const hoursRemainingBus = createDeferredObjectiveHoursRemainingBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      hoursRemainingBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('smart_task_hours_remaining')!;

    // Domain emits one crossing per integer boundary as remaining drops from
    // first-observation (boundary 4, previous null) down to 1. A flow watching
    // any single threshold must fire on exactly one of these crossings — the
    // one that drops from above that threshold to <= it — never twice (the
    // `previousHoursRemaining > threshold` gate is what prevents the later,
    // lower crossings from re-firing under the `<=` comparison).
    const crossings = [
      { hoursRemaining: 4, previousHoursRemaining: null as number | null },
      { hoursRemaining: 3, previousHoursRemaining: 4 },
      { hoursRemaining: 2, previousHoursRemaining: 3 },
      { hoursRemaining: 1, previousHoursRemaining: 2 },
    ];

    const fireCountFor = async (threshold: number): Promise<number> => {
      trigger.trigger.mockClear();
      let fires = 0;
      for (const crossing of crossings) {
        hoursRemainingBus.publish({ deviceId: 'ev-1', deviceName: 'Garage charger', ...crossing });
        const state = trigger.trigger.mock.calls.at(-1)![1];
        if (await trigger.run!({ device: 'ev-1', hours: threshold }, state)) fires += 1;
      }
      return fires;
    };

    expect(await fireCountFor(4)).toBe(1);
    expect(await fireCountFor(2)).toBe(1);
    expect(await fireCountFor(1)).toBe(1);
  });

  it('fires once when the first observed crossing is already under the threshold (previous null)', async () => {
    const hoursRemainingBus = createDeferredObjectiveHoursRemainingBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      hoursRemainingBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('smart_task_hours_remaining')!;

    // Freshly armed / re-armed: previousHoursRemaining is null. A flow set to
    // 2h must still fire once even though there was no prior "above" sample.
    hoursRemainingBus.publish({
      deviceId: 'ev-1',
      deviceName: 'Garage charger',
      hoursRemaining: 1,
      previousHoursRemaining: null,
    });
    const state = trigger.trigger.mock.calls[0]![1];
    expect(await trigger.run!({ device: 'ev-1', hours: 2 }, state)).toBe(true);
  });

  it('does not re-fire smart_task_hours_remaining across an app restart while remaining stays under the threshold', async () => {
    // End-to-end restart regression: with a pre-existing deadline already
    // below the user-configured 2h threshold, restarting the app (i.e.
    // constructing a fresh tracker against the persisted latch) must NOT
    // trigger a duplicate Flow fire on the first observation. The card's
    // user-visible contract is "fires once and re-arms when the ready-by time
    // is rescheduled".
    const persistedStore: { value: unknown } = { value: undefined };
    const buildPersistentTracker = (): DeferredObjectiveHoursRemainingTracker => (
      createDeferredObjectiveHoursRemainingTracker({
        load: () => persistedStore.value,
        save: (latch) => { persistedStore.value = latch; },
      })
    );

    // ---- Boot 1: pre-restart ----
    const beforeTracker = buildPersistentTracker();
    const before = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      hoursRemainingBus: createDeferredObjectiveHoursRemainingBus(),
      hoursRemainingTracker: beforeTracker,
    });
    registerDeadlineObjectiveCards(before.deps);
    const beforeTrigger = before.mock.triggers.get('smart_task_hours_remaining')!;
    const deadlineAtMs = HH_MM_TO_UTC_MS(7, 0);
    const diagnostics = [buildHoursRemainingDiagnostic({ deviceId: 'ev-1', deadlineAtMs })];
    // Pre-restart cycle: ev-1 crosses the 2h boundary, fires once.
    beforeTracker.observe(
      diagnostics,
      deadlineAtMs - 2 * 60 * 60 * 1000,
      before.deps.deferredObjectiveHoursRemainingBus,
    );
    expect(beforeTrigger.trigger).toHaveBeenCalledTimes(1);

    // ---- Boot 2: post-restart ----
    // A user-configured 2h-or-fewer Flow exists. Without persisted latch,
    // boundary 1's first-after-restart crossing would carry
    // `previousHoursRemaining = null` and the run listener's
    // `previous === null` short-circuit would let the 2h flow re-fire. With
    // the persisted latch, `previous = 2` → the 2h flow's
    // `previous > threshold` gate is false (2 > 2 is false) and it stays
    // silent.
    const afterTracker = buildPersistentTracker();
    const after = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      hoursRemainingBus: createDeferredObjectiveHoursRemainingBus(),
      hoursRemainingTracker: afterTracker,
    });
    registerDeadlineObjectiveCards(after.deps);
    const afterTrigger = after.mock.triggers.get('smart_task_hours_remaining')!;
    afterTracker.observe(
      diagnostics,
      deadlineAtMs - (60 * 60 * 1000),
      after.deps.deferredObjectiveHoursRemainingBus,
    );
    // The 1h boundary IS a fresh crossing (1 < 2), so the bus does publish
    // — what we're checking is the run-listener's gate for a 2h-threshold
    // flow.
    expect(afterTrigger.trigger).toHaveBeenCalledTimes(1);
    const state = afterTrigger.trigger.mock.calls[0]![1];
    // A 2h-threshold Flow fired pre-restart and must not re-fire post-restart.
    expect(await afterTrigger.run!({ device: 'ev-1', hours: 2 }, state)).toBe(false);
    // A 1h-threshold Flow IS this crossing's threshold — it fires.
    expect(await afterTrigger.run!({ device: 'ev-1', hours: 1 }, state)).toBe(true);
  });

  it('does not fire smart_task_hours_remaining when the threshold arg is missing or non-finite', async () => {
    const hoursRemainingBus = createDeferredObjectiveHoursRemainingBus();
    const { deps, mock } = buildDeps({
      snapshot: [buildDevice({ id: 'ev-1', name: 'Garage charger', deviceClass: 'evcharger' })],
      hoursRemainingBus,
    });
    registerDeadlineObjectiveCards(deps);
    const trigger = mock.triggers.get('smart_task_hours_remaining')!;
    const state = { deviceId: 'ev-1', hoursRemaining: 1, previousHoursRemaining: null };
    expect(await trigger.run!({ device: 'ev-1' }, state)).toBe(false);
    expect(await trigger.run!({ device: 'ev-1', hours: 'soon' }, state)).toBe(false);
  });
});
