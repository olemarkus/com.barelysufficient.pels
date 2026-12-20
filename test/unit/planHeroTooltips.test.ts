import { partialDouble } from '../helpers/partialDouble';
import type { PlanMetaSnapshot } from '../../packages/settings-ui/src/ui/planTypes';
import {
  HERO_INFO_TOOLTIP_TEXT,
  SAFE_PACE_TOOLTIP_BY_SOURCE,
  formatGridImportCeilingName,
  formatHardCapEnergyTooltip,
  formatHeroInfoTooltip,
  formatHourlyPaceExplanation,
  formatSafePaceComposition,
  formatSafePaceTooltip,
} from '../../packages/settings-ui/src/ui/planHeroTooltips';

const GRID_LIMIT = { kind: 'on', limitKw: 3.3, source: 'grid_import_limit' } as const;

describe('planHeroTooltips', () => {
  describe('HERO_INFO_TOOLTIP_TEXT', () => {
    it('mentions both kW and kWh so the user can distinguish speed from distance', () => {
      expect(HERO_INFO_TOOLTIP_TEXT).toContain('kW');
      expect(HERO_INFO_TOOLTIP_TEXT).toContain('kWh');
      expect(HERO_INFO_TOOLTIP_TEXT).toContain('reduction threshold');
    });
  });

  describe('formatHeroInfoTooltip', () => {
    it('explains power and the daily budget, without the hard cap, when Capacity limit is off', () => {
      const text = formatHeroInfoTooltip(60, false, GRID_LIMIT);
      expect(text).toContain('Power now is how fast the home draws from the grid right now, in kW.');
      expect(text).toContain('Grid import limit applies to the latest observed net power');
      expect(text).toContain('your daily budget can still set a reduction threshold');
      expect(text).not.toContain('15-minute period');
      expect(text).not.toContain('—');
    });

    it('keeps the capacity explanation and adds the grid one when both limits are on', () => {
      const text = formatHeroInfoTooltip(60, true, GRID_LIMIT);
      expect(text.startsWith(HERO_INFO_TOOLTIP_TEXT)).toBe(true);
      expect(text).toContain('Grid import limit applies');
      expect(formatHeroInfoTooltip(60, true, { kind: 'off' })).toBe(HERO_INFO_TOOLTIP_TEXT);
    });

    it('names the main fuse when the fuse total sets the ceiling', () => {
      const text = formatHeroInfoTooltip(60, false, { kind: 'on', limitKw: 13.8, source: 'main_fuse' });
      expect(text).toContain('Main fuse applies to the latest observed net power');
      expect(text).not.toContain('Grid import limit');
    });
  });

  describe('formatGridImportCeilingName', () => {
    it.each([
      ['grid_import_limit', 'Grid import limit'],
      ['both', 'Grid import limit'],
      ['main_fuse', 'Main fuse'],
    ] as const)('names a ceiling set by %s as %s', (source, name) => {
      expect(formatGridImportCeilingName({ kind: 'on', limitKw: 10, source })).toBe(name);
    });
  });

  describe('SAFE_PACE_TOOLTIP_BY_SOURCE', () => {
    it('covers every soft-limit source', () => {
      expect(Object.keys(SAFE_PACE_TOOLTIP_BY_SOURCE).sort()).toEqual(['capacity', 'daily']);
    });

    it('starts each phrase lowercase so it reads after the "Reduction threshold N kW — " stem', () => {
      for (const text of Object.values(SAFE_PACE_TOOLTIP_BY_SOURCE)) {
        expect(text[0]).toBe(text[0].toLowerCase());
      }
    });

    it('describes the dynamic budget pace, not "hourly power limit" jargon or a cap formula', () => {
      expect(SAFE_PACE_TOOLTIP_BY_SOURCE.capacity).not.toMatch(/hourly power limit/i);
      // The safe pace is the dynamic burst rate, not "hard cap minus safety
      // margin" (only true at the top of the hour) — the copy must not claim
      // the formula.
      expect(SAFE_PACE_TOOLTIP_BY_SOURCE.capacity).not.toMatch(/minus/i);
      expect(SAFE_PACE_TOOLTIP_BY_SOURCE.capacity).toMatch(/hourly pace/);
    });
  });

  describe('formatSafePaceTooltip', () => {
    it('renders the canonical "Reduction threshold {kW} kW — {source}" string', () => {
      const text = formatSafePaceTooltip(6, 'capacity', 60);
      expect(text).toBe(`Reduction threshold 6.0 kW — ${SAFE_PACE_TOOLTIP_BY_SOURCE.capacity}`);
    });

    it('explains the budget pace and added allowance when both are available', () => {
      expect(formatSafePaceTooltip(12, 'daily', 60, {
        budgetPaceKw: 5,
        projectedExemptKw: 7,
      })).toBe(
        'Reduction threshold 12.0 kW — today\'s budget paces counted usage at 5.0 kW, plus 7.0 kW '
        + 'reserved for devices allowed beyond it; PELS starts reacting here.',
      );
    });

    // The 'both' cases that used to live here are gone with the variant. There
    // was never a producer for it — `resolveSoftLimitSource` answers 'capacity'
    // when the two paces coincide — so those tests asserted copy for a state the
    // app cannot reach.
    it('uses honest generic wording for a daily source without composition', () => {
      expect(formatSafePaceTooltip(5, 'daily', 60)).toContain('may include power allowed beyond');
      expect(formatSafePaceTooltip(5, 'daily', 60)).not.toContain('constraining');
    });
  });

  describe('formatSafePaceComposition', () => {
    it('formats a visible daily-budget composition line', () => {
      expect(formatSafePaceComposition(12, 'daily', {
        budgetPaceKw: 5,
        projectedExemptKw: 7,
      })).toBe(
        'The reduction threshold includes 7.0 kW for devices allowed beyond today\'s budget; '
        + 'usage counted toward today\'s budget is paced at 5.0 kW.',
      );
    });

    it('keeps the displayed components equal to the displayed marker across rounding boundaries', () => {
      expect(formatSafePaceComposition(12.08, 'daily', {
        budgetPaceKw: 5.04,
        projectedExemptKw: 7.04,
      })).toBe(
        'The reduction threshold includes 7.0 kW for devices allowed beyond today\'s budget; '
        + 'usage counted toward today\'s budget is paced at 5.1 kW.',
      );
    });

    it('suppresses capacity, zero, sub-rounding, missing, and malformed allowances', () => {
      expect(formatSafePaceComposition(12, 'capacity', { budgetPaceKw: 5, projectedExemptKw: 7 })).toBeNull();
      expect(formatSafePaceComposition(5, 'daily', { budgetPaceKw: 5, projectedExemptKw: 0 })).toBeNull();
      expect(formatSafePaceComposition(5.049, 'daily', { budgetPaceKw: 5, projectedExemptKw: 0.049 })).toBeNull();
      expect(formatSafePaceComposition(12, 'daily', { projectedExemptKw: 7 })).toBeNull();
      expect(formatSafePaceComposition(12, 'daily', {
        budgetPaceKw: Number.NaN,
        projectedExemptKw: 7,
      })).toBeNull();
      expect(formatSafePaceComposition(6, 'daily', { budgetPaceKw: -1, projectedExemptKw: 7 })).toBeNull();
      expect(formatSafePaceComposition(13, 'daily', { budgetPaceKw: 5, projectedExemptKw: 7 })).toBeNull();
    });
  });
});

