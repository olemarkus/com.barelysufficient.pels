import {
  PLAN_REASON_CODES,
  formatDeviceReasonUserFacing,
  readDeviceReasonDetail,
  resolveReportedLoadAfterPauseText,
  resolveSurplusHoldReportedLoadText,
  type DeviceReason,
} from '../../packages/shared-domain/src/planReasonSemantics';
import {
  PLAN_STATE_DAILY_BUDGET_STATUS,
  PLAN_STATE_DEFERRED_OBJECTIVE_AVOID_STATUS,
  PLAN_STATE_CAPACITY_STATUS,
  PLAN_STATE_GRID_IMPORT_STATUS,
  PLAN_STATE_HOURLY_BUDGET_EXHAUSTED_STATUS,
} from '../../packages/shared-domain/src/planStateLabels';

const BANNED = /\b(shed|restore|headroom|shortfall|backoff|invariant|soft limit|controlled|uncontrolled)\b/i;

describe('formatDeviceReasonUserFacing — terminology guide alignment', () => {
  const cases: ReadonlyArray<{ label: string; reason: DeviceReason; expected: string }> = [
    {
      label: 'shortfall reason maps to the manual action label',
      reason: { code: PLAN_REASON_CODES.shortfall, shortfallKw: 1.1 },
      expected: 'Manual action needed. Peak demand may exceed your target.',
    },
    {
      label: 'capacity hold maps to the peak demand target label',
      reason: { code: PLAN_REASON_CODES.capacity },
      expected: PLAN_STATE_CAPACITY_STATUS,
    },
    {
      label: 'grid import hold names no setting, since the main fuse can set the ceiling',
      reason: { code: PLAN_REASON_CODES.gridImport },
      expected: PLAN_STATE_GRID_IMPORT_STATUS,
    },
    {
      label: 'daily budget shed maps to the today\'s daily-budget label',
      reason: { code: PLAN_REASON_CODES.dailyBudget },
      expected: PLAN_STATE_DAILY_BUDGET_STATUS,
    },
    {
      label: 'hourly budget shed maps to the next-hour budget line',
      reason: { code: PLAN_REASON_CODES.hourlyBudget },
      expected: PLAN_STATE_HOURLY_BUDGET_EXHAUSTED_STATUS,
    },
    {
      label: 'an end-of-hour drain hold names the ending hour, the same line as the card',
      reason: { code: PLAN_REASON_CODES.endOfHourDrain },
      expected: 'Waiting to resume — this hour is ending',
    },
    {
      label: 'deferred objective avoid maps to the waiting-for-cheaper-hours label',
      reason: { code: PLAN_REASON_CODES.deferredObjectiveAvoid },
      expected: PLAN_STATE_DEFERRED_OBJECTIVE_AVOID_STATUS,
    },
    {
      label: 'cooldown restore maps to the waiting-to-resume label',
      reason: { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 30 },
      expected: 'Waiting to resume — 30s',
    },
    {
      label: 'cooldown shedding maps to the waiting-after-limiting label',
      reason: { code: PLAN_REASON_CODES.cooldownShedding, remainingSec: 30 },
      expected: 'Waiting after limiting a device (30s)',
    },
    {
      label: 'post-restore meter wait has no estimated countdown',
      reason: { code: PLAN_REASON_CODES.meterSettling },
      expected: 'Waiting for a new power reading',
    },
    {
      label: 'meter settling maps to the meter-stabilise label',
      reason: { code: PLAN_REASON_CODES.meterSettling, remainingSec: 10 },
      expected: 'Waiting for power meter to stabilise (10s)',
    },
    {
      label: 'activation backoff maps to the delaying-restart label',
      reason: { code: PLAN_REASON_CODES.activationBackoff, remainingSec: 60 },
      expected: 'Delaying restart after recent failed attempt (60s)',
    },
    {
      label: 'restore pending maps to the resume-pending label',
      reason: { code: PLAN_REASON_CODES.restorePending, remainingSec: 5 },
      expected: 'Resume pending (5s)',
    },
    {
      label: 'restore throttled maps to the delaying-restart label',
      reason: { code: PLAN_REASON_CODES.restoreThrottled },
      expected: 'Delaying restart to avoid rapid cycling',
    },
    {
      label: 'swap pending names the target',
      reason: { code: PLAN_REASON_CODES.swapPending, targetName: 'Water Heater' },
      expected: 'Making room for higher-priority device (Water Heater)',
    },
    {
      label: 'swapped out names the target',
      reason: { code: PLAN_REASON_CODES.swappedOut, targetName: 'EV Charger' },
      expected: 'Limited so EV Charger can run',
    },
    {
      label: 'capacity control off maps to the power-limit label',
      reason: { code: PLAN_REASON_CODES.capacityControlOff },
      expected: 'Power-limit control off',
    },
    {
      // The stepped fairness rule names where the device IS and what would lift
      // the hold. It read "Blocked by safety rule" until 2026-08-02: jargon, not
      // a safety rule, and "blocked" overstates a rule that only refuses
      // increases.
      label: 'shed invariant names the device step, not the invariant cap',
      reason: {
        code: PLAN_REASON_CODES.shedInvariant,
        fromStep: 'low',
        toStep: 'high',
        shedDeviceCount: 1,
        // `maxStep` is the invariant's cap, NOT where the device is — prod
        // 2026-07-05 rendered it and claimed "Limited to Low" for a device
        // running at Medium. It must not appear in the sentence.
        maxStep: 'mid',
      },
      expected: 'Holding at Low — cannot increase while 1 device is limited',
    },
    {
      label: 'shed invariant pluralises the device count and formats ampere steps',
      reason: {
        code: PLAN_REASON_CODES.shedInvariant,
        fromStep: '6a',
        toStep: '16a',
        shedDeviceCount: 2,
        maxStep: '6a',
      },
      expected: 'Holding at 6 A — cannot increase while 2 devices are limited',
    },
    {
      label: 'shed invariant drops the step clause when the observed step is unknown',
      reason: {
        code: PLAN_REASON_CODES.shedInvariant,
        fromStep: 'unknown',
        toStep: '16a',
        shedDeviceCount: 3,
        maxStep: '6a',
      },
      expected: 'Holding — cannot increase while 3 devices are limited',
    },
    {
      // Swap-shaped on purpose. On the plain path the negated margin and the
      // naive `need − available` now agree, so a plain fixture cannot tell the
      // resolver from the shortcut. Here they still diverge: raw available is
      // 2.4 kW against a 2.0 kW need, yet the swap reserve leaves 1.7 kW
      // effective, so the honest gap is 0.3 kW and `need − available` would say
      // there is no gap at all. Prod 2026-08-01 was this class of error.
      label: 'insufficient headroom renders the admission-accurate shortfall, not need − available',
      reason: {
        code: PLAN_REASON_CODES.insufficientHeadroom,
        needKw: 2,
        availableKw: 2.4,
        admissionMarginKw: -0.3,
        penaltyExtraKw: null,
        swapReserveKw: 0.3,
        effectiveAvailableKw: 1.7,
      },
      expected: 'Not enough available power to resume — 0.3 kW more needed',
    },
    {
      label: 'startup stabilization maps to the waiting-after-startup label',
      reason: { code: PLAN_REASON_CODES.startupStabilization },
      expected: 'Waiting after startup',
    },
    {
      label: 'keep reason without detail yields an empty status string',
      reason: { code: PLAN_REASON_CODES.keep, detail: null },
      expected: '',
    },
    {
      label: 'keep reason with detail capitalises the detail',
      reason: { code: PLAN_REASON_CODES.keep, detail: 'recently restored' },
      expected: 'Recently restored',
    },
    {
      label: 'inactive reason adds the detail in parentheses',
      reason: { code: PLAN_REASON_CODES.inactive, detail: 'charger is unplugged' },
      expected: 'Off for now (charger is unplugged)',
    },
    {
      label: 'a charger that has not started the session says what to check',
      reason: { code: PLAN_REASON_CODES.inactive, detail: 'charger has not started the session' },
      expected: 'Off for now (charger has not started the session). Check authorisation and schedules in its app.',
    },
    {
      label: 'a session the car stopped says when it charges again',
      reason: { code: PLAN_REASON_CODES.inactive, detail: 'car stopped charging' },
      expected: 'Off for now (car stopped charging). It charges again when the car asks.',
    },
    {
      label: 'a refused start says PELS tries again',
      reason: { code: PLAN_REASON_CODES.inactive, detail: 'device refused the command' },
      expected: 'Off for now (device refused the command). PELS tries again within an hour.',
    },
    {
      label: 'an unanswered start says PELS tries again',
      reason: { code: PLAN_REASON_CODES.inactive, detail: 'device did not respond' },
      expected: 'Off for now (device did not respond). PELS tries again within an hour.',
    },
    {
      label: 'restore need with targets describes the transition',
      reason: {
        code: PLAN_REASON_CODES.restoreNeed,
        fromTarget: 'low',
        toTarget: 'high',
        needKw: 1.2,
      },
      expected: 'Raising target Low to High',
    },
    {
      label: 'restore need at the lowest step states the resume, not a no-op raise',
      reason: {
        code: PLAN_REASON_CODES.restoreNeed,
        fromTarget: 'low',
        toTarget: 'low',
        needKw: 1.2,
      },
      expected: 'Turning back on at Low',
    },
    {
      label: 'waiting for other devices maps to the explicit queue label',
      reason: { code: PLAN_REASON_CODES.waitingForOtherDevices },
      expected: 'Waiting to resume — other devices are ahead',
    },
    {
      label: 'neutral startup hold maps to the left-off label',
      reason: { code: PLAN_REASON_CODES.neutralStartupHold },
      expected: 'Left off after startup',
    },
  ];

  it.each(cases)('$label', ({ reason, expected }) => {
    expect(formatDeviceReasonUserFacing(reason)).toBe(expected);
  });

  it('never emits banned planner jargon for any reason code', () => {
    for (const { reason } of cases) {
      const text = formatDeviceReasonUserFacing(reason);
      expect(text).not.toMatch(BANNED);
    }
  });
});

