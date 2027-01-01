import {
  judgeCarOffer, resolveCarOfferHold, startCarOfferJudgement, type CarOfferChange, type CarOfferJudgement,
  type CarOfferVerdict,
} from '../../lib/device/evCarOfferJudgement';

const LADDER_A = [6, 8, 10, 12, 14, 16, 20, 24, 28, 32];
const TOP_A = 32;
const READING_MS = 10_000;
/** Plus or minus 0.3 A, repeating once a reading. */
const NOISE_A = [0.3, -0.3, 0.1, -0.2, 0.3, 0, -0.3, 0.2, -0.1, 0.25];

/** What the car draws of an offer at a time after the start. */
type Car = (offeredA: number, atMs: number) => number;

type Session = {
  car: Car;
  forMs: number;
  /** PELS's first offer. */
  offerA?: number;
  /** The charger's offer before the start, which the first reading's draw still answers. */
  previousOfferA?: number;
  savedLimitA?: number;
  /** A noise pattern offset; absent for none. */
  noiseFrom?: number;
  /** Something else (capacity) holds the offer at this many amps or below. */
  heldAtA?: (atMs: number) => number | undefined;
};

type Moment = { atS: number; offeredA: number; drawA: number; verdict: CarOfferVerdict; change?: CarOfferChange };

/**
 * Runs one connection a reading every 10 s. PELS offers a limited car its
 * level, a held car its lowest level or the level above while that is tried,
 * the top again to a car that followed the lowering or took an offer above its
 * saved limit. The car's draw answers the offer of the reading before.
 */
const runConnection = (session: Session) => {
  let judgement: CarOfferJudgement = startCarOfferJudgement();
  let pelsOfferA = session.offerA ?? TOP_A;
  let savedLimitA = session.savedLimitA;
  let answeredOfferA = session.previousOfferA ?? 6;
  const moments: Moment[] = [];
  let held = false;
  for (let atMs = 0; atMs <= session.forMs; atMs += READING_MS) {
    const heldA = session.heldAtA?.(atMs);
    const offeredA = heldA === undefined ? pelsOfferA : Math.min(pelsOfferA, heldA);
    const noiseA = session.noiseFrom === undefined ? 0 : NOISE_A[(session.noiseFrom + atMs / READING_MS) % 10] ?? 0;
    const drawA = Math.max(0, session.car(answeredOfferA, atMs) + noiseA);
    answeredOfferA = offeredA;
    const step = judgeCarOffer(judgement, { kind: 'charging', atMs, offeredA, drawA }, LADDER_A, savedLimitA);
    judgement = step.judgement;
    moments.push({ atS: atMs / 1000, offeredA, drawA, verdict: step.verdict, ...(step.change ? { change: step.change } : {}) });
    if (step.change === 'limit_confirmed' && step.verdict.kind === 'limited') savedLimitA = step.verdict.levelA;
    if (step.change === 'limit_lifted') savedLimitA = undefined;
    if (step.verdict.kind === 'limited') pelsOfferA = step.verdict.levelA;
    const hold = resolveCarOfferHold(step.judgement);
    if (hold.kind === 'held_at_lowest') {
      pelsOfferA = atMs + READING_MS >= hold.nextTrialAtMs
        ? Math.min(...LADDER_A.filter((levelA) => levelA > hold.levelA)) : hold.levelA;
    }
    if (held && step.verdict.kind !== 'held_at_lowest') pelsOfferA = TOP_A;
    held = step.verdict.kind === 'held_at_lowest';
    if (step.change === 'follows_offer' || step.change === 'limit_lifted') pelsOfferA = TOP_A;
  }
  const at = (atS: number) => moments.find((moment) => moment.atS === atS);
  return {
    moments,
    at: (atS: number) => at(atS)?.verdict,
    firstAt: (kind: CarOfferVerdict['kind']) => moments.find((moment) => moment.verdict.kind === kind)?.atS,
    changes: () => moments.filter((moment) => moment.change).map(({ atS, change }) => `${atS}s:${change}`),
    kinds: () => new Set(moments.map((moment) => moment.verdict.kind)),
    savedLimitA: () => savedLimitA,
    offers: () => moments.map(({ offeredA }) => offeredA).filter((offeredA, i, all) => offeredA !== all[i - 1]),
  };
};

