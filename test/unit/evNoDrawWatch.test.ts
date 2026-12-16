import type { EvCarLinkEvent } from '../../lib/device/evCarLinkEvents';
import {
  EV_NO_DRAW_AFTER_MS, EvNoDrawWatch, isChargingLevelSet, type NoDrawCharger, type NoDrawLinkedCar,
} from '../../lib/device/evNoDrawWatch';

const MINUTE = 60_000;
const OFF: Partial<NoDrawCharger> = { controlOn: false, evChargingState: 'plugged_in_paused' };
const OFFERED: Partial<NoDrawCharger> = { controlOn: true, evChargingState: 'plugged_in' };
const CHARGING: Partial<NoDrawCharger> = {
  controlOn: true, evChargingState: 'plugged_in_charging', measuredPowerW: 7_000,
};

function setup(car?: NoDrawLinkedCar) {
  const events: EvCarLinkEvent[] = [];
  let nowMs = 1_000_000;
  let charger: NoDrawCharger;
  const watch = new EvNoDrawWatch({
    emit: (event) => events.push(event),
    getChargers: () => [charger],
    getLinkedCar: () => car,
    getDriverId: (id) => `driver:${id}`,
  });
  const run = (state: Partial<NoDrawCharger>, forMs = 0) => {
    charger = {
      id: 'charger', name: 'Garage', evChargingState: 'plugged_in', measuredPowerW: 0, controlOn: false,
      chargingLevelSet: true, ...state,
    };
    watch.tick(nowMs);
    for (const end = nowMs + forMs; nowMs < end;) {
      nowMs += MINUTE;
      watch.tick(nowMs);
    }
  };
  return { events, run, watch };
}

