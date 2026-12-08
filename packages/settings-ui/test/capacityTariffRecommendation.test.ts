import type { CapacityTariffStatus } from '../../contracts/src/capacityTariff.ts';
import { resolveCapacityTariffNotice } from '../src/ui/capacityTariffCopy.ts';
import { resolveCapacityTariffRecommendations } from '../src/ui/capacityTariffRecommendation.ts';
import { groupSetupRecommendations } from '../src/ui/recommendationsModel.ts';

const status: Extract<CapacityTariffStatus, { kind: 'peakHours' }> = {
  kind: 'peakHours',
  selection: { kind: 'peakHours', companyOrgNo: '123456-7890', tariffName: 'Synthetic tariff', peakLimitKw: 3 },
  currentLimitKw: 3,
  nextTransition: null,
  coverage: { kind: 'uncovered' },
  peakHoursDescription: null,
  tariffNameListed: null,
};

describe('saved tariff calendar recommendations', () => {
  it.each([null, false, true])('names the effective lower target and remedy when uncovered (%s)', (listed) => {
    const read = { ...status, tariffNameListed: listed };
    const notice = resolveCapacityTariffNotice(read, true);
    expect(notice?.body).toContain('PELS uses the lower target of 3 kW');
    expect(notice?.body).toContain('turn off Lower target in peak hours.');
    expect(notice?.body).toContain(listed === null ? 'PELS retries automatically.' : 'Choose another tariff');
    const recommendations = resolveCapacityTariffRecommendations(read, true, true);
    expect(recommendations).toEqual([expect.objectContaining({
      category: 'recommendation', title: notice?.title, body: notice?.body,
      actionLabel: 'Review tariff', target: { kind: 'panel', panelId: 'electricity-prices' },
    })]);
    expect(groupSetupRecommendations(recommendations, {}).active.filter((entry) => !entry.waitsOnPage)).toHaveLength(1);
  });

  it('shows the current target for a covered but unlisted tariff and clears on recovery or removal', () => {
    const covered: typeof status = {
      ...status, coverage: { kind: 'covered', endsAtMs: Date.parse('2027-01-01T00:00:00Z') },
      currentLimitKw: 9, tariffNameListed: false,
    };
    const issue = resolveCapacityTariffRecommendations(covered, true, true);
    expect(issue[0]?.body).toContain('The effective peak demand target is 9 kW now.');
    expect(resolveCapacityTariffRecommendations({ ...covered, tariffNameListed: true }, true, true)).toEqual([]);
    expect(resolveCapacityTariffRecommendations({ kind: 'none' }, true, true)).toEqual([]);
    expect(resolveCapacityTariffRecommendations(status, true, false)).toEqual([]);
  });

  it('retains an accepted issue when stale without claiming a current measurement, and isolates dismissals', () => {
    const initial = resolveCapacityTariffRecommendations(status, false, true);
    expect(initial[0]?.body).toContain('last known effective peak demand target was 3 kW');
    const dismissals = { [initial[0]!.id]: initial[0]!.version };
    expect(groupSetupRecommendations(initial, dismissals).active).toEqual([]);
    const different = resolveCapacityTariffRecommendations({
      ...status, selection: { ...status.selection, tariffName: 'Different tariff' },
    }, true, true);
    expect(groupSetupRecommendations(different, dismissals).active).toHaveLength(1);
  });
});
