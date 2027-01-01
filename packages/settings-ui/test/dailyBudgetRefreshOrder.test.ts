import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DailyBudgetUiRead } from '../../contracts/src/dailyBudgetTypes.ts';

const callApi = vi.fn<(method: string, uri: string) => Promise<DailyBudgetUiRead>>();
const renderBudgetRedesign = vi.fn();

vi.mock('../src/ui/homey.ts', () => ({ callApi, getSetting: async () => false, getHomeyTimezone: () => 'Europe/Oslo' }));
vi.mock('../src/ui/prices.ts', () => ({ getPricesReadModel: async () => ({ combinedPrices: null }) }));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: async () => {} }));
vi.mock('../src/ui/budgetAdjustController.ts', () => ({ setBudgetAdjustRefresh: () => {} }));
vi.mock('../src/ui/budgetRedesign.ts', () => ({
  initBudgetRedesignHandlers: () => {},
  renderBudgetRedesign,
  updateBudgetPriceLevel: () => {},
}));

const budgetFor = (todayKey: string) => (
  { kind: 'budget', payload: { todayKey, days: {} } } as unknown as DailyBudgetUiRead
);
const paintedDays = () => renderBudgetRedesign.mock.calls.map(([payload]) => payload?.todayKey ?? null);

describe('Budget refresh order', () => {
  beforeEach(() => {
    vi.resetModules();
    callApi.mockReset();
    renderBudgetRedesign.mockReset();
  });

  it('keeps a Budget opened during startup over the older bootstrap snapshot', async () => {
    const { refreshDailyBudgetPlan, renderBootDailyBudget } = await import('../src/ui/dailyBudget.ts');
    callApi.mockResolvedValue(budgetFor('opened'));
    await refreshDailyBudgetPlan();
    await renderBootDailyBudget(budgetFor('snapshot'));
    expect(paintedDays()).toEqual(['opened']);
  });

  it('paints the bootstrap snapshot when nothing newer is on screen', async () => {
    const { refreshDailyBudgetPlan, renderBootDailyBudget } = await import('../src/ui/dailyBudget.ts');
    callApi.mockRejectedValue(new Error('offline'));
    await refreshDailyBudgetPlan();
    await renderBootDailyBudget(budgetFor('snapshot'));
    expect(paintedDays()).toEqual([null, 'snapshot']);
  });

  it('drops an older refresh that finishes or fails after a newer one', async () => {
    const { refreshDailyBudgetPlan } = await import('../src/ui/dailyBudget.ts');
    let resolveSlow: (read: DailyBudgetUiRead) => void = () => {};
    let rejectFailing: (error: Error) => void = () => {};
    callApi.mockReturnValueOnce(new Promise((resolve) => { resolveSlow = resolve; }))
      .mockReturnValueOnce(new Promise((_resolve, reject) => { rejectFailing = reject; }))
      .mockResolvedValueOnce(budgetFor('newest'));
    const older = [refreshDailyBudgetPlan(), refreshDailyBudgetPlan()];
    await refreshDailyBudgetPlan();
    resolveSlow(budgetFor('older'));
    rejectFailing(new Error('offline'));
    await Promise.all(older);
    expect(paintedDays()).toEqual(['newest']);
  });

  it('keeps the budget on screen when a re-read gets no answer, and reads again by itself', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 31, 12) });
    document.body.innerHTML = '<section id="budget-panel"></section>';
    try {
      const { refreshDailyBudgetPlan } = await import('../src/ui/dailyBudget.ts');
      callApi.mockResolvedValueOnce(budgetFor('2026-12-31'))
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce(budgetFor('2027-01-01'));
      await refreshDailyBudgetPlan();
      await refreshDailyBudgetPlan();
      expect(paintedDays()).toEqual(['2026-12-31']);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(paintedDays()).toEqual(['2026-12-31', '2027-01-01']);
    } finally {
      vi.useRealTimers();
      document.body.replaceChildren();
    }
  });

  it('does not keep yesterday\'s budget under Today when the first read after midnight gets no answer', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 31, 22, 30) });
    try {
      const { refreshDailyBudgetPlan } = await import('../src/ui/dailyBudget.ts');
      callApi.mockResolvedValueOnce(budgetFor('2026-12-31')).mockRejectedValueOnce(new Error('offline'));
      await refreshDailyBudgetPlan();
      // 00:30 in Oslo, while it is still the 31st in UTC.
      vi.setSystemTime(Date.UTC(2026, 11, 31, 23, 30));
      await refreshDailyBudgetPlan();
      expect(paintedDays()).toEqual(['2026-12-31', null]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says the budget could not be read only when no budget is held', async () => {
    const { refreshDailyBudgetPlan } = await import('../src/ui/dailyBudget.ts');
    callApi.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ kind: 'unavailable' });
    await refreshDailyBudgetPlan();
    await refreshDailyBudgetPlan();
    expect(renderBudgetRedesign.mock.calls.map((call) => call[4])).toEqual([true, false]);
  });
});
