import {
  calculateDurationWeightedAveragePrice,
  calculateThresholds,
  getPriceLevelFlags,
} from './priceMath';
import { PriceLevel } from './priceLevels';
import type { PriceTimelineLevel, PriceTimelineLines } from '../../packages/contracts/src/priceTimeline';
import type { CombinedPricePeriod } from './priceTypes';

/** The owner's cheap/expensive band, as they configured it. */
export type PriceLevelBand = {
  thresholdPercent: number;
  minDiff: number;
};

type PriceEntry = {
  startsAt: string;
  totalPrice: number;
  /** How long this price applies — 60 on an hourly source, 15 on a quarter-hour one. */
  durationMinutes: number;
};

/**
 * The period covering `nowMs`, or null when the series does not reach it.
 *
 * Each period is asked how long it lasts rather than assumed to be an hour: on
 * a Homey Energy zone that has moved to the 15-minute market, assuming the hour
 * would answer with the :00 quarter's price for the whole hour, and quarters
 * inside one hour have been seen to differ from that hour's average by a fifth
 * of the whole day's range.
 */
export const getCurrentPricePeriod = <T extends PriceEntry>(prices: T[], nowMs: number = Date.now()): T | null => {
  if (prices.length === 0) return null;
  return prices.find((price) => {
    const startMs = new Date(price.startsAt).getTime();
    return nowMs >= startMs && nowMs < startMs + price.durationMinutes * 60 * 1000;
  }) || null;
};

/**
 * The RESOLVED price level right now, from ONE pass over the series.
 *
 * Computed over the IMPORT price (`totalPrice`), the average and the current
 * period alike, so every level an owner sees (thermostat price deltas, the
 * `price_level` flow trigger, the pels_insights level capability) matches the
 * price curve they are billed on. Solar never changes a level (owner ruling
 * 2026-10-05): the planning price (`budgetPrice`) steers daily-budget shaping
 * and smart-task scheduling only, and solar surplus has its own controls.
 *
 * `getPriceLevelFlags` computes `isCheap` and `isExpensive` together, so one
 * pass answers both. The caller hands in `prices`, and on the PELS runtime the
 * only source is `PriceService.getCombinedPricePeriods()`, which is uncached and
 * rebuilds the whole series from settings (~25 ms on a Homey Pro). See
 * `PriceService.getCurrentHourPriceLevel`.
 *
 * One `PriceLevel`, not the two raw flags. The flags are not mutually exclusive
 * — `price <= low` and `price >= high`, so at `thresholdPercent` 0 a price
 * exactly on the average is both — and every consumer resolved that the same
 * way, cheap-first. Resolving it here means no consumer re-derives a precedence
 * or a "do we even have prices?" shape check: no current period is
 * `UNKNOWN`, and that is the producer's answer rather than something a caller
 * infers from a price blob it had to read for the purpose.
 */
export const resolveCurrentPricePeriodLevel = (
  prices: PriceEntry[],
  band: PriceLevelBand,
  nowMs?: number,
): PriceLevel => {
  return classifyCurrentPeriod(prices, band, getCurrentPricePeriod(prices, nowMs));
};

const classifyCurrentPeriod = (prices: PriceEntry[], band: PriceLevelBand, current: PriceEntry | null): PriceLevel => (
  current === null ? PriceLevel.UNKNOWN : createPricePeriodClassifier(prices, band)(current)
);

export type CurrentPriceSample = {
  readonly level: PriceLevel;
  readonly prices: {
    readonly importPrice: number;
    readonly exportPrice: number | null;
    readonly unit: string;
  } | null;
};

export type PriceLevelSchedule = CurrentPriceSample & { nextBoundaryMs: number | null; usesLiveMeter: boolean };

/** The current level, its next UTC boundary and whether metered usage can change it in between. */
export const resolvePriceLevelSchedule = (
  prices: CombinedPricePeriod[],
  band: PriceLevelBand,
  nowMs: number,
) => {
  const current = getCurrentPricePeriod(prices, nowMs);
  let nextBoundaryMs = current === null ? Infinity : periodStartMs(current) + current.durationMinutes * MINUTE_MS;
  for (const period of prices) {
    const startsAtMs = periodStartMs(period);
    if (startsAtMs > nowMs) nextBoundaryMs = Math.min(nextBoundaryMs, startsAtMs);
  }
  return {
    current,
    level: classifyCurrentPeriod(prices, band, current),
    nextBoundaryMs: Number.isFinite(nextBoundaryMs) ? nextBoundaryMs : null,
    // Norway's resolved Norgespris periods carry the adjustment, including zero when the cap is spent.
    usesLiveMeter: prices.some((period) => period.norgesprisAdjustment !== undefined),
  };
};

/**
 * The lines the owner's band actually draws over a series: a price at or below
 * `cheapAtOrBelow` is cheap, one at or above `expensiveFrom` is expensive, and
 * anything between is normal. Each line is the stricter of the percentage
 * threshold and the minimum difference from the average, because a price must
 * pass both (`getPriceLevelFlags`). A surface that states where the lines are
 * shows these, so a price above the stated expensive line is never normal.
 */
export type PriceLevelLines = PriceTimelineLines;

type PriceLevelBandModel = {
  lines: PriceLevelLines;
  classify: (period: PriceEntry) => PriceLevel;
};

