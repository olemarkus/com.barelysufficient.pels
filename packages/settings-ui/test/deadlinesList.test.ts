import { withDescriptorIdentities } from './helpers/deviceSnapshotFixture.ts';
import { stateOfChargeFixture } from './stateOfChargeFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveDeadlinesHistoryEntries, resolveDeadlinesListCards } from '../src/ui/deadlinesList.ts';
import {
  type SettingsUiDeferredObjectivePlanHistoryPayload,
} from '../../contracts/src/deferredObjectivePlanHistory.ts';
import {
  SETTINGS_UI_BOOTSTRAP_PATH, SETTINGS_UI_DEFERRED_OBJECTIVE_HISTORY_PATH, SETTINGS_UI_DEVICES_PATH,
} from '../../contracts/src/settingsUi/paths.ts';
import type {
  DeferredObjectiveActivePlanV1,
  ResolvedDeferredObjectiveActivePlansV2,
} from '../../contracts/src/deferredObjectiveActivePlans.ts';
import type {
  DeferredObjectiveRoster,
  DeferredObjectiveSettingsEntry,
} from '../../contracts/src/deferredObjectiveSettings.ts';
import type { ObservedStateOfChargeProbe, TargetDeviceSnapshot, TemperatureObservedProbe } from '../../contracts/src/types.ts';
import { toResolvedLegacyPlanHistoryEntry } from '../../../test/utils/planHistoryFixtures.ts';
import { toResolvedActivePlan } from '../../shared-domain/src/deferredActivePlanResolvedView.ts';

// The history surface renders from the payload `refreshDeadlinesHistory()`
// fetches, so the history specs drive the panel through that entry point with
// the API mocked.
const callApiMock = vi.fn();

vi.mock('../src/ui/homey.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/ui/homey.ts')>('../src/ui/homey.ts');
  return {
    ...actual,
    callApi: (...args: unknown[]) => callApiMock(...args),
    getHomeyClient: () => null,
  };
});

const HOUR_MS = 3_600_000;
const T0 = Date.UTC(2026, 4, 11, 0, 0, 0);

const buildPlan = (overrides: Partial<DeferredObjectiveActivePlanV1>): DeferredObjectiveActivePlanV1 => ({
  liveCompletion: { kind: 'unavailable' as const },
  deviceId: 'dev_a',
  deviceName: 'Device A',
  objectiveKind: 'temperature',
  targetValue: 21,
  deadlineAtMs: T0 + 12 * HOUR_MS,
  startedAtMs: T0,
  pending: false,
  objectiveSignature: 'sig',
  original: null,
  latest: {
    revision: 1,
    revisedAtMs: T0,
    computedFromPricesUpTo: T0 + 24 * HOUR_MS,
    reason: 'flow_card',
    hours: [
      { startsAtMs: T0 + 3 * HOUR_MS, endsAtMs: (T0 + 3 * HOUR_MS) + 3_600_000, plannedKWh: 2 },
      { startsAtMs: T0 + 4 * HOUR_MS, endsAtMs: (T0 + 4 * HOUR_MS) + 3_600_000, plannedKWh: 2 },
    ],
    energyNeededKWh: 4,
    planStatus: 'on_track',
  },
  ...overrides,
});

const nothingDelivered = () => 0;

// Resolve stored plans the way the runtime's UI assembler does, keyed as given.
const resolvePlans = (
  plansByDeviceId: Record<string, DeferredObjectiveActivePlanV1>,
): ResolvedDeferredObjectiveActivePlansV2 => ({
  version: 2,
  plansByDeviceId: Object.fromEntries(Object.entries(plansByDeviceId).map(([deviceId, plan]) => [
    deviceId,
    toResolvedActivePlan(plan, nothingDelivered, null),
  ])),
});

const buildActivePlans = (
  plans: DeferredObjectiveActivePlanV1[],
): ResolvedDeferredObjectiveActivePlansV2 => resolvePlans(
  Object.fromEntries(plans.map((plan) => [plan.deviceId, plan])),
);

const buildObjectiveSettings = (
  entries: Record<string, DeferredObjectiveSettingsEntry>,
): DeferredObjectiveRoster => ({
  objectivesByDeviceId: entries,
});

const enabledTemperatureEntry: DeferredObjectiveSettingsEntry = {
  enabled: true,
  kind: 'temperature',
  enforcement: 'soft',
  targetTemperatureC: 21,
  deadlineAtMs: T0 + 12 * HOUR_MS,
};

const enabledEvEntry: DeferredObjectiveSettingsEntry = {
  enabled: true,
  kind: 'ev_soc',
  enforcement: 'soft',
  targetPercent: 80,
  deadlineAtMs: T0 + 12 * HOUR_MS,
};

