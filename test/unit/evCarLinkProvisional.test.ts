import { describe, expect, it } from 'vitest';
import type { EvChargingState } from '../../packages/contracts/src/types';
import { isCarSettledElsewhere, resolvePastMatchRefusal } from '../../lib/device/evCarLinkProvisional';

import { matchCoincidentEdges, type EvLinkEdge } from '../../lib/device/evCarLink';
import { provisionalWithdrawals } from '../../lib/device/evCarLinkReportKeys';
const link = (carId: string, provisional: boolean) => ({ carId, sinceMs: 0, provisional });
const plugged = new Map<string, EvChargingState>([['charger-1', 'plugged_in_charging']]);
const connectedInTime = { wasConnectedBy: () => true };
const prior = { carId: 'car-a', source: 'affinity_prior' as const, votes: 3 };

describe('isCarSettledElsewhere', () => {
  it('counts a final link at another plugged-in charger', () => {
    expect(isCarSettledElsewhere(new Map([['charger-1', link('car-a', false)]]), plugged, 'charger-2', 'car-a'))
      .toBe(true);
  });

  it('does not count a provisional link, which a late report can still withdraw', () => {
    expect(isCarSettledElsewhere(new Map([['charger-1', link('car-a', true)]]), plugged, 'charger-2', 'car-a'))
      .toBe(false);
  });

  it('does not count a link at a charger that now reports unplugged', () => {
    const unplugged = new Map<string, EvChargingState>([['charger-1', 'plugged_out']]);
    expect(isCarSettledElsewhere(new Map([['charger-1', link('car-a', false)]]), unplugged, 'charger-2', 'car-a'))
      .toBe(false);
  });
});

describe('resolvePastMatchRefusal', () => {
  it('never lets past matches pick a car held provisionally at another plugged-in charger', () => {
    expect(resolvePastMatchRefusal(
      connectedInTime, new Map([['charger-1', link('car-a', true)]]), plugged, 'charger-2', prior, 0,
    )).toBe('car_linked_elsewhere');
  });

  it('refuses a car that first reported connected after the window', () => {
    expect(resolvePastMatchRefusal({ wasConnectedBy: () => false }, new Map(), plugged, 'charger-2', prior, 0))
      .toBe('car_reported_too_late');
  });

  it('leaves a live coincidence alone', () => {
    expect(resolvePastMatchRefusal(
      connectedInTime, new Map([['charger-1', link('car-a', true)]]), plugged, 'charger-2',
      { ...prior, source: 'coincidence' }, 0,
    )).toBeNull();
  });
});

describe('provisional withdrawal evidence', () => {
  const links = new Map([['charger-1', link('car-a', true)]]);
  const connect = (deviceId: string, atMs: number): EvLinkEdge => ({ deviceId, kind: 'connect', atMs });

  it('identifies the charger competing for the same car and measures each fit', () => {
    const match = matchCoincidentEdges(
      { carEdges: [connect('car-a', 130)], chargerEdges: [connect('charger-1', 0), connect('charger-2', 450)] },
      450,
      undefined,
      500,
    );
    expect([...provisionalWithdrawals(links, match)]).toEqual([expect.objectContaining({
      reason: 'rival',
      timing: {
        windowMs: 500,
        timingPairs: [
          { carId: 'car-a', chargerId: 'charger-2', kind: 'connect', atMs: 450, deltaMs: -320 },
          { carId: 'car-a', chargerId: 'charger-1', kind: 'connect', atMs: 0, deltaMs: 130 },
        ],
        timingPairsLeftOut: 0,
      },
    })]);
  });

  it('distinguishes a new resting plug edge from competition', () => {
    const match = matchCoincidentEdges(
      { carEdges: [connect('car-a', 130)], chargerEdges: [connect('charger-1', 0), connect('charger-1', 450)] },
      450,
      undefined,
      500,
    );
    expect([...provisionalWithdrawals(links, match)]).toEqual([expect.objectContaining({
      reason: 'plug_edge_replaced',
      timing: { windowMs: 500, timingPairs: [], timingPairsLeftOut: 0 },
    })]);
  });

  it('does not name a rival after only remembered ambiguity remains', () => {
    const match = matchCoincidentEdges(
      { carEdges: [connect('car-a', 130)], chargerEdges: [{ ...connect('charger-1', 0), ambiguous: true }] },
      450,
      undefined,
      500,
    );
    expect([...provisionalWithdrawals(links, match)]).toEqual([expect.objectContaining({
      reason: 'remembered_ambiguity',
      timing: expect.objectContaining({ timingPairs: [expect.objectContaining({ carId: 'car-a' })] }),
    })]);
  });
});
