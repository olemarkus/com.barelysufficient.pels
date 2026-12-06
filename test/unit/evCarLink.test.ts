import { describe, expect, it } from 'vitest';
import {
  EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
  EV_CAR_LINK_MAX_EDGES_PER_SIDE,
  EV_CAR_LINK_PELS_STOP_LOOKBACK_MS,
  appendEvLinkHistory,
  classifyEvCarSelfStop,
  decideLinkForCharger,
  isChargingElsewhere,
  matchCoincidentEdges,
  pruneExpiredEvLinkEdges,
  resolveEvLinkEdge,
  type EvCarStopObservation,
  type EvLinkEdge,
} from '../../lib/device/evCarLink';

const edge = (deviceId: string, kind: EvLinkEdge['kind'], atMs: number): EvLinkEdge => (
  { deviceId, kind, atMs }
);

describe('resolveEvLinkEdge', () => {
  it('reports connect when moving from unplugged to any connected state', () => {
    expect(resolveEvLinkEdge('plugged_out', 'plugged_in')).toBe('connect');
    expect(resolveEvLinkEdge('plugged_out', 'plugged_in_charging')).toBe('connect');
    expect(resolveEvLinkEdge('plugged_out', 'plugged_in_paused')).toBe('connect');
    expect(resolveEvLinkEdge('plugged_out', 'plugged_in_discharging')).toBe('connect');
  });

  it('reports disconnect when leaving any connected state', () => {
    expect(resolveEvLinkEdge('plugged_in_charging', 'plugged_out')).toBe('disconnect');
    expect(resolveEvLinkEdge('plugged_in_paused', 'plugged_out')).toBe('disconnect');
  });

  it('ignores transitions between connected states', () => {
    // Charging -> paused is PELS pausing the charger, or the car's own schedule.
    // Neither is a plug event, so neither may become link evidence.
    expect(resolveEvLinkEdge('plugged_in_charging', 'plugged_in_paused')).toBeNull();
    expect(resolveEvLinkEdge('plugged_in', 'plugged_in_charging')).toBeNull();
  });

  it('yields no edge when the state is unchanged', () => {
    // "No previous observation" is not representable here at all: both states are
    // required, and the caller simply does not call this without a prior record.
    // That is what stops a cold boot manufacturing a connect edge per device.
    expect(resolveEvLinkEdge('plugged_in_charging', 'plugged_in_charging')).toBeNull();
    expect(resolveEvLinkEdge('plugged_out', 'plugged_out')).toBeNull();
  });
});

describe('edge ring', () => {
  it('propagates burst rejection to a new charger edge before evicting its rejected predecessor', () => {
    const older: EvLinkEdge = { ...edge('charger', 'connect', 0), ambiguous: true };
    const history = {
      carEdges: [edge('car', 'connect', 0)],
      chargerEdges: [older, ...Array.from({ length: EV_CAR_LINK_MAX_EDGES_PER_SIDE - 1 }, (_unused, index) => (
        edge(`other-${index}`, 'disconnect', index + 1)
      ))],
    };
    const next = appendEvLinkHistory(history, 'chargerEdges', edge('charger', 'connect', 100), () => true, () => false);
    expect(next.chargerEdges).toHaveLength(EV_CAR_LINK_MAX_EDGES_PER_SIDE);
    expect(next.chargerEdges).not.toContain(older);
    expect(next.chargerEdges[next.chargerEdges.length - 1]).toEqual({ ...edge('charger', 'connect', 100), ambiguous: true });
  });

  it('remembers contention before the car ring evicts one of two candidates', () => {
    const history = {
      carEdges: [
        edge('carA', 'connect', 0),
        ...Array.from({ length: EV_CAR_LINK_MAX_EDGES_PER_SIDE - 2 }, (_unused, index) => (
          edge(`other-${index}`, 'disconnect', index + 1)
        )),
        edge('carB', 'connect', 100),
      ],
      chargerEdges: [edge('charger', 'connect', 0)],
    };
    const next = appendEvLinkHistory(history, 'carEdges', edge('carB', 'disconnect', 200), () => true, () => false);
    expect(next.carEdges).toHaveLength(EV_CAR_LINK_MAX_EDGES_PER_SIDE);
    expect(next.carEdges.some((entry) => entry.deviceId === 'carA')).toBe(false);
    expect(next.chargerEdges).toEqual([{ ...edge('charger', 'connect', 0), ambiguous: true }]);
    expect(history.chargerEdges[0].ambiguous).toBeUndefined();
  });

  it('drops the oldest edge past the cap', () => {
    const filled = Array.from({ length: EV_CAR_LINK_MAX_EDGES_PER_SIDE }, (_unused, index) => (
      edge('car', 'connect', index)
    ));
    const next = appendEvLinkHistory(
      { carEdges: filled, chargerEdges: [] }, 'carEdges', edge('car', 'connect', 999), () => true, () => false,
    ).carEdges;
    expect(next).toHaveLength(EV_CAR_LINK_MAX_EDGES_PER_SIDE);
    expect(next[0].atMs).toBe(1);
    expect(next[next.length - 1].atMs).toBe(999);
  });

  it('prunes edges older than the retention window', () => {
    const edges = [edge('car', 'connect', 0), edge('car', 'connect', 5_000)];
    expect(pruneExpiredEvLinkEdges(edges, 6_000, 2_000)).toEqual([edge('car', 'connect', 5_000)]);
  });
});

