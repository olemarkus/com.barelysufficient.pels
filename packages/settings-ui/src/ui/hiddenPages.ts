import { prepareBudget } from './budgetRedesign.ts';
import { drawHiddenControls } from './hiddenControls.ts';
import { whenIdle } from './hiddenPageDraw.ts';
import { logSettingsError } from './logging.ts';
import { markSettingsUi } from './perf.ts';
import { prepareUsage } from './uiRefreshTasks.ts';

/**
 * Draws what startup left undrawn, now that the page on screen is ready: the
 * hidden pages' controls, then the two pages whose charts take long enough that
 * opening them would wait.
 */
export const prepareHiddenPages = async (): Promise<void> => {
  try {
    await whenIdle();
    await drawHiddenControls();
    await whenIdle();
    await prepareUsage();
    await whenIdle();
    await prepareBudget();
  } catch (error) {
    await logSettingsError('Failed to prepare the hidden pages', error, 'boot');
  }
  markSettingsUi('boot:pages-prepared');
};