const devices: (TargetDeviceSnapshot & TemperatureObservedProbe & ObservedStateOfChargeProbe)[] = withDescriptorIdentities([
  { available: true, expectedPowerKw: 1, expectedPowerSource: 'default', id: 'dev_a', name: 'Living-room heater', targets: [], binaryControl: { on: false }, temperature: { currentTemperature: 18.4, target: { id: 'target_temperature', unit: 'C', value: 20 } } },
  { available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
    id: 'dev_b',
    name: 'EV charger',
    targets: [],
    binaryControl: { on: false },
    stateOfCharge: stateOfChargeFixture({ percent: 45 }),
  },
]);

describe('resolveDeadlinesListCards', () => {
  it.each([
    [{ kind: 'fallback' }, 'No final low-current window fits'],
    [{ kind: 'scheduled', startsAtMs: T0 + 11 * HOUR_MS, targetBeforePercent: 77 }, 'Final low-current window reserved'],
  ] as const)('carries the departure outcome %j beside the task status', (departureTail, line) => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([buildPlan({ deviceId: 'dev_b', objectiveKind: 'ev_soc', targetValue: 80, departureTail })]),
      buildObjectiveSettings({ dev_b: enabledEvEntry }),
      devices,
      T0,
    );
    expect(cards[0]?.departureSummary).toContain(line);
  });

  it('returns an empty list when no plans exist', () => {
    const cards = resolveDeadlinesListCards(
      { version: 2, plansByDeviceId: {} },
      buildObjectiveSettings({}),
      devices,
      T0,
    );
    expect(cards).toEqual([]);
  });

  it('returns an empty list when activePlans is null', () => {
    const cards = resolveDeadlinesListCards(
      null,
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      T0,
    );
    expect(cards).toEqual([]);
  });

  it('replaces the start time with the hold reason until temperature control resumes', () => {
    const plans = buildActivePlans([buildPlan({})]);
    const settings = buildObjectiveSettings({ dev_a: enabledTemperatureEntry });
    const card = () => resolveDeadlinesListCards(plans, settings, devices, T0)[0];
    plans.plansByDeviceId.dev_a!.report.pause = 'temperature_hold';
    expect(card()).toMatchObject({
      statusId: 'paused_temperature_hold', firstActionAtMs: null,
      liveCauseLine: 'A temperature hold takes priority over this task.',
    });
    plans.plansByDeviceId.dev_a!.report.pause = null;
    expect(card()).toMatchObject({ statusId: 'queued', firstActionAtMs: T0 + 3 * HOUR_MS, liveCauseLine: null });
  });

  it('assigns building_plan status for pending plans with no latest revision', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([buildPlan({ pending: true, latest: null })]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      T0,
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      deviceId: 'dev_a',
      statusId: 'building_plan',
      firstActionAtMs: null,
    });
  });

  it('assigns building_plan status when latest is null regardless of pending flag', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([buildPlan({ latest: null })]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      T0,
    );
    expect(cards).toHaveLength(1);
    expect(cards[0].statusId).toBe('building_plan');
    expect(cards[0].firstActionAtMs).toBeNull();
  });

  it('skips plans whose objective is disabled in settings', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([buildPlan({})]),
      buildObjectiveSettings({
        dev_a: { ...enabledTemperatureEntry, enabled: false },
      }),
      devices,
      T0,
    );
    expect(cards).toEqual([]);
  });

  it('builds a card with start/end timestamps and device name from devices payload', () => {
    const nowMs = T0; // first hour at T0 + 3h is in the future
    const cards = resolveDeadlinesListCards(
      buildActivePlans([buildPlan({})]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      nowMs,
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      deviceId: 'dev_a',
      deviceName: 'Living-room heater',
      kind: 'temperature',
      targetValue: 21,
      firstActionAtMs: T0 + 3 * HOUR_MS,
      deadlineAtMs: T0 + 12 * HOUR_MS,
      href: './?page=deadline-plan&deviceId=dev_a',
      statusId: 'queued', // first hour is in the future relative to nowMs
      confidence: null,
      extraPermissionsValue: null,
      currentValueLine: 'currently 18.4 °C',
    });
  });

  it('plumbs smart-task extra permissions onto the card', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([buildPlan({})]),
      buildObjectiveSettings({
        dev_a: {
          ...enabledTemperatureEntry,
          rescue: {
            exemptFromBudget: 'always',
            limitLowerPriorityDevices: 'at_risk',
            pauseLowerPriorityDevices: 'always',
          },
        },
      }),
      devices,
      T0,
    );
    expect(cards[0].extraPermissionsValue).toBe(
      'May go over daily budget · May limit lower-priority devices if at risk · May reserve power to start sooner',
    );
  });

  it('plumbs the per-revision learned-profile confidence band onto the card', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          kwhPerUnitProvenance: {
            source: 'learned',
            kWhPerUnit: 0.55,
            acceptedSamples: 24,
            confidence: 'medium',
            lastAcceptedAtMs: T0,
          },
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      T0,
    );
    expect(cards[0].confidence).toBe('medium');
  });

  // Parity with the detail hero's `displayConfidence ?? confidence ?? null`
  // chain (per `resolveChipConfidence`). On settled multi-step thermal
  // devices the raw `confidence` stat sits at `low` forever — the
  // band-aware `displayConfidence` is the value the chip must honour, or
  // the list card keeps saying "Estimating" while the hero correctly
  // stays quiet. Pinning to `high` here exercises the preference: raw
  // `low` would otherwise drive the `Estimating` chip via
  // `formatSmartTaskListConfidenceChipLabel`.
  it('prefers displayConfidence over raw confidence for the chip (hero parity)', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          kwhPerUnitProvenance: {
            source: 'learned',
            kWhPerUnit: 0.55,
            acceptedSamples: 32,
            confidence: 'low',
            displayConfidence: 'high',
            lastAcceptedAtMs: T0,
          },
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      T0,
    );
    expect(cards[0].confidence).toBe('high');
  });

  // Bootstrap-silence regression: cold-start cards must keep the chip suppressed
  // (`confidence === null`) so they don't show "Estimating" before the device
  // has any provenance signal at all. The chip reads the plan's provenance only,
  // so the only thing standing between the chip and a future regression that
  // re-wires a profile fallback into the list is the producer chain collapsing
  // the null inputs down to `null`. Sibling of the `displayConfidence > confidence`
  // hero-parity test above — both tests pin the same chain (`resolveChipConfidence`
  // in `deadlinesList.ts`), but this case asserts the silence end of the
  // preference order: nothing in, nothing out.
  it('suppresses the chip when both provenance confidences are null (cold-start silence)', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          // Bootstrap-shape provenance: no learned profile yet, both confidence
          // fields explicitly null. Plus the list never supplies a live
          // profileConfidence — so all three branches of
          // `displayConfidence ?? confidence ?? profileConfidence` are null and
          // the chain must collapse to `null` (chip suppressed).
          kwhPerUnitProvenance: {
            source: 'bootstrap',
            kWhPerUnit: null,
            acceptedSamples: 0,
            confidence: null,
            displayConfidence: null,
            lastAcceptedAtMs: null,
          },
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      T0,
    );
    expect(cards).toHaveLength(1);
    expect(cards[0].confidence).toBeNull();
  });

  it('formats currently-X line for EV from device state of charge', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          deviceId: 'dev_b',
          objectiveKind: 'ev_soc',
          targetValue: 80,
        }),
      ]),
      buildObjectiveSettings({ dev_b: enabledEvEntry }),
      devices,
      T0,
    );
    expect(cards[0].currentValueLine).toBe('currently 45 %');
  });

  it('suppresses the currently-X line when the device has no reading yet', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([buildPlan({})]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      // Device exists but has no currentTemperature reading.
      [{ available: true, id: 'dev_a', name: 'Living-room heater', targets: [], binaryControl: { on: false } }],
      T0,
    );
    expect(cards[0].currentValueLine).toBeNull();
  });

  it('assigns on_track when first hour has already started', () => {
    const nowMs = T0 + 3 * HOUR_MS + 1; // past first hour start
    const cards = resolveDeadlinesListCards(
      buildActivePlans([buildPlan({})]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      nowMs,
    );
    expect(cards[0].statusId).toBe('on_track');
  });

  it('assigns at_risk when planStatus is at_risk', () => {
    const nowMs = T0 + 5 * HOUR_MS; // past all planned hours
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          latest: {
            revision: 1,
            revisedAtMs: T0,
            computedFromPricesUpTo: T0 + 24 * HOUR_MS,
            reason: 'flow_card',
            hours: [{ startsAtMs: T0 + HOUR_MS, endsAtMs: (T0 + HOUR_MS) + 3_600_000, plannedKWh: 1 }],
            energyNeededKWh: 2,
            planStatus: 'at_risk',
          },
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      nowMs,
    );
    expect(cards[0].statusId).toBe('at_risk');
  });

  it('assigns cannot_meet when planStatus is cannot_meet', () => {
    const nowMs = T0 + 5 * HOUR_MS;
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          latest: {
            revision: 1,
            revisedAtMs: T0,
            computedFromPricesUpTo: T0 + 24 * HOUR_MS,
            reason: 'flow_card',
            hours: [],
            energyNeededKWh: 4,
            planStatus: 'cannot_meet',
          },
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      nowMs,
    );
    expect(cards[0].statusId).toBe('cannot_meet');
  });

  it('assigns satisfied when planStatus is satisfied', () => {
    const nowMs = T0 + 5 * HOUR_MS;
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          latest: {
            revision: 1,
            revisedAtMs: T0,
            computedFromPricesUpTo: T0 + 24 * HOUR_MS,
            reason: 'flow_card',
            hours: [],
            energyNeededKWh: 0,
            planStatus: 'satisfied',
          },
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      nowMs,
    );
    expect(cards[0].statusId).toBe('satisfied');
  });

  it('assigns paused_unplugged for EV with invalid_session pending reason', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          objectiveKind: 'ev_soc',
          targetValue: 80,
          pending: true,
          pendingReason: 'invalid_session',
          latest: null,
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledEvEntry }),
      devices,
      T0,
    );
    expect(cards[0].statusId).toBe('paused_unplugged');
  });

  it('assigns paused_unplugged when the EV unplugs mid-plan (diagnosticReasonCode on a non-pending plan)', () => {
    // Mid-plan unplug: the recorder keeps `pending: false` and the cached
    // `latest` revision but refreshes `diagnosticReasonCode` to
    // `objective_invalid_session`. The list chip must reflect that — without
    // this branch the chip would say "On track" while the device-card line
    // says "Charging paused — car unplugged".
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          objectiveKind: 'ev_soc',
          targetValue: 80,
          pending: false,
          diagnosticReasonCode: 'objective_invalid_session',
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledEvEntry }),
      devices,
      T0,
    );
    expect(cards[0].statusId).toBe('paused_unplugged');
  });

  it('shows a task stopped at a lower car limit as done, with the limit', () => {
    // The charger ends the session at the car's limit and reads unplugged with
    // the car still in. The task planned to that limit and is met there (the
    // same status the detail hero reports), never paused-unplugged.
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          objectiveKind: 'ev_soc',
          targetValue: 80,
          pending: false,
          diagnosticReasonCode: 'objective_invalid_session',
          carChargeLimit: { limitValue: 70, reached: true },
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledEvEntry }),
      devices,
      T0,
    );
    expect(cards[0]).toMatchObject({ statusId: 'satisfied', liveCauseLine: 'Car stopped at its limit of 70%' });
  });

  it.each([
    ['objective_not_accepting_energy', 'Device stopped taking power'],
    ['objective_device_schedule', 'Car is delaying charging'],
  ] as const)('names the live cause of an at-risk card beside its target (%s)', (code, line) => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({ objectiveKind: 'ev_soc', targetValue: 80, pending: false, diagnosticReasonCode: code }),
      ]),
      buildObjectiveSettings({ dev_a: enabledEvEntry }),
      devices,
      T0,
    );
    expect(cards[0]).toMatchObject({ statusId: 'at_risk', liveCauseLine: line });
  });

  it.each([
    [{ pending: true, latest: null }, 'building_plan'],
    [{ pending: false, diagnosticReasonCode: 'objective_invalid_session' as const }, 'paused_unplugged'],
    [{ pending: false, diagnosticReasonCode: 'objective_device_unmanaged' as const }, 'paused_unmanaged'],
    [{ pending: false, diagnosticReasonCode: 'objective_price_feature_disabled' as const }, 'paused_prices_off'],
    [{ pending: false, diagnosticReasonCode: 'objective_device_in_sub_home' as const }, 'unavailable'],
  ])('shows no car-limit line beside a %o card', (fields, statusId) => {
    // A car on its way to a lower limit: the line would contradict the chip.
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          objectiveKind: 'ev_soc', targetValue: 80, carChargeLimit: { limitValue: 70, reached: false }, ...fields,
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledEvEntry }),
      devices,
      T0,
    );
    expect(cards[0]).toMatchObject({ statusId, liveCauseLine: null });
  });

  it('suppresses a committed cached schedule after the device moves to a separate meter', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          pending: false,
          diagnosticReasonCode: 'objective_device_in_sub_home',
          // `buildPlan` keeps its committed `latest` revision and two cached
          // planned hours. Those hours must not leak into the unavailable card.
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      T0,
    );

    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      statusId: 'unavailable',
      firstActionAtMs: null,
      deadlineAtMs: T0 + 12 * HOUR_MS,
    });
  });

  it('resolves the device name by the map key, not by plan.deviceId, so a corrupted record cannot mis-name the card', () => {
    // Persisted plan has `deviceId: 'dev_other'` inside the value, but is stored
    // under key `dev_a`. The card must be named after `dev_a` (the key drives
    // the href + enabled lookup) — using plan.deviceId would link to dev_a
    // while naming it 'Other device', which would mislead the user.
    const plansByDeviceId = {
      dev_a: { ...buildPlan({}), deviceId: 'dev_other', deviceName: 'Stored fallback' },
    };
    const cards = resolveDeadlinesListCards(
      resolvePlans(plansByDeviceId),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      [
        { available: true, id: 'dev_a', name: 'Living-room heater', targets: [], binaryControl: { on: false } },
        { available: true, id: 'dev_other', name: 'Other device', targets: [], binaryControl: { on: false } },
      ],
      T0,
    );
    expect(cards).toHaveLength(1);
    expect(cards[0].deviceId).toBe('dev_a');
    expect(cards[0].deviceName).toBe('Living-room heater');
    expect(cards[0].href).toBe('./?page=deadline-plan&deviceId=dev_a');
  });

  it('falls back to plan.deviceName when the device is missing from the devices payload', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([buildPlan({ deviceId: 'dev_x', deviceName: 'Fallback' })]),
      buildObjectiveSettings({ dev_x: enabledTemperatureEntry }),
      devices,
      T0,
    );
    expect(cards[0].deviceName).toBe('Fallback');
  });

  it('sets firstActionAtMs to null when latest has no hours', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          latest: {
            revision: 1,
            revisedAtMs: T0,
            computedFromPricesUpTo: T0 + 24 * HOUR_MS,
            reason: 'flow_card',
            hours: [],
            energyNeededKWh: 0,
            planStatus: 'on_track',
          },
        }),
      ]),
      buildObjectiveSettings({ dev_a: enabledTemperatureEntry }),
      devices,
      T0,
    );
    expect(cards[0].firstActionAtMs).toBeNull();
  });

  it('sorts cards by deadline ascending', () => {
    const cards = resolveDeadlinesListCards(
      buildActivePlans([
        buildPlan({
          deviceId: 'dev_b',
          deviceName: 'EV charger',
          objectiveKind: 'ev_soc',
          targetValue: 80,
          deadlineAtMs: T0 + 6 * HOUR_MS,
        }),
        buildPlan({ deviceId: 'dev_a', deadlineAtMs: T0 + 20 * HOUR_MS }),
      ]),
      buildObjectiveSettings({
        dev_a: enabledTemperatureEntry,
        dev_b: enabledEvEntry,
      }),
      devices,
      T0,
    );
    expect(cards.map((card) => card.deviceId)).toEqual(['dev_b', 'dev_a']);
  });
});

