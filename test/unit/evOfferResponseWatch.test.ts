import {
  EV_OFFER_SETTLE_MS, EvOfferResponseWatch, type OfferResponseCharger,
} from '../../lib/device/evOfferResponseWatch';

const ID = 'charger';
const steppedLoadProfile = {
  model: 'stepped_load' as const,
  steps: [0, 6, 7, 10, 12, 13].map((amps) => ({
    id: `${amps}a`, planningPowerW: amps * 230, planningCurrentA: amps,
  })),
};

function setup() {
  let nowMs = 1_000_000;
  let charger: OfferResponseCharger = { id: ID };
  const watch = new EvOfferResponseWatch(() => [charger]);
  /** Holds an offer for a while, then says whether the car's draw followed the change to it. */
  const hold = (
    offeredA: number, drawA: number, state: Partial<OfferResponseCharger> = {}, forMs = EV_OFFER_SETTLE_MS,
  ): boolean => {
    charger = {
      id: ID, evChargingState: 'plugged_in_charging', steppedLoadProfile,
      reportedStepId: `${offeredA}a`, chargerPhaseCurrentsA: [drawA, 0.02, drawA], ...state,
    };
    watch.observe(nowMs);
    nowMs += forMs;
    watch.observe(nowMs);
    return watch.followsOffer(ID, { offeredA, drawA });
  };
  return { hold, watch, answer: () => watch.answerOffer(ID, nowMs), now: () => nowMs };
}

describe('EvOfferResponseWatch', () => {
  it.each([
    ['takes 75 % of its offer', 4.49, 9.74, true],
    ['is set to 60 %', 3.6, 7.8, true],
    ['stays 1 A under its offer', 5, 12, true],
    ['limits itself', 4.6, 4.6, false],
  ])('tells whether a car follows its offer up and down: one that %s', (_case, at6, at13, follows) => {
    const { hold } = setup();
    expect(hold(6, at6)).toBe(false);
    expect(hold(13, at13)).toBe(follows);
    expect(hold(6, at6)).toBe(follows);
  });

  it('waits for the car to answer, and does not carry an answer over to an offer it has not seen', () => {
    const { hold, watch } = setup();
    hold(6, 4.5);
    expect(hold(7, 4.5, {}, 0)).toBe(false);
    expect(hold(7, 5.25)).toBe(true);
    expect(watch.followsOffer(ID, { offeredA: 10, drawA: 5.25 })).toBe(false);
  });

  it('compares with the last offer that lasted long enough to be answered', () => {
    const { hold } = setup();
    hold(6, 4.5);
    hold(10, 7.5);
    hold(12, 7.5, {}, EV_OFFER_SETTLE_MS - 1);
    expect(hold(7, 5.25)).toBe(true);
  });

  it('says when the charging car takes clearly less than its offer', () => {
    const { hold, watch } = setup();
    hold(13, 9.74);
    expect(watch.drawsBelowOffer(ID)).toBe(true);
    hold(13, 12.4);
    expect(watch.drawsBelowOffer(ID)).toBe(false);
    hold(13, 0, { evChargingState: 'plugged_in_paused' });
    expect(watch.drawsBelowOffer(ID)).toBe(false);
  });

  it('counts an offer that already ran when PELS started, but not one it saw begin just now', () => {
    const restarted = setup();
    restarted.hold(6, 4.5, {}, 0);
    expect(restarted.hold(7, 5.25)).toBe(true);

    const started = setup();
    started.hold(0, 0, { evChargingState: 'plugged_in_paused' });
    started.hold(6, 0.5, {}, 0);
    expect(started.hold(7, 5.25)).toBe(false);
  });

  it('keeps what it learned through a pause and forgets it at unplug', () => {
    const { hold } = setup();
    hold(10, 7.5);
    hold(0, 0, { evChargingState: 'plugged_in_paused' });
    expect(hold(7, 5.25)).toBe(true);
    hold(7, 0, { evChargingState: 'plugged_out' });
    expect(hold(10, 7.5)).toBe(false);
  });

  it.each([
    ['draws its full offer', 10, 12, 'taken'],
    ['always takes 80 % of its offer and follows the raise', 8, 9.6, 'taken'],
    ['stays capped at 10 A', 10, 10, 'refused'],
  ])('answers a raise from 10 A to 12 A by a car that %s', (_case, at10, at12, kind) => {
    const { hold, answer } = setup();
    hold(10, at10);
    hold(12, at12);
    expect(answer()).toEqual({ kind });
  });

  it('holds its answer to a raise until the car has had its time', () => {
    const { hold, answer, now } = setup();
    hold(10, 10);
    hold(12, 10, {}, 0);
    expect(answer()).toEqual({ kind: 'settling', settlesAtMs: now() + EV_OFFER_SETTLE_MS });
  });

  it('refuses nothing it cannot judge, and waits for a second offer to judge a car that draws less', () => {
    const lowered = setup();
    lowered.hold(12, 10);
    lowered.hold(10, 8);
    expect(lowered.answer()).toEqual({ kind: 'taken' });

    const unmetered = setup();
    unmetered.hold(10, 10, { chargerPhaseCurrentsA: undefined });
    unmetered.hold(12, 10, { chargerPhaseCurrentsA: undefined });
    expect(unmetered.answer()).toEqual({ kind: 'no_verdict' });

    const fullFirstOffer = setup();
    fullFirstOffer.hold(12, 12);
    expect(fullFirstOffer.answer()).toEqual({ kind: 'taken' });

    const lessOnFirstOffer = setup();
    lessOnFirstOffer.hold(12, 6);
    expect(lessOnFirstOffer.answer()).toEqual({ kind: 'unanswered' });
  });
});
