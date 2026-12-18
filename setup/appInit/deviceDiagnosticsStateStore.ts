import type { AppContext } from '../../lib/app/appContext';
import {
  createDeviceDiagnosticsStateStore,
  type DeviceDiagnosticsStateStore,
} from '../../lib/diagnostics/deviceDiagnosticsStateStore';

/**
 * The device diagnostics' repository on the app's userdata database. Built
 * where the service is wired, not in one file that lists every domain's
 * repository: a domain's wiring owns its repository
 * (`setup/appInit/planHistoryStore.ts` is the pattern).
 */
export const createDeviceDiagnosticsStateStoreForApp = (ctx: AppContext): DeviceDiagnosticsStateStore => (
  createDeviceDiagnosticsStateStore(ctx.getUserdataDatabase())
);