describe('resolveDeadlinesHistoryEntries', () => {
  const buildEntry = (deviceId: string, finalizedAtMs: number) => toResolvedLegacyPlanHistoryEntry({
    deviceId,
    deviceName: deviceId,
    objectiveKind: 'temperature' as const,
    targetTemperatureC: 21,
    targetPercent: null,
    deadlineAtMs: finalizedAtMs,
    startedAtMs: finalizedAtMs - HOUR_MS,
    finalizedAtMs,
    startProgressC: 18,
    startProgressPercent: null,
    finalProgressC: 21,
    finalProgressPercent: null,
    initialEnergyNeededKWh: 2,
    outcome: 'met' as const,
    metAtMs: finalizedAtMs,
    usedDeadlineReserve: false,
    observedIntervals: [],
    discoveredFrom: 'observation' as const,
    id: `entry-${deviceId}-${finalizedAtMs}`,
    originalPlan: null,
    finalPlan: null,
  });

  it('returns an empty list when payload is null', () => {
    expect(resolveDeadlinesHistoryEntries(null)).toEqual([]);
  });

  it('flattens entries across devices, newest finalizedAtMs first', () => {
    const result = resolveDeadlinesHistoryEntries({
      version: 1,
      entriesByDeviceId: {
        dev_a: [buildEntry('dev_a', T0 + 1 * HOUR_MS), buildEntry('dev_a', T0 + 4 * HOUR_MS)],
        dev_b: [buildEntry('dev_b', T0 + 2 * HOUR_MS), buildEntry('dev_b', T0 + 3 * HOUR_MS)],
      },
    });
    expect(result.map((entry) => entry.finalizedAtMs)).toEqual([
      T0 + 4 * HOUR_MS,
      T0 + 3 * HOUR_MS,
      T0 + 2 * HOUR_MS,
      T0 + 1 * HOUR_MS,
    ]);
  });
});

