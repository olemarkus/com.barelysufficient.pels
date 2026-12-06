import { describe, expect, it } from 'vitest';
import type { EvChargingState } from '../../packages/contracts/src/types';
import { isCarSettledElsewhere, resolvePastMatchRefusal } from '../../lib/device/evCarLinkProvisional';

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
