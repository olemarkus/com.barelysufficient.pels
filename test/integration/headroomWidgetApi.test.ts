/**
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import { createPlanStatusRegistry } from '../../lib/plan/planStatusRegistry';
import { getHeadroom } from '../../widgets/headroom/src/api';

// The dashboard can ask before the app has started or planned. The plan read
// throws until the plan service exists, so the widget must not reach it then.
describe('headroom widget api before the first plan', () => {
  const EMPTY = { state: 'empty', subtitle: 'No data yet' };

  it('shows no data while there is no app to read', async () => {
    await expect(getHeadroom({ homey: { app: undefined } })).resolves.toEqual(EMPTY);
  });

  it('shows no data while the app has published no status', async () => {
    const app = {
      planStatuses: createPlanStatusRegistry(),
      getLatestPlanSnapshotForUi: () => { throw new Error('PELS is starting'); },
    };
    await expect(getHeadroom({ homey: { app } })).resolves.toEqual(EMPTY);
  });
});
