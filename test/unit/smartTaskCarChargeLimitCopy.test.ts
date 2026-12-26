import { fixtureListStatus } from '../helpers/activePlanFixtures';
import { describe, expect, it } from 'vitest';
import {
  resolveCarChargeLimitOverlay,
  withCarChargeLimit,
} from '../../lib/objectives/deferredObjectives/activePlanDiagnosticReason';
import type { ActivePlanObservation } from '../../lib/objectives/deferredObjectives/diagnosticTypes';
import { inactiveTaskEvaluation } from '../../lib/objectives/deferredObjectives/taskEvaluation';
import type { DeferredObjectiveActivePlanV1 } from '../../packages/contracts/src/deferredObjectiveActivePlans';
import {
  resolveEffectivePlanStatus,
  resolveReportedCarChargeLimit,
} from '../../packages/shared-domain/src/smartTaskCopy/listStatus';
import {
  formatSmartTaskCarLimitGoalNote,
  formatSmartTaskCarLimitListLine,
  formatSmartTaskCarLimitReason,
  resolveSmartTaskCarChargeLimit,
  resolveSmartTaskDeviceIdleCause,
  resolveSmartTaskLiveCause,
} from '../../packages/shared-domain/src/smartTaskCopy/shortfallCauses';
import { resolveSmartTaskWidgetDetailCopy } from '../../packages/shared-domain/src/smartTaskCopy/widgetCopy';
import { partialDouble } from '../helpers/partialDouble';

// An EV smart task whose car's own charge limit sits below its target plans to
// that limit. A car stopped there has not met the task: it reads Device idle,
// and every surface names the car's limit and how to continue.

const diag = (fields: Partial<Pick<ActivePlanObservation, 'reachableTargetValue' | 'currentValue'>>) => (
  partialDouble<ActivePlanObservation>({
    evaluation: inactiveTaskEvaluation('ev', 100, 80), reachableTargetValue: 80, currentValue: 60, ...fields,
  })
);

describe('the plan\'s car-charge-limit overlay', () => {
  it('carries the cap while the car\'s limit holds the task below its target', () => {
    expect(resolveCarChargeLimitOverlay(diag({ reachableTargetValue: 70 }), undefined))
      .toEqual({ limitValue: 70, reached: false });
  });

  it('marks it reached once the car has stopped at its limit', () => {
    const atLimit = diag({ reachableTargetValue: 70, currentValue: 70 });
    const reachedAtLimit = { ...atLimit, evaluation: { ...atLimit.evaluation,
      completion: { kind: 'device_stopped' as const, stop: { kind: 'reported_limit' as const } } } };
    expect(resolveCarChargeLimitOverlay(reachedAtLimit, undefined))
      .toEqual({ limitValue: 70, reached: true });
  });

  it('has nothing to explain for a car that arrived above its target', () => {
    expect(resolveCarChargeLimitOverlay(diag({ reachableTargetValue: 70, currentValue: 85 }), undefined))
      .toBeUndefined();
  });

  it('clears it once the task can reach its target again', () => {
    expect(resolveCarChargeLimitOverlay(diag({ reachableTargetValue: 80 }), { limitValue: 70, reached: false }))
      .toBeUndefined();
  });

  it('holds it through a cycle with no reading, when the charger ended the session at the limit', () => {
    const reached = { limitValue: 70, reached: true };
    expect(resolveCarChargeLimitOverlay(diag({ currentValue: null, reachableTargetValue: 80 }), reached))
      .toBe(reached);
  });

  it('writes and drops the key without leaving an undefined behind', () => {
    const plan = partialDouble<DeferredObjectiveActivePlanV1>({ deviceId: 'ev' });
    const cap = { limitValue: 70, reached: false };
    expect(withCarChargeLimit(plan, cap)).toEqual({ deviceId: 'ev', carChargeLimit: cap });
    expect(Object.keys(withCarChargeLimit({ ...plan, carChargeLimit: cap }, undefined))).toEqual(['deviceId']);
  });
});

