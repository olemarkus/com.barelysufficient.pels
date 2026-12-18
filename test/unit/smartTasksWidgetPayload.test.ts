/**
 * @vitest-environment node
 */
import { resolveSmartTaskAssessment } from '../../packages/shared-domain/src/smartTaskCopy/listStatus';
import type {
  DeferredObjectiveActivePlanV1,
} from '../../packages/contracts/src/deferredObjectiveActivePlans';
import { type ActivePlanFixture, resolveActivePlanFixtures } from '../helpers/activePlanFixtures';
import type {
  DeferredObjectivePlanHistoryEntry,
  ResolvedDeferredObjectivePlanHistoryEntry,
} from '../../packages/contracts/src/deferredObjectivePlanHistory';
import type {
  SettingsUiDeferredObjectivePlanHistoryPayload,
} from '../../packages/contracts/src/deferredObjectivePlanHistory';
import { toResolvedLegacyPlanHistoryEntry } from '../utils/planHistoryFixtures';
import type { TargetDeviceSnapshot, TemperatureObservedProbe } from '../../packages/contracts/src/types';
import {
  SMART_TASK_WIDGET_EMPTY_HINT,
  SMART_TASK_WIDGET_EMPTY_SUBTITLE,
} from '../../packages/shared-domain/src/smartTaskCopy/widgetCopy';
import { SMART_TASK_SUB_HOME_UNAVAILABLE } from '../../packages/shared-domain/src/objectiveWriteStrings';
import {
  SMART_TASK_DEVICE_UNMANAGED_RECOURSE,
  SMART_TASK_DEVICE_UNMANAGED_WHY,
} from '../../packages/shared-domain/src/smartTaskCopy/pendingReasons';
import {
  buildSmartTaskDeviceView,
  buildSmartTasksWidgetPayload,
  ENDED_ROW_CAP,
  ENDED_WINDOW_MS,
  ROW_CAP,
} from '../../widgets/smart_tasks/src/smartTasksWidgetPayload';
import { stateOfChargeFixture } from '../utils/stateOfChargeFixture';
import { resolveSmartTaskRowFacts } from '../../packages/shared-domain/src/smartTaskRowFacts';

const NOW = new Date('2026-05-26T10:00:00.000Z').getTime();
const HOUR = 60 * 60 * 1000;

const buildPlan = (overrides: Partial<ActivePlanFixture>): ActivePlanFixture => ({
  liveCompletion: { kind: 'unavailable' },
  deviceId: 'dev',
  deviceName: 'Device',
  objectiveKind: 'temperature',
  targetValue: 55,
  deadlineAtMs: NOW + 5 * HOUR,
  startedAtMs: NOW - HOUR,
  pending: false,
  objectiveSignature: 'sig',
  original: null,
  latest: {
    revision: 1,
    revisedAtMs: NOW,
    computedFromPricesUpTo: null,
    reason: 'flow_card',
    hours: [{ startsAtMs: NOW, endsAtMs: (NOW) + 3_600_000, plannedKWh: 1 }, { startsAtMs: NOW + HOUR, endsAtMs: (NOW + HOUR) + 3_600_000, plannedKWh: 1 }],
    energyNeededKWh: 2,
    planStatus: 'on_track',
  },
  ...overrides,
});

const buildDevice = (overrides: Partial<TargetDeviceSnapshot & TemperatureObservedProbe>): TargetDeviceSnapshot & TemperatureObservedProbe => ({
  id: 'dev',
  name: 'Device',
  zoneName: null,
  capabilities: [],
  ...overrides,
} as TargetDeviceSnapshot);

const buildInput = (plansByDeviceId: Record<string, ActivePlanFixture>, devices: TargetDeviceSnapshot[] = []) => ({
  // The widget payload builder consumes the RESOLVED active-plans view, produced
  // by the UI assembler in production. Resolve the fixtures at the same boundary.
  activePlans: resolveActivePlanFixtures(plansByDeviceId),
  devices,
  nowMs: NOW,
  timeZone: 'UTC',
});

