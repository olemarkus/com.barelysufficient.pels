import { beforeEach, describe, expect, it, vi } from 'vitest';

const setSetting = vi.fn(async () => undefined);
vi.mock('../src/ui/homey.ts', () => ({ getSetting: vi.fn(), setSetting }));

const {
  resolveCapacityScalars,
  resolveSavedMainFuse,
  writeMainFuseSettings,
} = await import('../src/ui/capacitySettingsPersistence.ts');

const blank = {
  limit: 10, margin: 0.2, dryRun: false, periodMinutes: 60, capacityEnabled: true,
  gridImportEnabled: null, gridImportLimitKw: null, mainFuseSupply: null, mainFuseAmps: null,
  followMonthPeak: null, capacityTariff: null,
};
const running = {
  capacityEnabled: true, gridImportLimitKw: 17.25,
  gridImportCeiling: { kind: 'on', limitKw: 17.25, source: 'both' },
  limitKw: 10, marginKw: 0.2, dryRun: false, periodMinutes: 60, followMonthPeak: false,
} as const;

describe('main fuse persistence', () => {
  beforeEach(() => setSetting.mockClear());

  // gridImportLimitKw is the owner's own Grid import limit; the fuse total
  // reaches the planner only through gridImportCeiling.
  it('does not show the fuse total as an owner grid import limit', () => {
    const current = { ...blank, mainFuseSupply: 'three_phase_neutral', mainFuseAmps: 25 };
    const resolved = resolveCapacityScalars(current, { ...running, gridImportLimitKw: null });
    expect(resolved.gridImportLimitKw).toBeNull();
    expect(resolved.gridImportCeiling).toEqual({ kind: 'on', limitKw: 17.25, source: 'main_fuse' });
  });

  it('keeps the owner\'s running grid import limit beside a fuse when the switch reads back null', () => {
    const current = { ...blank, mainFuseSupply: 'three_phase_neutral', mainFuseAmps: 25 };
    const resolved = resolveCapacityScalars(current, running);
    expect(resolved.gridImportLimitKw).toBe(17.25);
    expect(resolved.gridImportCeiling).toEqual({ kind: 'on', limitKw: 17.25, source: 'both' });
  });

  it('treats a never-written fuse as off', () => {
    expect(resolveSavedMainFuse(blank)).toEqual({ kind: 'off' });
  });

  it('writes the size before the supply', async () => {
    await writeMainFuseSettings(blank, { kind: 'on', supply: 'three_phase_neutral', amps: 25 });
    expect(setSetting.mock.calls).toEqual([['main_fuse_amps', 25], ['main_fuse_supply', 'three_phase_neutral']]);
  });

  it('writes nothing when a never-written fuse stays off', async () => {
    await writeMainFuseSettings(blank, { kind: 'off' });
    expect(setSetting).not.toHaveBeenCalled();
  });
});
