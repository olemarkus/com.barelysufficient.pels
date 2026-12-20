import { describe, expect, it, vi } from 'vitest';
import {
  writeCapacityEnabledSetting, writeCapacityPeriodSetting, writeLimitsSettings, type CurrentCapacitySettings,
} from '../src/ui/capacitySettingsPersistence.ts';
import type { CapacityScalarSettings } from '../../contracts/src/capacitySettings.ts';
import { setSetting } from '../src/ui/homey.ts';

vi.mock('../src/ui/homey.ts', () => ({ getSetting: vi.fn(), setSetting: vi.fn().mockResolvedValue(undefined) }));

const unchosen: CurrentCapacitySettings = {
  limit: undefined, margin: undefined, dryRun: true, periodMinutes: undefined,
  capacityEnabled: undefined, gridImportEnabled: undefined, gridImportLimitKw: undefined, mainFuseSupply: undefined, mainFuseAmps: undefined,
  followMonthPeak: undefined,
};

describe('explicit capacity-period selection', () => {
  it('saves only the period without confirming the built-in hard cap or disabling simulation', async () => {
    await writeCapacityPeriodSetting(unchosen, 15);
    expect(vi.mocked(setSetting).mock.calls).toEqual([['capacity_period_minutes', 15]]);
  });

  it('does not rewrite an already selected period', async () => {
    await writeCapacityPeriodSetting({ ...unchosen, periodMinutes: 15 }, 15);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('reports a failed period write instead of treating the selection as saved', async () => {
    vi.mocked(setSetting).mockRejectedValueOnce(new Error('offline'));
    await expect(writeCapacityPeriodSetting(unchosen, 15)).rejects.toThrow('offline');
  });
});

describe('explicit Peak demand target switch', () => {
  const running: CapacityScalarSettings = {
    capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 10, marginKw: 0.2, dryRun: true, periodMinutes: 60, followMonthPeak: false,
  };

  it('writes only the switch, so the built-in hard cap stays unchosen', async () => {
    await writeCapacityEnabledSetting(running, false);
    expect(vi.mocked(setSetting).mock.calls).toEqual([['capacity_enabled', false]]);
  });

  it('turns the switch on without choosing a target', async () => {
    await writeCapacityEnabledSetting({ ...running, capacityEnabled: false }, true);
    expect(vi.mocked(setSetting).mock.calls).toEqual([['capacity_enabled', true]]);
  });

  it('writes nothing when Capacity limit is already off', async () => {
    await writeCapacityEnabledSetting({ ...running, capacityEnabled: false }, false);
    expect(setSetting).not.toHaveBeenCalled();
  });

  it('reports a failed write instead of treating the limit as off', async () => {
    vi.mocked(setSetting).mockRejectedValueOnce(new Error('offline'));
    await expect(writeCapacityEnabledSetting(running, false)).rejects.toThrow('offline');
  });
});

describe('tariff averaging policy', () => {
  it('does not overwrite the ordinary averaging-period choice when saving other limits', async () => {
    const selected: CapacityScalarSettings = {
      capacityEnabled: true, gridImportLimitKw: null, gridImportCeiling: { kind: 'off' }, limitKw: 9, marginKw: 0.2,
      dryRun: true, periodMinutes: 60, followMonthPeak: false,
      capacityTariff: { kind: 'peakHours', companyOrgNo: '123456-7890', tariffName: 'Peak tariff', peakLimitKw: 3 },
    };
    const stored = { ...unchosen, limit: 9, margin: 0.2, periodMinutes: 15 };
    await writeLimitsSettings(stored, selected, { ...selected, limitKw: 8 });
    expect(vi.mocked(setSetting).mock.calls).toEqual([['capacity_limit_kw', 8]]);
  });
});