// The panel's persisted Past tasks filter. Written out rather than imported so
// a rename of the key, which would drop every owner's saved filter, fails here.
const HISTORY_DEVICE_FILTER_STORAGE_KEY = 'pels.smart-tasks.history.deviceFilter';

const installHistorySurface = (): void => {
  const history = document.createElement('div');
  history.id = 'deadlines-history-root';
  document.body.replaceChildren(history);
};

// The panel module keeps the device filter it read from storage for its
// lifetime, so each spec imports a fresh copy: a page load, as the owner sees it.
const importFreshDeadlinesList = async (): Promise<typeof import('../src/ui/deadlinesList.ts')> => {
  vi.resetModules();
  return import('../src/ui/deadlinesList.ts');
};

it('uses the next live report after an unavailable roster without restarting an in-flight load', async () => {
  const { refreshDeadlinesList } = await importFreshDeadlinesList();
  const { applyDeferredObjectiveActivePlansPush } = await import('../src/ui/deferredObjectiveActivePlans.ts');
  const held = buildActivePlans([buildPlan({})]);
  const plan = held.plansByDeviceId.dev_a!;
  plan.report.pause = 'temperature_hold';
  if (plan.objectiveKind !== 'energy') plan.observedValue = 19;
  document.body.innerHTML = '<div id="deadlines-panel"><div id="deadlines-list-root"></div></div>';
  const unavailable = {
    ...buildActivePlans([]), liveUpdate: { sessionId: 'live', sequence: 1, roster: null },
  };
  let reads = 0;
  callApiMock.mockImplementation(async (_method: string, path: string) => {
    if (path === SETTINGS_UI_DEVICES_PATH) return { devices };
    if (path === SETTINGS_UI_BOOTSTRAP_PATH) {
      reads += 1;
      return { deferredObjectives: null, deferredObjectiveActivePlans: unavailable };
    }
    return null;
  });
  vi.useFakeTimers({ now: T0 });
  try {
    await refreshDeadlinesList();
    const roster = buildObjectiveSettings({ dev_a: enabledTemperatureEntry });
    expect(applyDeferredObjectiveActivePlansPush({
      ...held, liveUpdate: { sessionId: 'live', sequence: 2, roster },
    })).toBe(true);
    expect(document.body.textContent).toContain('temperature hold');
    expect(document.body.textContent).toContain('19');
    expect(applyDeferredObjectiveActivePlansPush({
      ...buildActivePlans([]), liveUpdate: { sessionId: 'live', sequence: 3, roster: buildObjectiveSettings({}) },
    })).toBe(true);
    expect(document.body.textContent).not.toContain('temperature hold');
    expect(reads).toBe(1);
  } finally {
    vi.useRealTimers();
    callApiMock.mockReset();
    document.body.replaceChildren();
  }
});

