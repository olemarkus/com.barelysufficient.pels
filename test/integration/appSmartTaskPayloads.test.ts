import {
  UNAVAILABLE_USER_OBJECTIVES,
} from '../../lib/objectives/deferredObjectives/objectiveStore';
import { createInMemoryUserObjectives } from '../helpers/inMemoryUserObjectives';
import { describe, expect, it } from 'vitest';
import { deviceControlSettingsFixture } from '../helpers/deviceControlSettingsFixture';
import { createTestMainCapacity } from '../helpers/mainCapacityFixture';

import type {
  DeferredObjectiveActivePlansV2,
  DeferredObjectiveActivePlanV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import type {
  DeferredObjectivePlanHistoryRecord,
  DeferredObjectivePlanHistoryV7,
} from '../../packages/contracts/src/deferredObjectivePlanHistory';
import type {
  DeferredObjectiveActivePlanRecorder,
  DeferredObjectivePlanHistoryRecorder,
} from '../../lib/objectives/deferredObjectives';
import { readUserPlanView } from '../../setup/appInit/deferredRecorders';
import {
  AppSmartTaskPayloads,
  type SmartTaskPayloadsContext,
} from '../../setup/appSmartTaskPayloads';
import { EnergyTaskDeliveryTracker, type EnergyDeliveryRun } from '../../lib/objectives/deferredObjectives/energyDelivery';
import {
  createMemoryEnergyDeliveryStore, everyReadingLive, inertTaskDeliveryStore, noMeteredDraw,
} from '../helpers/deferredObjectiveWiringFixtures';

// Read-only payload assembly over the two deferred-objective recorders. Only
// the recorders (the layer's outward seam) are stubbed; the trajectory stitcher
// and the resolved-view producers run for real, so these assert the payloads the
// settings UI and the smart-tasks widget actually receive.
//
// The happy paths reachable from the app class (resolved view, per-device
// newest-first ordering) are asserted end to end in
// `appSmartTaskDelegation.test.ts`; this spec owns the edge cases that need a
// hand-built recorder — trajectory stitching, a degraded boot with no history
// recorder, the no-mutation guard, and a junk `finalizedAtMs`.

const buildActivePlan = (
  overrides: Partial<DeferredObjectiveActivePlanV1> = {},
): DeferredObjectiveActivePlanV1 => ({
  liveCompletion: { kind: 'unavailable' },
  deviceId: 'dev-1',
  deviceName: 'Connected 300',
  objectiveKind: 'temperature',
  targetValue: 65,
  deadlineAtMs: 5_000,
  startedAtMs: 1_000,
  pending: false,
  objectiveSignature: 'sig-1',
  original: null,
  latest: null,
  ...overrides,
});

const buildHistoryEntry = (
  overrides: Partial<DeferredObjectivePlanHistoryRecord> = {},
): DeferredObjectivePlanHistoryRecord => ({
  deliveryExplanation: { kind: 'legacy_unrecorded' },
  id: 'entry-1',
  deviceId: 'dev-1',
  targetValue: 65,
  deadlineAtMs: 5_000,
  startedAtMs: 1_000,
  finalizedAtMs: 4_000,
  startProgressValue: 40,
  finalProgressValue: 65,
  outcome: 'met',
  metAtMs: 3_900,
  usedDeadlineReserve: false,
  observedIntervals: [],
  discoveredFrom: 'observation',
  originalPlan: null,
  finalPlan: null,
  ...overrides,
});

type Recorders = {
  rosterUnavailable?: boolean;
  activePlans?: DeferredObjectiveActivePlansV2 | null;
  history?: DeferredObjectivePlanHistoryV7;
  trajectoryByDeviceId?: Record<string, ReturnType<DeferredObjectivePlanHistoryRecorder['getInProgressTrajectory']>>;
  wireHistoryRecorder?: boolean;
  energyRuns?: readonly EnergyDeliveryRun[];
  energyGoalId?: string;
};

type HistoryDevice = {
  id: string;
  name: string;
  deviceClass?: string;
  deviceType?: 'temperature' | 'onoff';
  isEvCharger?: boolean;
  binaryControllable?: boolean;
  targets: [];
  temperature?: {
    currentTemperature: number;
    target: { id: 'target_temperature'; value: number };
  };
};

const TEMPERATURE = {
  currentTemperature: 50,
  target: { id: 'target_temperature' as const, value: 65 },
};
const DEFAULT_HISTORY_DEVICES: readonly HistoryDevice[] = [
  {
    id: 'dev-1', name: 'Connected 300', deviceClass: 'thermostat', deviceType: 'temperature', targets: [],
    temperature: TEMPERATURE,
  },
  {
    id: 'dev-2', name: 'Connected 300', deviceClass: 'thermostat', deviceType: 'temperature', targets: [],
    temperature: TEMPERATURE,
  },
];

const buildPayloads = (
  options: Recorders = {},
  devices: ReadonlyArray<HistoryDevice> = DEFAULT_HISTORY_DEVICES,
): AppSmartTaskPayloads => {
  const activePlanRecorder = {
    getLiveReport: () => options.activePlans && readUserPlanView(ctx, options.activePlans)?.view,
  } as unknown as DeferredObjectiveActivePlanRecorder;
  const historyRecorder = {
    getUserHistoryEntries: () => options.history?.entries,
    getInProgressTrajectory: (deviceId: string) => options.trajectoryByDeviceId?.[deviceId] ?? null,
  } as unknown as DeferredObjectivePlanHistoryRecorder;
  const goalIdentity = options.energyGoalId
    ? { id: options.energyGoalId, version: 1 as const, revision: 1, startsAtMs: 1000 } : undefined;
  const userObjectives = createInMemoryUserObjectives();
  userObjectives.seed('dev-1', {
    kind: 'temperature', enabled: true, deadlineAtMs: 5000, enforcement: 'soft', targetTemperatureC: 65,
  });
  userObjectives.seed('relay-1', {
    kind: 'energy', enabled: true, deadlineAtMs: 5000, enforcement: 'soft', targetEnergyKWh: 16,
    ...(goalIdentity ? { goalIdentity } : {}),
  });
  const ctx: SmartTaskPayloadsContext & Parameters<typeof readUserPlanView>[0] = {
    capacity: createTestMainCapacity({
      capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2,
      periodMinutes: 60, dryRun: false, followMonthPeak: false,
    }),
    readUserObjectiveStore: () => options.rosterUnavailable ? UNAVAILABLE_USER_OBJECTIVES : userObjectives,
    deferredObjectiveActivePlanRecorder: activePlanRecorder,
    deferredObjectivePlanHistoryRecorder: options.wireHistoryRecorder === false ? undefined : historyRecorder,
    deferredObjectiveEnergyDelivery: new EnergyTaskDeliveryTracker(
      createMemoryEnergyDeliveryStore(options.energyRuns),
      everyReadingLive, noMeteredDraw, inertTaskDeliveryStore,
    ),
    getDeviceSurfaces: () => devices as never,
    deviceControlSettings: deviceControlSettingsFixture(),
    observedTemperatureModeUpdates: { hasTemperatureHold: () => false },
  };
  return new AppSmartTaskPayloads(ctx);
};

describe('AppSmartTaskPayloads.getDeferredObjectiveActivePlansUiPayload', () => {
  it('distinguishes an unavailable roster from an empty plan view', () => {
    const activePlans: DeferredObjectiveActivePlansV2 = { version: 2, plansByDeviceId: {} };
    expect(buildPayloads({ activePlans }).getDeferredObjectiveActivePlansUiPayload()).toEqual(activePlans);
    expect(buildPayloads({ activePlans, rosterUnavailable: true }).getDeferredObjectiveActivePlansUiPayload()).toBeNull();
  });

  it('stitches the live in-progress trajectory onto a running plan', () => {
    const payload = buildPayloads({
      activePlans: { version: 2, plansByDeviceId: { 'dev-1': buildActivePlan() } },
      trajectoryByDeviceId: {
        'dev-1': { startProgressValue: 42, progressSamples: [{ atMs: 2_000, value: 50 }] },
      },
    }).getDeferredObjectiveActivePlansUiPayload();
    const plan = payload?.plansByDeviceId['dev-1'];
    expect(plan).toMatchObject({ observedValue: 50, startProgressValue: 42 });
    expect(plan?.progressSamples).toEqual([{ atMs: 2_000, value: 50 }]);
  });

  it('still resolves the snapshot when no history recorder is wired (degraded boot)', () => {
    const payload = buildPayloads({
      activePlans: { version: 2, plansByDeviceId: { 'dev-1': buildActivePlan() } },
      wireHistoryRecorder: false,
    }).getDeferredObjectiveActivePlansUiPayload();
    expect(payload?.plansByDeviceId['dev-1']?.targetValue).toBe(65);
    expect(payload?.plansByDeviceId['dev-1']).not.toHaveProperty('progressSamples');
  });

  it('omits an unavailable plan from the user view', () => {
    const payload = buildPayloads({
      // The record type is non-null, but degraded runtime states can yield null.
      activePlans: { version: 2, plansByDeviceId: { 'dev-1': null as unknown as DeferredObjectiveActivePlanV1 } },
    }).getDeferredObjectiveActivePlansUiPayload();
    expect(payload?.plansByDeviceId['dev-1']).toBeUndefined();
  });

  it('does not mutate the recorder snapshot it was handed', () => {
    const plan = buildActivePlan();
    const snapshot: DeferredObjectiveActivePlansV2 = { version: 2, plansByDeviceId: { 'dev-1': plan } };
    buildPayloads({
      activePlans: snapshot,
      trajectoryByDeviceId: {
        'dev-1': { startProgressValue: 42, progressSamples: [] },
      },
    }).getDeferredObjectiveActivePlansUiPayload();
    expect(snapshot.plansByDeviceId['dev-1']).toBe(plan);
    expect(plan).not.toHaveProperty('startProgressValue');
  });
});

describe('AppSmartTaskPayloads.getDeferredObjectivePlanHistoryUiPayload', () => {
  it('returns the empty payload when the recorder has no snapshot', () => {
    expect(buildPayloads().getDeferredObjectivePlanHistoryUiPayload())
      .toEqual({ version: 1, entriesByDeviceId: {} });
  });

  it('partitions entries per device', () => {
    const payload = buildPayloads({
      history: {
        version: 7,
        entries: [
          buildHistoryEntry({ id: 'mine' }),
          buildHistoryEntry({ id: 'other-device', deviceId: 'dev-2', finalizedAtMs: 2_000 }),
        ],
      },
    }).getDeferredObjectivePlanHistoryUiPayload();
    expect(payload.entriesByDeviceId['dev-1']?.map((entry) => entry.id)).toEqual(['mine']);
    expect(payload.entriesByDeviceId['dev-2']?.map((entry) => entry.id)).toEqual(['other-device']);
  });

  it('resolves each entry to the unit-agnostic view', () => {
    const payload = buildPayloads({
      history: { version: 7, entries: [buildHistoryEntry()] },
    }).getDeferredObjectivePlanHistoryUiPayload();
    const entry = payload.entriesByDeviceId['dev-1']?.[0];
    expect(entry?.targetValue).toBe(65);
    expect(entry?.startProgressValue).toBe(40);
    expect(entry).not.toHaveProperty('targetTemperatureC');
  });

  it('uses the current device name and inferred objective kind', () => {
    const payload = buildPayloads({
      history: { version: 7, entries: [buildHistoryEntry()] },
    }, [{ id: 'dev-1', name: 'Renamed charger', deviceClass: 'evcharger', isEvCharger: true, targets: [] }])
      .getDeferredObjectivePlanHistoryUiPayload();
    expect(payload.entriesByDeviceId['dev-1']?.[0]).toMatchObject({
      deviceName: 'Renamed charger',
      objectiveKind: 'ev_soc',
    });
  });

  it('hides retained history while its device cannot be resolved', () => {
    const payload = buildPayloads({
      history: { version: 7, entries: [buildHistoryEntry()] },
    }, []).getDeferredObjectivePlanHistoryUiPayload();
    expect(payload.entriesByDeviceId).toEqual({});
  });
});

describe('AppSmartTaskPayloads.getDeferredObjectivePlanHistoryRecentUiPayload', () => {
  it('keeps only entries finalized at or after the cutoff', () => {
    const payload = buildPayloads({
      history: {
        version: 7,
        entries: [
          buildHistoryEntry({ id: 'stale', finalizedAtMs: 1_000 }),
          buildHistoryEntry({ id: 'boundary', finalizedAtMs: 5_000 }),
          buildHistoryEntry({ id: 'recent', finalizedAtMs: 7_000 }),
        ],
      },
    }).getDeferredObjectivePlanHistoryRecentUiPayload(5_000);
    expect(payload.entriesByDeviceId['dev-1']?.map((entry) => entry.id)).toEqual(['recent', 'boundary']);
  });

  it('drops an entry with a non-finite finalizedAtMs rather than ordering it arbitrarily', () => {
    const payload = buildPayloads({
      history: {
        version: 7,
        entries: [buildHistoryEntry({ id: 'junk', finalizedAtMs: Number.NaN })],
      },
    }).getDeferredObjectivePlanHistoryRecentUiPayload(0);
    expect(payload.entriesByDeviceId).toEqual({});
  });
});

describe('AppSmartTaskPayloads energy tasks', () => {
  const energyPlan = buildActivePlan({
    deviceId: 'relay-1',
    deviceName: 'Water heater relay',
    objectiveKind: 'energy',
    targetValue: 16,
  });

  it('reads an energy plan\'s progress from the energy fed so far, every other plan\'s from the device', () => {
    const payload = buildPayloads({
      activePlans: { version: 2, plansByDeviceId: { 'relay-1': energyPlan, 'dev-1': buildActivePlan() } },
      energyRuns: [{ deviceId: 'relay-1', deadlineAtMs: 5_000, startedAtMs: 1_000, deliveredKWh: 6.5 }],
    }).getDeferredObjectiveActivePlansUiPayload();
    expect(payload?.plansByDeviceId['relay-1']).toMatchObject({ targetValue: 16, deliveredKWh: 6.5 });
    expect(payload?.plansByDeviceId['dev-1']).not.toHaveProperty('deliveredKWh');
  });

  it('binds cold-start delivery to the current goal even if only one same-deadline checkpoint exists', () => {
    const read = (energyGoalId: string) => buildPayloads({
      activePlans: { version: 2, plansByDeviceId: { 'relay-1': energyPlan } },
      energyGoalId,
      energyRuns: [{ deviceId: 'relay-1', deadlineAtMs: 5000, startedAtMs: 1000, goalId: 'old', deliveredKWh: 6.5 }],
    }).getDeferredObjectiveActivePlansUiPayload()?.plansByDeviceId['relay-1'];
    expect(read('old')).toMatchObject({ deliveredKWh: 6.5 });
    expect(read('new')).toMatchObject({ deliveredKWh: 0 });
  });

  it('keeps energy and battery history distinct on the same charger', () => {
    const payload = buildPayloads({ history: { version: 7, entries: [
      buildHistoryEntry({ id: 'energy', deviceId: 'ev-1', objectiveKind: 'energy', targetValue: 20 }),
      buildHistoryEntry({ id: 'battery', deviceId: 'ev-1', objectiveKind: 'ev_soc', targetValue: 80 }),
    ] } }, [{ id: 'ev-1', name: 'Charger', deviceClass: 'evcharger', deviceType: 'onoff',
      binaryControllable: true, targets: [] }]).getDeferredObjectivePlanHistoryUiPayload();
    expect(payload.entriesByDeviceId['ev-1']?.map((entry) => [entry.objectiveKind, entry.targetValue]))
      .toEqual([['energy', 20], ['ev_soc', 80]]);
  });

  it('reads an energy run in history as an energy run, off the on/off device it ran on', () => {
    const payload = buildPayloads({
      history: {
        version: 7,
        entries: [buildHistoryEntry({ id: 'energy-run', deviceId: 'relay-1', targetValue: 6 })],
      },
    }, [{ id: 'relay-1', name: 'Water heater relay', deviceType: 'onoff', binaryControllable: true, targets: [] }])
      .getDeferredObjectivePlanHistoryUiPayload();
    expect(payload.entriesByDeviceId['relay-1']?.map((entry) => [entry.id, entry.objectiveKind])).toEqual([
      ['energy-run', 'energy'],
    ]);
  });
});
