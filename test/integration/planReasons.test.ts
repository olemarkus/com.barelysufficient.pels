import { headroomFixture } from '../utils/planContextPowerFixture';
import type { PlanLimitBinding } from '../../lib/plan/planContext';
import { SwapLedger } from '../../lib/plan/swap';
import { fixtureLimitedSetpoints, fixtureSetpointLimit, fixtureTemperatureSetpointsEntry } from '../helpers/temperatureSetpointsFixture';
import { finalizePlanDevices, normalizeShedReasons, type ReasonContext } from '../../lib/plan/planReasons';
import {
  resolveBudgetHeldDeviceIds, resolveCeilingShortfall, resolveDrainHeldDeviceIds, type CeilingShortfallInputs,
} from '../../lib/plan/planReasonShortfall';
import { computeRestoreRequirementKw, estimateRestorePower } from '../../lib/plan/restore/accounting';
import { getRestoreNeed } from '../../lib/plan/restore/support';
import { buildRestoreHeadroomLedger } from '../../lib/plan/restore/headroomLedger';
import { buildRestoreHeadroomReason } from '../../lib/plan/planReasonStrings';
import { formatDeviceReasonUserFacing, PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemantics';
import { NEUTRAL_STARTUP_HOLD_REASON } from '../../lib/plan/restore/devices';
import { createPlanEngineState } from '../utils/planEngineStateFixture';
import { isTemperaturePlanDevice } from '../../lib/plan/planTemperatureDevice';
import { withBinaryDiscriminant } from '../../lib/plan/planTypes';
import type { DevicePlanDevice, MeteredDevicePlanDevice } from '../../lib/plan/planTypes';
import type { RestoreTiming } from '../../lib/plan/restore/timing';
import {
  applyShedTemperatureHoldForSpec, buildPlanDevice, restoreTimingFixture, steppedPlanDevice,
} from '../utils/planTestUtils';
import { fixtureDeviceReason, reasonText } from '../utils/deviceReasonTestUtils';
import { reasonContext } from '../helpers/reasonContext';

// Reads the moved `plannedTarget` off a plan device by narrowing through the
// temperature guard (the field lives on `TemperatureKind`, not the base).
const plannedTargetOf = (device: DevicePlanDevice | undefined): number | undefined =>
  (device && isTemperaturePlanDevice(device) ? device.plannedTarget : undefined);

// `buildPlanDevice` does not expose the moved `binaryControl` cluster on its
// override; regroup the observed on-state onto the built device explicitly.
const withBinaryOn = (device: DevicePlanDevice, on: boolean): DevicePlanDevice =>
  withBinaryDiscriminant({ ...device, binaryControl: { on } }) as DevicePlanDevice;

describe('normalizeShedReasons', () => {
  it.each([true, false])('only frames a retained shed as waiting for a task plan (previous shed %s)', (held) => {
    const device = buildPlanDevice({
      plannedState: 'keep', reason: { code: PLAN_REASON_CODES.keep, detail: null }, waitingForTaskPlan: true,
    });
    const [result] = normalizeShedReasons([device], reasonContext({
      lastPlannedShedIds: new Set(held ? [device.id] : []),
    }));
    expect(result?.reason.code).toBe(held ? PLAN_REASON_CODES.deferredObjectiveWaitingForPlan : PLAN_REASON_CODES.keep);
  });

  it('normalizes placeholder reasons to the mapped shed reason', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-1',
        plannedState: 'shed',
        reason: fixtureDeviceReason('restore low -> high (need 1.20kW)')!,
      })], reasonContext({
      shedReasons: new Map([['dev-1', fixtureDeviceReason('shed due to capacity-period budget')!]]),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
    }));

    expect(reasonText(device?.reason)).toBe('shed due to capacity-period budget');
  });

  it('preserves swap reasons instead of replacing them with cooldown text', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        plannedState: 'shed',
        reason: fixtureDeviceReason('swapped out for Water Heater')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: true,
      activeOvershoot: false,
      shedCooldownRemainingSec: 25,
    }));

    expect(reasonText(device?.reason)).toBe('swapped out for Water Heater');
  });

  it('applies a shortfall reason only when the current reason is generic', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        plannedState: 'shed',
        reason: fixtureDeviceReason('keep')!,
        expectedPowerKw: 1,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: true,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
    }));

    expect(reasonText(device?.reason)).toBe('shortfall');
  });

  it('does not replace budget reasons with shortfall text', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        plannedState: 'shed',
        reason: fixtureDeviceReason('shed due to daily budget')!,
        expectedPowerKw: 1,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: true,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
    }));

    expect(reasonText(device?.reason)).toBe('shed due to daily budget');
  });

  it('does not rewrite capacity shed reasons during restore cooldown for another device', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-1',
        plannedState: 'shed',
        reason: fixtureDeviceReason('shed due to capacity')!,
      })], reasonContext({
      shedReasons: new Map([['dev-1', fixtureDeviceReason('shed due to capacity')!]]),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
    }));

    expect(reasonText(device?.reason)).toBe('shed due to capacity');
  });

  it('preserves neutral startup holds during shed cooldown normalization', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-neutral',
        plannedState: 'shed',
        reason: NEUTRAL_STARTUP_HOLD_REASON,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: true,
      activeOvershoot: false,
      shedCooldownRemainingSec: 25,
    }));

    expect(device?.reason).toEqual(NEUTRAL_STARTUP_HOLD_REASON);
  });

  // Both stay-off lanes rank startup stabilization ABOVE the shed cooldown
  // (`resolveOffDeviceReason`). The normalizer used to silently re-rank them the
  // other way, so a device the lanes had just labelled `startupStabilization`
  // read "will try to resume in Ns" for any boot where some device happened to
  // be shed inside the last 60 s — hiding the longer, real cause.
  it('preserves startup stabilization during shed cooldown normalization', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-startup',
        plannedState: 'shed',
        reason: { code: PLAN_REASON_CODES.startupStabilization },
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: true,
      activeOvershoot: false,
      shedCooldownRemainingSec: 25,
    }));

    expect(device?.reason.code).toBe(PLAN_REASON_CODES.startupStabilization);
  });

  it('preserves neutral startup holds during shortfall normalization', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-neutral',
        plannedState: 'shed',
        reason: NEUTRAL_STARTUP_HOLD_REASON,
        expectedPowerKw: 1,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: true,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
    }));

    expect(device?.reason).toEqual(NEUTRAL_STARTUP_HOLD_REASON);
  });

  it('re-attributes carry-forward capacity to dailyBudget when softLimitSource is daily', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-stale-capacity',
        plannedState: 'shed',
        reason: fixtureDeviceReason('shed due to capacity')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      binding: { kind: 'bound', source: 'daily', kw: 0 },
    }));

    expect(reasonText(device?.reason)).toBe('shed due to daily budget');
  });

  // Regression: prod 2026-07-25. `softLimitSource` names the BINDING (lower) soft
  // limit, not the one the draw has crossed. With daily binding AND capacity
  // breached, capacity is the constraint doing the work — re-attributing to the
  // daily budget put "Limited by today's daily budget" on a budget-exempt
  // charger's card next to its own "Budget exempt" chip (it could only have been shed
  // because the breach overrode the exemption), and offered a "Let it run now"
  // release that cannot create capacity headroom.
  it('does not re-attribute carry-forward capacity to dailyBudget while capacity is breached', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-breached-capacity',
        plannedState: 'shed',
        reason: fixtureDeviceReason('shed due to capacity')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      binding: { kind: 'bound', source: 'daily', kw: 0 },
      physicalLimitBreached: true,
    }));

    expect(reasonText(device?.reason)).toBe('shed due to capacity');
  });

  // Covers the OTHER re-attribution site. `buildBaseReason` is the one that fires
  // on the real carry-forward path: a device shed in an earlier cycle drops out of
  // `shedReasons` and arrives with its per-cycle `keep` reason, so the explicit
  // capacity fixture above never reaches it (`normalizeDeviceReason` returns from
  // the sibling guard first). Without this the production hot path is untested.
  it('applies the capacity-breach carve-out on the keep-reason carry-forward path too', () => {
    const build = (physicalLimitBreached: boolean) => normalizeShedReasons([buildPlanDevice({
        id: 'dev-carry-forward',
        plannedState: 'shed',
        reason: fixtureDeviceReason('keep')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      binding: { kind: 'bound', source: 'daily', kw: 0 },
      physicalLimitBreached,
    }))[0];

    expect(reasonText(build(true)?.reason)).toBe('shed due to capacity');
    // Daily genuinely binding and not breached: naming the daily budget is right,
    // including for a device that happens to be budget exempt — exemption only
    // blocks daily-budget SHEDDING, not a daily-budget restore hold.
    expect(reasonText(build(false)?.reason)).toBe('shed due to daily budget');
  });

  it('leaves capacity reasons alone when softLimitSource is capacity', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-fresh-capacity',
        plannedState: 'shed',
        reason: fixtureDeviceReason('shed due to capacity')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      binding: { kind: 'bound', source: 'capacity', kw: 0 },
    }));

    expect(reasonText(device?.reason)).toBe('shed due to capacity');
  });

  it('leaves a fresh-this-cycle capacity shed reason alone even when softLimitSource is daily', () => {
    // The shedReasons map is the shedding selector's authoritative output for
    // the current cycle; if it set `capacity` despite daily binding, the
    // selector knows something the normalizer doesn't, and we should not
    // override it.
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-fresh',
        plannedState: 'shed',
        reason: fixtureDeviceReason('keep')!,
      })], reasonContext({
      shedReasons: new Map([['dev-fresh', { code: 'capacity' }]]),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      binding: { kind: 'bound', source: 'daily', kw: 0 },
    }));

    expect(reasonText(device?.reason)).toBe('shed due to capacity');
  });

  it('overrides capacity with deferredObjectiveAvoid when the device is in an avoid bucket', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-smart-task',
        plannedState: 'shed',
        reason: fixtureDeviceReason('shed due to capacity')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      decisionsByDeviceId: new Map([['dev-smart-task', { holdCause: 'cheaper_hours' }]]),
    }));

    expect(reasonText(device?.reason)).toBe('waiting for cheaper hours');
  });

  it('says a satisfied task holds its device until the ready-by time, not for cheaper hours', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-task-done',
        plannedState: 'shed',
        reason: fixtureDeviceReason('shed due to capacity')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      decisionsByDeviceId: new Map([['dev-task-done', { holdCause: 'task_done' }]]),
    }));

    expect(device?.reason).toEqual({ code: PLAN_REASON_CODES.deferredObjectiveSatisfied });
    expect(formatDeviceReasonUserFacing(device!.reason)).toBe('Smart task done, held until its ready-by time');
  });

  it('prefers deferredObjectiveAvoid over dailyBudget when both apply', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-smart-task-on-daily',
        plannedState: 'shed',
        reason: fixtureDeviceReason('shed due to capacity')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      binding: { kind: 'bound', source: 'daily', kw: 0 },
      decisionsByDeviceId: new Map([['dev-smart-task-on-daily', { holdCause: 'cheaper_hours' }]]),
    }));

    expect(reasonText(device?.reason)).toBe('waiting for cheaper hours');
  });

  // A device its own smart task holds stays held whatever power does, so neither
  // the shed cooldown, the out-of-levers shortfall nor a spent period may rename
  // the hold: a satisfied task's heater read "Waiting after limiting a device
  // (37s)", "Waiting to resume — 13.0 kW more needed" and "… this capacity
  // period's budget is spent" while it stayed off until its ready-by time.
  it.each([
    ['the shed cooldown', { inCooldown: true, shedCooldownRemainingSec: 37 }, 'shed due to capacity'],
    ['a shortfall', { guardInShortfall: true }, 'shed due to capacity'],
  ] as const)('keeps a satisfied task\u2019s hold through %s', (_case, timing, reason) => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-task-done',
        plannedState: 'shed',
        reason: fixtureDeviceReason(reason)!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      ...timing,
      decisionsByDeviceId: new Map([['dev-task-done', { holdCause: 'task_done' }]]),
    }));

    expect(device?.reason).toEqual({ code: PLAN_REASON_CODES.deferredObjectiveSatisfied });
  });

  it('keeps a cheaper-hours hold when the grid import limit sheds the device too', () => {
    // More grid room would not run a device its own smart task holds.
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-smart-task',
        plannedState: 'shed',
        reason: { code: PLAN_REASON_CODES.gridImport },
      })], reasonContext({
      shedReasons: new Map([['dev-smart-task', { code: PLAN_REASON_CODES.gridImport }]]),
      guardInShortfall: true,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      decisionsByDeviceId: new Map([['dev-smart-task', { holdCause: 'cheaper_hours' }]]),
    }));

    expect(reasonText(device?.reason)).toBe('waiting for cheaper hours');
  });

  it('keeps a cheaper-hours hold through a spent capacity period', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-smart-task',
        plannedState: 'shed',
        reason: { code: PLAN_REASON_CODES.hourlyBudget },
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      decisionsByDeviceId: new Map([['dev-smart-task', { holdCause: 'cheaper_hours' }]]),
    }));

    expect(reasonText(device?.reason)).toBe('waiting for cheaper hours');
  });

  it('does not override a swap with the deferred-avoid framing', () => {
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-swap',
        plannedState: 'shed',
        reason: fixtureDeviceReason('swapped out for Water Heater')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      decisionsByDeviceId: new Map([['dev-swap', { holdCause: 'cheaper_hours' }]]),
    }));

    expect(reasonText(device?.reason)).toBe('swapped out for Water Heater');
  });

  // ── Finding A on #1817: surplus hold survives the plan-wide shed cooldown ──
  const AWAITING = { code: PLAN_REASON_CODES.awaitingSolarSurplus };

  it('keeps a surplus-held device on awaiting_solar_surplus during an active shed cooldown', () => {
    // A dump load held for surplus, but the plan-wide shed cooldown is active and an
    // earlier stage (markOffDevicesStayOff) already stamped cooldown_shedding on it.
    // The surplus framing must win — the device is held for surplus, not the cooldown,
    // and the stepped-restore-block invariant keys on `reason.code === awaitingSolarSurplus`.
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'pool-pump',
        plannedState: 'shed',
        surplusOnly: true,
        reason: fixtureDeviceReason('cooldown (shedding, 25s remaining)')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: true,
      activeOvershoot: false,
      shedCooldownRemainingSec: 25,
      postureHoldReasonById: new Map([['pool-pump', AWAITING]]),
    }));

    expect(device?.reason).toEqual(AWAITING);
  });

  it('leaves a genuine capacity-cooldown device on cooldown_shedding (not a surplus hold)', () => {
    // Control: a device NOT in the surplus-hold set keeps the cooldown framing.
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'dev-capacity',
        plannedState: 'shed',
        reason: fixtureDeviceReason('shed due to capacity')!,
      })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: true,
      activeOvershoot: false,
      shedCooldownRemainingSec: 25,
      postureHoldReasonById: new Map([['pool-pump', AWAITING]]),
    }));

    expect(device?.reason.code).toBe(PLAN_REASON_CODES.cooldownShedding);
  });

  it('lets a FRESH capacity shed decision win over the surplus hold even during cooldown', () => {
    // A dump load genuinely capacity-shed this cycle (fresh shedReason) is real pressure;
    // it must NOT read awaiting_solar_surplus, so the stepped-restore-block still counts it.
    const [device] = normalizeShedReasons([buildPlanDevice({
        id: 'pool-pump',
        plannedState: 'shed',
        surplusOnly: true,
        reason: fixtureDeviceReason('shed due to capacity')!,
      })], reasonContext({
      shedReasons: new Map([['pool-pump', fixtureDeviceReason('shed due to capacity')!]]),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      postureHoldReasonById: new Map([['pool-pump', AWAITING]]),
    }));

    expect(device?.reason.code).not.toBe(PLAN_REASON_CODES.awaitingSolarSurplus);
  });
});