const renderHistoryThroughRefresh = async (
  refreshDeadlinesHistory: () => Promise<void>,
  history: SettingsUiDeferredObjectivePlanHistoryPayload,
): Promise<HTMLElement> => {
  callApiMock.mockImplementation((_method: string, path: string) => {
    if (path === SETTINGS_UI_DEFERRED_OBJECTIVE_HISTORY_PATH) return Promise.resolve(history);
    return Promise.reject(new Error(`unexpected path ${path}`));
  });
  await refreshDeadlinesHistory();
  return document.getElementById('deadlines-history-root') as HTMLElement;
};

// v2.7.4 — past-tasks device-filter persistence integration (PR-19). Exercises
// the controller round-trip: chip click → localStorage write → next render
// reads the persisted selection. Storage is shared across the suite; each
// test imports a fresh panel module and clears the storage key so a stale
// write from one test can't bleed into another.
describe('history device-filter persistence', () => {
  let refreshDeadlinesHistory: () => Promise<void>;

  const buildHistoryPayloadEntry = (deviceId: string, finalizedAtMs: number, deviceName: string) => toResolvedLegacyPlanHistoryEntry({
    id: `${deviceId}-${finalizedAtMs}`,
    deviceId,
    deviceName,
    objectiveKind: 'temperature' as const,
    targetTemperatureC: 21,
    targetPercent: null,
    deadlineAtMs: finalizedAtMs,
    startedAtMs: finalizedAtMs - HOUR_MS,
    finalizedAtMs,
    startProgressC: 18,
    startProgressPercent: null,
    finalProgressC: 21,
    finalProgressPercent: null,
    initialEnergyNeededKWh: 2,
    outcome: 'met' as const,
    metAtMs: finalizedAtMs,
    usedDeadlineReserve: false,
    observedIntervals: [],
    discoveredFrom: 'observation' as const,
    originalPlan: null,
    finalPlan: null,
  });

  const buildPayload = () => ({
    version: 1 as const,
    entriesByDeviceId: {
      dev_a: [buildHistoryPayloadEntry('dev_a', T0 + 1 * HOUR_MS, 'Boiler')],
      dev_b: [buildHistoryPayloadEntry('dev_b', T0 + 2 * HOUR_MS, 'Connected 300')],
    },
  });

  beforeEach(async () => {
    window.localStorage.removeItem(HISTORY_DEVICE_FILTER_STORAGE_KEY);
    callApiMock.mockReset();
    installHistorySurface();
    ({ refreshDeadlinesHistory } = await importFreshDeadlinesList());
  });

  afterEach(() => {
    window.localStorage.removeItem(HISTORY_DEVICE_FILTER_STORAGE_KEY);
    document.body.replaceChildren();
  });

  const findChip = (root: HTMLElement, label: string): HTMLButtonElement | null => (
    Array.from(root.querySelectorAll<HTMLButtonElement>('.deadlines-history__filter-row .plan-chip'))
      .find((chip) => (chip.textContent ?? '').trim() === label) ?? null
  );

  it('shows a retry after a failed history read and renders the archive on retry', async () => {
    callApiMock.mockRejectedValueOnce(new Error('history unavailable')).mockResolvedValueOnce(buildPayload());
    await refreshDeadlinesHistory();

    const surface = document.getElementById('deadlines-history-root') as HTMLElement;
    expect(surface.textContent).toContain('Past tasks couldn’t be loaded.');
    expect(surface.textContent).not.toContain('No completed tasks yet');

    surface.querySelector<HTMLElement>('md-text-button')?.click();
    await vi.waitFor(() => expect(surface.querySelectorAll('.plan-history-card')).toHaveLength(2));
  });

  it('persists the selected device id to localStorage when a chip is clicked', async () => {
    const surface = await renderHistoryThroughRefresh(refreshDeadlinesHistory, buildPayload());
    findChip(surface, 'Connected 300')?.click();
    expect(window.localStorage.getItem(HISTORY_DEVICE_FILTER_STORAGE_KEY)).toBe('dev_b');
  });

  it('clears the persisted filter when the active chip is tapped again', async () => {
    const surface = await renderHistoryThroughRefresh(refreshDeadlinesHistory, buildPayload());
    findChip(surface, 'Connected 300')?.click();
    expect(window.localStorage.getItem(HISTORY_DEVICE_FILTER_STORAGE_KEY)).toBe('dev_b');
    // Re-resolve the chip after the re-render so we click the current element.
    findChip(surface, 'Connected 300')?.click();
    expect(window.localStorage.getItem(HISTORY_DEVICE_FILTER_STORAGE_KEY)).toBeNull();
  });

  it('reads the persisted filter on the next render (simulates a reload)', async () => {
    window.localStorage.setItem(HISTORY_DEVICE_FILTER_STORAGE_KEY, 'dev_b');
    const surface = await renderHistoryThroughRefresh(refreshDeadlinesHistory, buildPayload());
    expect(findChip(surface, 'Connected 300')?.getAttribute('aria-pressed')).toBe('true');
    expect(findChip(surface, 'All')?.getAttribute('aria-pressed')).toBe('false');
    // Only Connected 300 rows render — Boiler entries are filtered out.
    const deviceCells = Array.from(
      surface.querySelectorAll<HTMLElement>('.plan-history-card__device'),
    ).map((el) => (el.textContent ?? '').trim());
    expect(deviceCells.every((name) => name === 'Connected 300')).toBe(true);
  });

  it('self-heals when the persisted filter points at a removed device', async () => {
    window.localStorage.setItem(HISTORY_DEVICE_FILTER_STORAGE_KEY, 'dev_removed');
    const surface = await renderHistoryThroughRefresh(refreshDeadlinesHistory, buildPayload());
    // No empty-state copy — the helper falls back to the unfiltered list when
    // the persisted target no longer exists; the chip row drops the dead
    // chip naturally because `resolveSmartTaskHistoryFilterDevices` only
    // enumerates devices that actually have entries.
    const deviceCells = Array.from(
      surface.querySelectorAll<HTMLElement>('.plan-history-card__device'),
    ).map((el) => (el.textContent ?? '').trim());
    expect(deviceCells).toContain('Boiler');
    expect(deviceCells).toContain('Connected 300');
  });
});