describe('car-limit copy', () => {
  const charging = resolveSmartTaskCarChargeLimit({ limitValue: 70, reached: false }, 80)!;
  const stopped = resolveSmartTaskCarChargeLimit({ limitValue: 70, reached: true }, 80)!;

  it('is resolved only when the limit sits below the target', () => {
    expect(charging).toEqual({ limitValue: 70, targetValue: 80, reached: false });
    expect(resolveSmartTaskCarChargeLimit(undefined, 80)).toBeNull();
    expect(resolveSmartTaskCarChargeLimit({ limitValue: 80, reached: false }, 80)).toBeNull();
    expect(resolveSmartTaskCarChargeLimit({ limitValue: 70, reached: false }, null)).toBeNull();
  });

  it('names the car\'s own limit and says the task charges to it', () => {
    expect(formatSmartTaskCarLimitReason(charging)).toBe(
      "Your car stops at its own charge limit of 70%, below this smart task’s 80% target."
        + ' PELS charges it to 70%.',
    );
    expect(formatSmartTaskCarLimitReason(stopped)).toBe(
      "Your car stopped at its own charge limit of 70%, below this smart task’s 80% target."
        + ' Raise the car’s charge limit to continue the task.',
    );
    expect(formatSmartTaskCarLimitListLine(charging)).toBe('Car stops at 70%');
    expect(formatSmartTaskCarLimitListLine(stopped)).toBe('Car stopped at its limit of 70%');
  });

  it('is never a cause: a task at risk on the way to the limit is short of time or room', () => {
    expect(resolveSmartTaskLiveCause(undefined)).toBeNull();
    expect(resolveSmartTaskWidgetDetailCopy({ statusId: 'at_risk' }).whyLabel)
      .toBe('Limited time left before the deadline.');
  });
});

describe('the list status of a task held below target by the car\'s limit', () => {
  const stopped = { limitValue: 70, reached: true };
  const charging = { limitValue: 70, reached: false };
  const base = {
    pending: false,
    targetValue: 80,
    latest: { planStatus: 'on_track' as const, hours: [] },
    liveCompletion: { kind: 'unavailable' as const },
  };

  it('reads device idle when the charger ended the session at the lower limit', () => {
    expect(fixtureListStatus({
      ...base, diagnosticReasonCode: 'objective_invalid_session', carChargeLimit: stopped,
    }, 0)).toBe('device_idle');
    expect(fixtureListStatus({
      ...base, diagnosticReasonCode: 'objective_invalid_session',
    }, 0)).toBe('paused_unplugged');
  });

  it('reads unplugged for a car unplugged on its way to a known lower limit', () => {
    // The recorder holds the last limit while the charger reports no level; a
    // car that never got there was unplugged, and the owner should plug it in.
    expect(fixtureListStatus({
      ...base, diagnosticReasonCode: 'objective_invalid_session', carChargeLimit: charging,
    }, 0)).toBe('paused_unplugged');
  });

  // Owner decision 2026-12-04: the task plans to the car's limit, so the plan's
  // own verdict on reaching it stands.
  it('keeps the plan\'s verdict before the car gets to a known lower limit', () => {
    expect(fixtureListStatus({
      ...base, carChargeLimit: charging,
      latest: { planStatus: 'on_track', hours: [{ startsAtMs: 1000, endsAtMs: (1000) + 3_600_000, plannedKWh: 1 }] },
    }, 0)).toBe('queued');
    expect(fixtureListStatus({
      ...base, carChargeLimit: charging, latest: { planStatus: 'at_risk', hours: [] },
    }, 0)).toBe('at_risk');
  });

  it('ignores a limit at or above the target', () => {
    expect(fixtureListStatus({
      ...base, carChargeLimit: { limitValue: 80, reached: true },
    }, 0)).toBe('on_track');
  });

  it('does not serve a cached status or car limit when price response is off', () => {
    expect(fixtureListStatus({
      ...base, diagnosticReasonCode: 'objective_price_feature_disabled', carChargeLimit: stopped,
    }, 0)).toBe('paused_prices_off');
    expect(fixtureListStatus(base, 0)).toBe('on_track');
  });

  // A pending plan has no committed status to overlay: the detail page shows
  // its pending hero and the Flow reports pending, so the chip does too.
  it.each([
    [undefined, 'building_plan'],
    ['invalid_session', 'paused_unplugged'],
    ['device_unmanaged', 'paused_unmanaged'],
    ['price_feature_disabled', 'paused_prices_off'],
    ['device_in_sub_home', 'unavailable'],
  ] as const)('keeps a pending plan on its pending ladder (%s)', (pendingReason, expected) => {
    expect(fixtureListStatus({
      ...base, pending: true, pendingReason, latest: null, carChargeLimit: stopped,
    }, 0)).toBe(expected);
    expect(fixtureListStatus({
      ...base, pending: true, pendingReason, carChargeLimit: stopped,
    }, 0)).toBe(expected);
  });

  // Durable exclusions outrank every overlay, the car limit included: the detail
  // page and the Flow condition treat these tasks as paused.
  it.each([
    ['objective_device_in_sub_home', 'unavailable'],
    ['objective_device_unmanaged', 'paused_unmanaged'],
  ] as const)('lets %s outrank a reached or pending car limit', (diagnosticReasonCode, expected) => {
    for (const carChargeLimit of [stopped, charging]) {
      expect(fixtureListStatus({ ...base, diagnosticReasonCode, carChargeLimit }, 0)).toBe(expected);
      expect(fixtureListStatus({
        ...base, pending: true, latest: null, diagnosticReasonCode, carChargeLimit,
      }, 0)).toBe(expected);
    }
  });
});