// The uniform per-cycle shortfall stage (`finalizeCeilingReason`): every
// power-liftable ceiling hold leaves normalization carrying the device's own
// admission gap, computed from the post-hold axes when no producer number
// exists. Regression target: prod 2026-08-02, five devices held on a 0.55 kW
// daily pace rendered the bare "Waiting to resume" because the restore lane
// never evaluated them (headroom −0.99 → pass skipped, reasons carried
// forward), so no producer ever attached a number.
describe('normalizeShedReasons — uniform ceiling shortfall', () => {
  // Fixed clock, so the recent-shed inflation window is driven by explicit
  // timestamps instead of wall time.
  const SHORTFALL_NOW_MS = Date.UTC(2026, 0, 1, 12, 0, 0);

  // Fixture need: residualKw.restore 1.0 kW + 0.2 kW buffer = 1.2 kW.
  const heldDevice = (overrides: Parameters<typeof buildPlanDevice>[0] = {}) => buildPlanDevice({
    id: 'held-dev',
    plannedState: 'shed',
    priority: 3,
    residualKw: { shed: 0, restore: { kw: 1.0, source: 'planning' } },
    reason: { code: 'capacity' },
    ...overrides,
  });

  const normalize = (params: {
    devices: MeteredDevicePlanDevice[];
    capacityAvailableKw: number;
    gridAvailableKw?: number | null;
    budgetAvailableKw?: number | null;
    headroomReserves?: readonly { deviceId: string; deviceName: string; priority: number; kw: number }[];
    hourlyBudgetExhausted?: boolean;
    binding?: PlanLimitBinding;
    physicalLimitBreached?: boolean;
    lastDeviceShedMsById?: Readonly<Record<string, number>>;
    guardInShortfall?: boolean;
    /** The capacity room the end-of-hour drain withheld this cycle (`resolveCapacityAdmissionCutKw`). */
    drainCutKw?: number;
    decisionsByDeviceId?: ReasonContext['decisionsByDeviceId'];
  }) => {
    const admissionInputs = {
      ledger: buildRestoreHeadroomLedger({
        phase: { kind: 'off' },
        grid: { kind: 'off' },
        capacity: headroomFixture(params.capacityAvailableKw),
        budget: headroomFixture(params.budgetAvailableKw ?? null),
      }),
      headroomReserves: params.headroomReserves ?? [],
      onDevices: params.devices,
      swapLedger: new SwapLedger(),
      deviceMap: new Map(params.devices.map((device) => [device.id, device])),
      restoredThisCycle: new Set<string>(),
      temperatureSetpoints: new Map(),
      lastDeviceShedMsById: params.lastDeviceShedMsById ?? {},
      nowMs: SHORTFALL_NOW_MS,
    };
    const physicalLimitBreached = params.physicalLimitBreached ?? false;
    return normalizeShedReasons(params.devices, reasonContext({
      shedReasons: new Map(),
      guardInShortfall: params.guardInShortfall ?? false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
      binding: params.binding ?? { kind: 'none' },
      physicalLimitBreached,
      // Resolved from the same inputs, as the materialization stage does.
      budgetHeldDeviceIds: resolveBudgetHeldDeviceIds(params.devices, admissionInputs, physicalLimitBreached),
      drainHeldDeviceIds: resolveDrainHeldDeviceIds(
        params.devices, admissionInputs, params.drainCutKw ?? 0, physicalLimitBreached,
      ),
      admissionInputs,
      hourlyBudgetExhausted: params.hourlyBudgetExhausted ?? false,
      decisionsByDeviceId: params.decisionsByDeviceId ?? new Map(),
    }));
  };

  // Whose hold a headroom-blocked restore is, judged per device on the axes it
  // is admitted on. Prod 2026-08-01: with the daily pace binding, every held
  // device read "insufficient headroom" while nothing else ran. The hold is the
  // budget's exactly when the physical axes alone would admit the device.
  describe('budget-held restores', () => {
    // A restore rejected on headroom: need 1.2 kW (1.0 restore + 0.2 buffer).
    const headroomHold = (overrides: Parameters<typeof buildPlanDevice>[0] = {}) => heldDevice({
      reason: buildRestoreHeadroomReason(1.2, 0.7, -0.75, null, null, null),
      ...overrides,
    });

    it('folds to dailyBudget when only the budget axis turns the device down, whichever pace binds', () => {
      // An off exempt device's projection can make capacity the binding pace
      // while the measured budget axis is the one holding this device.
      for (const softLimitSource of ['daily', 'capacity'] as const) {
        const [device] = normalize({
          devices: [headroomHold()], capacityAvailableKw: 5, budgetAvailableKw: 0.2, binding: { kind: 'bound', source: softLimitSource, kw: 0 },
        });
        expect(device?.reason.code).toBe('daily_budget');
      }
    });

    it('stays a headroom hold when capacity would turn the device down as well', () => {
      // Releasing the budget would leave it held: capacity has 0.9 kW of the 1.2 it needs.
      const [device] = normalize({
        devices: [headroomHold()], capacityAvailableKw: 0.9, budgetAvailableKw: 0.2, binding: { kind: 'bound', source: 'daily', kw: 0 },
      });
      expect(device?.reason.code).toBe('insufficient_headroom');
    });

    it('stays a headroom hold while a physical limit is breached', () => {
      const [device] = normalize({
        devices: [headroomHold()], capacityAvailableKw: 5, budgetAvailableKw: 0.2,
        binding: { kind: 'bound', source: 'daily', kw: 0 }, physicalLimitBreached: true,
      });
      expect(device?.reason.code).toBe('insufficient_headroom');
    });

    // Per-axis admission evaluates a budget-exempt candidate on the physical
    // axes only, so its holds are never the budget's.
    it('never folds a budget-exempt device\'s hold', () => {
      const [device] = normalize({
        devices: [headroomHold({ budgetExempt: true, phaseFootprint: { kind: 'unknown' } })], capacityAvailableKw: 5, budgetAvailableKw: 0.2,
        binding: { kind: 'bound', source: 'daily', kw: 0 },
      });
      expect(device?.reason.code).toBe('insufficient_headroom');
    });

    // A running stepped device denied a step-up is judged on the need its own gate
    // rejected on, the step it would climb, not its whole draw: an EV charger at
    // 10 A wanting 16 A needs 4.1 kW more, not the 6.9 kW it would draw.
    describe('a running stepped device denied a step-up', () => {
      const stepUpHold = (needKw: number, gateAvailableKw: number, overrides: Partial<DevicePlanDevice> = {}) => (
        steppedPlanDevice({
          id: 'charger', currentState: 'on', plannedState: 'keep',
          reason: buildRestoreHeadroomReason(needKw, gateAvailableKw, gateAvailableKw - needKw, null, null, null),
          ...overrides,
        })
      );
      const budgetHeld = (dev: DevicePlanDevice, capacityAvailableKw: number, budgetAvailableKw: number) => (
        resolveBudgetHeldDeviceIds([dev], {
          ledger: buildRestoreHeadroomLedger({ phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: headroomFixture(capacityAvailableKw), budget: headroomFixture(budgetAvailableKw) }),
          headroomReserves: [],
          onDevices: [],
          swapLedger: new SwapLedger(),
          deviceMap: new Map(),
          restoredThisCycle: new Set<string>(),
          temperatureSetpoints: new Map(),
          lastDeviceShedMsById: {},
          nowMs: SHORTFALL_NOW_MS,
        }, false).has(dev.id)
      );

      it('is the budget\'s when capacity has room for the step', () => {
        expect(budgetHeld(stepUpHold(4.1, 1), 5, 1)).toBe(true);
      });

      it('is not when capacity would hold the step back too', () => {
        expect(budgetHeld(stepUpHold(2.5, 0.3), 1.5, 0.3)).toBe(false);
      });

      it('is never the budget\'s for a budget-exempt device', () => {
        expect(budgetHeld(stepUpHold(4.1, 5, { budgetExempt: true, phaseFootprint: { kind: 'unknown' } }), 5, 1)).toBe(false);
      });
    });
  });

  it('attaches the admission gap to a carry-forward capacity hold', () => {
    // gap = 0.25 − (0.5 − 1.2 − 0.25) = 1.2 kW
    const [device] = normalize({ devices: [heldDevice()], capacityAvailableKw: 0.5 });
    expect(device?.reason).toEqual({ code: 'capacity', shortfallKw: 0.7 });
  });

  // The shortfall hold states the gap the restore gate rejects on, recent-shed
  // inflation included: base need 1.2 kW, shed a minute ago → 1.38 kW, against
  // −0.5 kW available → 1.88 kW, shown as 1.9 (the base need would say 1.7).
  it('attaches the inflated admission gap to a shortfall hold', () => {
    const [device] = normalize({
      devices: [heldDevice({ reason: { code: 'keep', detail: null } })],
      capacityAvailableKw: -0.5,
      guardInShortfall: true,
      lastDeviceShedMsById: { 'held-dev': SHORTFALL_NOW_MS - 60_000 },
    });
    expect(device?.reason).toEqual({ code: 'shortfall', shortfallKw: 1.9 });
  });

  it('keeps a satisfied task\u2019s hold through an actually spent period in shortfall', () => {
    // The spent-period fold runs after the task framing and cannot overwrite it.
    const [device] = normalize({
      devices: [heldDevice({ reason: { code: 'capacity' } })],
      capacityAvailableKw: -0.5,
      guardInShortfall: true,
      hourlyBudgetExhausted: true,
      decisionsByDeviceId: new Map([['held-dev', { holdCause: 'task_done' }]]),
    });
    expect(device?.reason).toEqual({ code: PLAN_REASON_CODES.deferredObjectiveSatisfied });
  });

  it('folds a shortfall hold to the hour while its budget is spent', () => {
    const [device] = normalize({
      devices: [heldDevice({ reason: { code: 'keep', detail: null } })],
      capacityAvailableKw: -0.5,
      guardInShortfall: true,
      hourlyBudgetExhausted: true,
    });
    expect(device?.reason).toEqual({ code: 'hourly_budget' });
  });

  it('attaches THIS device\'s own gap to a swap victim', () => {
    const [device] = normalize({
      devices: [heldDevice({ reason: { code: 'swapped_out', targetName: 'Water heater' } })],
      capacityAvailableKw: 0.5,
    });
    expect(device?.reason).toEqual({ code: 'swapped_out', targetName: 'Water heater', shortfallKw: 0.7 });
  });

  // Freshness wins: a producer number is a snapshot of the rejection that
  // minted it, and carry-forward states keep it on the card while the pace
  // moves (prod 2026-08-02 evening: "2.3 kW more needed" frozen from a
  // transient overshoot dip while the true gap was 1.3 kW).
  it('replaces a carried producer shortfall with the fresh per-cycle gap', () => {
    const [device] = normalize({
      devices: [heldDevice({ reason: { code: 'daily_budget', shortfallKw: 0.8 } })],
      capacityAvailableKw: 0.5,
    });
    expect(device?.reason).toEqual({ code: 'daily_budget', shortfallKw: 0.7 });
  });

  it('strips a carried shortfall the fresh arithmetic would no longer produce', () => {
    // available 2.0 → admission passes → no number is honest this cycle.
    const [device] = normalize({
      devices: [heldDevice({ reason: { code: 'daily_budget', shortfallKw: 0.8 } })],
      capacityAvailableKw: 2.0,
    });
    expect(device?.reason).toEqual({ code: 'daily_budget' });
  });

  it('keeps the producer number only when the per-axis inputs are absent', () => {
    const [device] = normalizeShedReasons([heldDevice({ reason: { code: 'daily_budget', shortfallKw: 0.8 } })], reasonContext({
      shedReasons: new Map(),
      guardInShortfall: false,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
    }));
    expect(device?.reason).toEqual({ code: 'daily_budget', shortfallKw: 0.8 });
  });

  // A pending swap TARGET's relief is already committed (its sources are
  // `plannedState: 'shed'`, mid turn-off, absent from the swap surface) — a
  // computed gap would state the full plain deficit the in-flight swap is
  // about to cover.
  it('attaches nothing to a pending swap target', () => {
    const [device] = normalize({
      devices: [heldDevice({ reason: { code: 'swap_pending', targetName: null } })],
      capacityAvailableKw: 0.5,
    });
    expect(device?.reason).toEqual({ code: 'swap_pending', targetName: null });
  });

  // In the end-of-hour drain an increase spends only the room under the next
  // hour's target. A hold that the withheld room alone causes names the ending
  // hour instead of a kW gap the Overview's room would contradict.
  describe('end-of-hour drain holds', () => {
    // Need 1.2 kW (1.0 restore + 0.2 buffer).
    const headroomHold = () => heldDevice({ reason: buildRestoreHeadroomReason(1.2, 0.5, -0.7, null, null, null) });

    it('folds to endOfHourDrain when the drain\'s cut alone turns the device down', () => {
      // 0.5 kW under the next hour's target; 2 kW more under the drain pace.
      const [device] = normalize({ devices: [headroomHold()], capacityAvailableKw: 0.5, drainCutKw: 2 });
      expect(device?.reason).toEqual({ code: 'end_of_hour_drain' });
    });

    it('stays a headroom hold when the device would not fit the drain pace either', () => {
      const [device] = normalize({ devices: [headroomHold()], capacityAvailableKw: 0.2, drainCutKw: 0.5 });
      expect(device?.reason.code).toBe('insufficient_headroom');
    });

    it('stays a headroom hold outside the drain, and while a physical limit is breached', () => {
      expect(normalize({ devices: [headroomHold()], capacityAvailableKw: 0.5 })[0]?.reason.code)
        .toBe('insufficient_headroom');
      expect(normalize({
        devices: [headroomHold()], capacityAvailableKw: 0.5, drainCutKw: 2, physicalLimitBreached: true,
      })[0]?.reason.code).toBe('insufficient_headroom');
    });

    it('stays a headroom hold when the daily budget would turn the device down as well', () => {
      const [device] = normalize({
        devices: [headroomHold()], capacityAvailableKw: 0.5, budgetAvailableKw: 0.2, drainCutKw: 2,
      });
      expect(device?.reason.code).toBe('insufficient_headroom');
    });

    // A running stepped device denied a step-up stays `keep`, and is judged on
    // the step its own gate rejected: an EV charger wanting 2.4 kW more.
    it('folds a running stepped device\'s denied step-up too', () => {
      const charger = steppedPlanDevice({
        id: 'charger', currentState: 'on', plannedState: 'keep',
        reason: buildRestoreHeadroomReason(2.4, 0.5, -1.9, null, null, null),
      });
      expect(normalize({ devices: [charger], capacityAvailableKw: 0.5, drainCutKw: 3 })[0]?.reason)
        .toEqual({ code: 'end_of_hour_drain' });
      expect(normalize({ devices: [charger], capacityAvailableKw: 0.5, drainCutKw: 1 })[0]?.reason.code)
        .toBe('insufficient_headroom');
    });
  });

  // Parity with the restore gate, stated without repeating its arithmetic: the
  // gate admits at `available ≥ getRestoreNeed().needed`, so the card must find
  // no gap exactly there and a gap just below it. The
  // recent-shed inflation lives inside `getRestoreNeed`, and computing the card
  // from the un-inflated base made the resolver answer `no_gap` — "would be
  // admitted right now" — on the very cycle the gate rejected the device.
  describe('agrees with the restore gate at its own admission boundary', () => {

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(SHORTFALL_NOW_MS);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('flips from gap to no_gap at the need the gate rejects on', () => {
      const dev = heldDevice();
      const state = createPlanEngineState();
      state.actuation.lastDeviceShedMs[dev.id] = SHORTFALL_NOW_MS - 60_000;
      const gateNeededKw = getRestoreNeed(dev, state, SHORTFALL_NOW_MS, undefined).needed;
      const shortfallInputs = (capacityAvailableKw: number): CeilingShortfallInputs => ({
        ledger: buildRestoreHeadroomLedger({ phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: headroomFixture(capacityAvailableKw), budget: { kind: 'off' } }),
        headroomReserves: [],
        onDevices: [],
        swapLedger: new SwapLedger(),
        deviceMap: new Map(),
        restoredThisCycle: new Set(),
        temperatureSetpoints: new Map(),
        lastDeviceShedMsById: state.actuation.lastDeviceShedMs,
        nowMs: SHORTFALL_NOW_MS,
      });

      // The inflation is real, so the gate is asking for more than the base need.
      expect(gateNeededKw).toBeGreaterThan(computeRestoreRequirementKw(estimateRestorePower(dev), undefined, SHORTFALL_NOW_MS));
      expect(resolveCeilingShortfall({
        dev,
        inputs: shortfallInputs(gateNeededKw),
      }).kind).toBe('no_gap');
      expect(resolveCeilingShortfall({
        dev,
        inputs: shortfallInputs(gateNeededKw - 0.05),
      }).kind).toBe('gap');
    });
  });

  // Raw power suffices; it is promised to a device about to start. No kW is
  // honest (the gap would be the HOLDER's block), so the holder's NAME is
  // attached instead and the card names who it is waiting for.
  //
  // The reason CODE must stay `capacity`. `reservedForStart` — the honest code —
  // is in `RESTORE_ADMISSION_HOLD_REASON_CODES` and builds no actuation intent;
  // only the restore lane may switch to it, because only that lane knows the shed
  // has materialized (`planHeadroomReserve.test.ts` § "keeps asserting the floor
  // while the shed has not materialized" is the guard). This stage runs on every
  // shed device without that fact, so it changes the copy, not the code.
  it('names the reservation holder without changing the actuating reason code', () => {
    const [device] = normalize({
      devices: [heldDevice()],
      capacityAvailableKw: 2.0,
      headroomReserves: [{ deviceId: 'other', deviceName: 'Water heater', priority: 1, kw: 1.5 }],
    });
    expect(device?.reason).toEqual({
      code: 'capacity',
      reserveHolderName: 'Water heater',
    });
    // Mutually exclusive with the gap: no kW may ride along.
    expect(device?.reason).not.toHaveProperty('shortfallKw');
  });

  // The annotation must not outlive the arithmetic that produced it. A holder
  // carried from a reserve-blocked cycle would keep saying "Waiting so X can
  // start" after X's reservation ended — and because the card ladder reads the
  // holder before the gap, it would also HIDE the kW this cycle resolved.
  it('drops a carried holder once the reservation stops blocking', () => {
    const [device] = normalize({
      devices: [heldDevice({
        reason: { code: 'capacity', reserveHolderName: 'Water heater' },
      })],
      capacityAvailableKw: 0.5,
    });
    expect(device?.reason).toEqual({ code: 'capacity', shortfallKw: 0.7 });
    expect(device?.reason).not.toHaveProperty('reserveHolderName');
  });

  it('drops a carried holder when admission would now pass', () => {
    const [device] = normalize({
      devices: [heldDevice({
        reason: { code: 'capacity', reserveHolderName: 'Water heater' },
      })],
      capacityAvailableKw: 2.0,
    });
    expect(device?.reason).toEqual({ code: 'capacity' });
  });


  it('reads the capacity axis for a budget-exempt device', () => {
    const [exempt, bound] = normalize({
      gridAvailableKw: null,
      devices: [
        heldDevice({ id: 'exempt-dev', budgetExempt: true }),
        heldDevice({ id: 'bound-dev', budgetExempt: false }),
      ],
      capacityAvailableKw: 2.0,
      budgetAvailableKw: 0.1,
    });
    // Capacity axis admits the exempt device → no gap to state; the bare line
    // is honest. The non-exempt sibling gates on min(cap, budget):
    // gap = 0.25 − (0.1 − 1.2 − 0.25) = 1.6 kW.
    expect(exempt?.reason).toEqual({ code: 'capacity' });
    expect(bound?.reason).toEqual({ code: 'capacity', shortfallKw: 1.1 });
  });

  // Prod repro (2026-08-02): pace 0.55 kW, draw 1.54 kW → available −0.99 kW,
  // restore pass never ran. Every held card must resolve a number now.
  it('gives every deep-hold device a number even when available power is negative', () => {
    const devices = normalize({
      gridAvailableKw: null,
      devices: [1, 2, 3, 4, 5].map((n) => heldDevice({
        id: `held-${n}`,
        reason: { code: 'daily_budget' },
      })),
      capacityAvailableKw: 20.27 - 1.54,
      budgetAvailableKw: -0.99,
      binding: { kind: 'bound', source: 'daily', kw: 0 },
    });
    for (const device of devices) {
      // gap = 0.25 − (−0.99 − 1.2 − 0.25) = 2.69 → 2.7 kW on the display grid.
      expect(device.reason).toEqual({ code: 'daily_budget', shortfallKw: 2.2 });
    }
  });

  describe('hourly-exhausted fold', () => {
    it('folds ceiling holds to hourlyBudget with no kW while the hour is spent', () => {
      const devices = normalize({
        devices: [
          heldDevice({ id: 'cap-dev', reason: { code: 'capacity' } }),
          heldDevice({ id: 'daily-dev', reason: { code: 'daily_budget', shortfallKw: 0.8 } }),
          heldDevice({ id: 'swap-dev', reason: { code: 'swapped_out', targetName: 'Water heater' } }),
        ],
        capacityAvailableKw: 0.5,
        hourlyBudgetExhausted: true,
      });
      expect(devices[0]?.reason).toEqual({ code: 'hourly_budget' });
      expect(devices[1]?.reason).toEqual({ code: 'hourly_budget' });
      // Swap holds keep their framing but render bare: spent kWh cannot be
      // un-spent, so a kW figure would be dishonest for them too — the attach
      // is suspended (and any carried number stripped) for the whole hour.
      expect(devices[2]?.reason).toEqual({ code: 'swapped_out', targetName: 'Water heater' });
    });

    // The inverse fold: nothing else rewrites a carried-forward `hourlyBudget`
    // reason once the hour rolls (it is not in `shouldNormalizeReason`), so the
    // finalize stage must re-attribute it to the binding ceiling — with the
    // fresh gap attached — or the "next hour" line outlives its hour.
    it('re-attributes a stale hourlyBudget hold once the hour rolls over', () => {
      const roll = (params: {
        binding: PlanLimitBinding;
        physicalLimitBreached?: boolean;
        budgetExempt?: boolean;
      }) => normalize({
        devices: [heldDevice({
          reason: { code: 'hourly_budget' },
          budgetExempt: params.budgetExempt ?? false,
        })],
        capacityAvailableKw: 0.5,
        binding: params.binding,
        physicalLimitBreached: params.physicalLimitBreached ?? false,
      })[0];

      expect(roll({ binding: { kind: 'bound', source: 'daily', kw: 0 } })?.reason)
        .toEqual({ code: 'daily_budget', shortfallKw: 0.7 });
      expect(roll({ binding: { kind: 'bound', source: 'daily', kw: 0 }, physicalLimitBreached: true })?.reason)
        .toEqual({ code: 'capacity', shortfallKw: 0.7 });
      // Per-axis admission evaluates an exempt candidate on capacity, so its
      // hold is a capacity hold — never a budget label next to a "Budget exempt" chip.
      expect(roll({ binding: { kind: 'bound', source: 'daily', kw: 0 }, budgetExempt: true })?.reason)
        .toEqual({ code: 'capacity', shortfallKw: 0.7 });
      expect(roll({ binding: { kind: 'bound', source: 'capacity', kw: 0 } })?.reason)
        .toEqual({ code: 'capacity', shortfallKw: 0.7 });
    });
  });
});

