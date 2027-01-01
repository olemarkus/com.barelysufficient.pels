import {
  followsChange, isDrawBelowOffer, readEvOfferDraw, type OfferResponseCharger,
} from '../../lib/device/evOfferReading';

const steppedLoadProfile = {
  model: 'stepped_load' as const,
  steps: [0, 6, 7, 10, 12, 13].map((amps) => ({
    id: `${amps}a`, planningPowerW: amps * 230, planningCurrentA: amps,
  })),
};

const charging = (state: Partial<OfferResponseCharger> = {}): OfferResponseCharger => ({
  id: 'charger', evChargingState: 'plugged_in_charging', steppedLoadProfile,
  reportedStepId: '13a', chargerPhaseCurrentsA: [9.74, 0.02, 9.7], ...state,
});

describe('EV offer reading', () => {
  it('reads the offer of the reported step and the draw of the highest phase', () => {
    expect(readEvOfferDraw(charging())).toEqual({ offeredA: 13, drawA: 9.74 });
  });

  it.each([
    ['a paused car', { evChargingState: 'plugged_in_paused' }],
    ['no phase currents', { chargerPhaseCurrentsA: undefined }],
    ['the off step', { reportedStepId: '0a' }],
    ['no charging state', { evChargingState: undefined }],
  ] as const)('reads no offer for %s', (_case, state) => {
    expect(readEvOfferDraw(charging(state))).toBeUndefined();
  });

  it('counts a draw under 85 % of the offer as below it', () => {
    expect(isDrawBelowOffer({ offeredA: 13, drawA: 9.74 })).toBe(true);
    expect(isDrawBelowOffer({ offeredA: 13, drawA: 12.4 })).toBe(false);
  });

  it.each([6, 8, 10, 12, 16, 24, 32])('counts a draw 1.3 A under an offer of %i A as taking it', (offeredA) => {
    expect(isDrawBelowOffer({ offeredA, drawA: offeredA - 1.3 })).toBe(false);
  });

  it.each([
    [6, 4.6, 4.7],
    [8, 6.6, 6.7],
    [20, 16.9, 17],
    [32, 27.1, 27.2],
  ])('needs a draw 1.3 A under a low offer and 85 % of a high one: %i A', (offeredA, belowA, takenA) => {
    expect(isDrawBelowOffer({ offeredA, drawA: belowA })).toBe(true);
    expect(isDrawBelowOffer({ offeredA, drawA: takenA })).toBe(false);
  });

  it.each([
    ['takes 75 % of its offer', 4.49, 9.74, true],
    ['is set to 60 %', 3.6, 7.8, true],
    ['stays 1 A under its offer', 5, 12, true],
    ['limits itself', 4.6, 4.6, false],
  ])('tells whether a car follows a change of offer: one that %s', (_case, at6, at13, follows) => {
    expect(followsChange({ offeredA: 6, drawA: at6 }, { offeredA: 13, drawA: at13 })).toBe(follows);
    expect(followsChange({ offeredA: 13, drawA: at13 }, { offeredA: 6, drawA: at6 })).toBe(follows);
  });

  it('finds no answer in an offer that did not change', () => {
    expect(followsChange({ offeredA: 13, drawA: 4 }, { offeredA: 13, drawA: 9 })).toBe(false);
  });
});
