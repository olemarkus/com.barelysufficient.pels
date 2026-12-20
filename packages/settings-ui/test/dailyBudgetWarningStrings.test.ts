import {
  DAILY_BUDGET_ALLOCATION_WARNING_TITLE_BY_LIMIT,
  formatDailyBudgetAllocationWarningBody,
  formatRecommendedMaxHint,
} from '../src/ui/dailyBudgetWarningStrings';

describe('dailyBudgetWarningStrings', () => {
  it('titles the warning around the peak demand target in either period', () => {
    expect(DAILY_BUDGET_ALLOCATION_WARNING_TITLE_BY_LIMIT.capacity).toBe(
      'Daily budget is too high for your peak demand target',
    );
    expect(DAILY_BUDGET_ALLOCATION_WARNING_TITLE_BY_LIMIT.capacity).not.toMatch(/hourly/i);
  });

  it('titles the warning around the grid import limit when that limit sets the ceiling', () => {
    expect(DAILY_BUDGET_ALLOCATION_WARNING_TITLE_BY_LIMIT.grid).toBe(
      'Daily budget exceeds what your grid import limit allows',
    );
    expect(DAILY_BUDGET_ALLOCATION_WARNING_TITLE_BY_LIMIT.grid).not.toMatch(/peak demand target/i);
  });

  it('titles the warning around the main fuse when its total sets the ceiling', () => {
    expect(DAILY_BUDGET_ALLOCATION_WARNING_TITLE_BY_LIMIT.main_fuse).toBe(
      'Daily budget exceeds what your main fuse allows',
    );
    for (const text of [
      formatDailyBudgetAllocationWarningBody('main_fuse', '400.0 kWh', '331.2 kWh'),
      formatDailyBudgetAllocationWarningBody('main_fuse', '400.0 kWh', null),
    ]) {
      expect(text).toContain('main fuse');
      expect(text).not.toMatch(/grid import limit|peak demand target/i);
    }
    // A fuse neither delivers nor plans energy: the day does not fit under it.
    expect(formatDailyBudgetAllocationWarningBody('main_fuse', '400.0 kWh', '331.2 kWh')).toBe(
      "You've set 400.0 kWh, but at most 331.2 kWh fits under your main fuse. Lower the daily budget to that "
        + 'or below so PELS can shift usage to cheaper hours.',
    );
    expect(formatDailyBudgetAllocationWarningBody('main_fuse', '400.0 kWh', null)).toBe(
      "You've set a daily budget of 400.0 kWh, which does not fit under your main fuse in a day. "
        + 'Lower the daily budget so PELS can shift usage to cheaper hours.',
    );
  });

  it('names the limit that sets the recommended maximum', () => {
    expect(formatRecommendedMaxHint('main_fuse', '331.2 kWh', 24))
      .toBe(' Recommended up to 331.2 kWh, what your main fuse allows in a day.');
    expect(formatRecommendedMaxHint('grid', '168.7 kWh', 24))
      .toBe(' Recommended up to 168.7 kWh, what your grid import limit allows in a day.');
  });

  it('names the peak demand target in both body branches', () => {
    const withCeiling = formatDailyBudgetAllocationWarningBody('capacity', '60.0 kWh', '48.0 kWh');
    const withoutCeiling = formatDailyBudgetAllocationWarningBody('capacity', '60.0 kWh', null);
    for (const text of [withCeiling, withoutCeiling]) {
      expect(text).toContain('peak demand target');
      expect(text).not.toMatch(/hourly/i);
    }
  });

  it('names the grid import limit in both grid body branches', () => {
    const withCeiling = formatDailyBudgetAllocationWarningBody('grid', '200.0 kWh', '168.0 kWh');
    const withoutCeiling = formatDailyBudgetAllocationWarningBody('grid', '200.0 kWh', null);
    for (const text of [withCeiling, withoutCeiling]) {
      expect(text).toContain('grid import limit');
      expect(text).not.toMatch(/peak demand target|hourly/i);
    }
  });

  it('recommends lowering the daily budget — never raising the limit', () => {
    for (const limit of ['capacity', 'grid', 'main_fuse'] as const) {
      const withCeiling = formatDailyBudgetAllocationWarningBody(limit, '60.0 kWh', '48.0 kWh');
      const withoutCeiling = formatDailyBudgetAllocationWarningBody(limit, '60.0 kWh', null);
      for (const text of [withCeiling, withoutCeiling]) {
        // The remedy is to lower the daily budget.
        expect(text).not.toMatch(/(?:raise|increase).*(?:target|limit)/i);
        expect(text.toLowerCase()).toContain('lower the daily budget');
      }
    }
  });

  it('quotes both the configured and ceiling values when a ceiling is known', () => {
    const text = formatDailyBudgetAllocationWarningBody('capacity', '60.0 kWh', '48.0 kWh');
    expect(text).toContain('60.0 kWh');
    expect(text).toContain('48.0 kWh');
  });

  it('falls back to a generic body when no ceiling is provided', () => {
    const text = formatDailyBudgetAllocationWarningBody('capacity', '60.0 kWh', null);
    expect(text).toContain('60.0 kWh');
    expect(text).not.toContain('48.0');
  });

  it('uses no em-dashes in any branch', () => {
    for (const limit of ['capacity', 'grid', 'main_fuse'] as const) {
      expect(DAILY_BUDGET_ALLOCATION_WARNING_TITLE_BY_LIMIT[limit]).not.toContain('—');
      expect(formatDailyBudgetAllocationWarningBody(limit, '60.0 kWh', '48.0 kWh')).not.toContain('—');
      expect(formatDailyBudgetAllocationWarningBody(limit, '60.0 kWh', null)).not.toContain('—');
    }
  });
});