// The car's own limit below the target: the list chip, the widget row and the
// detail hero derive the status through one rule and explain it with one resolver.
describe('a known car limit below the target reads the same on every surface', () => {
  const listStatus = (
    planStatus: 'on_track' | 'at_risk' | 'cannot_meet', reached: boolean,
  ) => fixtureListStatus({
    pending: false, latest: { planStatus, hours: [] }, liveCompletion: { kind: 'unavailable' },
    targetValue: 80, carChargeLimit: { limitValue: 70, reached },
  }, 0);
  const heroStatus = (
    planStatus: 'on_track' | 'at_risk' | 'cannot_meet', reached: boolean,
  ) => resolveEffectivePlanStatus(planStatus, {
    liveCompletion: { kind: 'unavailable' }, targetValue: 80, carChargeLimit: { limitValue: 70, reached },
  });

  it.each([
    ['on_track', true], ['at_risk', true], ['cannot_meet', true],
    ['on_track', false], ['at_risk', false], ['cannot_meet', false],
  ] as const)('agrees on the status of a %s verdict (reached: %s)', (planStatus, reached) => {
    expect(listStatus(planStatus, reached)).toBe(heroStatus(planStatus, reached));
  });

  it('reads device idle once the car reached its limit, and the plan\'s verdict before', () => {
    expect(heroStatus('on_track', true)).toBe('device_idle');
    expect(heroStatus('cannot_meet', true)).toBe('device_idle');
    expect(heroStatus('on_track', false)).toBe('on_track');
    expect(heroStatus('cannot_meet', false)).toBe('cannot_meet');
  });

  it.each(['objective_device_in_sub_home', 'objective_device_unmanaged'] as const)(
    'lets %s outrank the car limit in the reported status too', (diagnosticReasonCode) => {
      expect(resolveEffectivePlanStatus('on_track', {
        liveCompletion: { kind: 'unavailable' }, targetValue: 80, diagnosticReasonCode,
        carChargeLimit: { limitValue: 70, reached: true },
      })).toBe('on_track');
    },
  );

  it('ignores a stored limit that is not below the target', () => {
    expect(resolveEffectivePlanStatus('on_track', {
      liveCompletion: { kind: 'unavailable' }, targetValue: 70, carChargeLimit: { limitValue: 70, reached: true },
    })).toBe('on_track');
  });

  it('still reports a confirmed device-side stop as at risk under a known limit', () => {
    expect(resolveEffectivePlanStatus('on_track', {
      liveCompletion: { kind: 'unavailable' }, targetValue: 80, diagnosticReasonCode: 'objective_not_accepting_energy',
      carChargeLimit: { limitValue: 70, reached: false },
    })).toBe('at_risk');
    expect(resolveSmartTaskLiveCause('objective_not_accepting_energy')?.why).toBe('Device stopped taking power.');
  });
});