describe('resolveReportedLoadAfterPauseText', () => {
  // Mirrors the pre-extraction inline formatter in
  // packages/settings-ui/src/ui/views/PlanDeviceCards.tsx so the test
  // anchors the helper's output to the wording the Overview generic card
  // shipped before the move into shared-domain.
  const referenceFormat = (currentDrawKw: number | undefined, detailRaw: unknown): string => {
    const measured = typeof currentDrawKw === 'number' && Number.isFinite(currentDrawKw)
      ? currentDrawKw.toFixed(1)
      : '–';
    const detail = typeof detailRaw === 'string' && detailRaw.trim().length > 0
      ? detailRaw.trim()
      : null;
    return detail
      ? `Still drawing ${measured} kW — ${detail}`
      : `Still drawing ${measured} kW — this still counts toward your usage`;
  };

  it('renders the plain "Still drawing … kW" sentence with the usage-consequence tail', () => {
    expect(resolveReportedLoadAfterPauseText({ currentDrawKw: 1.234, detail: null }))
      .toBe('Still drawing 1.2 kW — this still counts toward your usage');
  });

  it('appends the trimmed detail with an em-dash separator when present', () => {
    expect(resolveReportedLoadAfterPauseText({ currentDrawKw: 7.2, detail: '  EV charger ignored pause  ' }))
      .toBe('Still drawing 7.2 kW — EV charger ignored pause');
  });

  it('drops the phantom "after pause" framing in simulation mode (dryRun)', () => {
    // Simulation never actually paused the device, so the real-mode "after
    // pause" wording would assert an action that did not happen.
    expect(resolveReportedLoadAfterPauseText({ currentDrawKw: 2.1, detail: null, dryRun: true }))
      .toBe('Would still draw 2.1 kW — this still counts toward your usage (simulation)');
    expect(resolveReportedLoadAfterPauseText({ currentDrawKw: 2.1, detail: 'high household load', dryRun: true }))
      .toBe('Would still draw 2.1 kW — high household load (simulation)');
  });

  it('falls back to "–" when currentDrawKw is missing or non-finite', () => {
    expect(resolveReportedLoadAfterPauseText({ currentDrawKw: undefined, detail: null }))
      .toBe('Still drawing – kW — this still counts toward your usage');
    expect(resolveReportedLoadAfterPauseText({ currentDrawKw: Number.NaN, detail: null }))
      .toBe('Still drawing – kW — this still counts toward your usage');
  });

  it('drops non-string and empty detail values silently', () => {
    expect(resolveReportedLoadAfterPauseText({ currentDrawKw: 2, detail: undefined }))
      .toBe('Still drawing 2.0 kW — this still counts toward your usage');
    expect(resolveReportedLoadAfterPauseText({ currentDrawKw: 2, detail: '   ' }))
      .toBe('Still drawing 2.0 kW — this still counts toward your usage');
    expect(resolveReportedLoadAfterPauseText({ currentDrawKw: 2, detail: 42 }))
      .toBe('Still drawing 2.0 kW — this still counts toward your usage');
  });

  it('matches the pre-extraction inline formatter character-for-character', () => {
    const cases: ReadonlyArray<{ currentDrawKw: number | undefined; detail: unknown }> = [
      { currentDrawKw: 1.234, detail: null },
      { currentDrawKw: 7.2, detail: '  EV charger ignored pause  ' },
      { currentDrawKw: 0.06, detail: 'still drawing' },
      { currentDrawKw: undefined, detail: 'unknown source' },
      { currentDrawKw: Number.NaN, detail: null },
      { currentDrawKw: 2, detail: '   ' },
    ];
    for (const c of cases) {
      expect(resolveReportedLoadAfterPauseText(c)).toBe(referenceFormat(c.currentDrawKw, c.detail));
    }
  });
});