describe('hourly pace explanation', () => {
  const meta = partialDouble<PlanMetaSnapshot>({
    softLimitSource: 'capacity', capacityPeriodMinutes: 60, softLimitKw: 52.1, hardCapLimitKw: 10,
    capacitySoftLimitKw: 52.1,
  });
  it('explains a capacity pace higher than the hourly hard cap', () => {
    expect(formatHourlyPaceExplanation(meta)).toBe(
      'Your target is an hourly average. If you’ve used less so far, PELS can wait longer before reducing loads.',
    );
  });
  it('explains daily pacing above the hard cap while hourly capacity control is active', () => {
    const daily = { ...meta, softLimitSource: 'daily' as const, softLimitKw: 20 };
    expect(formatHourlyPaceExplanation(daily)).toBe(formatHourlyPaceExplanation(meta));
    expect(formatHourlyPaceExplanation({ ...daily, capacitySoftLimitKw: null })).toBeNull();
  });
  it('does not explain grid, disabled or quarter-hour pacing', () => {
    for (const softLimitSource of ['grid', null] as const) {
      expect(formatHourlyPaceExplanation({ ...meta, softLimitSource })).toBeNull();
    }
    expect(formatHourlyPaceExplanation({ ...meta, capacityPeriodMinutes: 15 })).toBeNull();
  });
  it('compares the displayed precision and handles a missing pace', () => {
    expect(formatHourlyPaceExplanation({ ...meta, softLimitKw: 10.04 })).toBeNull();
    expect(formatHourlyPaceExplanation({ ...meta, softLimitKw: 9 })).toBeNull();
    expect(formatHourlyPaceExplanation({ ...meta, softLimitKw: null })).toBeNull();
  });

  describe('formatHardCapEnergyTooltip', () => {
    it('ties a cap held at this month\'s peak back to the configured hard cap', () => {
      expect(formatHardCapEnergyTooltip(1.6, 15, {
        hardCapSource: 'month_peak', hardCapLimitKw: 6.4, configuredHardCapLimitKw: 4,
      })).toBe('Peak demand target this quarter 1.6 kWh — using more energy puts the average for this period above your target. '
        + 'Held at 6.4 kW, this month\'s highest completed quarter. '
        + 'Your peak demand target of 4 kW applies again from the 1st of next month.');
    });

    it('says only the cap while the configured hard cap holds', () => {
      expect(formatHardCapEnergyTooltip(1, 15, {
        hardCapSource: 'configured', hardCapLimitKw: 4, configuredHardCapLimitKw: 4,
      })).toBe('Peak demand target this quarter 1.0 kWh — using more energy puts the average for this period above your target.');
    });
  });
});
