import { gridImportCeilingLabel } from '../../packages/settings-ui/src/ui/gridImportCeilingCopy';
import { formatHeroHelp } from '../../packages/settings-ui/src/ui/overviewHeroHelp';
import type { PlanMetaSnapshot } from '../../packages/settings-ui/src/ui/planTypes';
import { buildPlanMeta } from '../../packages/settings-ui/test/helpers/planMetaFixture';

const GRID_LIMIT = { kind: 'on', limitKw: 3.3, source: 'grid_import_limit' } as const;
const PEAK_TARGET_OFF = { capacitySoftLimitKw: null } as const;

const helpFor = (overrides: Parameters<typeof buildPlanMeta>[0] = {}): string => (
  formatHeroHelp(buildPlanMeta(overrides) as PlanMetaSnapshot)
);

describe('formatHeroHelp', () => {
  it('tells kW from kWh, and explains a threshold that can sit above the hourly target', () => {
    const help = helpFor();
    expect(help).toContain('kW is speed. kWh is distance.');
    expect(help).toContain('Reduces near is the reduction threshold');
    expect(help).toContain('The peak demand target is an hourly average. If you\'ve used less so far, PELS can wait longer');
  });

  it('promises no saved energy for a quarter-hour target', () => {
    const help = helpFor({ capacityPeriodMinutes: 15 });
    expect(help).toContain('average over each 15-minute period');
    expect(help).toContain('does not save unused energy for later in the quarter');
    expect(help).not.toContain('hourly');
  });

  it('explains the daily budget, without the target, when the peak demand target is off', () => {
    const help = helpFor({ ...PEAK_TARGET_OFF, gridImportCeiling: GRID_LIMIT });
    expect(help).toContain('your daily budget can still set a reduction threshold');
    expect(help).toContain('Grid import limit applies to the latest observed net power');
    expect(help).not.toContain('kWh is distance');
  });

  it('adds the whole-home ceiling to the target, and names the main fuse when the fuse sets it', () => {
    const plain = helpFor();
    const help = helpFor({ gridImportCeiling: { kind: 'on', limitKw: 13.8, source: 'main_fuse' } });
    expect(help.startsWith(plain)).toBe(true);
    expect(help).toContain('Main fuse applies to the latest observed net power');
    expect(help).not.toContain('Grid import limit');
  });

  it('ties a target held at this month\'s peak back to the owner\'s own', () => {
    const held = { hardCapSource: 'month_peak', hardCapLimitKw: 6.4, configuredHardCapLimitKw: 4 } as const;
    expect(helpFor(held)).toContain(
      'The target follows this month\'s highest completed quarter. '
      + 'Your own target of 4 kW applies again from the 1st of next month.',
    );
    expect(helpFor({ ...held, hardCapSource: 'configured' })).not.toContain('next month');
    expect(helpFor({ ...held, ...PEAK_TARGET_OFF })).not.toContain('next month');
  });

  it('uses no em-dash', () => {
    for (const meta of [{}, { capacityPeriodMinutes: 15 }, { ...PEAK_TARGET_OFF, gridImportCeiling: GRID_LIMIT }] as const) {
      expect(helpFor(meta)).not.toContain('\u2014');
    }
  });
});

describe('gridImportCeilingLabel', () => {
  it.each([
    ['grid_import_limit', 'Grid import limit'],
    ['both', 'Grid import limit'],
    ['main_fuse', 'Main fuse'],
  ] as const)('names a ceiling set by %s as %s', (source, name) => {
    expect(gridImportCeilingLabel({ kind: 'on', limitKw: 10, source })).toBe(name);
  });
});