describe('EvNoDrawWatch', () => {
  it('reports a started charger whose car draws nothing, once, and how the wait ended', () => {
    const { events, run, watch } = setup({ carId: 'car', carName: 'Spring', chargingState: 'plugged_in_paused', atChargeLimit: false });
    run(CHARGING);
    run(OFF, 60 * MINUTE);
    run(OFFERED, EV_NO_DRAW_AFTER_MS - MINUTE);
    expect(watch.isUnanswered('charger')).toBe(false);

    run(OFFERED, 5 * MINUTE);
    expect(watch.isUnanswered('charger')).toBe(true);
    expect(events).toEqual([expect.objectContaining({
      event: 'ev_no_draw_after_start', chargerId: 'charger', chargerDriverId: 'driver:charger',
      carId: 'car', carName: 'Spring', carDriverId: 'driver:car',
      offeredForMs: EV_NO_DRAW_AFTER_MS, idleBeforeOfferMs: 60 * MINUTE,
    })]);

    run(CHARGING);
    expect(watch.isUnanswered('charger')).toBe(false);
    expect(events.at(-1)).toMatchObject({ event: 'ev_no_draw_ended', reason: 'charging' });
  });

  it('counts a car plugged into a charger that is already on', () => {
    const { events, run } = setup();
    run({ controlOn: true, evChargingState: 'plugged_out' });
    run(OFFERED, EV_NO_DRAW_AFTER_MS);
    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty('idleBeforeOfferMs');
  });

  it.each([
    ['an offer already running when PELS first read the charger', []],
    ['a car that took power and then stopped', [OFF, CHARGING]],
    ['a session the car finished', [OFF, OFFERED, { controlOn: true, evChargingState: 'plugged_in_finished' as const }]],
  ])('stays quiet for %s', (_case, before) => {
    const { events, run } = setup();
    for (const state of before) run(state);
    run(OFFERED, 60 * MINUTE);
    expect(events).toEqual([]);
  });

  it('stays quiet without a power reading, and for a car at its charge limit', () => {
    const unread = setup();
    unread.run(OFF);
    unread.run({ ...OFFERED, measuredPowerW: undefined }, 60 * MINUTE);
    expect(unread.events).toEqual([]);

    const full = setup({ carId: 'car', carName: 'Spring', chargingState: 'plugged_in_paused', atChargeLimit: true });
    full.run(OFF);
    full.run(OFFERED, 60 * MINUTE);
    expect(full.events).toEqual([]);
  });

  it('times the offer from the current leaving 0 A when the switch reads on throughout', () => {
    const { events, run } = setup();
    run({ controlOn: true, evChargingState: 'plugged_in_paused', chargingLevelSet: false }, 60 * MINUTE);
    expect(events).toEqual([]);
    run({ controlOn: true, evChargingState: 'plugged_in_paused' }, EV_NO_DRAW_AFTER_MS);
    expect(events).toEqual([expect.objectContaining({ offeredForMs: EV_NO_DRAW_AFTER_MS })]);
  });

  it('does not count the time the charger itself waits before it starts', () => {
    const { events, run } = setup();
    run({ controlOn: true, evChargingState: 'plugged_in_waiting_for_charger' }, 60 * MINUTE);
    run(OFFERED, EV_NO_DRAW_AFTER_MS);
    expect(events).toEqual([expect.objectContaining({ offeredForMs: EV_NO_DRAW_AFTER_MS })]);
  });

  it('reads an offer from the level the charger reports', () => {
    const steppedLoadProfile = { model: 'stepped_load' as const, steps: [
      { id: 'off', planningPowerW: 0 }, { id: '6a', planningPowerW: 1_380 },
    ] };
    expect(isChargingLevelSet({})).toBe(true);
    expect(isChargingLevelSet({ steppedLoadProfile })).toBe(false);
    expect(isChargingLevelSet({ steppedLoadProfile, reportedStepId: 'off' })).toBe(false);
    expect(isChargingLevelSet({ steppedLoadProfile, reportedStepId: '6a' })).toBe(true);
  });

  it.each([
    ['offer_withdrawn', OFF],
    ['unplugged', { controlOn: true, evChargingState: 'plugged_out' as const }],
  ])('ends a reported wait as %s and times the next offer from its own start', (reason, ending) => {
    const { events, run, watch } = setup();
    run(OFF);
    run(OFFERED, EV_NO_DRAW_AFTER_MS);
    run(ending);
    expect(events.at(-1)).toMatchObject({ event: 'ev_no_draw_ended', reason });
    run(OFFERED, EV_NO_DRAW_AFTER_MS - MINUTE);
    expect(watch.isUnanswered('charger')).toBe(false);
  });

  describe('starts a wake may follow', () => {
    const car: NoDrawLinkedCar = {
      carId: 'car', carName: 'Spring', chargingState: 'plugged_in_paused', atChargeLimit: false,
    };
    const startUnanswered = (h: ReturnType<typeof setup>, command: 'start' | 'stop' | undefined) => {
      h.run(CHARGING);
      h.run(OFF);
      if (command) h.watch.noteCommand('charger', command);
      h.run(OFFERED, EV_NO_DRAW_AFTER_MS);
    };

    it('names the linked car of a start PELS sent, and the same idle stretch until the car charges', () => {
      const h = setup(car);
      startUnanswered(h, 'start');
      const first = h.watch.unansweredPelsStarts();
      expect(first).toEqual([{ chargerId: 'charger', carId: 'car', idleSinceMs: expect.any(Number) }]);

      h.run(OFF);
      expect(h.watch.unansweredPelsStarts()).toEqual([]);
      h.run(OFFERED, EV_NO_DRAW_AFTER_MS);
      expect(h.watch.unansweredPelsStarts()).toEqual(first);

      h.run(CHARGING);
      h.run(OFF);
      h.run(OFFERED, EV_NO_DRAW_AFTER_MS);
      expect(h.watch.unansweredPelsStarts()[0].idleSinceMs).toBeGreaterThan(first[0].idleSinceMs);
    });

    it('names none for a start from elsewhere', () => {
      const manual = setup(car);
      startUnanswered(manual, undefined);
      expect(manual.watch.isUnanswered('charger')).toBe(true);
      expect(manual.watch.unansweredPelsStarts()).toEqual([]);
    });

    it('names none without a linked car, or for one that finished charging', () => {
      for (const linked of [undefined, { ...car, chargingState: 'plugged_in_finished' as const }]) {
        const h = setup(linked);
        startUnanswered(h, 'start');
        expect(h.watch.isUnanswered('charger')).toBe(true);
        expect(h.watch.unansweredPelsStarts()).toEqual([]);
      }
    });

    it('forgets a start when the car is unplugged', () => {
      const h = setup(car);
      startUnanswered(h, 'start');
      h.run({ controlOn: true, evChargingState: 'plugged_out' });
      h.run(OFFERED, EV_NO_DRAW_AFTER_MS);
      expect(h.watch.unansweredPelsStarts()).toEqual([]);
    });
  });
});