describe('finalizePlanDevices', () => {
  it.each([true, false])('only commands a waiting shed setpoint when it releases demand (%s)', (releasesDemand) => {
    const device = buildPlanDevice({
      plannedState: 'shed', reason: { code: PLAN_REASON_CODES.capacity }, waitingForTaskPlan: true,
      currentTemperature: 21, currentTarget: 20, plannedTarget: 22, shedAction: 'set_temperature',
    });
    const setpoints = new Map([[device.id, fixtureTemperatureSetpointsEntry({
      shed: fixtureSetpointLimit(22, releasesDemand),
    })]]);
    const [result] = finalizePlanDevices([device], setpoints, new Set()).planDevices;
    expect(result?.targetCommand?.desired).toBe(releasesDemand ? 22 : undefined);
  });

  it('requires finalized devices to carry a structured reason contract', () => {
    const finalized = finalizePlanDevices([buildPlanDevice({
      plannedState: 'keep',
    })], new Map(), new Set<string>());

    expect(finalized.planDevices[0]?.reason.code).toBe('keep');
  });

  it('throws in tests when a final reason/state pair is not allowed', () => {
    expect(() => finalizePlanDevices([buildPlanDevice({
      plannedState: 'shed',
      reason: fixtureDeviceReason('restore low -> high (need 1.20kW)')!,
    })], new Map(), new Set<string>())).toThrow(/Invalid plan reason pair/);
  });

  it('allows legacy restore cooldown shed reasons that are still emitted by stay-off paths', () => {
    expect(() => finalizePlanDevices([buildPlanDevice({
      plannedState: 'shed',
      reason: fixtureDeviceReason('cooldown (restore, 30s remaining)')!,
    })], new Map(), new Set<string>())).not.toThrow();
  });

  it('allows meter-settling shed reasons for blocked restore candidates', () => {
    expect(() => finalizePlanDevices([buildPlanDevice({
      plannedState: 'shed',
      reason: fixtureDeviceReason('meter settling (30s remaining)')!,
    })], new Map(), new Set<string>())).not.toThrow();
  });

  it('allows legacy restore cooldown keep reasons that still surface during restore holds', () => {
    expect(() => finalizePlanDevices([buildPlanDevice({
      plannedState: 'keep',
      reason: fixtureDeviceReason('cooldown (restore, 30s remaining)')!,
    })], new Map(), new Set<string>())).not.toThrow();
  });

  it('allows restore pending reasons for keep devices that are waiting on stepped confirmation', () => {
    expect(() => finalizePlanDevices([buildPlanDevice({
      plannedState: 'keep',
      reason: fixtureDeviceReason('restore pending (30s remaining)')!,
    })], new Map(), new Set<string>())).not.toThrow();
  });

  it('allows an awaitingSolarSurplus shed reason on a surplusOnly dump-load device', () => {
    expect(() => finalizePlanDevices([buildPlanDevice({
      plannedState: 'shed',
      surplusOnly: true,
      reason: { code: PLAN_REASON_CODES.awaitingSolarSurplus },
    })], new Map(), new Set<string>())).not.toThrow();
  });

  it('stamps the restore classification for a release parked at the anchor-pinned OLD floor', () => {
    // Floor-edit transition: the configured floor moved 16.5 -> 17 but the
    // device still reports the old one, so no floor comparison can match. It was
    // in the previous build's shed set, and that is what classifies the raise.
    const finalized = finalizePlanDevices([buildPlanDevice({
      deviceType: 'temperature',
      plannedState: 'keep',
      currentTarget: 16.5,
      currentTemperature: 16.5,
      plannedTarget: 21,
    })], fixtureLimitedSetpoints({ 'dev': 17 }), new Set(['dev']));

    expect(finalized.planDevices[0]?.targetCommand?.recordRestoreOnTargetApply).toBe(true);
  });

  it('stamps the restore classification for a move off the limit, whichever way it goes', () => {
    // A cooling unit is limited by raising its target (22 -> 28), so resuming is
    // the move DOWN from 28. Read as a heater, that drop looks like a deeper
    // limit, the restore is never recorded, and the device skips the restore
    // back-off and flips on the 60 s limit cadence. The planner is not told the
    // direction, so it asks by outcome: a write away from the limit it sits at.
    const finalized = finalizePlanDevices([buildPlanDevice({
      deviceType: 'temperature',
      plannedState: 'keep',
      currentTarget: 28,
      currentTemperature: 27,
      plannedTarget: 22,
    })], fixtureLimitedSetpoints({ 'dev': 28 }), new Set<string>());

    expect(finalized.planDevices[0]?.targetCommand?.recordRestoreOnTargetApply).toBe(true);
  });

  it('does not stamp the restore classification for a write TO the limit', () => {
    const finalized = finalizePlanDevices([buildPlanDevice({
      deviceType: 'temperature',
      plannedState: 'keep',
      currentTarget: 22,
      currentTemperature: 23,
      plannedTarget: 28,
    })], fixtureLimitedSetpoints({ 'dev': 28 }), new Set<string>(['dev']));

    expect(finalized.planDevices[0]?.targetCommand?.recordRestoreOnTargetApply).toBe(false);
  });

  it('does not stamp the restore classification for an ordinary off-floor raise', () => {
    const finalized = finalizePlanDevices([buildPlanDevice({
      deviceType: 'temperature',
      plannedState: 'keep',
      currentTarget: 18,
      currentTemperature: 18,
      plannedTarget: 21,
    })], fixtureLimitedSetpoints({ 'dev': 16 }), new Set<string>());

    expect(finalized.planDevices[0]?.targetCommand?.recordRestoreOnTargetApply).toBe(false);
  });

  it('does not stamp the restore classification for a move off the limit that asks for less work', () => {
    // A heater parked at its 16 °C limit, planned to 15 °C by an expensive-hour
    // shift: the setpoint leaves the limit, but nothing resumes.
    const finalized = finalizePlanDevices([buildPlanDevice({
      deviceType: 'temperature',
      plannedState: 'keep',
      currentTarget: 16,
      currentTemperature: 17,
      plannedTarget: 15,
    })], fixtureLimitedSetpoints({ dev: 16 }, { keepC: 15, keepAddsDemand: false }), new Set<string>(['dev']));

    expect(finalized.planDevices[0]?.targetCommand?.recordRestoreOnTargetApply).toBe(false);
  });

  it('does not stamp the restore classification for a device not limited by setpoint', () => {
    // Limited by turning it off last build: its setpoint change is not a resume.
    const finalized = finalizePlanDevices([buildPlanDevice({
      deviceType: 'temperature',
      plannedState: 'keep',
      currentTarget: 18,
      currentTemperature: 18,
      plannedTarget: 21,
    })], new Map([['dev', fixtureTemperatureSetpointsEntry({ keepAddsDemand: true })]]), new Set<string>(['dev']));

    expect(finalized.planDevices[0]?.targetCommand?.recordRestoreOnTargetApply).toBe(false);
  });

  it('throws when an awaitingSolarSurplus reason rides a device WITHOUT the surplusOnly posture', () => {
    // Cross-field invariant: the reason mis-attributes the starvation-pause
    // classification if it appears on a non-dump-load device.
    expect(() => finalizePlanDevices([buildPlanDevice({
      plannedState: 'shed',
      reason: { code: PLAN_REASON_CODES.awaitingSolarSurplus },
    })], new Map(), new Set<string>())).toThrow(/Invalid plan reason pair|surplusOnly/);
  });
});