describe('buildSmartTasksWidgetPayload', () => {
  test.each([undefined, 'awaiting_horizon_plan'] as const)(
    'shows the live price pause instead of a cached schedule (old reason: %s)', (pendingReason) => {
      const saved = buildPlan({});
      const paused = buildPlan({
        diagnosticReasonCode: 'objective_price_feature_disabled',
        pendingReason,
        latest: { ...saved.latest!, estimatedDurationText: '2h', planningSpeedKw: 1 },
      });
      const payload = buildSmartTasksWidgetPayload(buildInput({ dev: paused }));
      const pausedInput = buildInput({ dev: paused });
      expect(resolveSmartTaskRowFacts(pausedInput.activePlans.plansByDeviceId.dev, undefined, NOW).firstActionAtMs)
        .toBeNull();
      expect(payload.state).toBe('ready');
      if (payload.state !== 'ready') return;
      expect(payload.rows[0]).toMatchObject({
        statusLabel: 'Prices off',
        whyLabel: 'Respond to prices is off.',
        etaVerb: 'Due',
        planMetaLabel: null,
        confidenceLabel: null,
        chart: null,
      });
      expect(payload.rows[0].recourseHint)
        .toBe('Turn on Respond to prices in Settings → Price-aware devices.');
      const device = buildSmartTaskDeviceView(buildInput({ dev: paused }), 'dev');
      expect(device.active?.run).toEqual({ kind: 'none_ahead' });
      expect(device.active?.row.whyLabel).toBe('Respond to prices is off.');
      const recovered = buildSmartTasksWidgetPayload(buildInput({ dev: saved }));
      expect(recovered.state).toBe('ready');
      if (recovered.state !== 'ready') return;
      expect(recovered.rows[0].whyLabel).not.toBe('Respond to prices is off.');
      expect(buildSmartTaskDeviceView(buildInput({ dev: saved }), 'dev').active?.run)
        .toEqual({ kind: 'running_now' });
      const recoveredInput = buildInput({ dev: saved });
      expect(resolveSmartTaskRowFacts(recoveredInput.activePlans.plansByDeviceId.dev, undefined, NOW).firstActionAtMs)
        .toBe(NOW);
    },
  );

  test('returns empty payload with action hint when no active plans', () => {
    const payload = buildSmartTasksWidgetPayload({ activePlans: null, devices: [], nowMs: NOW });
    expect(payload).toEqual({
      state: 'empty',
      subtitle: SMART_TASK_WIDGET_EMPTY_SUBTITLE,
      hint: SMART_TASK_WIDGET_EMPTY_HINT,
    });
  });

  test('returns empty payload when every plan is satisfied', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      a: buildPlan({ deviceId: 'a', latest: { ...buildPlan({}).latest!, planStatus: 'satisfied' } }),
    }));
    expect(payload.state).toBe('empty');
  });

  test('shows an energy task in kWh, with the energy delivered so far as its current value', () => {
    const relay = buildPlan({
      deviceId: 'relay',
      deviceName: 'Water heater relay',
      objectiveKind: 'energy',
      targetValue: 6,
    });
    const payload = buildSmartTasksWidgetPayload({
      ...buildInput({ relay }),
      // 4 kWh delivered so far, from the runtime's delivery count.
      activePlans: resolveActivePlanFixtures({ relay }, () => 4),
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0]).toMatchObject({
      unitSymbol: 'kWh',
      currentValue: 4,
      targetValue: 6,
      targetActionVerb: 'Deliver',
    });
  });

  test('distinguishes a simulated booking from a live one', () => {
    const input = buildInput({ dev: buildPlan({}) });
    const plan = input.activePlans.plansByDeviceId.dev!;
    plan.report = resolveSmartTaskAssessment(plan, false, true);
    expect(buildSmartTaskDeviceView(input, 'dev').active?.run.kind).toBe('would_run_now');
  });

  test('a temperature hold suppresses the current booking on the device widget', () => {
    const input = buildInput({ dev: buildPlan({ diagnosticReasonCode: 'objective_waiting_for_plan' }) });
    const plan = input.activePlans.plansByDeviceId.dev!;
    plan.report = resolveSmartTaskAssessment(plan, true);
    expect(buildSmartTaskDeviceView(input, 'dev').active).toMatchObject({
      statusId: 'paused_temperature_hold',
      run: { kind: 'none_ahead' },
      row: { whyLabel: 'A temperature hold takes priority over this task.', chart: null, planMetaLabel: null },
    });
  });

  test('shows permitted idle energy with measured progress and no cached schedule', () => {
    const relay = buildPlan({
      objectiveKind: 'energy',
      targetValue: 6,
      liveCompletion: { kind: 'device_idle' },
      diagnosticReasonCode: 'objective_not_accepting_energy',
    });
    const input = { ...buildInput({ dev: relay }), activePlans: resolveActivePlanFixtures({ dev: relay }, () => 2) };
    const active = buildSmartTaskDeviceView(input, 'dev').active;
    expect(active?.statusId).toBe('device_idle');
    expect(active?.run).toEqual({ kind: 'none_ahead' });
    expect(active?.row).toMatchObject({
      statusLabel: 'Tentatively met',
      currentValue: 2,
      targetValue: 6,
      etaVerb: 'Due',
      planMetaLabel: 'Delivered 2.0 of 6.0 kWh',
      whyLabel: 'The device can draw again when power is available.',
      chart: null,
    });

    const atDeadline = { ...input, nowMs: relay.deadlineAtMs };
    expect(buildSmartTaskDeviceView(atDeadline, 'dev').active).toBeNull();
    expect(buildSmartTasksWidgetPayload(atDeadline).state).toBe('empty');
  });

  test('sorts cannot_meet → at_risk → pending → on_track', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      onTrack: buildPlan({ deviceId: 'onTrack', deviceName: 'On track' }),
      atRisk: buildPlan({
        deviceId: 'atRisk',
        deviceName: 'At risk',
        latest: { ...buildPlan({}).latest!, planStatus: 'at_risk' },
      }),
      pending: buildPlan({ deviceId: 'pending', deviceName: 'Pending', pending: true, latest: null }),
      cannot: buildPlan({
        deviceId: 'cannot',
        deviceName: 'Cannot',
        latest: { ...buildPlan({}).latest!, planStatus: 'cannot_meet' },
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows.map((r) => r.deviceName)).toEqual(['Cannot', 'At risk', 'Pending']);
    expect(payload.overflowCount).toBe(1);
  });

  test('caps at 3 rows', () => {
    const plans: Record<string, DeferredObjectiveActivePlanV1> = {};
    for (let i = 0; i < 5; i += 1) {
      plans[`d${i}`] = buildPlan({ deviceId: `d${i}`, deviceName: `Dev ${i}`, deadlineAtMs: NOW + (i + 1) * HOUR });
    }
    const payload = buildSmartTasksWidgetPayload(buildInput(plans));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows).toHaveLength(ROW_CAP);
    expect(payload.overflowCount).toBe(2);
  });

  test('tie-breaks on ETA ascending, then deadline ascending', () => {
    // Same tier (on_track); ETA derives from last hour + 1h. First hour at NOW
    // so resolveSmartTaskListStatus doesn't collapse to 'queued'.
    const earlyEta = buildPlan({
      deviceId: 'early',
      deviceName: 'Early ETA',
      latest: {
        ...buildPlan({}).latest!,
        hours: [{ startsAtMs: NOW, endsAtMs: (NOW) + 3_600_000, plannedKWh: 1 }],
      },
      deadlineAtMs: NOW + 8 * HOUR,
    });
    const lateEta = buildPlan({
      deviceId: 'late',
      deviceName: 'Late ETA',
      latest: {
        ...buildPlan({}).latest!,
        hours: [{ startsAtMs: NOW, endsAtMs: (NOW) + 3_600_000, plannedKWh: 1 }, { startsAtMs: NOW + 2 * HOUR, endsAtMs: (NOW + 2 * HOUR) + 3_600_000, plannedKWh: 1 }],
      },
      deadlineAtMs: NOW + 4 * HOUR,
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ late: lateEta, early: earlyEta }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows.map((r) => r.deviceName)).toEqual(['Early ETA', 'Late ETA']);
  });

  test('uses the deadline (not the planner ETA) as the displayed finish time', () => {
    // Planner schedules a single hour at NOW, so etaMs = NOW + 1h, but the
    // deadline is much later. The displayed finishLabel must reflect the
    // deadline, not the projection — sort still uses ETA as the tie-break.
    const deadline = new Date('2026-05-26T18:30:00.000Z').getTime();
    const plan = buildPlan({
      deviceId: 'dev',
      deadlineAtMs: deadline,
      latest: {
        ...buildPlan({}).latest!,
        hours: [{ startsAtMs: NOW, endsAtMs: (NOW) + 3_600_000, plannedKWh: 1 }],
      },
    });
    const payload = buildSmartTasksWidgetPayload({
      ...buildInput({ dev: plan }),
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].finishLabel).toBe('18:30');
  });

  test('joins live current value from device snapshot', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput(
      { dev: buildPlan({ deviceId: 'dev', targetValue: 55 }) },
      [buildDevice({
        id: 'dev',
        temperature: {
          currentTemperature: 42,
          target: { id: 'target_temperature', value: 55, unit: '°C' },
        },
      })],
    ));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].currentValue).toBe(42);
    expect(payload.rows[0].targetValue).toBe(55);
    expect(payload.rows[0].unitSymbol).toBe('°C');
  });

  test('renders EV plans with % unit', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput(
      { ev: buildPlan({ deviceId: 'ev', objectiveKind: 'ev_soc', targetValue: 80 }) },
      [buildDevice({
        id: 'ev',
        // Built through the producer's fixture: the `as Partial<…>` cast silences
        // the compiler (the base type omits `stateOfCharge`), so a hand-written
        // literal here rots silently when the snapshot shape moves.
        stateOfCharge: stateOfChargeFixture({ percent: 60 }),
      } as Partial<TargetDeviceSnapshot>)],
    ));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].unitSymbol).toBe('%');
    expect(payload.rows[0].currentValue).toBe(60);
    expect(payload.rows[0].targetValue).toBe(80);
  });

  test('renders row with null currentValue when device snapshot is missing', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      dev: buildPlan({ deviceId: 'dev', deviceName: 'Lonely device' }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].currentValue).toBeNull();
    expect(payload.rows[0].deviceName).toBe('Lonely device');
  });

  test('classifies queued (plan ready, first hour in future) into the on_track tier', () => {
    const queuedPlan = buildPlan({
      deviceId: 'queued',
      deviceName: 'Queued',
      latest: {
        ...buildPlan({}).latest!,
        hours: [{ startsAtMs: NOW + 2 * HOUR, endsAtMs: (NOW + 2 * HOUR) + 3_600_000, plannedKWh: 1 }],
        planStatus: 'on_track',
      },
    });
    const atRiskPlan = buildPlan({
      deviceId: 'risk',
      deviceName: 'Risky',
      latest: { ...buildPlan({}).latest!, planStatus: 'at_risk' },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ queued: queuedPlan, risk: atRiskPlan }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows.map((r) => r.deviceName)).toEqual(['Risky', 'Queued']);
    expect(payload.rows[1].statusLabel).toBe('On track');
  });

  test('classifies paused_unplugged (EV unplugged mid-plan) into the pending tier', () => {
    const pausedPlan = buildPlan({
      deviceId: 'ev',
      deviceName: 'EV',
      objectiveKind: 'ev_soc',
      targetValue: 80,
      diagnosticReasonCode: 'objective_invalid_session',
    });
    const onTrackPlan = buildPlan({ deviceId: 'heat', deviceName: 'Heating' });
    const payload = buildSmartTasksWidgetPayload(buildInput({ ev: pausedPlan, heat: onTrackPlan }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows.map((r) => r.deviceName)).toEqual(['EV', 'Heating']);
    expect(payload.rows[0].statusLabel).toBe('Unplugged');
    expect(payload.rows[0].tone).toBe('muted');
  });

  test('replaces a committed cached schedule with honest separate-meter copy and no stale plan evidence', () => {
    const relocated = buildPlan({
      deviceId: 'relocated',
      deviceName: 'Garage heater',
      diagnosticReasonCode: 'objective_device_in_sub_home',
      startProgressValue: 50,
      progressSamples: [
        { atMs: NOW - HOUR, value: 50 },
        { atMs: NOW, value: 52 },
      ],
      kwhPerUnitProvenance: {
        source: 'bootstrap',
        kWhPerUnit: 0.5,
        acceptedSamples: 0,
        confidence: 'low',
        lastAcceptedAtMs: null,
      },
      latest: {
        ...buildPlan({}).latest!,
        planningSpeedKw: 2,
        estimatedDurationText: '2h 0m',
        rateMean: 0.5,
      },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ relocated }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0]).toMatchObject({
      statusLabel: 'Unavailable',
      tone: 'warn',
      etaVerb: 'Due',
      whyLabel: SMART_TASK_SUB_HOME_UNAVAILABLE,
      recourseHint: null,
      planMetaLabel: null,
      confidenceLabel: null,
      chart: null,
    });
  });

  test('does the same for an un-managed device: paused copy, no stale plan evidence', () => {
    const unmanaged = buildPlan({
      deviceId: 'unmanaged',
      deviceName: 'Garage heater',
      diagnosticReasonCode: 'objective_device_unmanaged',
      startProgressValue: 50,
      progressSamples: [
        { atMs: NOW - HOUR, value: 50 },
        { atMs: NOW, value: 52 },
      ],
      kwhPerUnitProvenance: {
        source: 'bootstrap',
        kWhPerUnit: 0.5,
        acceptedSamples: 0,
        confidence: 'low',
        lastAcceptedAtMs: null,
      },
      latest: {
        ...buildPlan({}).latest!,
        planningSpeedKw: 2,
        estimatedDurationText: '2h 0m',
        rateMean: 0.5,
      },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ unmanaged }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0]).toMatchObject({
      statusLabel: 'Not managed',
      tone: 'muted',
      etaVerb: 'Due',
      whyLabel: SMART_TASK_DEVICE_UNMANAGED_WHY,
      recourseHint: SMART_TASK_DEVICE_UNMANAGED_RECOURSE,
      planMetaLabel: null,
      confidenceLabel: null,
      chart: null,
    });
  });

  test('uses canonical chip labels from shared-domain', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      a: buildPlan({ deviceId: 'a', latest: { ...buildPlan({}).latest!, planStatus: 'cannot_meet' } }),
      b: buildPlan({ deviceId: 'b', latest: { ...buildPlan({}).latest!, planStatus: 'at_risk' } }),
      c: buildPlan({ deviceId: 'c' }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows.map((r) => r.statusLabel)).toEqual(['Cannot finish', 'At risk', 'On track']);
    expect(payload.rows.map((r) => r.tone)).toEqual(['danger', 'warn', 'ok']);
  });

  test('attaches budget-cause why + recourse on a cannot_meet row', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      dev: buildPlan({
        deviceId: 'dev',
        latest: {
          ...buildPlan({}).latest!,
          planStatus: 'cannot_meet',
          floorShortfallCause: 'budget',
        },
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].whyLabel).toBe('Today’s daily budget runs out before the deadline.');
    expect(payload.rows[0].recourseHint).toBe(
      'Budget settings show whether future days need power reserved earlier.',
    );
  });

  test('honors a non-budget floorShortfallCause over run-up bucket noise', () => {
    // Regression for the Codex producer-precedence finding: a non-budget
    // producer cause must win even when dailyBudgetExhaustedBucketCount > 0
    // (the run-up merely brushed the cap). Must read as device-driven, not
    // budget-driven.
    const payload = buildSmartTasksWidgetPayload(buildInput({
      dev: buildPlan({
        deviceId: 'dev',
        latest: {
          ...buildPlan({}).latest!,
          planStatus: 'cannot_meet',
          floorShortfallCause: 'time_capacity',
        },
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].whyLabel).toBe('Not enough delivery before the deadline.');
    expect(payload.rows[0].recourseHint).toBe(
      'Check the device and its settings.',
    );
  });

  test('attaches device-cause why + recourse on a cannot_meet row', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      dev: buildPlan({
        deviceId: 'dev',
        latest: {
          ...buildPlan({}).latest!,
          planStatus: 'cannot_meet',
          // no budget signals — falls through to device cause
          floorShortfallCause: 'step_power',
        },
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].whyLabel).toBe('Not enough delivery before the deadline.');
    expect(payload.rows[0].recourseHint).toBe(
      'Check the device and its settings.',
    );
  });

  test('disambiguates at_risk into budget vs time with matching recourse', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      budget: buildPlan({
        deviceId: 'budget',
        deviceName: 'Budget risk',
        latest: {
          ...buildPlan({}).latest!,
          planStatus: 'at_risk',
          floorShortfallCause: 'budget',
        },
      }),
      time: buildPlan({
        deviceId: 'time',
        deviceName: 'Time risk',
        latest: { ...buildPlan({}).latest!, planStatus: 'at_risk' },
      }),
      // Higher-priority load takes the room the house limit leaves: the window is
      // long enough, so the row names the other devices and makes no time claim.
      load: buildPlan({
        deviceId: 'load',
        deviceName: 'Load risk',
        latest: { ...buildPlan({}).latest!, planStatus: 'at_risk', floorShortfallCause: 'higher_priority_load' },
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    const byId = Object.fromEntries(payload.rows.map((r) => [r.deviceId, r]));
    expect(byId.budget.whyLabel).toBe('Today’s daily budget may run out before the deadline.');
    expect(byId.budget.recourseHint).toBe(
      'Budget settings show whether future days need power reserved earlier.',
    );
    expect(byId.time.whyLabel).toBe('Limited time left before the deadline.');
    expect(byId.time.recourseHint).toBeNull();
    expect(byId.load.whyLabel).toBe('Other devices use the power your limit allows before the deadline.');
    expect(byId.load.recourseHint).toBeNull();
  });

  // A confirmed device-side cause downgrades an on-track plan and the row names
  // it; it never falls back to "limited time".
  test.each([
    ['objective_not_accepting_energy', 'Device stopped taking power.', null],
    ['objective_device_limit', 'Your car stopped at its own charge limit.',
      'Raise the car’s charge limit to reach the target.'],
    ['objective_device_schedule', 'Your car is delaying charging on its own schedule.',
      'Turn off the car’s own charging schedule or smart charging.'],
  ] as const)('reports a confirmed %s as at risk with its own why-line', (code, why, recourse) => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      dev: buildPlan({ deviceId: 'dev', diagnosticReasonCode: code }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].statusLabel).toBe('At risk');
    expect(payload.rows[0].whyLabel).toBe(why);
    expect(payload.rows[0].recourseHint).toBe(recourse);
  });

  test('counts a task done once the car stopped at its known limit below the target', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      done: buildPlan({
        deviceId: 'done', objectiveKind: 'ev_soc', targetValue: 80,
        carChargeLimit: { limitValue: 70, reached: true },
      }),
    }));
    expect(payload.state).toBe('empty');
  });

  test('keeps the plan\'s verdict, with no car-limit cause, before the car gets to its limit', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      charging: buildPlan({
        deviceId: 'charging', objectiveKind: 'ev_soc', targetValue: 80,
        carChargeLimit: { limitValue: 70, reached: false },
        latest: { ...buildPlan({}).latest!, planStatus: 'cannot_meet' },
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].statusLabel).toBe('Cannot finish');
    expect(payload.rows[0].whyLabel ?? '').not.toContain('charge limit');
  });

  test('says where the car stops on an on-track task its known limit caps', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      charging: buildPlan({
        deviceId: 'charging', objectiveKind: 'ev_soc', targetValue: 80,
        carChargeLimit: { limitValue: 70, reached: false },
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].statusLabel).toBe('On track');
    expect(payload.rows[0].whyLabel).toBe('Car stops at 70%');
  });

  test('suppresses plan-meta on a cannot_meet row so recourse stays above the fold', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      dev: buildPlan({
        deviceId: 'dev',
        latest: {
          ...buildPlan({}).latest!,
          planStatus: 'cannot_meet',
          energyNeededKWh: 7.2,
          planningSpeedKw: 2.4,
          estimatedDurationText: '3h 0m',
        },
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].planMetaLabel).toBeNull();
  });

  test('resolves producer-side word fields (Due verb on failing, kind action verb)', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      heat: buildPlan({
        deviceId: 'heat',
        latest: { ...buildPlan({}).latest!, planStatus: 'cannot_meet' },
      }),
      ev: buildPlan({
        deviceId: 'ev',
        objectiveKind: 'ev_soc',
        targetValue: 80,
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    const byId = Object.fromEntries(payload.rows.map((r) => [r.deviceId, r]));
    expect(byId.heat.etaVerb).toBe('Due');
    expect(byId.heat.targetActionVerb).toBe('Heat to');
    expect(byId.heat.targetNoun).toBe('Target');
    expect(byId.ev.etaVerb).toBe('Ready by');
    expect(byId.ev.targetActionVerb).toBe('Charge to');
  });

  test('suppresses the confidence chip while a building_plan task waits on prices', () => {
    const payload = buildSmartTasksWidgetPayload(buildInput({
      p: buildPlan({
        deviceId: 'p',
        pending: true,
        pendingReason: 'awaiting_horizon_plan',
        latest: null,
        kwhPerUnitProvenance: {
          source: 'bootstrap',
          kWhPerUnit: 0.5,
          acceptedSamples: 0,
          confidence: 'low',
          lastAcceptedAtMs: null,
        },
      }),
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].statusLabel).toBe('Waiting for a plan');
    expect(payload.rows[0].confidenceLabel).toBeNull();
  });

  test('attaches queued why with the first planned-hour time', () => {
    const queuedPlan = buildPlan({
      deviceId: 'queued',
      latest: {
        ...buildPlan({}).latest!,
        hours: [{ startsAtMs: NOW + 2 * HOUR, endsAtMs: (NOW + 2 * HOUR) + 3_600_000, plannedKWh: 1 }],
        planStatus: 'on_track',
      },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ queued: queuedPlan }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].statusLabel).toBe('On track');
    expect(payload.rows[0].whyLabel).toBe('Cheaper hours start at 12:00.');
    expect(payload.rows[0].recourseHint).toBeNull();
  });

  test('attaches awaiting-horizon why on a pending row', () => {
    const pendingPlan = buildPlan({
      deviceId: 'p',
      pending: true,
      pendingReason: 'awaiting_horizon_plan',
      latest: null,
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ p: pendingPlan }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].whyLabel).toBe('Waiting for tomorrow’s prices.');
    expect(payload.rows[0].recourseHint).toBeNull();
  });

  // A record seeded from a flow-card / settings edit carries no diagnostic yet.
  // The row must not borrow a blocker it has no evidence for: it claimed
  // "Waiting for tomorrow's prices" on a screen already showing them
  // (prod 2026-07-26).
  test('names no blocker on a pending row that carries no reason', () => {
    const pendingPlan = buildPlan({
      deviceId: 'p',
      pending: true,
      latest: null,
      kwhPerUnitProvenance: {
        source: 'bootstrap',
        kWhPerUnit: 0.5,
        acceptedSamples: 0,
        confidence: 'low',
        lastAcceptedAtMs: null,
      },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ p: pendingPlan }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].statusLabel).toBe('Waiting for a plan');
    expect(payload.rows[0].whyLabel).toBe('Waiting for a plan.');
    expect(payload.rows[0].recourseHint).toBeNull();
    // The copy branch and the suppression branch must agree about absence —
    // they disagreed before, so the row showed "Estimating" beside a "why" line
    // the suppression exists to let own the row.
    expect(payload.rows[0].confidenceLabel).toBeNull();
  });

  test('composes planMetaLabel from revision speed + duration + needed energy', () => {
    const plan = buildPlan({
      deviceId: 'dev',
      latest: {
        ...buildPlan({}).latest!,
        hours: [{ startsAtMs: NOW, endsAtMs: (NOW) + 3_600_000, plannedKWh: 1 }],
        energyNeededKWh: 7.2,
        planningSpeedKw: 2.4,
        estimatedDurationText: '3h 0m',
      },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ dev: plan }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    // Leads with the one-word "Estimate" label so the dense recap line is named
    // before its numbers (de-densing the detail panel's least-legible line).
    expect(payload.rows[0].planMetaLabel?.startsWith('Estimate ')).toBe(true);
    expect(payload.rows[0].planMetaLabel).toContain('≈3h 0m');
    expect(payload.rows[0].planMetaLabel).toContain('2.4 kW');
    expect(payload.rows[0].planMetaLabel).toContain('7.2 kWh');
  });

  test('brings an energy task meta line forward to the energy delivered since the revision', () => {
    // SHS2 lab, run A: the revision read 3.5 kWh / 2h 32m for two hours while 2.6 kWh went in.
    const ev = buildPlan({
      deviceId: 'ev',
      objectiveKind: 'energy',
      targetValue: 3.5,
      latest: {
        ...buildPlan({}).latest!,
        energyNeededKWh: 3.5,
        planningSpeedKw: 1.38,
        estimatedDurationText: '2h 32m',
      },
    });
    const payload = buildSmartTasksWidgetPayload({
      ...buildInput({ ev }),
      activePlans: resolveActivePlanFixtures({ ev }, () => 2.6),
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].planMetaLabel).toBe('Estimate ≈39m · 1.4 kW · ≈0.9 kWh');
  });

  test('brings a heating task meta line forward to the live temperature', () => {
    // Revision: 10 °C left at 0.4 kWh/°C, 4.4 kWh booked. Live: 5 °C left.
    const heater = buildPlan({
      deviceId: 'dev',
      latest: {
        ...buildPlan({}).latest!,
        progressDirection: 'increasing',
        energyNeededKWh: 4.4,
        energyExpectedKWh: 4,
        rateMean: 0.4,
        planningSpeedKw: 2,
        estimatedDurationText: '2h 12m',
      },
    });
    const device = buildDevice({
      temperature: { currentTemperature: 50, target: { id: 'target_temperature', value: 55, unit: '°C' } },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ dev: heater }, [device]));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].planMetaLabel).toBe('Estimate ≈1h 6m · 2.0 kW · ≈2.0–2.2 kWh');
  });

  test('composes planMetaLabel range form when expected differs from needed', () => {
    const plan = buildPlan({
      deviceId: 'dev',
      latest: {
        ...buildPlan({}).latest!,
        energyExpectedKWh: 7.0,
        energyNeededKWh: 8.0,
        planningSpeedKw: 2.4,
        estimatedDurationText: '3h 0m',
      },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ dev: plan }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].planMetaLabel).toContain('≈7.0–8.0 kWh');
  });

  test('emits confidence label only for cold-start non-cannot_meet rows', () => {
    const learningPlan = buildPlan({
      deviceId: 'learn',
      kwhPerUnitProvenance: {
        source: 'bootstrap',
        kWhPerUnit: 0.5,
        acceptedSamples: 0,
        confidence: 'low',
        lastAcceptedAtMs: null,
      },
      latest: { ...buildPlan({}).latest!, planStatus: 'at_risk' },
    });
    const settledPlan = buildPlan({
      deviceId: 'settled',
      kwhPerUnitProvenance: {
        source: 'learned',
        kWhPerUnit: 0.5,
        acceptedSamples: 12,
        confidence: 'low',
        lastAcceptedAtMs: NOW - HOUR,
      },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({
      learn: learningPlan,
      settled: settledPlan,
    }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    const byName = Object.fromEntries(payload.rows.map((r) => [r.deviceId, r]));
    expect(byName.learn.confidenceLabel).toBe('Estimating');
    expect(byName.settled.confidenceLabel).toBeNull();
  });

  test('attaches a Today/Tomorrow/weekday-shaped long deadline label', () => {
    const plan = buildPlan({
      deviceId: 'dev',
      deadlineAtMs: NOW + 4 * HOUR,
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ dev: plan }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    // Day-word resolution uses local Y/M/D so it varies with the host TZ;
    // assert the shape only. UTC time half is fixed by the explicit timeZone.
    expect(payload.rows[0].deadlineLongLabel).toMatch(/^(Today|Tomorrow|[A-Z][a-z]{2}) 14:00$/);
  });

  test('resolves the day word in the widget timeZone, not the host TZ', () => {
    // Regression for the Codex P2: now/deadline share a UTC calendar day but
    // cross midnight in Asia/Tokyo (+09). The day word must agree with the
    // time half (both in the widget zone) → "Tomorrow 08:00", not "Today".
    // Deterministic regardless of the CI host timezone.
    const now = new Date('2026-05-26T12:00:00.000Z').getTime(); // 21:00 JST, 26th
    const deadline = new Date('2026-05-26T23:00:00.000Z').getTime(); // 08:00 JST, 27th
    const payload = buildSmartTasksWidgetPayload({
      ...buildInput({ dev: buildPlan({ deviceId: 'dev', deadlineAtMs: deadline }) }),
      nowMs: now,
      timeZone: 'Asia/Tokyo',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].deadlineLongLabel).toBe('Tomorrow 08:00');
  });

  test('attaches a trajectory chart to active rows', () => {
    const plan = buildPlan({
      deviceId: 'dev',
      startProgressValue: 50,
      progressSamples: [
        { atMs: NOW - HOUR, value: 50 },
        { atMs: NOW, value: 52 },
      ],
      latest: { ...buildPlan({}).latest!, rateMean: 0.5 },
    });
    const payload = buildSmartTasksWidgetPayload(buildInput({ dev: plan }));
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows[0].chart?.mode).toBe('trajectory');
    expect(payload.rows[0].chart?.observed).toHaveLength(2);
  });
});

const buildHistoryEntry = (
  overrides: Partial<DeferredObjectivePlanHistoryEntry> = {},
): ResolvedDeferredObjectivePlanHistoryEntry => toResolvedLegacyPlanHistoryEntry({
  id: `entry-${Math.random()}`,
  deviceId: 'dev',
  deviceName: 'Device',
  objectiveKind: 'temperature',
  targetTemperatureC: 55,
  targetPercent: null,
  deadlineAtMs: NOW - HOUR,
  startedAtMs: NOW - 4 * HOUR,
  finalizedAtMs: NOW - HOUR,
  startProgressC: 40,
  startProgressPercent: null,
  finalProgressC: 55,
  finalProgressPercent: null,
  initialEnergyNeededKWh: 4,
  outcome: 'met',
  metAtMs: NOW - HOUR,
  usedDeadlineReserve: false,
  observedIntervals: [],
  discoveredFrom: 'observation',
  originalPlan: {
    hours: [
      { startsAtMs: NOW - 4 * HOUR, endsAtMs: (NOW - 4 * HOUR) + 3_600_000, plannedKWh: 1 },
      { startsAtMs: NOW - 3 * HOUR, endsAtMs: (NOW - 3 * HOUR) + 3_600_000, plannedKWh: 1 },
    ],
    energyNeededKWh: 2,
    planStatus: 'on_track',
    revisedAtMs: NOW - 4 * HOUR,
    kwhPerUnitMean: 0.5,
  },
  finalPlan: null,
  progressSamples: [
    { atMs: NOW - 4 * HOUR, valueC: 40, valuePercent: null },
    { atMs: NOW - 3 * HOUR, valueC: 48, valuePercent: null },
  ],
  ...overrides,
});

const historyPayload = (
  entriesByDeviceId: Record<string, ResolvedDeferredObjectivePlanHistoryEntry[]>,
): SettingsUiDeferredObjectivePlanHistoryPayload => ({ version: 1, entriesByDeviceId });

describe('buildSmartTasksWidgetPayload — recently ended section', () => {
  test('returns ready with only ended rows when there are no active plans', () => {
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload({ dev: [buildHistoryEntry({ deviceId: 'dev' })] }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.rows).toHaveLength(0);
    expect(payload.endedRows).toHaveLength(1);
    expect(payload.endedRows[0].outcomeLabel).toBe('Succeeded');
    expect(payload.endedRows[0].outcomeTone).toBe('ok');
    expect(payload.endedRows[0].chart?.mode).toBe('trajectory');
  });

  test('composes the success receipt on a met ended row', () => {
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload({ dev: [buildHistoryEntry({ deviceId: 'dev', outcome: 'met' })] }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    const row = payload.endedRows[0];
    expect(row.progressLabel).toContain('→');
    expect(row.reachedAtLabel).toMatch(/^reached at /);
    expect(row.whyLabel).toBeNull();
    expect(row.recourseHint).toBeNull();
  });

  test('names the car\'s limit on a run met there below its target', () => {
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload({ dev: [buildHistoryEntry({
        deviceId: 'dev', objectiveKind: 'ev_soc', targetTemperatureC: null, targetPercent: 80,
        startProgressC: null, startProgressPercent: 40, finalProgressC: null, finalProgressPercent: 70,
        metReason: 'observed_limit',
      })] }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.endedRows[0].whyLabel).toBe(
      "Your car's own charge limit is below this smart task's 80 % target. PELS counted the run as done at 70 %.",
    );
  });

  test('does not infer a legacy missed cause or recourse from budget-shaped telemetry', () => {
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload({
        dev: [buildHistoryEntry({
          deviceId: 'dev',
          outcome: 'missed',
          metAtMs: null,
          finalProgressC: 48,
          finalPlan: {
            hours: [{ startsAtMs: NOW - 4 * HOUR, endsAtMs: (NOW - 4 * HOUR) + 3_600_000, plannedKWh: 1 }],
            energyNeededKWh: 4,
            planStatus: 'cannot_meet',
            revisedAtMs: NOW - 4 * HOUR,
            kwhPerUnitMean: 0.5,
            // A legacy budget counter does not establish a recorded delivery cause.
            dailyBudgetExhaustedBucketCount: 4,
            },
        })],
      }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    const row = payload.endedRows[0];
    expect(row.whyLabel).toBe('Delivery blockers were not recorded for this earlier task.');
    expect(row.recourseHint).toBe('Check the device and its settings.');
    expect(row.reachedAtLabel).toBeNull();
  });

  test('reports a device idle outcome with its measured energy and target', () => {
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload({
        dev: [{
          ...buildHistoryEntry({ outcome: 'device_idle', metAtMs: null }),
          objectiveKind: 'energy',
          targetValue: 6,
          finalProgressValue: 2,
          progressDirection: 'increasing',
        }],
      }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    if (payload.state !== 'ready') throw new Error('Expected an ended task');
    expect(payload.endedRows[0]).toMatchObject({
      outcomeLabel: 'Device idle',
      outcomeTone: 'muted',
      whyLabel: 'The device stopped taking power while PELS allowed it to run.',
      recourseHint: 'Check the device and its settings.',
    });
    expect(payload.endedRows[0].progressLabel).toMatch(/2(?:\.0)? kWh delivered.*target 6(?:\.0)? kWh/);
  });

  test('includes all outcomes (met / missed / abandoned), newest finalized first', () => {
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload({
        a: [buildHistoryEntry({ deviceId: 'a', deviceName: 'Met', outcome: 'met', finalizedAtMs: NOW - 3 * HOUR })],
        b: [buildHistoryEntry({ deviceId: 'b', deviceName: 'Missed', outcome: 'missed', metAtMs: null, finalizedAtMs: NOW - HOUR })],
        c: [buildHistoryEntry({ deviceId: 'c', deviceName: 'Abandoned', outcome: 'abandoned', metAtMs: null, finalizedAtMs: NOW - 2 * HOUR })],
      }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.endedRows.map((r) => r.deviceName)).toEqual(['Missed', 'Abandoned', 'Met']);
    expect(payload.endedRows.map((r) => r.outcomeLabel)).toEqual(['Missed', 'Abandoned', 'Succeeded']);
  });

  test('excludes entries finalized before the 24h window or in the future', () => {
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload({
        old: [buildHistoryEntry({ deviceId: 'old', finalizedAtMs: NOW - ENDED_WINDOW_MS - HOUR })],
        future: [buildHistoryEntry({ deviceId: 'future', finalizedAtMs: NOW + HOUR })],
      }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('empty');
  });

  test('caps the ended section', () => {
    const entries: Record<string, ResolvedDeferredObjectivePlanHistoryEntry[]> = {};
    for (let i = 0; i < ENDED_ROW_CAP + 3; i += 1) {
      entries[`d${i}`] = [buildHistoryEntry({ deviceId: `d${i}`, finalizedAtMs: NOW - (i + 1) * 60 * 1000 })];
    }
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload(entries),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    expect(payload.endedRows).toHaveLength(ENDED_ROW_CAP);
  });

  test('keeps distinct rows (with distinct ids) for multiple ended runs of the same device', () => {
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload({
        dev: [
          buildHistoryEntry({ id: 'run-late', deviceId: 'dev', finalizedAtMs: NOW - HOUR }),
          buildHistoryEntry({ id: 'run-early', deviceId: 'dev', finalizedAtMs: NOW - 3 * HOUR }),
        ],
      }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    // Both runs render (newest first) and carry their unique history-entry id so
    // the detail view can open the exact run the user tapped.
    expect(payload.endedRows.map((r) => r.id)).toEqual(['run-late', 'run-early']);
    expect(payload.endedRows[0].deviceId).toBe('dev');
    expect(payload.endedRows[1].deviceId).toBe('dev');
  });

  test('applies the ended cap to renderable rows (filters nulls before slicing)', () => {
    // Newest entry is unrenderable (no target); it must not consume a cap slot
    // and hide an older valid row.
    const entries: Record<string, ResolvedDeferredObjectivePlanHistoryEntry[]> = {
      bad: [buildHistoryEntry({
        id: 'bad', deviceId: 'bad', targetTemperatureC: null, targetPercent: null, finalizedAtMs: NOW - 60 * 1000,
      })],
    };
    for (let i = 0; i < ENDED_ROW_CAP; i += 1) {
      entries[`ok${i}`] = [buildHistoryEntry({ id: `ok${i}`, deviceId: `ok${i}`, finalizedAtMs: NOW - (i + 2) * 60 * 1000 })];
    }
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null, history: historyPayload(entries), devices: [], nowMs: NOW, timeZone: 'UTC',
    });
    expect(payload.state).toBe('ready');
    if (payload.state !== 'ready') return;
    // Cap-many valid rows shown; the null-target newest entry is dropped, not counted.
    expect(payload.endedRows).toHaveLength(ENDED_ROW_CAP);
    expect(payload.endedRows.some((r) => r.id === 'bad')).toBe(false);
  });

  test('empty when neither active nor ended content exists', () => {
    const payload = buildSmartTasksWidgetPayload({
      activePlans: null,
      history: historyPayload({}),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    });
    expect(payload.state).toBe('empty');
  });
});

describe('buildSmartTaskDeviceView', () => {
  test('words the device\'s running task as the list does, beyond the list\'s three-row cap', () => {
    const plans: Record<string, ActivePlanFixture> = {};
    for (let i = 0; i < 5; i += 1) {
      plans[`d${i}`] = buildPlan({ deviceId: `d${i}`, deviceName: `Dev ${i}`, deadlineAtMs: NOW + (i + 1) * HOUR });
    }
    const view = buildSmartTaskDeviceView(buildInput(plans), 'd4');
    expect(view.active?.row).toMatchObject({ deviceId: 'd4', statusLabel: expect.any(String) });
    // NOW sits inside the plan's first booked hour.
    expect(view.active?.run).toEqual({ kind: 'running_now' });
    expect(view.endedToday).toBeNull();
  });

  test('names the next booked hour after now, never one already past', () => {
    const latest = buildPlan({}).latest!;
    const at = (hours: Array<{ startsAtMs: number; endsAtMs: number; plannedKWh: number }>) => buildSmartTaskDeviceView(
      buildInput({ dev: buildPlan({ latest: { ...latest, hours } }) }), 'dev',
    ).active?.run;
    expect(at([{ startsAtMs: NOW - 2 * HOUR, endsAtMs: (NOW - 2 * HOUR) + 3_600_000, plannedKWh: 1 }, { startsAtMs: NOW + 2 * HOUR, endsAtMs: (NOW + 2 * HOUR) + 3_600_000, plannedKWh: 1 },
      { startsAtMs: NOW + 3 * HOUR, endsAtMs: (NOW + 3 * HOUR) + 3_600_000, plannedKWh: 0 }])).toEqual({ kind: 'next', startsAtMs: NOW + 2 * HOUR });
    expect(at([{ startsAtMs: NOW - 2 * HOUR, endsAtMs: (NOW - 2 * HOUR) + 3_600_000, plannedKWh: 1 }])).toEqual({ kind: 'none_ahead' });
  });

  test('keeps only a task that ended today, newest first', () => {
    const view = buildSmartTaskDeviceView({
      activePlans: null,
      history: historyPayload({
        dev: [
          buildHistoryEntry({ id: 'yesterday', finalizedAtMs: NOW - 11 * HOUR }),
          buildHistoryEntry({ id: 'early', finalizedAtMs: NOW - 4 * HOUR }),
          buildHistoryEntry({ id: 'late', finalizedAtMs: NOW - HOUR }),
        ],
      }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    }, 'dev');
    expect(view.active).toBeNull();
    expect(view.endedToday?.id).toBe('late');
    // 10:00 UTC: an entry finalized at 23:00 the day before is not today's.
    const onlyYesterday = buildSmartTaskDeviceView({
      activePlans: null,
      history: historyPayload({ dev: [buildHistoryEntry({ finalizedAtMs: NOW - 11 * HOUR })] }),
      devices: [],
      nowMs: NOW,
      timeZone: 'UTC',
    }, 'dev');
    expect(onlyYesterday.endedToday).toBeNull();
  });
});
