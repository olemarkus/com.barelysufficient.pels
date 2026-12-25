import { resolveAttributionSplit } from '../../packages/shared-domain/src/dailyBudget/attributionSplit';

describe('resolveAttributionSplit', () => {
  it('uses both gross buckets directly — managed+background may exceed the net total under solar', () => {
    // net total 5 kWh, but the device meters (gross) show 4 managed + 4 background = 8 kWh;
    // ~3 kWh was self-consumed solar. The split must NOT clamp managed down to the net 5.
    expect(resolveAttributionSplit(5, 4, 4))
      .toEqual({ controlled: 4, uncontrolled: 4 });
  });

  it('treats a non-finite total as zero (no NaN propagation)', () => {
    expect(resolveAttributionSplit(Number.NaN, 2, 1))
      .toEqual({ controlled: 2, uncontrolled: 1 });
  });

  it('uses the gross uncontrolled bucket and derives controlled from the net total when controlled is absent', () => {
    expect(resolveAttributionSplit(4, undefined, 1))
      .toEqual({ controlled: 3, uncontrolled: 1 });
  });

  it('falls back to the net-clamped derivation for legacy state with only a controlled bucket', () => {
    // No gross uncontrolled bucket -> derive from net total (controlled clamped to total).
    expect(resolveAttributionSplit(3, 5))
      .toEqual({ controlled: 3, uncontrolled: 0 });

  });

  it('returns nulls when neither bucket is present', () => {
    expect(resolveAttributionSplit(5))
      .toEqual({ controlled: null, uncontrolled: null });
  });

  it('floors a negative net total to zero and never returns negatives', () => {
    // Heavy export: net total reported negative. Gross background is still real.
    expect(resolveAttributionSplit(-2, 2, 1))
      .toEqual({ controlled: 2, uncontrolled: 1 });
  });
});
