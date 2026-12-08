import type { ObservedStorageInput } from '../../packages/planner-types/src/planInputDevice';
import { chargeWithinPhaseRoom } from '../../lib/plan/battery/storagePhaseCharge';
import type { PhaseRoomAxis } from '../../lib/plan/phase/phaseRoom';

const NOW = 10_000_000;
const L1 = { kind: 'single', phase: 'L1' } as const;
/** 400 W left on L1 in this meter sample. */
const ROOM: PhaseRoomAxis = { kind: 'on', roomKw: { L1: 0.4, L2: 5, L3: 5 } };

const storage = (overrides: Partial<ObservedStorageInput>): ObservedStorageInput => ({
  reading: 'observed',
  range: { minW: -2500, maxW: 2500, stepW: 5, excludeMinW: 0, excludeMaxW: 0 },
  handBackDeferred: false,
  signedPowerW: 0,
  observedAtMs: 0,
  claimHeld: true,
  admissible: true,
  verdict: 'responding',
  sent: { kind: 'none' },
  canSetDischargePower: true, ownModeBalancesMeter: false,
  deliveryCeilingW: 2500,
  chargeCeilingW: 2500,
  ownModeGridCharge: { kind: 'observed' },
  powerLimitControl: true,
  ...overrides,
});

describe('a battery charge within its phase room', () => {
  it('keeps a charge within the phase room once the battery reports it, not before', () => {
    // 1300 W sent half a minute ago; the battery last reported 500 W, before it.
    const sent = { kind: 'sent' as const, setpointW: 1300, sentAtMs: NOW - 30_000 };
    const pending = storage({ signedPowerW: 500, observedAtMs: NOW - 120_000, sent });
    // It may not be on the meter yet: only the room left above 500 W is its.
    expect(chargeWithinPhaseRoom(ROOM, pending, L1, 1300, NOW).setpointW).toBe(900);

    const reported = storage({ signedPowerW: 1300, observedAtMs: NOW - 20_000, sent });
    const bounded = chargeWithinPhaseRoom(ROOM, reported, L1, 1300, NOW);
    expect(bounded.setpointW).toBe(1300);
    expect(bounded.axis).toEqual(ROOM);
  });

  it('counts a charge sent after the meter sample against the phase room', () => {
    // 900 W sent just now, not answered yet: the meter may still show the 0 W before it.
    const pending = storage({ signedPowerW: 0, sent: { kind: 'sent', setpointW: 900, sentAtMs: NOW } });
    const bounded = chargeWithinPhaseRoom(ROOM, pending, L1, 900, NOW);
    expect(bounded.setpointW).toBe(400);
    expect(bounded.axis).toEqual({ kind: 'on', roomKw: { L1: 0, L2: 5, L3: 5 } });
  });
});