// Cost-on-list-rows — REAL state-path regression, now via per-entry provenance.
// Cost is no longer threaded as a live `costUnit` on the list state: each row
// scales + labels from the entry's recorded `costDisplay` (legacy entries — like
// the ones built here without the field — fall back to the recording-era øre/kr
// default `{ unit: 'kr', divisor: 100 }`). These entries carry RAW øre `totalCost`
// and no `costDisplay`, so they exercise the legacy fallback end-to-end through
// the history surface `refreshDeadlinesHistory()` renders: the persisted øre must
// be divided by 100 before it reads as kr. The tests pin BOTH that the cost
// reaches the row AND that the fallback scaling is applied, so a future
// regression that drops the entry-display path (or the øre→kr fallback) is
// caught here.
describe('history cost meta line (real state path)', () => {
  let refreshDeadlinesHistory: () => Promise<void>;

  // `totalCost` is the RAW persisted total in the scheme's minor unit (øre for
  // the default kr/100 scheme), exactly as the runtime accumulates it from
  // combined-price totals.
  const buildCostEntry = (totalCost: number, deliveredKWh: number) => toResolvedLegacyPlanHistoryEntry({
    id: `dev_cost-${totalCost}`,
    deviceId: 'dev_cost',
    deviceName: 'Connected 300',
    objectiveKind: 'temperature' as const,
    targetTemperatureC: 65,
    targetPercent: null,
    deadlineAtMs: T0 + 6 * HOUR_MS,
    startedAtMs: T0,
    finalizedAtMs: T0 + 5 * HOUR_MS,
    startProgressC: 50,
    startProgressPercent: null,
    finalProgressC: 65,
    finalProgressPercent: null,
    initialEnergyNeededKWh: 22.5,
    outcome: 'met' as const,
    metAtMs: T0 + 4 * HOUR_MS,
    usedDeadlineReserve: false,
    observedIntervals: [],
    discoveredFrom: 'observation' as const,
    originalPlan: null,
    finalPlan: null,
    totalCost,
    deliveredKWh,
  });

  const buildCostPayload = (totalCost: number, deliveredKWh: number) => ({
    version: 1 as const,
    entriesByDeviceId: {
      dev_cost: [buildCostEntry(totalCost, deliveredKWh)],
    },
  });

  beforeEach(async () => {
    callApiMock.mockReset();
    installHistorySurface();
    ({ refreshDeadlinesHistory } = await importFreshDeadlinesList());
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('renders the cost half from the entry display (legacy øre/kr fallback, not dead-wired)', async () => {
    // Legacy entry (no recorded display) → øre/kr fallback: 1234 øre / 100 ≈ 12 kr.
    const surface = await renderHistoryThroughRefresh(refreshDeadlinesHistory, buildCostPayload(1234, 18.2));
    const cost = surface.querySelector('.plan-history-card__cost');
    // The cost half renders — proving the entry-display path reaches the row,
    // not just when a test injects a display into the component.
    expect(cost).not.toBeNull();
    expect(cost?.textContent).toContain('Cost ≈');
    expect(cost?.textContent).toContain('18.2 kWh delivered');
  });

  it('applies the CostDisplay divisor — 150 øre @ divisor 100 reads "≈ 2 kr", not "≈ 150 kr"', async () => {
    // The P1 money bug: dropping the divisor labelled raw øre as kr, rendering
    // ~100× too much. 150 øre / 100 = 1.5 → Math.round → 2 kr.
    const surface = await renderHistoryThroughRefresh(refreshDeadlinesHistory, buildCostPayload(150, 1.5));
    const cost = surface.querySelector('.plan-history-card__cost');
    expect(cost?.textContent).toBe('Cost ≈ 2 kr · 1.5 kWh delivered');
    // Guard the regression direction explicitly: the raw øre figure must NOT
    // appear labelled as kr.
    expect(cost?.textContent).not.toContain('150 kr');
  });

  it('renders the row cost in WHOLE kroner (matches the week-divider rounding)', async () => {
    // 1234 øre → 12 kr, not "12.34". The divider above sums the same money and
    // rounds it (Math.round); the row must agree so one screen never shows two
    // precisions for the same figure.
    const surface = await renderHistoryThroughRefresh(refreshDeadlinesHistory, buildCostPayload(1234, 18.2));
    const cost = surface.querySelector('.plan-history-card__cost');
    expect(cost?.textContent).toBe('Cost ≈ 12 kr · 18.2 kWh delivered');
    expect(cost?.textContent).not.toContain('12.34');
  });

  it('renders an entry recorded under a Flow scheme verbatim, surviving a price-scheme switch', async () => {
    // The core fix: a run recorded with its own Flow display (12 @ divisor 1, EUR)
    // must render `≈ 12 EUR`, NOT divided by 100 as if it were øre — even though
    // the live boot/default would assume øre/kr. No live display is consulted.
    const entry = { ...buildCostEntry(12, 4), costDisplay: { unit: 'EUR', divisor: 1 } };
    const surface = await renderHistoryThroughRefresh(refreshDeadlinesHistory, {
      version: 1 as const,
      entriesByDeviceId: { dev_cost: [entry] },
    });
    const cost = surface.querySelector('.plan-history-card__cost');
    expect(cost?.textContent).toBe('Cost ≈ 12 EUR · 4.0 kWh delivered');
    expect(cost?.textContent).not.toContain('0 EUR');
  });

  it('row cost agrees with the week-divider roll-up for the same single-entry data', async () => {
    // One entry → its row cost and the week divider's single-entry roll-up are
    // the same money. Both must scale øre→kr identically (divisor applied once
    // each), so the divider heading and the row read the same figure rather
    // than the divider reading raw øre while the row reads kr (or vice-versa).
    const surface = await renderHistoryThroughRefresh(refreshDeadlinesHistory, buildCostPayload(150, 1.5));
    const rowCost = surface.querySelector('.plan-history-card__cost')?.textContent ?? '';
    const weekHeading = surface.querySelector('.deadlines-history__week')?.textContent ?? '';
    expect(rowCost).toContain('≈ 2 kr');
    expect(weekHeading).toContain('≈ 2 kr');
    // Neither surface labels raw øre as kr.
    expect(rowCost).not.toContain('150 kr');
    expect(weekHeading).not.toContain('150 kr');
  });
});
