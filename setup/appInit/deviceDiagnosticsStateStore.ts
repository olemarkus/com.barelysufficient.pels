import type { UserdataDatabase } from '../../lib/store/userdataDatabase';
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
export const createDeviceDiagnosticsStateStoreForApp = (
  database: UserdataDatabase,
): DeviceDiagnosticsStateStore => (
  createDeviceDiagnosticsStateStore(database)
);