describe('matchCoincidentEdges', () => {
  it('reports an unsettled single-car pairing as provisional, and a rival as no pairing at all', () => {
    const lone = matchCoincidentEdges({
      carEdges: [edge('car-1', 'connect', 2_000)],
      chargerEdges: [edge('charger-1', 'connect', 1_000)],
      nowMs: 3_000,
    });
    expect(lone.coincidences).toEqual([]);
    expect(lone.provisionalCoincidences).toEqual([
      { carId: 'car-1', chargerId: 'charger-1', kind: 'connect', deltaMs: 1_000, atMs: 1_000 },
    ]);

    const contested = matchCoincidentEdges({
      carEdges: [edge('car-1', 'connect', 2_000), edge('car-2', 'connect', 2_500)],
      chargerEdges: [edge('charger-1', 'connect', 1_000)],
      nowMs: 3_000,
    });
    expect(contested.provisionalCoincidences).toEqual([]);
    expect(contested.ambiguousChargerEdges).toEqual([edge('charger-1', 'connect', 1_000)]);

    const settled = matchCoincidentEdges({
      carEdges: [edge('car-1', 'connect', 2_000)],
      chargerEdges: [edge('charger-1', 'connect', 1_000)],
      nowMs: 1_000 + EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
    });
    expect(settled.provisionalCoincidences).toEqual([]);
    expect(settled.coincidences).toHaveLength(1);
  });

  it('remembers ambiguous unsettled edges without publishing an early decision', () => {
    const chargers = [edge('chargerA', 'connect', 0), edge('chargerB', 'connect', 1_000)];
    const result = matchCoincidentEdges({
      nowMs: 2_000,
      carEdges: [edge('car', 'connect', 0)],
      chargerEdges: chargers,
    });
    expect(result.coincidences).toEqual([]);
    expect(result.ambiguities).toEqual([]);
    expect(result.ambiguousChargerEdges).toEqual(chargers);
  });

  it('carries an earlier rejected burst member into an unsettled replacement edge', () => {
    const chargers: EvLinkEdge[] = [
      { ...edge('charger', 'connect', 0), ambiguous: true },
      edge('charger', 'connect', 20_000),
    ];
    const result = matchCoincidentEdges({
      nowMs: 20_000,
      carEdges: [edge('car', 'connect', 10_000)],
      chargerEdges: chargers,
    });
    expect(result.ambiguousChargerEdges).toEqual(chargers);
    expect(result.coincidences).toEqual([]);
  });

  it('does not offer a rejected edge to coincidence or prior after rivals disappear', () => {
    const rejected: EvLinkEdge = { ...edge('charger', 'connect', 0), ambiguous: true };
    for (const carEdges of [[], [edge('car', 'connect', 0)]]) {
      const result = matchCoincidentEdges({
        nowMs: EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
        carEdges,
        chargerEdges: [rejected],
      });
      expect(result.coincidences).toEqual([]);
      expect(result.unmatchedChargerEdges).toEqual([]);
    }
  });

  it('pairs one car with one charger inside the window', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', 10_000)],
      chargerEdges: [edge('charger', 'connect', 0)],
    });
    expect(result.coincidences).toEqual([
      { carId: 'car', chargerId: 'charger', kind: 'connect', deltaMs: 10_000, atMs: 0 },
    ]);
    expect(result.ambiguities).toHaveLength(0);
    expect(result.unmatchedCarEdges).toHaveLength(0);
  });

  it('pairs no charger with a car its app places away, which then reads as a session elsewhere', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('carA', 'connect', 10_000), edge('carB', 'connect', 11_000)],
      chargerEdges: [edge('charger', 'connect', 0)],
      isAway: (carId) => carId === 'carB',
    });
    expect(result.ambiguities).toHaveLength(0);
    expect(result.coincidences).toEqual([
      { carId: 'carA', chargerId: 'charger', kind: 'connect', deltaMs: 10_000, atMs: 0 },
    ]);
    expect(result.unmatchedCarEdges).toEqual([edge('carB', 'connect', 11_000)]);
  });

  it('does not pair across the window boundary', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 1)],
      chargerEdges: [edge('charger', 'connect', 0)],
    });
    expect(result.coincidences).toHaveLength(0);
    expect(result.unmatchedCarEdges).toHaveLength(1);
  });

  it('pairs exactly at the window boundary', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', EV_CAR_LINK_COINCIDENCE_WINDOW_MS)],
      chargerEdges: [edge('charger', 'connect', 0)],
    });
    expect(result.coincidences).toHaveLength(1);
  });

  it('does not pair edges of opposite kinds', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'disconnect', 0)],
      chargerEdges: [edge('charger', 'connect', 0)],
    });
    expect(result.coincidences).toHaveLength(0);
  });

  it('reports ambiguity instead of voting when two cars plug in together', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('carA', 'connect', 0), edge('carB', 'connect', 1_000)],
      chargerEdges: [edge('charger', 'connect', 500)],
    });
    expect(result.coincidences).toHaveLength(0);
    expect(result.ambiguities).toEqual([
      { chargerId: 'charger', carIds: ['carA', 'carB'], kind: 'connect', atMs: 500 },
    ]);
    // Both cars are accounted for, so neither is misreported as an away session.
    expect(result.unmatchedCarEdges).toHaveLength(0);
  });

  it('counts contention from charger edges that have not settled yet', () => {
    // Charger A settles first, but B is still within the car edge's window.
    // Finalising A here would hand out a persisted vote and an active link that
    // B's later ambiguity could never retract.
    const result = matchCoincidentEdges({
      nowMs: EV_CAR_LINK_COINCIDENCE_WINDOW_MS,
      carEdges: [edge('car', 'connect', EV_CAR_LINK_COINCIDENCE_WINDOW_MS - 1_000)],
      chargerEdges: [
        edge('chargerA', 'connect', 0),
        edge('chargerB', 'connect', EV_CAR_LINK_COINCIDENCE_WINDOW_MS - 500),
      ],
    });
    expect(result.coincidences).toHaveLength(0);
    expect(result.ambiguities.map((a) => a.chargerId)).toEqual(['chargerA']);
  });

  it('does not decide a charger edge before it settles', () => {
    const result = matchCoincidentEdges({
      nowMs: 1_000,
      carEdges: [edge('car', 'connect', 1_000)],
      chargerEdges: [edge('charger', 'connect', 1_000)],
    });
    expect(result.coincidences).toHaveLength(0);
    expect(result.ambiguities).toHaveLength(0);
  });

  it('refuses to attribute one car edge that fits two chargers', () => {
    // A car is on exactly one charger. An edge that fits both identifies
    // neither, so both chargers go ambiguous rather than each taking a vote.
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', 500)],
      chargerEdges: [edge('chargerA', 'connect', 0), edge('chargerB', 'connect', 1_000)],
    });
    expect(result.coincidences).toHaveLength(0);
    expect(result.ambiguities.map((a) => a.chargerId)).toEqual(['chargerA', 'chargerB']);
    // Still explained, so it is not an away session either.
    expect(result.unmatchedCarEdges).toHaveLength(0);
  });

  it('still pairs when two chargers edge but only one is in range', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', 0)],
      chargerEdges: [
        edge('chargerA', 'connect', 0),
        edge('chargerB', 'connect', EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 1),
      ],
    });
    expect(result.coincidences).toHaveLength(1);
    expect(result.coincidences[0].chargerId).toBe('chargerA');
  });

  it('treats a charger whose plug bounces as one charger, not a contest', () => {
    // Prod 2026-09-12: plugged, unplugged and plugged again within one window.
    // Both connect edges fit the one car edge; counting edges called that a
    // contest and linked nothing. The latest edge speaks for the burst.
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', 10_000)],
      chargerEdges: [
        edge('charger', 'connect', 0),
        edge('charger', 'disconnect', 5_000),
        edge('charger', 'connect', 20_000),
      ],
    });
    expect(result.ambiguities).toEqual([]);
    expect(result.coincidences).toEqual([
      { carId: 'car', chargerId: 'charger', kind: 'connect', deltaMs: -10_000, atMs: 20_000 },
    ]);
    expect(result.unmatchedCarEdges).toEqual([]);
    // The superseded edge is explained by the burst, not candidate-free, so the
    // affinity-prior fallback must not see it either.
    expect(result.unmatchedChargerEdges).toEqual([edge('charger', 'disconnect', 5_000)]);
  });

  it('decides nothing for a bounce until its latest edge settles', () => {
    const result = matchCoincidentEdges({
      nowMs: EV_CAR_LINK_COINCIDENCE_WINDOW_MS + 1_000,
      carEdges: [edge('car', 'connect', 10_000)],
      chargerEdges: [edge('charger', 'connect', 0), edge('charger', 'connect', 20_000)],
    });
    expect(result.coincidences).toEqual([]);
    expect(result.ambiguities).toEqual([]);
  });

  it('treats a car whose plug bounces as one candidate', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', 0), edge('car', 'connect', 20_000)],
      chargerEdges: [edge('charger', 'connect', 10_000)],
    });
    expect(result.ambiguities).toEqual([]);
    // The latest car edge: the caller waits a window past it before finalising.
    expect(result.coincidences).toEqual([
      { carId: 'car', chargerId: 'charger', kind: 'connect', deltaMs: 10_000, atMs: 10_000 },
    ]);
  });

  it('still refuses a bouncing charger when a second charger fits the car edge', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', 10_000)],
      chargerEdges: [
        edge('chargerA', 'connect', 0),
        edge('chargerA', 'connect', 20_000),
        edge('chargerB', 'connect', 15_000),
      ],
    });
    expect(result.coincidences).toEqual([]);
    expect(result.ambiguities.map((a) => [a.chargerId, a.atMs])).toEqual([
      ['chargerA', 20_000],
      ['chargerB', 15_000],
    ]);
  });

  it('judges a bounce on every car its earlier edges could explain', () => {
    // Car B's edge fits only the FIRST charger edge; car A's fits both. Judging
    // the latest edge on its own candidates would see A alone and link it, right
    // after the first edge had been reported ambiguous between A and B.
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('carB', 'connect', 0), edge('carA', 'connect', 100_000)],
      chargerEdges: [edge('charger', 'connect', 50_000), edge('charger', 'connect', W + 90_000)],
    });
    expect(result.coincidences).toEqual([]);
    expect(result.ambiguities).toEqual([
      { chargerId: 'charger', carIds: ['carA', 'carB'], kind: 'connect', atMs: W + 90_000 },
    ]);
  });

  it('chains a bounce that outlasts one window through shared car edges', () => {
    // Edges 1.5 windows apart share no car edge directly; the middle edge links
    // them, so the whole run is one burst and only its latest edge decides.
    const W = EV_CAR_LINK_COINCIDENCE_WINDOW_MS;
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', 0), edge('car', 'connect', 1.5 * W)],
      chargerEdges: [
        edge('charger', 'connect', 0),
        edge('charger', 'connect', 0.6 * W),
        edge('charger', 'connect', 1.5 * W),
      ],
    });
    expect(result.ambiguities).toEqual([]);
    expect(result.coincidences).toEqual([
      { carId: 'car', chargerId: 'charger', kind: 'connect', deltaMs: 0, atMs: 1.5 * W },
    ]);
  });

  it('keeps two sessions on one charger apart when they share no car edge', () => {
    const later = EV_CAR_LINK_COINCIDENCE_WINDOW_MS * 3;
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', 0), edge('car', 'connect', later)],
      chargerEdges: [edge('charger', 'connect', 0), edge('charger', 'connect', later)],
    });
    expect(result.coincidences.map((c) => c.atMs)).toEqual([0, later]);
  });

  it('reports a car edge with no charger edge as unmatched', () => {
    const result = matchCoincidentEdges({
      nowMs: 10_000_000,
      carEdges: [edge('car', 'connect', 0)],
      chargerEdges: [],
    });
    expect(result.unmatchedCarEdges).toEqual([edge('car', 'connect', 0)]);
  });
});

