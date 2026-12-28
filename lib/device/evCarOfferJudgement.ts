/**
 * Judges, over one connection, whether the car on a charger takes the current
 * it is offered or limits itself to a lower one.
 *
 * One reading cannot tell a car that limits itself from one that takes a share
 * of its offer, so PELS makes the second offer itself: a car that draws clearly
 * less than its offer, and has stopped climbing, is offered the level its draw
 * takes in full. A car that follows that lowering takes a share of any offer;
 * one whose draw stays has found its limit. Every reading is a current per
 * phase, the highest phase, so a limit means the same on a 1-phase and a
 * 3-phase charger.
 */
import { resolveTargetPowerProbeRetryAtMs } from '../ports/targetPowerReachabilityOwner';
import { EV_OFFER_SETTLE_MS, FULL_DRAW_SHARE, followsChange, type EvOfferDraw } from './evOfferReading';

/** One reading of the charger: its offer and its car's draw, or why there is none. */
export type CarOfferReading =
    | { kind: 'charging'; atMs: number; offeredA: number; drawA: number }
    /** Paused, finished, or no car drawing: nothing to judge, and nothing judged before changes. */
    | { kind: 'not_charging'; atMs: number }
    /** The charger reports no phase currents: its car is never judged. */
    | { kind: 'no_phase_currents'; atMs: number };

export type CarOfferVerdict =
    | { kind: 'no_verdict' }
    | { kind: 'not_answered'; reason: 'not_charging' | 'settling' | 'climbing' }
    | { kind: 'taken' }
    /**
     * The car's draw takes no level in full, not even the lowest: it is held at
     * the lowest level `levelA` until a reading credits one, or it answers a
     * trial of the level above. Not a limit PELS can name: nothing is saved for it.
     */
    | { kind: 'held_at_lowest'; levelA: number }
    /** The car takes `levelA` in full and no more; offered it, its answer `confirmed` the limit. */
    | { kind: 'limited'; levelA: number; confirmed: boolean };

/**
 * What a reading settled for the subject's saved limit: a limit the car kept
 * through the lowering, a lowering it followed (it takes a share, nothing is
 * saved), or an offer above the saved limit it took (the limit goes).
 */
export type CarOfferChange = 'limit_confirmed' | 'follows_offer' | 'limit_lifted';

type Stage =
    | { kind: 'judging' }
    /** Limited to `levelA`; judged once the offer has been `levelA` for one settle, against `from`. */
    | { kind: 'lowering'; levelA: number; from: EvOfferDraw }
    | { kind: 'follows' }
    | { kind: 'confirmed'; levelA: number }
    | HoldingStage;

/**
 * Held at the lowest level `levelA`. `lowered` is the reading PELS lowered the
 * car from, absent when the hold began at the lowest level; `atLowest` the
 * last settled reading at it. The level above is tried from `nextTrialAtMs`,
 * at once for a hold that began at the lowest level and on the probe back-off
 * after each try or lowering the car did not answer (`failedTries`).
 */
type HoldingStage = {
    kind: 'holding';
    levelA: number;
    lowered?: EvOfferDraw;
    atLowest?: EvOfferDraw;
    failedTries: number;
    nextTrialAtMs: number;
};

type NotAnsweredReason = Extract<CarOfferVerdict, { kind: 'not_answered' }>['reason'];

type OfferWatch = {
    offeredA: number;
    sinceMs: number;
    /** The draw last judged against, one settle apart: the offer's first reading, then each judged one. */
    checkpoint: { atMs: number; drawA: number };
    /** The answer of the last checkpoint, held until the next. */
    reason: NotAnsweredReason;
};

/** One connection's judgement; a new connection starts from `startCarOfferJudgement`. */
export type CarOfferJudgement = {
    /** The highest draw of the connection: a car that took an offer once and tapers has not limited it. */
    maxDrawA: number;
    offer?: OfferWatch;
    stage: Stage;
};

export type CarOfferStep = { judgement: CarOfferJudgement; verdict: CarOfferVerdict; change?: CarOfferChange };

export const startCarOfferJudgement = (): CarOfferJudgement => ({ maxDrawA: 0, stage: { kind: 'judging' } });

/**
 * What the connection holds its car's offer to: the level a lowering waits on,
 * the lowest level for a car that takes no level in full, nothing for a car
 * found to take a share of any offer, or else whatever is saved for it.
 */
export type CarOfferHold =
    | { kind: 'lowering'; levelA: number }
    /** From `nextTrialAtMs` the level above is tried, on spare power only. */
    | { kind: 'held_at_lowest'; levelA: number; nextTrialAtMs: number }
    | { kind: 'takes_share' }
    | { kind: 'saved' };

