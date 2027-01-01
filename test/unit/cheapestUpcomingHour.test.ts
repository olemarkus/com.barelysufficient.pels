import { formatCheapestUpcomingHour } from '../../packages/settings-ui/src/ui/cheapestUpcomingHour';

describe('formatCheapestUpcomingHour', () => {
  const clock = (timestampMs: number): string => {
    const d = new Date(timestampMs);
    return `${d.getUTCHours().toString().padStart(2, '0')}:00`;
  };

  const HOUR = 60 * 60 * 1000;
  const NOW_MS = Date.UTC(2026, 4, 17, 20, 0, 0);

  it('returns null when no hours are upcoming', () => {
    expect(formatCheapestUpcomingHour({
      hours: [{ startsAtMs: NOW_MS - HOUR, price: 5 }],
      nowMs: NOW_MS,
      unitLabel: 'øre/kWh',
      formatClockTime: clock,
    })).toBeNull();
  });

  it('picks the cheapest upcoming hour within the default horizon', () => {
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 40 },
        { startsAtMs: NOW_MS + 6 * HOUR, price: 18 },
        { startsAtMs: NOW_MS + 12 * HOUR, price: 35 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'øre/kWh',
      formatClockTime: clock,
    })).toBe('02:00, 18 øre/kWh');
  });

  it('drops hours past the horizon window', () => {
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 50 },
        { startsAtMs: NOW_MS + 30 * HOUR, price: 2 }, // outside default 18h horizon
      ],
      nowMs: NOW_MS,
      unitLabel: 'øre/kWh',
      formatClockTime: clock,
    })).toBe('21:00, 50 øre/kWh');
  });

  it('formats non-øre units with two decimals', () => {
    expect(formatCheapestUpcomingHour({
      hours: [{ startsAtMs: NOW_MS + HOUR, price: 1.25 }],
      nowMs: NOW_MS,
      unitLabel: 'kr/kWh',
      formatClockTime: clock,
    })).toBe('21:00, 1.25 kr/kWh');
  });

  it('prints the bare number when the prices have no unit', () => {
    // Flow prices carry no unit; the axis fallback `Price` after a number read as one.
    expect(formatCheapestUpcomingHour({
      hours: [{ startsAtMs: NOW_MS + HOUR, price: 0.2 }],
      nowMs: NOW_MS,
      unitLabel: '',
      formatClockTime: clock,
    })).toBe('21:00, 0.20');
  });

  it('prefers the earlier hour when prices differ only below display precision', () => {
    // Exact production values (Norgespris flat band, 2026-08-02): the 23:00
    // hour carried a 1e-14 øre float residue that beat 22:00 on a raw `<`
    // compare, so the hero named the later hour of two visually identical ones.
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 86.0875 },
        { startsAtMs: NOW_MS + 2 * HOUR, price: 72.9625 },
        { startsAtMs: NOW_MS + 3 * HOUR, price: 72.962_499_999_999_99 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'kr/kWh',
      divisor: 100,
      formatClockTime: clock,
    })).toBe('22:00, 0.73 kr/kWh');
  });

  it('still picks a later hour that is genuinely cheaper at display precision', () => {
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 72.9 },
        { startsAtMs: NOW_MS + 2 * HOUR, price: 71 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'kr/kWh',
      divisor: 100,
      formatClockTime: clock,
    })).toBe('22:00, 0.71 kr/kWh');
  });

  it('treats prices straddling zero inside the display bucket as a tie and never prints -0.00', () => {
    // +0.4 øre and -0.4 øre both display as 0.00 kr/kWh, so the earlier hour
    // wins; rendering from the display-rounded value keeps the sign of -0 out
    // of the subline.
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + HOUR, price: 0.4 },
        { startsAtMs: NOW_MS + 2 * HOUR, price: -0.4 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'kr/kWh',
      divisor: 100,
      formatClockTime: clock,
    })).toBe('21:00, 0.00 kr/kWh');
  });

  it('breaks a display-price tie by earliest start even when hours arrive unsorted', () => {
    expect(formatCheapestUpcomingHour({
      hours: [
        { startsAtMs: NOW_MS + 3 * HOUR, price: 18.2 },
        { startsAtMs: NOW_MS + HOUR, price: 18.4 }, // both round to 18 øre
        { startsAtMs: NOW_MS + 2 * HOUR, price: 40 },
      ],
      nowMs: NOW_MS,
      unitLabel: 'øre/kWh',
      formatClockTime: clock,
    })).toBe('21:00, 18 øre/kWh');
  });
});