describe('decideLinkForCharger', () => {
  it('prefers a live coincidence over the persisted prior', () => {
    expect(decideLinkForCharger({
      coincidentCarId: 'carB',
      isAway: () => false,
      isHeldElsewhere: () => false,
      candidateCarIds: ['carA', 'carB'],
      votesFor: (carId) => (carId === 'carA' ? 50 : 0),
    })).toEqual({ kind: 'linked', resolution: { carId: 'carB', source: 'coincidence', votes: 0 } });
  });

  it('uses the prior when exactly one candidate has cleared the threshold', () => {
    expect(decideLinkForCharger({
      isAway: () => false,
      isHeldElsewhere: () => false,
      candidateCarIds: ['carA', 'carB'],
      votesFor: (carId) => (carId === 'carA' ? 3 : 0),
    })).toEqual({ kind: 'linked', resolution: { carId: 'carA', source: 'affinity_prior', votes: 3 } });
  });

  it('refuses the prior when a rival has any votes at all', () => {
    // A second household car must never inherit the first car's history just
    // because it is behind on votes.
    expect(decideLinkForCharger({
      isAway: () => false,
      isHeldElsewhere: () => false,
      candidateCarIds: ['carA', 'carB'],
      votesFor: (carId) => (carId === 'carA' ? 9 : 1),
    })).toEqual({ kind: 'refused', reason: 'rival_with_past_matches' });
  });

  it('refuses the prior below the vote threshold', () => {
    expect(decideLinkForCharger({
      isAway: () => false,
      isHeldElsewhere: () => false,
      candidateCarIds: ['carA'],
      votesFor: () => 1,
    })).toEqual({ kind: 'refused', reason: 'not_enough_past_matches' });
  });

  it('weighs no car another plugged-in charger holds, as a pick or as a rival', () => {
    expect(decideLinkForCharger({
      candidateCarIds: ['carA'],
      isAway: () => false,
      isHeldElsewhere: () => true,
      votesFor: () => 0,
    })).toEqual({ kind: 'refused', reason: 'car_linked_elsewhere' });
    expect(decideLinkForCharger({
      candidateCarIds: ['carA', 'carB'],
      isAway: () => false,
      isHeldElsewhere: (carId) => carId === 'carB',
      votesFor: (carId) => (carId === 'carA' ? 3 : 1),
    })).toEqual({ kind: 'linked', resolution: { carId: 'carA', source: 'affinity_prior', votes: 3 } });
  });

  it('weighs no car its app places away, as a pick or as a rival', () => {
    expect(decideLinkForCharger({
      candidateCarIds: ['carA'],
      isAway: () => true,
      isHeldElsewhere: () => false,
      votesFor: () => 5,
    })).toEqual({ kind: 'refused', reason: 'car_away' });
    expect(decideLinkForCharger({
      candidateCarIds: ['carA', 'carB'],
      isAway: (carId) => carId === 'carB',
      isHeldElsewhere: () => false,
      votesFor: (carId) => (carId === 'carA' ? 3 : 1),
    })).toEqual({ kind: 'linked', resolution: { carId: 'carA', source: 'affinity_prior', votes: 3 } });
    expect(decideLinkForCharger({
      candidateCarIds: ['carA', 'carB'],
      isAway: (carId) => carId === 'carB',
      isHeldElsewhere: (carId) => carId === 'carA',
      votesFor: () => 0,
    })).toEqual({ kind: 'refused', reason: 'car_away' });
  });

  it('still links a live coincidence with a car held elsewhere', () => {
    expect(decideLinkForCharger({
      coincidentCarId: 'carA',
      candidateCarIds: ['carA'],
      isAway: () => false,
      isHeldElsewhere: () => true,
      votesFor: () => 0,
    })).toEqual({ kind: 'linked', resolution: { carId: 'carA', source: 'coincidence', votes: 0 } });
  });
});