describe('applyShedTemperatureHold', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Per-axis parity for the setpoint lane: a budget-exempt setpoint-shed device
  // admits its raise against the CAPACITY axis, a non-exempt one stays held by
  // the tight budget axis — same split the binary/stepped ledger lanes apply.
  it('admits an exempt setpoint device on the capacity axis while a non-exempt one stays held', () => {
    const run = (budgetExempt: boolean) => {
      const state = createPlanEngineState();
      state.shedDecisions.lastPlannedShedIds = new Set(['dev-temp']);
      return applyShedTemperatureHoldForSpec({
        temperatureSetpoints: fixtureLimitedSetpoints({ 'dev-temp': 16 }),
        planDevices: [withBinaryOn(buildPlanDevice({
          id: 'dev-temp',
          name: 'Water Heater',
          currentState: 'on',
          plannedState: 'shed',
          budgetExempt,
          expectedPowerKw: 1.2,
          currentTarget: 16,
          currentTemperature: 16,
          plannedTarget: 16,
          shedAction: 'set_temperature',
          shedTemperature: 16,
          reason: fixtureDeviceReason('shed due to daily budget')!,
        }), true)],
        state,
        shedReasons: new Map(),
        timing: restoreTimingFixture(),
        sheddingActive: false,
        guardInShortfall: false,
        ledger: buildRestoreHeadroomLedger({ phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: { kind: 'on', kw: 8 }, budget: { kind: 'on', kw: 0.3 } }),
        headroomReserves: [],
        restoredOneThisCycle: false,
        restoredThisCycle: new Set(),
      });
    };

    // A 'restore' decision passes the device through for the later raise and
    // flips restoredOneThisCycle; a blocked one stamps the headroom hold reason.
    const exempt = run(true);
    const nonExempt = run(false);
    expect(exempt.restoredOneThisCycle).toBe(true);
    expect(nonExempt.restoredOneThisCycle).toBe(false);
    expect(reasonText(nonExempt.planDevices[0]?.reason)).toContain('insufficient headroom');
  });

  it('counts down a pending resume only for a device moving off its limit to more work', () => {
    const now = Date.UTC(2024, 0, 1, 12, 0, 0);
    vi.setSystemTime(now);
    const run = (movedAddsDemand: boolean) => {
      const state = createPlanEngineState();
      state.shedDecisions.lastPlannedShedIds = new Set(['dev-temp']);
      // `moved` sat at its limit and was just planned off it.
      state.actuation.lastDeviceRestoreMs.moved = now - 1_000;
      const limited = { currentState: 'on' as const, expectedPowerKw: 1, shedAction: 'set_temperature' as const, shedTemperature: 16 };
      return applyShedTemperatureHoldForSpec({
        temperatureSetpoints: new Map([
          ['moved', fixtureTemperatureSetpointsEntry({ shed: fixtureSetpointLimit(16, false), keepAddsDemand: movedAddsDemand })],
          ['dev-temp', fixtureTemperatureSetpointsEntry({ shed: fixtureSetpointLimit(16, false), keepAddsDemand: true })],
        ]),
        planDevices: [
          withBinaryOn(buildPlanDevice({
            ...limited, id: 'moved', name: 'Moved', plannedState: 'keep', currentTarget: 16, currentTemperature: 17, plannedTarget: 15,
          }), true),
          withBinaryOn(buildPlanDevice({
            ...limited, id: 'dev-temp', name: 'Held', plannedState: 'shed', currentTarget: 16, currentTemperature: 16, plannedTarget: 16,
            reason: fixtureDeviceReason('shed due to capacity')!,
          }), true),
        ],
        state,
        shedReasons: new Map(),
        timing: restoreTimingFixture({ nowTs: now }),
        sheddingActive: false,
        guardInShortfall: false,
        ledger: buildRestoreHeadroomLedger({ phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: { kind: 'on', kw: 8 }, budget: { kind: 'off' } }),
        headroomReserves: [],
        restoredOneThisCycle: false,
        restoredThisCycle: new Set(),
      });
    };
    const heldReason = (movedAddsDemand: boolean) => run(movedAddsDemand).planDevices
      .find((device) => device.id === 'dev-temp')?.reason.code;

    expect(heldReason(true)).toBe(PLAN_REASON_CODES.restorePending);
    // An expensive-hour shift below the limit is not a resume awaiting confirmation.
    expect(heldReason(false)).not.toBe(PLAN_REASON_CODES.restorePending);
  });

  it('holds against the shed behaviour resolved with this build, not one changed since', () => {
    // The device was selected under a setpoint limit, but this build's setpoints
    // were resolved while its behaviour was still "turn off": the hold lane has
    // no limit to stamp, so it leaves the device alone rather than planning an
    // undefined setpoint.
    const state = createPlanEngineState();
    state.shedDecisions.lastPlannedShedIds = new Set(['dev-temp']);
    const planned = withBinaryOn(buildPlanDevice({
      id: 'dev-temp',
      name: 'Thermostat',
      currentState: 'on',
      plannedState: 'shed',
      currentTarget: 21,
      currentTemperature: 21,
      plannedTarget: 21,
      shedAction: 'set_temperature',
      shedTemperature: 16,
      reason: fixtureDeviceReason('shed due to capacity')!,
    }), true);

    const result = applyShedTemperatureHoldForSpec({
      temperatureSetpoints: new Map([['dev-temp', fixtureTemperatureSetpointsEntry()]]),
      planDevices: [planned],
      state,
      shedReasons: new Map(),
      timing: restoreTimingFixture({ inShedWindow: true }),
      sheddingActive: true,
      guardInShortfall: false,
      ledger: buildRestoreHeadroomLedger({ phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: { kind: 'on', kw: 0 }, budget: { kind: 'off' } }),
      headroomReserves: [],
      restoredOneThisCycle: false,
      restoredThisCycle: new Set(),
    });

    expect(result.planDevices[0]).toBe(planned);
  });

  it('keeps existing special shed reasons while temperature hold is active', () => {
    const state = createPlanEngineState();

    const result = applyShedTemperatureHoldForSpec({
      temperatureSetpoints: fixtureLimitedSetpoints({ 'dev-temp': 16 }),
      planDevices: [withBinaryOn(buildPlanDevice({
        id: 'dev-temp',
        name: 'Thermostat',
        currentState: 'on',
        plannedState: 'shed',
        currentTarget: 16,
        currentTemperature: 16,
        plannedTarget: 16,
        shedAction: 'set_temperature',
        shedTemperature: 16,
        reason: fixtureDeviceReason('swap pending')!,
      }), true)],
      state,
      shedReasons: new Map(),
      timing: restoreTimingFixture({ inShedWindow: true }),
      sheddingActive: false,
      guardInShortfall: false,
      ledger: buildRestoreHeadroomLedger({ phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: { kind: 'on', kw: 1 }, budget: { kind: 'off' } }),
      headroomReserves: [],
      restoredOneThisCycle: false,
      restoredThisCycle: new Set(),
    });

    expect(reasonText(result.planDevices[0]?.reason)).toBe('swap pending');
    expect(plannedTargetOf(result.planDevices[0])).toBe(16);
  });

  it('preserves neutral startup holds for set_temperature devices', () => {
    const state = createPlanEngineState();

    const result = applyShedTemperatureHoldForSpec({
      temperatureSetpoints: fixtureLimitedSetpoints({ 'dev-temp': 16 }),
      planDevices: [withBinaryOn(buildPlanDevice({
        id: 'dev-temp',
        name: 'Thermostat',
        currentState: 'off',
        plannedState: 'shed',
        currentTarget: 21,
        currentTemperature: 21,
        plannedTarget: 21,
        shedAction: 'set_temperature',
        shedTemperature: 16,
        reason: NEUTRAL_STARTUP_HOLD_REASON,
      }), false)],
      state,
      shedReasons: new Map(),
      timing: restoreTimingFixture({ inShedWindow: true }),
      sheddingActive: false,
      guardInShortfall: false,
      ledger: buildRestoreHeadroomLedger({ phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: { kind: 'on', kw: 1 }, budget: { kind: 'off' } }),
      headroomReserves: [],
      restoredOneThisCycle: false,
      restoredThisCycle: new Set(),
    });

    expect(result.planDevices[0]?.reason).toEqual(NEUTRAL_STARTUP_HOLD_REASON);
    expect(plannedTargetOf(result.planDevices[0])).toBe(21);
  });

  it('aborts target restore backoff while shortfall is active', () => {
    const now = Date.UTC(2024, 0, 1, 12, 0, 0);
    vi.setSystemTime(now);
    const state = createPlanEngineState();
    state.shedDecisions.lastPlannedShedIds = new Set(['dev-temp']);
    state.activationPenaltyByDevice['dev-temp'] = { level: 1, lastSetbackMs: now - 1_000 };

    const held = applyShedTemperatureHoldForSpec({
      temperatureSetpoints: fixtureLimitedSetpoints({ 'dev-temp': 16 }),
      planDevices: [withBinaryOn(buildPlanDevice({
        id: 'dev-temp',
        name: 'Thermostat',
        currentState: 'on',
        plannedState: 'keep',
        currentTarget: 16,
        currentTemperature: 16,
        plannedTarget: 21,
        shedAction: 'set_temperature',
        shedTemperature: 16,
        expectedPowerKw: 1,
      }), true)],
      state,
      shedReasons: new Map(),
      timing: restoreTimingFixture({ nowTs: now }),
      sheddingActive: false,
      ledger: buildRestoreHeadroomLedger({ phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: { kind: 'on', kw: 3 }, budget: { kind: 'off' } }),
      headroomReserves: [],
      restoredOneThisCycle: false,
      restoredThisCycle: new Set(),
      guardInShortfall: true,
    });

    const [device] = normalizeShedReasons(held.planDevices, reasonContext({
      shedReasons: new Map(),
      guardInShortfall: true,
      inCooldown: false,
      activeOvershoot: false,
      shedCooldownRemainingSec: null,
    }));

    expect(device?.plannedState).toBe('shed');
    expect(plannedTargetOf(device)).toBe(16);
    expect(reasonText(device?.reason)).toBe('shortfall');
  });

  // `inShedWindow` is the OR of four causes (`restore/timing.ts`), three of them
  // timers. The hold lane used to collapse all four onto the `capacity`
  // fallback, so a thermostat at its shed floor claimed the power ceiling was
  // holding it while the binary device beside it — same cycle, same timer —
  // correctly read the countdown. `capacity` then reaches the card as a kW gap
  // the owner is invited to close, and the admission arithmetic finds none,
  // leaving the bare "Waiting to resume".
  describe('names the timing cause instead of the power ceiling', () => {
    const COOLDOWN_STARTED_AT_MS = Date.UTC(2026, 0, 1, 11, 59, 15);

    type HoldTimingOverride = Partial<Pick<
      RestoreTiming,
      'inShedWindow' | 'inCooldown' | 'activeOvershoot' | 'inStartupStabilization'
      | 'inRestoreCooldown' | 'shedCooldownRemainingSec'
    >>;

    const runHold = (params: {
      timing?: HoldTimingOverride;
      shedReasons?: Map<string, DevicePlanDevice['reason']>;
      lastControlledMs?: number;
      // What the DEVICE reports. Defaults to the shed floor; raise it to model a
      // shed that has not materialized.
      currentTarget?: number;
    } = {}) => {
      const state = createPlanEngineState();
      state.shedDecisions.lastPlannedShedIds = new Set(['dev-temp']);
      if (params.lastControlledMs !== undefined) {
        state.actuation.lastDeviceControlledMs['dev-temp'] = params.lastControlledMs;
      }
      return applyShedTemperatureHoldForSpec({
        temperatureSetpoints: fixtureLimitedSetpoints({ 'dev-temp': 16 }),
        planDevices: [withBinaryOn(buildPlanDevice({
          id: 'dev-temp',
          name: 'Thermostat',
          currentState: 'on',
          plannedState: 'shed',
          currentTarget: params.currentTarget ?? 16,
          currentTemperature: params.currentTarget ?? 16,
          plannedTarget: 16,
          shedAction: 'set_temperature',
          shedTemperature: 16,
          reason: { code: PLAN_REASON_CODES.capacity },
        }), true)],
        state,
        shedReasons: params.shedReasons ?? new Map(),
        timing: restoreTimingFixture({
          inShedWindow: true,
          restoreCooldownSeconds: 45,
          restoreCooldownRemainingSec: 45,
          restoreCooldownStartedAtMs: COOLDOWN_STARTED_AT_MS,
          restoreCooldownTotalSec: 60,
          ...params.timing,
        }),
        sheddingActive: false,
        guardInShortfall: false,
        ledger: buildRestoreHeadroomLedger({ phase: { kind: 'off' }, grid: { kind: 'off' }, capacity: { kind: 'on', kw: 0 }, budget: { kind: 'off' } }),
        headroomReserves: [],
        restoredOneThisCycle: false,
        restoredThisCycle: new Set(),
      });
    };

    it('reads the restore cooldown countdown, not the hard cap', () => {
      const result = runHold({ timing: { inRestoreCooldown: true } });

      expect(result.planDevices[0]?.reason).toEqual({
        code: PLAN_REASON_CODES.cooldownRestore,
        remainingSec: 45,
        countdownStartedAtMs: COOLDOWN_STARTED_AT_MS,
        countdownTotalSec: 60,
      });
      expect(plannedTargetOf(result.planDevices[0])).toBe(16);
    });

    // `cooldownRestore` is in `RESTORE_ADMISSION_HOLD_REASON_CODES`, so
    // `buildPlannedTargetCommand` builds NO write for a device carrying it.
    // Harmless once the device sits at its floor — there is nothing left to
    // write — but fatal while the shed is still in flight: the thermostat would
    // draw unchecked for the whole 60–300 s cooldown. Asserting `plannedTarget`
    // alone does not catch that; it is the plan's intent, not the executor's.
    it('keeps building the floor write while the shed has not materialized', () => {
      const inFlight = runHold({ timing: { inRestoreCooldown: true }, currentTarget: 22 });
      const [device] = finalizePlanDevices(
        inFlight.planDevices, fixtureLimitedSetpoints({ 'dev-temp': 16 }), new Set(['dev-temp']),
      ).planDevices;

      expect(device?.reason.code).toBe(PLAN_REASON_CODES.capacity);
      expect(device?.targetCommand).toMatchObject({
        desired: 16,
        purpose: 'shed_temperature',
      });

      // …and once the floor IS observed, suppressing the write costs nothing,
      // so the honest countdown wins.
      const settled = runHold({ timing: { inRestoreCooldown: true } });
      expect(settled.planDevices[0]?.reason.code).toBe(PLAN_REASON_CODES.cooldownRestore);
      const [finalSettled] = finalizePlanDevices(
        settled.planDevices, fixtureLimitedSetpoints({ 'dev-temp': 16 }), new Set(['dev-temp']),
      ).planDevices;
      expect(finalSettled.targetCommand).toBeUndefined();
    });

    it('reads startup stabilization for a device PELS has controlled', () => {
      const result = runHold({
        timing: { inStartupStabilization: true },
        lastControlledMs: Date.UTC(2026, 0, 1, 11, 0, 0),
      });

      expect(result.planDevices[0]?.reason.code).toBe(PLAN_REASON_CODES.startupStabilization);
    });

    // The ladder answers `null` here — "PELS has never controlled this device,
    // claim nothing". The binary lane turns that into the no-actuation neutral
    // hold; this lane is still writing the shed floor, so it keeps its own
    // reason rather than pairing an actuating hold with a no-claim label.
    it('keeps the base reason during startup for a device PELS has never controlled', () => {
      const result = runHold({
        timing: { inStartupStabilization: true },
      });

      expect(result.planDevices[0]?.reason.code).toBe(PLAN_REASON_CODES.capacity);
      expect(plannedTargetOf(result.planDevices[0])).toBe(16);
    });

    it('leaves a fresh shed decision alone', () => {
      const result = runHold({
        timing: { inRestoreCooldown: true },
        shedReasons: new Map([['dev-temp', { code: PLAN_REASON_CODES.hourlyBudget, detail: null }]]),
      });

      expect(result.planDevices[0]?.reason.code).toBe(PLAN_REASON_CODES.hourlyBudget);
    });

    // The ceiling branch of the same OR: over pace, `capacity` IS the honest
    // cause, and the shared ladder hands the caller's own reason back.
    it('still names the ceiling while the house is over pace', () => {
      const result = runHold({ timing: { activeOvershoot: true } });

      expect(result.planDevices[0]?.reason.code).toBe(PLAN_REASON_CODES.capacity);
    });
  });
});

