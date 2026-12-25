import { DeviceDiagnosticsService } from '../../lib/diagnostics/deviceDiagnosticsService';
import { createDeviceDiagnosticsStateStoreForApp } from './deviceDiagnosticsStateStore';
import type { UserdataDatabase } from '../../lib/store/userdataDatabase';
import type { Logger as PinoLogger } from '../../lib/logging/logger';

export const createDeviceDiagnosticsService = (
  database: UserdataDatabase,
  getTimeZone: () => string,
  structuredLog: PinoLogger,
): DeviceDiagnosticsService => (
  new DeviceDiagnosticsService({
    diagnosticsStateStore: createDeviceDiagnosticsStateStoreForApp(database),
    getTimeZone,
    structuredLog,
  })
);