describe('classifyEvCarSelfStop', () => {
  const deliveredAtMs = 1_000_000;
  const base: EvCarStopObservation = {
    carState: 'plugged_in',
    chargerState: 'plugged_in_charging',
    chargerPowerW: 0,
    chargerSwitchOn: true,
    lastDeliveryReadingAtMs: deliveredAtMs,
    lastStopCommandAtMs: undefined,
  };

  it('classifies the car sitting connected-but-not-charging after the charger delivered', () => {
    expect(classifyEvCarSelfStop(base)).toBe('car_not_charging');
  });

  it('classifies the car holding on its own schedule', () => {
    expect(classifyEvCarSelfStop({ ...base, carState: 'plugged_in_paused' })).toBe('car_schedule_hold');
  });

  it('accepts a charger that ended the session and reads unplugged with the car still connected', () => {
    // An Easee at the car's limit: `plugged_out`, switch off, car plugged in.
    expect(classifyEvCarSelfStop({ ...base, chargerState: 'plugged_out', chargerSwitchOn: false }))
      .toBe('car_not_charging');
    expect(classifyEvCarSelfStop({ ...base, chargerState: 'plugged_in' })).toBe('car_not_charging');
  });

  it('returns null while the charger is actually delivering', () => {
    expect(classifyEvCarSelfStop({ ...base, chargerPowerW: 7_000 })).toBeNull();
  });

  it('returns null for a charger that never delivered in this session', () => {
    // An Easee waiting out its resume hold-off: PELS switched it on, nothing flows yet.
    expect(classifyEvCarSelfStop({ ...base, lastDeliveryReadingAtMs: undefined })).toBeNull();
  });

  it('returns null when PELS told the charger to stop', () => {
    // The command lands before delivery ends; the car reports the pause like a stop.
    expect(classifyEvCarSelfStop({ ...base, lastStopCommandAtMs: deliveredAtMs - 5_000 })).toBeNull();
    expect(classifyEvCarSelfStop({ ...base, lastStopCommandAtMs: deliveredAtMs + 60_000 })).toBeNull();
  });

  it('ignores a PELS stop from before this delivery', () => {
    expect(classifyEvCarSelfStop({
      ...base, lastStopCommandAtMs: deliveredAtMs - EV_CAR_LINK_PELS_STOP_LOOKBACK_MS - 1,
    })).toBe('car_not_charging');
  });

  it('returns null for a connected charger someone else switched off', () => {
    expect(classifyEvCarSelfStop({ ...base, chargerState: 'plugged_in', chargerSwitchOn: false })).toBeNull();
  });

  it('returns null while the charger holds the session paused', () => {
    // Where PELS's 0 A pause and a charger-app schedule both land.
    expect(classifyEvCarSelfStop({ ...base, chargerState: 'plugged_in_paused' })).toBeNull();
  });

  it('returns null while the car reports charging', () => {
    expect(classifyEvCarSelfStop({ ...base, carState: 'plugged_in_charging' })).toBeNull();
  });
});

