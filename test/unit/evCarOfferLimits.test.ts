import { EvCarOfferLimits } from '../../lib/device/evCarOfferLimits';
import { EvCarOfferLimitStore } from '../../lib/device/evCarOfferLimitStore';
import type { OfferResponseCharger } from '../../lib/device/evOfferReading';
import { EV_CAR_OFFER_LIMITS } from '../../lib/utils/settingsKeys';
import type { CarConfirmation } from '../../packages/contracts/src/types';

const LADDER_A = [6, 8, 10, 12, 14, 16, 20, 24, 28, 32];
const TOP_A = 32;
const READING_MS = 10_000;
const MINUTE_MS = 60_000;
const NOISE_A = [0.3, -0.3, 0.1, -0.2, 0.3, 0, -0.3, 0.2, -0.1, 0.25];

const steps = [
  { id: 'off', planningPowerW: 0, planningCurrentA: 0 },
  ...LADDER_A.map((currentA) => ({ id: `${currentA}a`, planningPowerW: currentA * 230, planningCurrentA: currentA })),
];

/**
 * One charger whose car draws `car(offer)` of the offer of the reading before.
 * PELS offers the car's cap, or the top of the range.
 */
const runCharger = (initialCar: (offeredA: number) => number) => {
  let car = initialCar;
  const values = new Map<string, unknown>();
  const settings = {
    get: (key: string) => values.get(key),
    getKeys: () => [...values.keys()],
    set: (key: string, value: unknown) => { values.set(key, value); },
  };
  const store = new EvCarOfferLimitStore(settings);
  const confirmations = new Map<string, CarConfirmation>();
  let charger: OfferResponseCharger = { id: 'charger', evChargingState: 'plugged_in_charging' };
  const limits = new EvCarOfferLimits(() => [charger], store, {
    getAssociatedCar: () => undefined,
    getCarConfirmation: (id) => confirmations.get(id),
  }, {
    resolveEvCarCurrentLimits: () => ({ kind: 'unrestricted' }),
    resolveEvChargerCurrentLimits: () => ({ kind: 'unrestricted' }),
  });
  let nowMs = 0;
  let offeredA = 6;
  let answeredA = 6;
  let noiseFrom: number | undefined;
  const offers: number[] = [];
  const read = () => {
    const noiseA = noiseFrom === undefined ? 0 : NOISE_A[(noiseFrom + nowMs / READING_MS) % NOISE_A.length] ?? 0;
    const drawA = Math.max(0, car(answeredA) + noiseA);
    answeredA = offeredA;
    charger = {
      id: 'charger', evChargingState: 'plugged_in_charging', chargerPhaseCurrentsA: [drawA, 0, 0],
      steppedLoadProfile: { steps }, reportedStepId: `${offeredA}a`,
    };
    limits.observeRead(['charger'], nowMs);
    const nextA = limits.readCarOfferCapA('charger', nowMs) ?? TOP_A;
    if (nextA !== offeredA) offers.push(nextA);
    offeredA = nextA;
  };
  const run = (forMs: number) => {
    for (const endMs = nowMs + forMs; nowMs < endMs; nowMs += READING_MS) read();
  };
  return {
    run,
    /** Starts PELS's next reading at `atMs`, the clock of a retry that is due. */
    jumpTo: (atMs: number) => { nowMs = atMs; },
    unplug: () => {
      charger = { id: 'charger', evChargingState: 'plugged_out' };
      limits.observeRead(['charger'], nowMs);
      offeredA = 6;
      answeredA = 6;
      nowMs += READING_MS;
    },
    noise: (from: number | undefined) => { noiseFrom = from; },
    changeCar: (next: (offeredA: number) => number) => { car = next; },
    confirm: (carId: string) => confirmations.set('charger', { carId, carName: carId, available: true }),
    saved: () => values.get(EV_CAR_OFFER_LIMITS),
    offers,
    limits,
    nowMs: () => nowMs,
  };
};