describe('resolveSurplusHoldReportedLoadText', () => {
  // Surplus-held dump load the user switched on by hand: names the reconcile,
  // NOT "after pause" (a baseline-off device was never paused).
  it('names the surplus reconcile with the measured draw', () => {
    expect(resolveSurplusHoldReportedLoadText({ currentDrawKw: 1.0 }))
      .toBe('Still reporting 1.0 kW — switching off to wait for solar surplus');
  });

  it('never uses the "after pause" phrasing', () => {
    expect(resolveSurplusHoldReportedLoadText({ currentDrawKw: 2.4 })).not.toContain('after pause');
  });

  it('falls back to "–" when the measured draw is missing or non-finite', () => {
    expect(resolveSurplusHoldReportedLoadText({ currentDrawKw: undefined }))
      .toBe('Still reporting – kW — switching off to wait for solar surplus');
    expect(resolveSurplusHoldReportedLoadText({ currentDrawKw: Number.NaN }))
      .toBe('Still reporting – kW — switching off to wait for solar surplus');
  });
});

describe('readDeviceReasonDetail', () => {
  // The cast at the PlanDeviceCards.tsx call site is now a published contract
  // between settings-ui and the shared-domain helper. This helper centralises
  // the narrowing so non-object values, nullish values, and objects without
  // `detail` all return `undefined` without an `as` cast leaking into callers.
  it('returns undefined for non-object inputs', () => {
    expect(readDeviceReasonDetail(undefined)).toBeUndefined();
    expect(readDeviceReasonDetail(null)).toBeUndefined();
    expect(readDeviceReasonDetail('string')).toBeUndefined();
    expect(readDeviceReasonDetail(42)).toBeUndefined();
    expect(readDeviceReasonDetail(true)).toBeUndefined();
  });

  it('returns undefined for objects without a `detail` property', () => {
    expect(readDeviceReasonDetail({ code: 'none' })).toBeUndefined();
    expect(readDeviceReasonDetail({})).toBeUndefined();
  });

  it('returns the raw `detail` value when present, including null and non-string', () => {
    expect(readDeviceReasonDetail({ code: 'keep', detail: 'recently restored' }))
      .toBe('recently restored');
    expect(readDeviceReasonDetail({ code: 'keep', detail: null })).toBeNull();
    // Non-string `detail` values are returned as-is; downstream consumers
    // (e.g. `resolveReportedLoadAfterPauseText`) decide whether to render them.
    expect(readDeviceReasonDetail({ code: 'other', detail: 42 })).toBe(42);
  });

  it('narrows a DeviceReason from the snapshot boundary without an `as` cast', () => {
    const reason: DeviceReason = { code: PLAN_REASON_CODES.keep, detail: 'over budget' };
    // Treat `reason` as `unknown` to match the snapshot-boundary call site.
    expect(readDeviceReasonDetail(reason as unknown)).toBe('over budget');
  });
});