export const resolveCarOfferHold = ({ stage }: CarOfferJudgement): CarOfferHold => {
    if (stage.kind === 'lowering') return { kind: 'lowering', levelA: stage.levelA };
    if (stage.kind === 'holding') {
        return { kind: 'held_at_lowest', levelA: stage.levelA, nextTrialAtMs: stage.nextTrialAtMs };
    }
    return stage.kind === 'follows' ? { kind: 'takes_share' } : { kind: 'saved' };
};

const TAKEN: CarOfferVerdict = { kind: 'taken' };
const notAnswered = (reason: NotAnsweredReason): CarOfferVerdict => ({ kind: 'not_answered', reason });

/** The highest ladder level a draw takes in full; absent under the lowest level. */
export const resolveCreditedLevelA = (ladderA: readonly number[], drawA: number): number | undefined => {
    const credited = ladderA.filter((levelA) => levelA > 0 && levelA * FULL_DRAW_SHARE <= drawA);
    return credited.length > 0 ? Math.max(...credited) : undefined;
};

const resolveLowestLevelA = (ladderA: readonly number[]): number | undefined => {
    const levels = ladderA.filter((levelA) => levelA > 0);
    return levels.length > 0 ? Math.min(...levels) : undefined;
};

type ChargingReading = Extract<CarOfferReading, { kind: 'charging' }>;

/**
 * A car held at the lowest level stays held until a reading credits a level.
 * At the settled lowest offer, a draw that followed the lowering takes a share
 * of any offer; a draw of 85 % of the offer takes it. A trial of the level
 * above, once settled, ends the hold when the car takes 85 % of it, finds a
 * car that takes a share when its draw followed the raise, and otherwise backs
 * off. Either way out, PELS offers what fits again and judges it as any other
 * offer.
 */
const judgeHeldCar = (
    stage: HoldingStage, offer: OfferWatch, reading: ChargingReading, ladderA: readonly number[],
): { stage: Stage; verdict: CarOfferVerdict; change?: CarOfferChange } => {
    const held = (holding: HoldingStage) => ({
        stage: holding, verdict: { kind: 'held_at_lowest', levelA: holding.levelA } as const,
    });
    const follows = { stage: { kind: 'follows' } as const, verdict: TAKEN, change: 'follows_offer' as const };
    const settled = reading.atMs - offer.sinceMs >= EV_OFFER_SETTLE_MS;
    if (reading.offeredA > stage.levelA) {
        if (!settled || reading.atMs < stage.nextTrialAtMs) return held(stage);
        if (reading.drawA >= reading.offeredA * FULL_DRAW_SHARE) return { stage: { kind: 'judging' }, verdict: TAKEN };
        if (stage.atLowest && followsChange(stage.atLowest, reading)) return follows;
        const failedTries = stage.failedTries + 1;
        const nextTrialAtMs = resolveTargetPowerProbeRetryAtMs(reading.atMs, failedTries);
        return held({ ...stage, failedTries, nextTrialAtMs });
    }
    const atSettledLowest = settled && reading.offeredA === stage.levelA;
    if (atSettledLowest && stage.lowered && followsChange(stage.lowered, reading)) return follows;
    const holding = atSettledLowest
        ? { ...stage, atLowest: { offeredA: reading.offeredA, drawA: reading.drawA } } : stage;
    if (resolveCreditedLevelA(ladderA, reading.drawA) === undefined) return held(holding);
    const taken = reading.drawA >= reading.offeredA * FULL_DRAW_SHARE;
    return { stage: { kind: 'judging' }, verdict: taken ? TAKEN : notAnswered('climbing') };
};

const watchOffer = (offer: OfferWatch | undefined, reading: ChargingReading): OfferWatch => (
    offer?.offeredA === reading.offeredA ? offer : {
        offeredA: reading.offeredA,
        sinceMs: reading.atMs,
        checkpoint: { atMs: reading.atMs, drawA: reading.drawA },
        reason: 'settling',
    });

/**
 * The car's answer to the present offer once it has run one settle: taken
 * when the car draws 85 % of it now or did at any time this connection.
 * Otherwise judged one settle apart: held at the lowest level while the draw
 * credits no level, not answered while it credits a higher level than at the
 * last checkpoint, else limited to the level it credits.
 */