/**
 * Classifies any period of `prices` against the owner's band, over the
 * duration-weighted average of the whole series. Built once per series, so the
 * current level, the look-ahead and the timeline below answer from the same
 * average.
 */
const createPriceLevelBandModel = (
  prices: readonly PriceEntry[],
  band: PriceLevelBand,
): PriceLevelBandModel => {
  const avgPrice = calculateDurationWeightedAveragePrice(
    prices,
    (entry) => entry.totalPrice,
    (entry) => entry.durationMinutes,
  );
  const thresholds = calculateThresholds(avgPrice, band.thresholdPercent);
  return {
    lines: {
      average: avgPrice,
      cheapAtOrBelow: Math.min(thresholds.low, avgPrice - band.minDiff),
      expensiveFrom: Math.max(thresholds.high, avgPrice + band.minDiff),
    },
    classify: (period) => {
      const flags = getPriceLevelFlags({
        price: period.totalPrice,
        avgPrice,
        thresholds,
        minDiff: band.minDiff,
      });
      if (flags.isCheap) return PriceLevel.CHEAP;
      if (flags.isExpensive) return PriceLevel.EXPENSIVE;
      return PriceLevel.NORMAL;
    },
  };
};

const createPricePeriodClassifier = (
  prices: PriceEntry[],
  band: PriceLevelBand,
): (period: PriceEntry) => PriceLevel => createPriceLevelBandModel(prices, band).classify;

/** Every period of a series with its level, and the lines that decided them. */
export type PriceLevelTimeline<T extends PriceEntry> = {
  periods: Array<T & { level: PriceTimelineLevel }>;
  lines: PriceLevelLines;
};

/** A classified period's level in the timeline's vocabulary; the classifier never answers unknown. */
const toTimelineLevel = (level: PriceLevel): PriceTimelineLevel => {
  if (level === PriceLevel.CHEAP) return 'cheap';
  if (level === PriceLevel.EXPENSIVE) return 'expensive';
  return 'normal';
};

/**
 * The whole series classified in one pass, for a surface that draws the levels
 * over time (the price widget). Same average, band and classifier as
 * {@link resolveCurrentPricePeriodLevel}, so the period in force here always
 * carries the current level.
 */
export const resolvePriceLevelTimeline = <T extends PriceEntry>(
  prices: readonly T[],
  band: PriceLevelBand,
): PriceLevelTimeline<T> => {
  const model = createPriceLevelBandModel(prices, band);
  return {
    periods: prices.map((period) => ({ ...period, level: toTimelineLevel(model.classify(period)) })),
    lines: model.lines,
  };
};

/** The window a look-ahead covers: periods starting after `nowMs`, up to and including `nowMs + horizonMs`. */
export type PriceLevelLookahead = {
  nowMs: number;
  horizonMs: number;
};

/**
 * A look-ahead's answer. `unavailable` is a series that could not be built
 * right now, or one with no price for the period in force, kept apart from an
 * empty `levels`: "no change is coming" and "the prices could not be read"
 * send a Flow opposite ways.
 */
export type PriceLevelChangesRead =
  | { state: 'resolved'; levels: PriceLevel[] }
  | { state: 'unavailable' };

const MINUTE_MS = 60 * 1000;

const periodStartMs = (period: PriceEntry): number => new Date(period.startsAt).getTime();

/**
 * The levels the price CHANGES TO inside the window, in time order.
 *
 * A change is a period that starts inside the window at a different level from
 * the period ending where it starts. The period in force at `nowMs` began
 * before the window, so it is never a change itself, but it is what the first
 * period in the window is compared with. A period with no predecessor in the
 * series (a gap in the prices) counts as a change: PELS knew no level before it.
 *
 * Classified against the same average and band as
 * {@link resolveCurrentPricePeriodLevel}, so a level reported here is the
 * current level once that period starts, provided the series holds until then.
 * It does not always hold: tomorrow's prices arriving, or a new day dropping
 * the old one, move the average. The price service publishes `price_level_changed`
 * from the live series at each boundary. Past the last known price the lookahead
 * reports no period because missing prices have no price classification.
 *
 * A series with no period in force at `nowMs` is `unavailable`: a price source
 * that cannot price this period yields no periods rather than an error (a
 * Homey price formula never read, unreadable or unsupported, or no prices
 * stored for today), and that must not read as "no change is coming".
 */
export const resolvePriceLevelChangesWithin = (
  prices: PriceEntry[],
  band: PriceLevelBand,
  window: PriceLevelLookahead,
): PriceLevelChangesRead => {
  if (getCurrentPricePeriod(prices, window.nowMs) === null) return { state: 'unavailable' };
  const classify = createPricePeriodClassifier(prices, band);
  const byEndMs = new Map(prices.map((period) => [
    periodStartMs(period) + period.durationMinutes * MINUTE_MS,
    period,
  ]));
  const windowEndMs = window.nowMs + window.horizonMs;
  const levels = prices
    .filter((period) => {
      const startMs = periodStartMs(period);
      return startMs > window.nowMs && startMs <= windowEndMs;
    })
    .sort((a, b) => periodStartMs(a) - periodStartMs(b))
    .flatMap((period) => {
      const level = classify(period);
      const previous = byEndMs.get(periodStartMs(period));
      return previous !== undefined && classify(previous) === level ? [] : [level];
    });
  return { state: 'resolved', levels };
};