describe('finalized target command boundary', () => {
  it.each<DevicePlanDevice['reason']>([
    fixtureDeviceReason('cooldown (restore, 30s remaining)')!,
    { code: PLAN_REASON_CODES.swapPending, targetName: null },
  ])('removes a carried command when the final reason holds the target axis', (reason) => {
    const device = buildPlanDevice({ deviceType: 'temperature', currentTarget: 16, currentTemperature: 16, plannedTarget: 21 });
    expect(device.targetCommand).toBeDefined();
    const [finalized] = finalizePlanDevices(
      [{ ...device, reason }], fixtureLimitedSetpoints({ dev: 16 }), new Set<string>(),
    ).planDevices;
    expect(finalized.targetCommand).toBeUndefined();
  });

  it('replaces an earlier command with the final target and restore classification', () => {
    const device = buildPlanDevice({ deviceType: 'temperature', currentTarget: 16, currentTemperature: 16, plannedTarget: 21 });
    expect(device.targetCommand?.desired).toBe(21);
    if (!isTemperaturePlanDevice(device)) throw new Error('Expected a temperature fixture');
    const changed = { ...device, plannedTarget: 23 };
    const [finalized] = finalizePlanDevices(
      [changed], fixtureLimitedSetpoints({ dev: 16 }), new Set<string>(),
    ).planDevices;
    expect(finalized.targetCommand).toMatchObject({ desired: 23, recordRestoreOnTargetApply: true, restoreFromTarget: 16 });
  });
});