const capped = (capA: number): Car => (offeredA) => Math.min(offeredA, capA);
const share = (fraction: number): Car => (offeredA) => offeredA * fraction;
const limited = (levelA: number, confirmed: boolean) => ({ kind: 'limited', levelA, confirmed });

describe('judgeCarOffer', () => {
  it('1: takes a full car at 32 A once the offer has run one settle, and never limits it', () => {
    const run = runConnection({ car: capped(TOP_A), forMs: 30 * 60_000 });
    expect(run.at(50)).toEqual({ kind: 'not_answered', reason: 'settling' });
    expect(run.firstAt('taken')).toBe(60);
    expect(run.kinds().has('limited')).toBe(false);
    expect(run.changes()).toEqual([]);
  });

  it('2: limits a car capped at 10 A at 120 s and confirms it one settle after the offer is 10 A', () => {
    const run = runConnection({ car: capped(10), forMs: 10 * 60_000 });
    expect(run.at(60)).toEqual({ kind: 'not_answered', reason: 'climbing' });
    expect(run.at(120)).toEqual(limited(10, false));
    expect(run.offers()).toEqual([32, 10]);
    expect(run.changes()).toEqual(['190s:limit_confirmed']);
    expect(run.at(600)).toEqual(limited(10, true));
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])(
    '3: judges a noisy car capped at 10 A by 240 s at 10 or 12 A, and keeps it (noise from %i)',
    (noiseFrom) => {
      const run = runConnection({ car: capped(10), noiseFrom, forMs: 10 * 60_000 });
      const limitedAtS = run.firstAt('limited')!;
      expect(limitedAtS).toBeLessThanOrEqual(240);
      const { levelA } = run.at(limitedAtS) as Extract<CarOfferVerdict, { kind: 'limited' }>;
      expect([10, 12]).toContain(levelA);
      const confirmedAtS = Number(run.changes()[0]?.split('s:')[0]);
      expect(run.changes()).toEqual([`${confirmedAtS}s:limit_confirmed`]);
      for (const moment of run.moments.filter(({ atS }) => atS >= confirmedAtS)) {
        expect(moment.verdict).toEqual(limited(levelA, true));
      }
    },
  );

  it.each([
    ['80 %', 0.8, 28],
    ['60 %', 0.6, 20],
  ] as const)('4, 5: lowers a car that takes %s of any offer, sees it follow, and takes it for the connection',
    (_case, fraction, levelA) => {
      const run = runConnection({ car: share(fraction), forMs: 30 * 60_000 });
      expect(run.at(120)).toEqual(limited(levelA, false));
      expect(run.changes()).toEqual(['190s:follows_offer']);
      expect(run.offers()).toEqual([32, levelA, 32]);
      expect(run.moments.filter(({ atS }) => atS >= 190).every(({ verdict }) => verdict.kind === 'taken')).toBe(true);
      expect(run.savedLimitA()).toBeUndefined();
    });

  it('6: takes a car that takes 90 % of its offer, and never limits it', () => {
    const run = runConnection({ car: share(0.9), forMs: 30 * 60_000 });
    expect(run.firstAt('taken')).toBe(60);
    expect(run.kinds().has('limited')).toBe(false);
  });

  it.each([6, 8, 32])('6: takes a car that stays 1 A under any offer from %i A, and never holds or limits it', (offerA) => {
    const run = runConnection({
      car: (offeredA) => offeredA - 1, offerA, previousOfferA: offerA, forMs: 30 * 60_000,
    });
    expect(run.kinds()).toEqual(new Set(['not_answered', 'taken']));
    expect(run.changes()).toEqual([]);
  });

  it('7: never limits a noisy car ramping from 6 to 32 A over 150 s, and takes it once it passes 27.2 A', () => {
    const ramp: Car = (offeredA, atMs) => Math.min(offeredA, 6 + (26 * Math.min(atMs, 150_000)) / 150_000);
    for (let noiseFrom = 0; noiseFrom < 10; noiseFrom += 1) {
      const run = runConnection({ car: ramp, noiseFrom, forMs: 30 * 60_000 });
      expect(run.kinds().has('limited')).toBe(false);
      const takenAtS = run.firstAt('taken')!;
      expect(run.moments.find(({ atS }) => atS === takenAtS)?.drawA).toBeGreaterThanOrEqual(27.2);
      expect(run.moments.filter(({ atS }) => atS < takenAtS).every(({ drawA }) => drawA < 27.2)).toBe(true);
    }
  });

  it('8: keeps taking a car that took 32 A for 10 minutes and then tapers to 8 A over 20 minutes', () => {
    const taper: Car = (offeredA, atMs) => Math.min(offeredA,
      atMs <= 600_000 ? 32 : Math.max(8, 32 - (24 * (atMs - 600_000)) / 1_200_000));
    const run = runConnection({ car: taper, forMs: 40 * 60_000 });
    expect(run.moments.filter(({ atS }) => atS >= 60).every(({ verdict }) => verdict.kind === 'taken')).toBe(true);
    expect(run.changes()).toEqual([]);
  });

  it.each([3, 0])('8: keeps taking a car that took 32 A and then tapers to %i A while its charger charges', (endA) => {
    const taper: Car = (offeredA, atMs) => Math.min(offeredA,
      atMs <= 600_000 ? 32 : Math.max(endA, 32 - (32 * (atMs - 600_000)) / 1_200_000));
    const run = runConnection({ car: taper, forMs: 40 * 60_000 });
    expect(run.moments.filter(({ atS }) => atS >= 60).every(({ verdict }) => verdict.kind === 'taken')).toBe(true);
    expect(run.at(2400)?.kind).toBe('taken');
    expect(run.offers()).toEqual([32]);
    expect(run.changes()).toEqual([]);
  });

  it('9: keeps taking a car that took 32 A when a lowered offer comes back and it now draws 20 A', () => {
    const run = runConnection({
      car: (offeredA, atMs) => Math.min(offeredA, atMs < 420_000 ? 32 : 20),
      heldAtA: (atMs) => (atMs >= 120_000 && atMs < 420_000 ? 16 : undefined),
      forMs: 20 * 60_000,
    });
    expect(run.offers()).toEqual([32, 16, 32]);
    expect(run.kinds().has('limited')).toBe(false);
    expect(run.at(480)).toEqual({ kind: 'taken' });
    expect(run.changes()).toEqual([]);
  });

  it('10: holds a car drawing 4 A, under the lowest level, at 6 A, and saves nothing', () => {
    const run = runConnection({ car: () => 4, forMs: 30 * 60_000 });
    expect(run.at(600)).toEqual({ kind: 'held_at_lowest', levelA: 6 });
    expect(run.kinds().has('limited')).toBe(false);
    expect(run.changes()).toEqual([]);
  });

  const offerTimes = (run: ReturnType<typeof runConnection>) => run.moments
    .filter((moment, i, all) => moment.offeredA !== all[i - 1]?.offeredA).map(({ atS, offeredA }) => `${atS}s:${offeredA}`);

  it('10: holds a car drawing 4.6 A at 12 A at 6 A, and tries 8 A after 15, 30 and 60 minutes', () => {
    const run = runConnection({ car: () => 4.6, offerA: 12, previousOfferA: 12, forMs: 2 * 3_600_000 });
    expect(run.at(60)).toEqual({ kind: 'held_at_lowest', levelA: 6 });
    // The lowering already showed the car takes no share: the first try waits for the back-off.
    expect(offerTimes(run)).toEqual(['0s:12', '70s:6', '960s:8', '1030s:6', '2820s:8', '2890s:6', '6480s:8', '6550s:6']);
    expect(run.at(7200)).toEqual({ kind: 'held_at_lowest', levelA: 6 });
    expect(run.changes()).toEqual([]);
    expect(run.savedLimitA()).toBeUndefined();
  });

  it('10: limits a car drawing 5 A at 12 A to 6 A, which it takes in full, and keeps it', () => {
    const run = runConnection({ car: () => 5, offerA: 12, previousOfferA: 12, forMs: 30 * 60_000 });
    expect(run.offers()).toEqual([12, 6]);
    expect(run.changes()).toEqual(['130s:limit_confirmed']);
    expect(run.savedLimitA()).toBe(6);
  });

  it('10: tries 8 A at once for a car held at the 6 A it started on, then on the back-off', () => {
    const run = runConnection({
      car: (offeredA) => Math.min(offeredA, 4.6), offerA: 6, previousOfferA: 6, forMs: 2 * 3_600_000,
    });
    expect(offerTimes(run)).toEqual([
      '0s:6', '70s:8', '140s:6', '1030s:8', '1100s:6', '2890s:8', '2960s:6', '6550s:8', '6620s:6',
    ]);
    expect(run.changes()).toEqual([]);
    expect(run.savedLimitA()).toBeUndefined();
  });

  it('10: takes for the connection a car held at 6 A whose draw followed the try of 8 A', () => {
    const run = runConnection({ car: share(0.7), offerA: 6, previousOfferA: 6, forMs: 30 * 60_000 });
    expect(offerTimes(run)).toEqual(['0s:6', '70s:8', '140s:32']);
    expect(run.changes()).toEqual(['130s:follows_offer']);
    expect(run.at(1800)).toEqual({ kind: 'taken' });
    expect(run.savedLimitA()).toBeUndefined();
  });

  it('10: takes a held car once it draws its lowest level, and offers it what fits again', () => {
    const run = runConnection({
      car: (offeredA, atMs) => (atMs < 10 * 60_000 ? Math.min(offeredA, 4.6) : offeredA),
      offerA: 12, previousOfferA: 12, forMs: 20 * 60_000,
    });
    expect(run.at(590)).toEqual({ kind: 'held_at_lowest', levelA: 6 });
    expect(run.at(600)).toEqual({ kind: 'taken' });
    expect(run.offers()).toEqual([12, 6, 32]);
    expect(run.kinds().has('limited')).toBe(false);
    expect(run.changes()).toEqual([]);
  });

  it('10: takes for the connection a held car whose draw followed the lowering to 6 A', () => {
    const run = runConnection({ car: share(0.35), offerA: 12, previousOfferA: 12, forMs: 20 * 60_000 });
    expect(run.at(60)).toEqual({ kind: 'held_at_lowest', levelA: 6 });
    expect(run.changes()).toEqual(['130s:follows_offer']);
    expect(run.offers()).toEqual([12, 6, 32]);
    expect(run.at(1200)).toEqual({ kind: 'taken' });
  });

  it('10: holds a car drawing 0 A while its charger charges at 32 A at 6 A, and saves nothing', () => {
    const run = runConnection({ car: () => 0, forMs: 30 * 60_000 });
    expect(run.at(1800)).toEqual({ kind: 'held_at_lowest', levelA: 6 });
    expect(run.offers()).toEqual([32, 6, 8, 6]);
    expect(run.changes()).toEqual([]);
  });

  it('11: confirms 8 A for a nearly full car at 7 A, and lifts it at the next connection when the car takes 10 A', () => {
    const nearlyFull = runConnection({ car: () => 7, forMs: 10 * 60_000 });
    expect(nearlyFull.at(60)).toEqual(limited(8, false));
    expect(nearlyFull.changes()).toEqual(['130s:limit_confirmed']);
    expect(nearlyFull.savedLimitA()).toBe(8);

    const next = runConnection({ car: capped(TOP_A), offerA: 10, previousOfferA: 10, savedLimitA: 8, forMs: 5 * 60_000 });
    expect(next.at(60)).toEqual({ kind: 'taken' });
    expect(next.changes()).toEqual(['60s:limit_lifted']);
    expect(next.offers()).toEqual([10, 32]);
    expect(next.savedLimitA()).toBeUndefined();
  });

  it('11: judges afresh, once its limit is lifted, a car that takes 10 A and no more', () => {
    const next = runConnection({ car: capped(10), offerA: 10, previousOfferA: 10, savedLimitA: 8, forMs: 5 * 60_000 });
    expect(next.changes()).toEqual(['60s:limit_lifted', '200s:limit_confirmed']);
    expect(next.offers()).toEqual([10, 32, 10]);
    expect(next.savedLimitA()).toBe(10);
  });

  it('12: leaves a paused or finished car unanswered, and a saved limit untouched', () => {
    let judgement = startCarOfferJudgement();
    for (let atMs = 0; atMs <= 600_000; atMs += READING_MS) {
      const step = judgeCarOffer(judgement, { kind: 'not_charging', atMs }, LADDER_A, 10);
      judgement = step.judgement;
      expect(step).toMatchObject({ verdict: { kind: 'not_answered', reason: 'not_charging' } });
      expect(step.change).toBeUndefined();
    }
    const zeroDraw = runConnection({ car: () => 0, savedLimitA: 10, offerA: 10, forMs: 600_000 });
    expect(zeroDraw.kinds()).toEqual(new Set(['not_answered', 'held_at_lowest']));
    expect(zeroDraw.changes()).toEqual([]);
    expect(zeroDraw.savedLimitA()).toBe(10);
  });

  it('13: confirms the saved 10 A again when a retry at 12 A finds the car still capped', () => {
    const run = runConnection({ car: capped(10), offerA: 12, previousOfferA: 10, savedLimitA: 10, forMs: 600_000 });
    expect(run.at(60)).toEqual(limited(10, false));
    expect(run.changes()).toEqual(['130s:limit_confirmed']);
    expect(run.savedLimitA()).toBe(10);
  });

  it('14: lifts the saved 10 A when a retry at 12 A finds the cap gone', () => {
    const run = runConnection({ car: capped(TOP_A), offerA: 12, previousOfferA: 10, savedLimitA: 10, forMs: 600_000 });
    expect(run.at(60)).toEqual({ kind: 'taken' });
    expect(run.changes()).toEqual(['60s:limit_lifted']);
    expect(run.offers()).toEqual([12, 32]);
  });

  it.each([
    [12, 14],
    [24, 28],
  ])('15: confirms a cap of %i A between levels at the level above, %i A, and keeps it', (capA, levelA) => {
    const run = runConnection({ car: capped(capA), forMs: 20 * 60_000 });
    expect(run.changes()).toEqual(['190s:limit_confirmed']);
    expect(run.moments.filter(({ atS }) => atS >= 190).every(({ verdict }) => (
      verdict.kind === 'limited' && verdict.levelA === levelA && verdict.confirmed))).toBe(true);
  });

  it('16: judges a first offer made within a minute of plug-in as any other', () => {
    const run = runConnection({
      car: capped(10), previousOfferA: 0, heldAtA: (atMs) => (atMs < 20_000 ? 6 : undefined), forMs: 10 * 60_000,
    });
    expect(run.offers()).toEqual([6, 32, 10]);
    expect(run.at(80)).toEqual({ kind: 'not_answered', reason: 'climbing' });
    expect(run.at(140)).toEqual(limited(10, false));
    expect(run.changes()).toEqual(['210s:limit_confirmed']);
  });

  it('17: limits a car capped at 10 A by the same rule when capacity lowers its offer from 32 to 16 A', () => {
    const run = runConnection({ car: capped(10), heldAtA: (atMs) => (atMs >= 30_000 ? 16 : undefined), forMs: 600_000 });
    expect(run.offers()).toEqual([32, 16, 10]);
    expect(run.at(90)).toEqual(limited(10, false));
    expect(run.changes()).toEqual(['160s:limit_confirmed']);
  });

  it('18: gives no verdict for a charger without phase currents, and learns nothing', () => {
    let judgement = startCarOfferJudgement();
    for (let atMs = 0; atMs <= 600_000; atMs += READING_MS) {
      const step = judgeCarOffer(judgement, { kind: 'no_phase_currents', atMs }, LADDER_A, undefined);
      judgement = step.judgement;
      expect(step).toEqual({ judgement, verdict: { kind: 'no_verdict' } });
    }
  });
});
