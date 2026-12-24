// Can this home's solar-surplus pool ever open? The predicate that decides
// whether a device may carry the standing `surplusOnly` posture at all — and
// therefore whether a wrong answer leaves a dump load held OFF forever.
//
// Both disjuncts are load-bearing, and the table below is the argument for
// keeping them: neither alone admits every home that genuinely has surplus.
// What counts as "the feed has expressed export" is the latch's question
// (`test/unit/signedExportLatch.test.ts`).
import { describe, expect, it } from 'vitest';
import { resolveSurplusPoolReachable, SurplusPoolReachability } from '../../lib/power/surplusPoolReachable';

describe('resolveSurplusPoolReachable', () => {
  it('is false with neither expressed export nor a contributing estimator', () => {
    // The flow home whose Flow predates signed watts: solar on the roof, net
    // never negative, estimator dormant. Nothing can ever open the pool.
    expect(resolveSurplusPoolReachable({
      feedExport: 'none',
      curtailmentCanContribute: false,
    })).toBe(false);
  });

  it('is true on expressed export alone, with no estimator contribution', () => {
    expect(resolveSurplusPoolReachable({
      feedExport: 'expressed',
      curtailmentCanContribute: false,
    })).toBe(true);
  });

  it('is true on a contributing estimator alone — the zero-export home', () => {
    // A zero-export inverter throttles so net pins ~0 and measured export never
    // appears. Gating on export alone would hold this home's dump load off
    // forever, which is the exact population the estimator exists to serve.
    expect(resolveSurplusPoolReachable({
      feedExport: 'none',
      curtailmentCanContribute: true,
    })).toBe(true);
  });

  it('fails closed on an unreadable export bit rather than reading it as "never exported"', () => {
    // After a history reset the stored bit may be the only evidence left. A
    // false would strip the posture and let the restore lane run the dump load
    // from the grid; a true only holds it off until the next read, which the
    // latch retries.
    expect(resolveSurplusPoolReachable({
      feedExport: 'unreadable',
      curtailmentCanContribute: false,
    })).toBe(true);
  });
});

describe('a home without a whole-home meter', () => {
  const settings = { get: (key: string) => (key === 'signed_export_observed' ? true : null), getKeys: () => ['signed_export_observed'] };
  const OSLO = { latitude: 59.91, longitude: 10.75 };
  let hasPanels = true;
  let home: typeof OSLO | undefined = OSLO;
  const build = () => new SurplusPoolReachability(settings as never, () => true, {
    isPriceOnly: () => true, hasProductionDevice: () => hasPanels,
    readGenerationW: () => 3000, readCoordinates: () => home,
  });
  const reachable = (panels: boolean) => { hasPanels = panels; return build().isReachable(); };

  it('asks for a device that reports production, not what an earlier meter exported', () => {
    expect(reachable(true)).toBe(true);
    expect(reachable(false)).toBe(false);
  });

  it('estimates nothing without panels, and keeps estimating when they leave Homey', () => {
    hasPanels = false;
    const pool = build();
    const noon = Date.UTC(2026, 5, 1, 11);
    expect(pool.estimateNetBeforeDevicesKw(noon)).toBeNull();
    hasPanels = true;
    expect(pool.isReachable()).toBe(true);
    hasPanels = false;
    expect(pool.isReachable()).toBe(true);
    expect(pool.estimateNetBeforeDevicesKw(noon)).toBeCloseTo(-2.5);
  });

  it('does not believe a production figure that is still there after sunset', () => {
    hasPanels = true;
    home = OSLO;
    // Oslo on 24 December: the sun is up from about 08:18 to 14:14 UTC.
    const at = (hour: number, minute: number) => build().estimateNetBeforeDevicesKw(Date.UTC(2026, 11, 24, hour, minute));
    expect(at(8, 0)).toBeCloseTo(0.5);
    expect(at(8, 40)).toBeCloseTo(-2.5);
    expect(at(13, 50)).toBeCloseTo(-2.5);
    expect(at(14, 30)).toBeCloseTo(0.5);
    home = undefined;
    expect(at(14, 30)).toBeCloseTo(-2.5);
  });
});
