import type { ObservedStorageInput } from '../../packages/planner-types/src/planInputDevice';
import { chargeWithinPhaseRoom } from '../../lib/plan/battery/storagePhaseCharge';
import { STORAGE_RESPONSE_WAIT_MS } from '../../lib/plan/battery/storagePowerBasis';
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
  canSetDischargePower: true,
  deliveryCeilingW: 2500,
  chargeCeilingW: 2500,
  ownModeGridCharge: { kind: 'observed' },
  powerLimitControl: true,
  ...overrides,
});

describe('a battery charge within its phase room', () => {
  it('keeps a charge the meter already shows while the battery\'s report predates it', () => {
    // 1300 W sent long ago and on the meter; the battery last reported 500 W before it.
    const charging = storage({
      signedPowerW: 500, observedAtMs: NOW - 120_000, sent: { kind: 'sent', setpointW: 1300, sentAtMs: NOW - 60_000 },
    });
    const bounded = chargeWithinPhaseRoom(ROOM, charging, L1, 1300, NOW);
    expect(bounded.setpointW).toBe(1300);
    expect(bounded.axis).toEqual(ROOM);
  });

  it('counts a charge sent after the meter sample against the phase room', () => {
    // 900 W sent just now; the meter sample predates the response and shows the 0 W before it.
    const pending = storage({ signedPowerW: 0, sent: { kind: 'sent', setpointW: 900, sentAtMs: NOW } });
    const bounded = chargeWithinPhaseRoom(ROOM, pending, L1, 900, NOW + STORAGE_RESPONSE_WAIT_MS - 1);
    expect(bounded.setpointW).toBe(400);
    expect(bounded.axis).toEqual({ kind: 'on', roomKw: { L1: 0, L2: 5, L3: 5 } });
  });
});