const judgeOffer = (
    offer: OfferWatch, reading: ChargingReading, maxDrawA: number, ladderA: readonly number[],
    savedLimitA: number | undefined,
): Omit<CarOfferStep, 'judgement'> & { offer: OfferWatch; stage: Stage } => {
    const judging: Stage = { kind: 'judging' };
    if (reading.atMs - offer.sinceMs < EV_OFFER_SETTLE_MS) {
        return { offer, stage: judging, verdict: notAnswered('settling') };
    }
    const takenAtA = offer.offeredA * FULL_DRAW_SHARE;
    if (reading.drawA >= takenAtA || maxDrawA >= takenAtA) {
        const lifts = savedLimitA !== undefined && offer.offeredA > savedLimitA;
        return { offer, stage: judging, verdict: TAKEN, ...(lifts ? { change: 'limit_lifted' as const } : {}) };
    }
    if (reading.atMs - offer.checkpoint.atMs < EV_OFFER_SETTLE_MS) {
        return { offer, stage: judging, verdict: notAnswered(offer.reason) };
    }
    const levelA = resolveCreditedLevelA(ladderA, reading.drawA);
    const earlierLevelA = resolveCreditedLevelA(ladderA, offer.checkpoint.drawA);
    const checkpoint = { atMs: reading.atMs, drawA: reading.drawA };
    const unanswered = (reason: NotAnsweredReason) => ({
        offer: { ...offer, checkpoint, reason }, stage: judging, verdict: notAnswered(reason),
    });
    const lowestA = resolveLowestLevelA(ladderA);
    if (levelA === undefined && lowestA !== undefined) {
        const draw = { offeredA: offer.offeredA, drawA: reading.drawA };
        const atLowest = offer.offeredA <= lowestA;
        const stage: HoldingStage = atLowest
            ? { kind: 'holding', levelA: lowestA, atLowest: draw, failedTries: 0, nextTrialAtMs: reading.atMs }
            : {
                kind: 'holding', levelA: lowestA, lowered: draw, failedTries: 1,
                nextTrialAtMs: resolveTargetPowerProbeRetryAtMs(reading.atMs, 1),
            };
        return { offer: { ...offer, checkpoint }, stage, verdict: { kind: 'held_at_lowest', levelA: lowestA } };
    }
    if (levelA === undefined) return unanswered('settling');
    if (earlierLevelA === undefined || levelA > earlierLevelA) return unanswered('climbing');
    return {
        offer: { ...offer, checkpoint },
        stage: { kind: 'lowering', levelA, from: { offeredA: offer.offeredA, drawA: reading.drawA } },
        verdict: { kind: 'limited', levelA, confirmed: false },
    };
};

/**
 * Takes one reading into a connection's judgement. `ladderA` is the levels in
 * amps PELS may offer; a lowering to a level no longer among them is dropped.
 * `savedLimitA` is the limit saved for the car, or for the
 * charger when no car is confirmed on it, which an offer above it retries.
 */
export const judgeCarOffer = (
    judgement: CarOfferJudgement,
    reading: CarOfferReading,
    ladderA: readonly number[],
    savedLimitA: number | undefined,
): CarOfferStep => {
    if (reading.kind === 'no_phase_currents') return { judgement, verdict: { kind: 'no_verdict' } };
    if (reading.kind === 'not_charging') {
        const { offer: _ended, ...paused } = judgement;
        return { judgement: paused, verdict: notAnswered('not_charging') };
    }
    const offer = watchOffer(judgement.offer, reading);
    const maxDrawA = Math.max(judgement.maxDrawA, reading.drawA);
    const at = (
        stage: Stage, verdict: CarOfferVerdict, change?: CarOfferChange, watched: OfferWatch = offer,
    ): CarOfferStep => ({
        judgement: { maxDrawA, offer: watched, stage }, verdict, ...(change ? { change } : {}),
    });
    const waits = judgement.stage.kind !== 'lowering' || ladderA.includes(judgement.stage.levelA);
    const stage: Stage = waits ? judgement.stage : { kind: 'judging' };
    if (stage.kind === 'follows') return at(stage, TAKEN);
    if (stage.kind === 'holding') {
        const judged = judgeHeldCar(stage, offer, reading, ladderA);
        return at(judged.stage, judged.verdict, judged.change);
    }
    if (stage.kind === 'confirmed' && reading.offeredA <= stage.levelA) {
        return at(stage, { kind: 'limited', levelA: stage.levelA, confirmed: true });
    }
    if (stage.kind === 'lowering') {
        const settled = reading.offeredA === stage.levelA && reading.atMs - offer.sinceMs >= EV_OFFER_SETTLE_MS;
        if (!settled) return at(stage, { kind: 'limited', levelA: stage.levelA, confirmed: false });
        return followsChange(stage.from, reading)
            ? at({ kind: 'follows' }, TAKEN, 'follows_offer')
            : at({ kind: 'confirmed', levelA: stage.levelA },
                { kind: 'limited', levelA: stage.levelA, confirmed: true }, 'limit_confirmed');
    }
    const judged = judgeOffer(offer, reading, maxDrawA, ladderA, savedLimitA);
    return at(judged.stage, judged.verdict, judged.change, judged.offer);
};
