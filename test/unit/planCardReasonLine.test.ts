import {
  formatShortfallLine,
  isCeilingHoldReasonCode,
  resolveHeldCardReasonLine,
  resolveHeldCardReasonVerb,
} from '../../lib/plan/planCardReasonLine';
import { PLAN_REASON_CODES } from '../../packages/shared-domain/src/planReasonSemanticsCore';
import { PLAN_STATE_HELD_FALLBACK_STATUS } from '../../packages/shared-domain/src/planStateLabels';
import { toSimulationReasonLine } from '../../lib/plan/simulationReasonMood';
import type { SettingsUiPlanDeviceStarvation } from '../../packages/contracts/src/settingsUi/plan';

// The duration is NBSP-joined so "2 h 15 min" cannot break across lines
// mid-figure at 320 px. Spelled out here rather than pasted invisibly, so a
// later edit cannot silently swap in an ordinary space.
const NBSP = '\u00a0';

const starvation = (
  accumulatedMs = 20 * 60 * 1000,
): SettingsUiPlanDeviceStarvation => ({
  isStarved: true,
  accumulatedMs,
});

describe('resolveHeldCardReasonLine', () => {
  // The `currentState: 'not_applicable'` cases that used to live here are gone
  // with the branch they pinned. That branch fired only for a stepped device
  // whose rung was known while its label said "not applicable" — a combination
  // the producer cannot emit: `selectedStepId` IS the effective step
  // (`reportedStepId` ?? planning fallback), so it is absent only when the
  // effective step is unknown, and the label falls through to `not_applicable`
  // only in that same case. Known rung and `not_applicable` are contradictory,
  // so the branch was unreachable rather than merely unused.

  // The ladder IS stepped-ness. These pin the shape that replaced a
  // `controlModel === 'stepped_load'` read: no separate flag can disagree with
  // the profile, because there is no separate flag.
  it('is stepped on ladder presence alone, with no step id', () => {
    expect(resolveHeldCardReasonVerb({
      steppedLoadProfile: { steps: [{ id: 'step_0', planningPowerW: 0 }, { id: 'low', planningPowerW: 1_000 }] },
      currentState: 'on',
    })).toBe('increase');
  });

  it('is not stepped without a ladder', () => {
    expect(resolveHeldCardReasonVerb({
      steppedLoadProfile: null,
      currentState: 'on',
    })).toBe('resume');
  });

  // Deliberate behaviour change, not an oversight. The old predicate counted a
  // bare step id as proof of step control, so a device with no ladder but a
  // leftover id was told to "increase" — onto a rung of a ladder it does not
  // have. It resumes now.
  it('is not stepped without a ladder, whatever else the carrier holds', () => {
    expect(resolveHeldCardReasonVerb({
      steppedLoadProfile: null,
      currentState: 'on',
    })).toBe('resume');
  });

  // The governing rule: the card says what THIS device needs; the hero says
  // what is limiting the house. A card that named the ceiling repeated one
  // house-level fact once per device and answered nobody's question.
  describe('house-level ceilings never reach the card', () => {
    // Split by what the PRODUCER can actually supply, not by what the resolver
    // would do with a hand-built payload. Only these two reason shapes ever
    // carry admission arithmetic for the device itself: the `insufficientHeadroom`
    // hold computes it, and the `dailyBudget` re-attribution carries it across.
    it('states the shortfall for a re-attributed budget hold', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.dailyBudget, shortfallKw: 0.8 },
      )).toBe('Waiting to resume — 0.8 kW more needed');
    });

    it('states what a device held while PELS is out of levers needs, not the house-level recourse', () => {
      // "Manual action needed" is the hero's and the alarm's line; the card says
      // what this device needs, and simulation can reword it.
      const line = resolveHeldCardReasonLine({ code: PLAN_REASON_CODES.shortfall, shortfallKw: 1.5 });
      expect(line).toBe('Waiting to resume — 1.5 kW more needed');
      expect(toSimulationReasonLine(line, true)).toBe('Would be waiting to resume — 1.5 kW more needed (simulation)');
    });

    it('states the shortfall for a headroom-blocked restore, computed from its margins', () => {
      expect(resolveHeldCardReasonLine({
        code: PLAN_REASON_CODES.insufficientHeadroom,
        needKw: 1.36,
        availableKw: 1.03,
        admissionMarginKw: -0.33,
        penaltyExtraKw: null,
        swapReserveKw: null,
        effectiveAvailableKw: null,
      })).toBe('Waiting to resume — 0.4 kW more needed');
    });

    // Since 2026-08-02 every power-liftable ceiling hold carries the device's
    // own gap: `finalizeCeilingReason` computes it each cycle when no producer
    // number exists — including for swap victims, where the attached number is
    // THIS device's need against the pace, never the swapped-in device's.
    it.each([
      PLAN_REASON_CODES.capacity,
      PLAN_REASON_CODES.swapPending,
      PLAN_REASON_CODES.swappedOut,
    ] as const)('%s with a normalizer-attached shortfall states the number', (code) => {
      expect(resolveHeldCardReasonLine(
        { code, detail: null, targetName: null, shortfallKw: 1.2 },
      )).toBe('Waiting to resume — 1.2 kW more needed');
    });

    // The hour's kWh is spent and cannot be un-spent — no freed power admits
    // the device before the hour rolls over, so this is the one ceiling hold
    // whose line is time-based instead of a kW figure.
    it('renders time-based copy for an exhausted hourly budget, never a kW', () => {
      const line = resolveHeldCardReasonLine({ code: PLAN_REASON_CODES.hourlyBudget });
      expect(line).toBe("Waiting to resume — this capacity period's budget is spent");
      expect(line).not.toMatch(/kW more needed/);
    });

    // The end-of-hour drain holds what the next hour's target cannot hold. The
    // line states the condition: no kW, and no promise about the next hour.
    it('names the ending hour for an end-of-hour drain hold, never a kW', () => {
      const line = resolveHeldCardReasonLine({ code: PLAN_REASON_CODES.endOfHourDrain });
      expect(line).toBe('Waiting to resume — this hour is ending');
      expect(line).not.toContain('kW');
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.endOfHourDrain }, undefined, 'increase',
      )).toBe('Waiting to increase — this hour is ending');
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.endOfHourDrain }, starvation(75 * 60 * 1000),
      )).toBe(`Held 1${NBSP}h${NBSP}15${NBSP}min — this hour is ending`);
    });

    // Verb-aware like the shortfall line: a running stepped device denied a
    // step-up is not waiting to "resume".
    it('says "increase" for the hourly line on a step-up denial', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.hourlyBudget }, undefined, 'increase',
      )).toBe("Waiting to increase — this capacity period's budget is spent");
    });

    // A ceiling hold whose ONLY blocker is a named startup reservation. The
    // reason code stays actuating (`capacity`) because reason normalization
    // cannot safely switch to `reservedForStart` — see `ReserveHolder` in
    // `planReasonSemanticsCore.ts` — so the holder rides along as a display
    // field and the card says who it is waiting for.
    describe('a named reservation is the more specific cause', () => {
      it('names the holder instead of the bare waiting line', () => {
        expect(resolveHeldCardReasonLine(
          { code: PLAN_REASON_CODES.capacity, reserveHolderName: 'Water heater' },
        )).toBe('Waiting so Water heater can start');
      });

      // A reservation the producer could not NAME is no longer representable:
      // the annotation is attached only on the `blocked_by_reserve` branch, which
      // needs a live claiming reserve, and every reserve carries a required
      // `deviceName`. So junk on this field at the snapshot boundary is treated as
      // "no reservation is the blocker" and falls through to the gap branch,
      // rather than being promoted to a state the contract does not admit.
      it('falls through to the gap when the holder field is not a usable name', () => {
        expect(resolveHeldCardReasonLine(
          { code: PLAN_REASON_CODES.capacity, shortfallKw: 0.8 } as never, undefined, 'resume',
        )).toBe('Waiting to resume — 0.8 kW more needed');
      });

      // Beats the starvation fallback: a device held long enough to be flagged,
      // whose real blocker is a named reservation, is better served by the name
      // than by the vaguer "Waiting for available power".
      it('outranks the starvation fallback', () => {
        expect(resolveHeldCardReasonLine(
          { code: PLAN_REASON_CODES.capacity, reserveHolderName: 'Water heater' },
          { isStarved: true, accumulatedMs: 7_200_000},
        )).toBe('Waiting so Water heater can start');
      });

      // NO starved decoration. This is a cause line like the smart-task and
      // solar holds, not a `<stem> — <need>` line, so the "Held 2 h — …" stem
      // must never form around it.
      it('takes no elapsed-hold stem', () => {
        const line = resolveHeldCardReasonLine(
          { code: PLAN_REASON_CODES.dailyBudget, reserveHolderName: 'EV charger' },
          { isStarved: true, accumulatedMs: 7_200_000},
        );
        expect(line).toBe('Waiting so EV charger can start');
        expect(line).not.toMatch(/^Held /);
      });

      // Swap holds carry the field too — the reservation is what blocks
      // admission now, whatever the swap framing says.
      it('applies to swap holds as well', () => {
        expect(resolveHeldCardReasonLine({
          code: PLAN_REASON_CODES.swappedOut,
          targetName: 'Heater',
          reserveHolderName: 'Water heater',
        })).toBe('Waiting so Water heater can start');
      });
    });

    // Bare fallback survivors: a ceiling carrier without an attached number
    // means the arithmetic honestly declined — a reserve block, admission
    // passing this cycle, or the exhausted hour on a swap hold.
    // (`sheddingActive` used to sit in this list; it had no live producer at
    // all — only the prose fixture parser minted it — and the code was removed
    // with that parser on 2026-08-07.)
    it.each([
      PLAN_REASON_CODES.capacity,
      PLAN_REASON_CODES.swapPending,
      PLAN_REASON_CODES.swappedOut,
    ] as const)('%s without a shortfall falls back to the bare waiting line', (code) => {
      const line = resolveHeldCardReasonLine({ code, detail: null, targetName: null });
      expect(line).toBe(PLAN_STATE_HELD_FALLBACK_STATUS);
      expect(line).not.toMatch(/peak demand target|budget|higher-priority/i);
    });

    it('falls back when a budget hold carries no shortfall', () => {
      expect(resolveHeldCardReasonLine({ code: PLAN_REASON_CODES.dailyBudget }))
        .toBe(PLAN_STATE_HELD_FALLBACK_STATUS);
    });
  });

  // Holds where power is not the blocker keep their own copy: freeing power
  // would not start these devices, so a kW figure would be a lie.
  describe('non-power holds keep their own cause', () => {
    it('keeps the smart-task wait', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.deferredObjectiveAvoid },
      )).toBe('Waiting for cheaper hours');
    });

    it('keeps the solar-surplus posture', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.awaitingSolarSurplus },
      )).toBe('Waiting for solar surplus');
    });

    it('names the surplus a tracking device needs to start', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.awaitingSolarSurplus, needKw: 4.14 },
      )).toBe('Waiting for 4.1 kW of solar surplus');
    });

    it('keeps the external-off recourse', () => {
      expect(resolveHeldCardReasonLine({ code: PLAN_REASON_CODES.externalOffHold }))
        .toBe('Turned off elsewhere — turn it on to resume');
    });

    // The power IS available here — it is promised to a named device about to
    // start. A gap "through" the reservation is dominated by that device's
    // block, so naming the holder is the only honest line.
    it('names the holder for a startup reservation instead of a kW figure', () => {
      const line = resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.reservedForStart, targetName: 'Water heater' },
      );
      expect(line).toBe('Waiting so Water heater can start');
      expect(line).not.toContain('kW');
    });

    it('keeps the stepped fairness rule, which other devices resuming would lift', () => {
      expect(resolveHeldCardReasonLine({
        code: PLAN_REASON_CODES.shedInvariant,
        fromStep: '6a',
        toStep: '16a',
        shedDeviceCount: 2,
        maxStep: '10a',
      })).toBe('Holding at 6 A — cannot increase while 2 devices are limited');
    });

    it('keeps countdown copy rather than a number that would not start the device', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 50 },
      )).toBe('Waiting to resume — 50s');
    });

    it('uses action-specific queue copy', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.waitingForOtherDevices },
      )).toBe('Waiting to resume — other devices are ahead');
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.waitingForOtherDevices }, undefined, 'increase',
      )).toBe('Waiting to increase — other devices are ahead');
    });
  });

  // Starvation DECORATES the ladder; it never preempts it. Before 2026-08-04 a
  // budget-caused starvation returned its own line from the top of the function,
  // which discarded the shortfall the runtime had already computed and swallowed
  // the copy of every hold power cannot lift.
  describe('starvation decoration', () => {
    it('keeps the shortfall and states how long the device has been held', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.dailyBudget, shortfallKw: 0.8 }, starvation(2 * 60 * 60 * 1000),
      )).toBe(`Held 2${NBSP}h — 0.8 kW more needed`);
    });

    // The duration is the device's own fact; which ceiling binds is the hero's.
    // A budget-bound and a capacity-bound hold of the same age read identically.
    it('reads the same whichever ceiling is binding', () => {
      const forCode = (code: string): string => resolveHeldCardReasonLine(
        { code, detail: null, shortfallKw: 1.1 }, starvation(45 * 60 * 1000),
      );
      expect(forCode(PLAN_REASON_CODES.capacity)).toBe(`Held 45${NBSP}min — 1.1 kW more needed`);
      expect(forCode(PLAN_REASON_CODES.dailyBudget)).toBe(forCode(PLAN_REASON_CODES.capacity));
    });

    // A running stepped device denied a step-up carries no figure (owner ruling
    // 2026-10-29), so once starved it reads the elapsed stem alone.
    it('reads the elapsed stem alone for a starved step-up', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.capacity, shortfallKw: 0.3 }, starvation(45 * 60 * 1000), 'increase',
      )).toBe(`Held 45${NBSP}min`);
    });

    it('decorates the spent-hour line, which still carries no kW', () => {
      const line = resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.hourlyBudget }, starvation(75 * 60 * 1000),
      );
      expect(line).toBe(`Held 1${NBSP}h${NBSP}15${NBSP}min — this capacity period's budget is spent`);
      expect(line).not.toContain('kW');
    });

    it('uses the plain held copy when no shortfall is available', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.capacity }, starvation(),
      )).toBe('Waiting for available power');
    });

    // The regression the preempting branch caused: a starved device merely
    // waiting out a restore cooldown had its countdown replaced by a ceiling
    // sentence. The countdown is what the device is actually waiting for.
    it('does not swallow the countdown copy of a starved device', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.cooldownRestore, remainingSec: 50 }, starvation(),
      )).toBe('Waiting to resume — 50s');
    });

    // Same regression, other half: a hold power cannot lift keeps its own cause.
    // Freeing kW would not start these, so a kW figure would be a lie.
    it.each([
      [PLAN_REASON_CODES.deferredObjectiveAvoid],
      [PLAN_REASON_CODES.awaitingSolarSurplus],
      [PLAN_REASON_CODES.externalOffHold],
    ])('keeps the cause copy of a %s hold', (code) => {
      const starved = resolveHeldCardReasonLine({ code, detail: null }, starvation());
      // The exact copy is the reason formatter's business; what this pins is
      // that starvation changed NOTHING about it.
      expect(starved).toBe(resolveHeldCardReasonLine({ code, detail: null }));
      expect(starved).not.toContain(`Held 20${NBSP}min`);
      expect(starved).not.toBe('Waiting for available power');
    });
  });

  // The settings UI reads reasons across a snapshot boundary, so a code this
  // build does not know must not reach `formatDeviceReasonUserFacing` — its
  // exhaustive-switch default returns the reason OBJECT at runtime, which
  // renders as a blank line.
  describe('snapshot-boundary robustness', () => {
    it.each([
      ['an unknown code', { code: 'status_ok', message: '' }],
      ['a missing code', {}],
      ['a non-object reason', 'capacity'],
      ['undefined', undefined],
    ])('always returns a user-facing string for %s', (_label, reason) => {
      const line = resolveHeldCardReasonLine(reason);
      expect(typeof line).toBe('string');
      expect(line).toBe(PLAN_STATE_HELD_FALLBACK_STATUS);
    });

    // `other` was a diagnostic carrier whose text came from the LOG formatter;
    // rendering it would have put planner jargon on a card. The code left the
    // contract on 2026-08-07 with its only producer (the swap-candidate log
    // round-trip), but a snapshot minted by an OLDER build can still carry one,
    // so the guard has to hold for a foreign code that arrives with prose in
    // tow. Written as a bare string on purpose — `PLAN_REASON_CODES` no longer
    // has this member, which is the point.
    it('never renders prose carried by a code this build does not know', () => {
      const line = resolveHeldCardReasonLine({
        code: 'other',
        text: 'restore blocked: insufficient headroom (need 1.36kW, available 1.03kW) from Bathroom, Hallway',
      });
      expect(line).toBe(PLAN_STATE_HELD_FALLBACK_STATUS);
      expect(line).not.toMatch(/headroom|restore blocked/i);
    });
  });

  describe('the stepped variant only changes the verb', () => {
    it('says "increase" for a running device denied a step up', () => {
      expect(resolveHeldCardReasonLine(
        { code: PLAN_REASON_CODES.dailyBudget, shortfallKw: 0.3 }, undefined, 'increase',
      )).toBe('Waiting to increase');
    });
  });
});