// The car's own stop never meets the task, at a limit it reports or one the car
// link sees: every surface reads Device idle and names how the task continues.
describe('a car stopped short of its target on its own', () => {
  it('reads device idle for the car link\'s own limit or schedule, whatever the plan said', () => {
    for (const diagnosticReasonCode of ['objective_device_limit', 'objective_device_schedule'] as const) {
      for (const planStatus of ['on_track', 'at_risk', 'cannot_meet'] as const) {
        expect(resolveEffectivePlanStatus(planStatus, {
          liveCompletion: { kind: 'device_idle' }, targetValue: 80, diagnosticReasonCode,
        })).toBe('device_idle');
      }
    }
  });

  it('explains each stop the same way on the widget, the list card and the detail hero', () => {
    const reached = resolveSmartTaskCarChargeLimit({ limitValue: 70, reached: true }, 80);
    expect(resolveSmartTaskDeviceIdleCause(reached, undefined)).toEqual({
      why: 'Car stopped at its limit of 70%.',
      recourseHint: 'Raise the car’s charge limit to reach the target.',
      listLine: 'Car stopped at its limit of 70%',
      reason: 'Your car stopped at its own charge limit of 70%, below this smart task’s 80% target.'
        + ' Raise the car’s charge limit to continue the task.',
    });
    expect(resolveSmartTaskWidgetDetailCopy({ statusId: 'device_idle', carChargeLimit: reached })).toEqual({
      whyLabel: 'Car stopped at its limit of 70%.', recourseHint: 'Raise the car’s charge limit to reach the target.',
    });
    expect(resolveSmartTaskDeviceIdleCause(null, 'objective_device_limit'))
      .toBe(resolveSmartTaskLiveCause('objective_device_limit'));
    expect(resolveSmartTaskDeviceIdleCause(null, 'objective_device_schedule'))
      .toBe(resolveSmartTaskLiveCause('objective_device_schedule'));
    expect(resolveSmartTaskWidgetDetailCopy({ statusId: 'device_idle', diagnosticReasonCode: 'objective_not_accepting_energy' }))
      .toEqual({ whyLabel: 'The device can draw again when power is available.', recourseHint: null });
  });
});

describe('the car limit every surface reports for an unplugged car', () => {
  const plan = (reached: boolean, diagnosticReasonCode?: 'objective_invalid_session' | 'objective_device_unmanaged') => ({
    diagnosticReasonCode, targetValue: 80, carChargeLimit: { limitValue: 70, reached },
  });

  it('drops a limit the car had not reached when it was unplugged', () => {
    expect(resolveReportedCarChargeLimit(plan(false, 'objective_invalid_session'))).toBeNull();
    expect(resolveEffectivePlanStatus('on_track', {
      ...plan(false, 'objective_invalid_session'), liveCompletion: { kind: 'unavailable' },
    })).toBe('on_track');
  });

  it('keeps a limit the car reached, since that charger ends the session with the car still in', () => {
    expect(resolveReportedCarChargeLimit(plan(true, 'objective_invalid_session'))?.reached).toBe(true);
    expect(resolveEffectivePlanStatus('on_track', {
      ...plan(true, 'objective_invalid_session'), liveCompletion: { kind: 'unavailable' },
    })).toBe('device_idle');
  });

  it('keeps an unreached limit on a plugged-in car and drops any limit on an excluded device', () => {
    expect(resolveReportedCarChargeLimit(plan(false))?.reached).toBe(false);
    expect(resolveReportedCarChargeLimit(plan(true, 'objective_device_unmanaged'))).toBeNull();
  });

  it('agrees with the list chip, which pauses that car as unplugged', () => {
    expect(fixtureListStatus({
      ...plan(false, 'objective_invalid_session'), pending: false,
      latest: { planStatus: 'on_track', hours: [] }, liveCompletion: { kind: 'unavailable' },
    }, 0)).toBe('paused_unplugged');
  });
});

describe('the goal field\'s car-limit note', () => {
  const ev = { kind: 'ev_soc' as const, carChargeLimitPercent: 70 };

  it('says the task plans to the car\'s limit while the goal sits above it', () => {
    expect(formatSmartTaskCarLimitGoalNote(ev, 80))
      .toBe('Your car is set to stop at 70%. PELS charges it to 70%. Raise the car’s charge limit to reach this target.');
  });

  it('says nothing at or below the limit, for another goal, or without a reported limit', () => {
    expect(formatSmartTaskCarLimitGoalNote(ev, 70)).toBeNull();
    expect(formatSmartTaskCarLimitGoalNote(ev, null)).toBeNull();
    expect(formatSmartTaskCarLimitGoalNote({ ...ev, kind: 'energy' }, 80)).toBeNull();
    expect(formatSmartTaskCarLimitGoalNote({ kind: 'ev_soc' }, 80)).toBeNull();
  });
});