const capped = (capA: number) => (offeredA: number) => Math.min(offeredA, capA);

describe('EvCarOfferLimits', () => {
  it('saves a limit the car keeps for the charger, and holds the offer to it', () => {
    const charger = runCharger(capped(10));
    charger.run(5 * MINUTE_MS);
    expect(charger.offers).toEqual([32, 10]);
    expect(charger.saved()).toEqual({
      cars: {}, chargers: { charger: { limitA: 10, retryCount: 0, nextRetryAtMs: 200_000 + 15 * MINUTE_MS } },
    });
    expect(charger.limits.readCarOfferCapA('charger', charger.nowMs())).toBe(10);
  });

  it('tries the level above when the retry is due, and counts a try the car kept', () => {
    const charger = runCharger(capped(10));
    charger.run(5 * MINUTE_MS);
    expect(charger.limits.dueRetries()).toEqual([{ deviceId: 'charger', dueAtMs: 200_000 + 15 * MINUTE_MS }]);
    charger.jumpTo(200_000 + 15 * MINUTE_MS);
    charger.run(5 * MINUTE_MS);
    expect(charger.offers).toEqual([32, 10, 12, 10]);
    expect(charger.saved()).toMatchObject({
      chargers: { charger: { limitA: 10, retryCount: 1, nextRetryAtMs: 1_240_000 + 30 * MINUTE_MS } },
    });
  });

  it('opens the level above the limit as a trial only while its retry is due', () => {
    const charger = runCharger(capped(10));
    charger.run(5 * MINUTE_MS);
    expect(charger.limits.readCarOfferTrial('charger', charger.nowMs())).toEqual({ aboveA: 10 });
    charger.jumpTo(200_000 + 15 * MINUTE_MS);
    expect(charger.limits.readCarOfferTrial('charger', charger.nowMs())).toEqual({ aboveA: 10, levelA: 12 });
    charger.run(5 * MINUTE_MS);
    expect(charger.limits.readCarOfferTrial('charger', charger.nowMs())).toEqual({ aboveA: 10 });
  });

  it('keeps the levels above a limit lifted in this connection as trials, and only there', () => {
    const charger = runCharger(capped(10));
    charger.run(5 * MINUTE_MS);
    charger.changeCar(capped(TOP_A));
    charger.jumpTo(200_000 + 15 * MINUTE_MS);
    charger.run(5 * MINUTE_MS);
    expect(charger.offers).toEqual([32, 10, 12, 32]);
    expect(charger.saved()).toEqual({ cars: {}, chargers: {} });
    expect(charger.limits.readCarOfferCapA('charger', charger.nowMs())).toBeUndefined();
    expect(charger.limits.readCarOfferTrial('charger', charger.nowMs())).toEqual({ aboveA: 10 });
    expect(charger.limits.followsOffer('charger')).toBe(false);
    // The next connection starts with nothing saved, and its step-ups are ordinary.
    charger.unplug();
    charger.run(5 * MINUTE_MS);
    expect(charger.limits.readCarOfferTrial('charger', charger.nowMs())).toBeUndefined();
  });

  it('answers that a car follows its offer once its draw followed a lowering', () => {
    const charger = runCharger((offeredA) => offeredA * 0.8);
    charger.run(10 * MINUTE_MS);
    expect(charger.offers).toEqual([32, 28, 32]);
    expect(charger.limits.followsOffer('charger')).toBe(true);
    expect(charger.limits.readCarOfferTrial('charger', charger.nowMs())).toBeUndefined();
  });

  it('holds a car drawing under the lowest level at 6 A, and leaves its saved limit alone', () => {
    const charger = runCharger(capped(10));
    charger.run(5 * MINUTE_MS);
    const saved = charger.saved();
    charger.changeCar(() => 4.6);
    charger.run(20 * MINUTE_MS);
    // The retry due at 1,100 s finds it held at 6 A just the same; the level above is tried on the back-off.
    expect(charger.offers).toEqual([32, 10, 12, 6]);
    expect(charger.limits.readCarOfferCapA('charger', charger.nowMs())).toBe(6);
    expect(charger.limits.readCarOfferTrial('charger', charger.nowMs())).toEqual({ aboveA: 6 });
    expect(charger.limits.dueRetries()).toEqual([{ deviceId: 'charger', dueAtMs: 2_070_000 }]);
    charger.jumpTo(2_070_000);
    expect(charger.limits.readCarOfferTrial('charger', charger.nowMs())).toEqual({ aboveA: 6, levelA: 8 });
    charger.run(5 * MINUTE_MS);
    expect(charger.offers).toEqual([32, 10, 12, 6, 8, 6]);
    expect(charger.saved()).toEqual(saved);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])(
    'counts the try of a noisy car whose retry lifted its limit when it learns one again (noise from %i)',
    (noiseFrom) => {
      const charger = runCharger(capped(10));
      charger.run(5 * MINUTE_MS);
      charger.noise(noiseFrom);
      charger.jumpTo(200_000 + 15 * MINUTE_MS);
      charger.run(10 * MINUTE_MS);
      expect(charger.offers.slice(0, 4)).toEqual([32, 10, 12, 32]);
      const { limitA, retryCount, nextRetryAtMs } = (charger.saved() as {
        chargers: Record<string, { limitA: number; retryCount: number; nextRetryAtMs: number }>;
      }).chargers.charger ?? {};
      expect([10, 12]).toContain(limitA);
      expect(retryCount).toBe(1);
      expect(nextRetryAtMs).toBeGreaterThanOrEqual(200_000 + 15 * MINUTE_MS + 30 * MINUTE_MS);
    },
  );

  it('retries at once at a plug-in, and starts the back-off afresh', () => {
    const charger = runCharger(capped(10));
    charger.run(5 * MINUTE_MS);
    charger.jumpTo(200_000 + 15 * MINUTE_MS);
    charger.run(5 * MINUTE_MS);
    charger.unplug();
    charger.run(5 * MINUTE_MS);
    expect(charger.offers).toEqual([32, 10, 12, 10, 12, 10]);
    expect(charger.saved()).toMatchObject({ chargers: { charger: { limitA: 10, retryCount: 0 } } });
  });

  it('removes the limit at a plug-in when the car takes the level above it', () => {
    const charger = runCharger(capped(10));
    charger.run(5 * MINUTE_MS);
    charger.unplug();
    charger.changeCar((offeredA) => offeredA);
    charger.run(5 * MINUTE_MS);
    expect(charger.offers).toEqual([32, 10, 12, 32]);
    expect(charger.saved()).toEqual({ cars: {}, chargers: {} });
  });

  it('saves the limit of a car confirmed on the charger for the car, not for the charger', () => {
    const charger = runCharger(capped(10));
    charger.confirm('car-a');
    charger.run(5 * MINUTE_MS);
    expect(charger.saved()).toEqual({
      cars: { 'car-a': { limitA: 10, retryCount: 0, nextRetryAtMs: 200_000 + 15 * MINUTE_MS } }, chargers: {},
    });
  });

  it('holds no limit for a car that takes a share of any offer', () => {
    const charger = runCharger((offeredA) => offeredA * 0.8);
    charger.run(10 * MINUTE_MS);
    expect(charger.offers).toEqual([32, 28, 32]);
    expect(charger.saved()).toBeUndefined();
    expect(charger.limits.readCarOfferCapA('charger', charger.nowMs())).toBeUndefined();
  });

  it('says whether the car drew clearly less than its offer at the last read', () => {
    const charger = runCharger(capped(10));
    charger.run(30_000);
    expect(charger.limits.drawsBelowOffer('charger')).toBe(true);
    charger.run(5 * MINUTE_MS);
    expect(charger.limits.drawsBelowOffer('charger')).toBe(false);
    charger.unplug();
    expect(charger.limits.drawsBelowOffer('charger')).toBe(false);
  });
});