describe('isChargingElsewhere', () => {
  const base = { lowestIdleSocPct: 40, currentSocPct: 41, chargerPowerW: 0 };

  it('detects charge climbing a full point above its idle low', () => {
    expect(isChargingElsewhere(base)).toBe(true);
  });

  it('is false when the charger is delivering', () => {
    expect(isChargingElsewhere({ ...base, chargerPowerW: 7_000 })).toBe(false);
  });

  it('counts an exact one-point rise between tenths', () => {
    // 64.1 - 63.1 is 0.99999... in binary64.
    expect(isChargingElsewhere({ ...base, lowestIdleSocPct: 63.1, currentSocPct: 64.1 })).toBe(true);
  });

  it('is false for a rise below one point', () => {
    // Field report (v3.35.0): an idle Tesla drifted 43 -> 41.9 -> 42.0, and
    // that tenth up was logged as the car charging somewhere else.
    expect(isChargingElsewhere({ ...base, lowestIdleSocPct: 41.9, currentSocPct: 42 })).toBe(false);
    expect(isChargingElsewhere({ ...base, currentSocPct: 40.9 })).toBe(false);
  });

  it('is false when charge is flat or falling', () => {
    expect(isChargingElsewhere({ ...base, currentSocPct: 40 })).toBe(false);
    expect(isChargingElsewhere({ ...base, currentSocPct: 39 })).toBe(false);
  });
});