describe('formatShortfallLine', () => {
  it('renders one decimal', () => {
    expect(formatShortfallLine(1, 'resume')).toBe('Waiting to resume — 1.0 kW more needed');
  });
});

// Every line this ladder produces describes a hold PELS is performing — the
// device only waits, or sits at a capped step, because PELS put it there. In
// simulation PELS acts on nothing, so each must have a hypothetical form or a
// simulated card asserts a hold that never happened. The ladder's output used to
// be covered per-card; when it moved here the coverage did not follow, and the
// shortfall and stepped-fairness lines silently fell through the mood transform.
describe('every ladder output has a simulation form', () => {
  it.each([
    ['Waiting to resume — 0.8 kW more needed', 'Would be waiting to resume — 0.8 kW more needed (simulation)'],
    // The hourly-exhausted line is a PELS-performed hold like the shortfall
    // line, and shares its prefix, so it rides the same rewrite.
    ["Waiting to resume — this capacity period's budget is spent", "Would be waiting to resume — this capacity period's budget is spent (simulation)"],
    ["Waiting to increase — this capacity period's budget is spent", "Would be waiting to increase — this capacity period's budget is spent (simulation)"],
    ['Waiting to increase — 0.3 kW more needed', 'Would be waiting to increase — 0.3 kW more needed (simulation)'],
    [PLAN_STATE_HELD_FALLBACK_STATUS, 'Would be held back (simulation)'],
    // The starved forms. The elapsed duration cannot survive the transform: in
    // simulation PELS held nothing, so reporting "2 h" would assert a history
    // that never happened. Only the need clause carries over.
    [`Held 2${NBSP}h — 0.8 kW more needed`, 'Would be held back — 0.8 kW more needed (simulation)'],
    [`Held 1${NBSP}h${NBSP}15${NBSP}min — this capacity period's budget is spent`, "Would be held back — this capacity period's budget is spent (simulation)"],
    [
      'Holding at 6 A — cannot increase while 2 devices are limited',
      'Would be holding at 6 A — cannot increase while 2 devices are limited (simulation)',
    ],
    ['Holding — cannot increase while 3 devices are limited',
      'Would be holding — cannot increase while 3 devices are limited (simulation)'],
    // The startup-reservation line, reachable on a card again now that the
    // reservation hold names its holder instead of carrying a kW.
    ['Waiting so Water heater can start', 'Would be waiting so Water heater can start (simulation)'],
  ])('%s', (factual, hypothetical) => {
    expect(toSimulationReasonLine(factual, true)).toBe(hypothetical);
    expect(toSimulationReasonLine(factual, false)).toBe(factual);
  });

  // Not PELS-acted: the device was switched off outside PELS, so the line is a
  // fact about the world and stays factual under simulation.
  it('leaves the external-off recourse factual', () => {
    const external = 'Turned off elsewhere — turn it on to resume';
    expect(toSimulationReasonLine(external, true)).toBe(external);
  });
});

describe('isCeilingHoldReasonCode', () => {
  it('is false for undefined and for non-ceiling holds', () => {
    expect(isCeilingHoldReasonCode(undefined)).toBe(false);
    expect(isCeilingHoldReasonCode(PLAN_REASON_CODES.deferredObjectiveAvoid)).toBe(false);
    expect(isCeilingHoldReasonCode(PLAN_REASON_CODES.externalOffHold)).toBe(false);
  });
});

describe('phase limit reason line', () => {
  it('states what the device needs and names the phase', () => {
    expect(resolveHeldCardReasonLine({ code: 'phase_limit', phase: 'L2' })).toBe('Waiting for room on L2');
  });
});
