import { describe, expect, it } from 'vitest';
import {
  composeMonthPeakStateLine,
  composeSafePaceSummaryCopy,
  resolveMonthPeakHold,
  resolveMonthPeakReadout,
} from '../src/ui/monthPeakHoldCopy.ts';

const PEAK = { state: 'recorded', peakKw: 6.4, source: 'tracked' } as const;

describe('month peak hold copy', () => {
  it('holds this month\'s peak only with the switch on, the 15-minute period and a peak above the peak demand target', () => {
    expect(resolveMonthPeakHold(4, 15, true, PEAK)).toEqual({ heldKw: 6.4, hardCapKw: 4 });
    expect(resolveMonthPeakHold(4, 15, false, PEAK)).toBeNull();
    expect(resolveMonthPeakHold(4, 60, true, PEAK)).toBeNull();
    expect(resolveMonthPeakHold(6.4, 15, true, PEAK)).toBeNull();
    expect(resolveMonthPeakHold(4, 15, true, { state: 'no_completed_quarter' })).toBeNull();
    expect(resolveMonthPeakHold(4, 15, true, { state: 'unavailable' })).toBeNull();
  });

  it('keeps the usual safe-pace summary while the peak demand target applies', () => {
    expect(composeSafePaceSummaryCopy(null)).toEqual({
      label: 'PELS starts each period with a reduction threshold of',
      note: 'The threshold starts at your target minus the safety margin and adjusts as the period progresses.',
    });
  });

  it('names the held peak and the peak demand target it stands in for', () => {
    expect(composeSafePaceSummaryCopy({ heldKw: 6.43, hardCapKw: 4 })).toEqual({
      label: 'This month PELS holds 6.4 kW, your highest completed quarter so far. The reduction threshold starts each period at',
      note: '(that peak minus the safety margin). Your peak demand target of 4 kW applies again from the 1st of next month.',
    });
  });

  it('points to the switch only while it is off and the peak is above the peak demand target', () => {
    expect(composeMonthPeakStateLine(4, 15, false, PEAK))
      .toBe('Above your peak demand target. Turn on Follow this month’s peak to let devices use it.');
    expect(composeMonthPeakStateLine(4, 15, true, PEAK)).toBeNull();
    expect(composeMonthPeakStateLine(8, 15, false, PEAK)).toBeNull();
    expect(composeMonthPeakStateLine(4, 60, false, PEAK)).toBeNull();
  });

  it('says nothing about the peak while the peak demand target is still being typed', () => {
    expect(resolveMonthPeakReadout(null, 15, false, PEAK)).toEqual({ hold: null, stateLine: null });
    expect(resolveMonthPeakReadout(4, 15, true, PEAK)).toEqual({ hold: { heldKw: 6.4, hardCapKw: 4 }, stateLine: null });
  });
});
