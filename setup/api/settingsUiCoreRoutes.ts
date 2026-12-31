import {
  buildSettingsUiBootstrap,
  getSettingsUiDeviceDiagnosticsPayload,
  getSettingsUiDeviceLogPayload,
  getSettingsUiDevicesPayload,
  getSettingsUiPlanPayload,
  getSettingsUiPowerPayload,
  logSettingsUiMessage,
  refreshSettingsUiDevices,
  resetSettingsUiPowerStats,
} from '../settingsUiApi';
import { refreshSettingsUiFlowConflicts } from '../settingsUiFlowConflictApi';
import { defineRoutes, type ApiContext } from './defineRoutes';
import { SettingsUiHomeScopeAdapter } from '../settingsUiHomeScope';
import { readPelsHost } from '../../lib/app/pelsHost';
import type { SettingsUiPowerPayload } from '../../packages/contracts/src/settingsUi/power';
import type { SettingsUiDevicesPayload } from '../../packages/contracts/src/settingsUi/devices';
import type { SettingsUiStoredDeviceDataPayload } from '../../packages/contracts/src/storedDeviceData';

type DevicesReadContext = ApiContext & { query?: unknown };
type PreparationReadContext = ApiContext & { query: { modePreparation: 'next'; homeId?: never } };
type PreparationPayload = Pick<SettingsUiDevicesPayload, 'schedules'>;
type StoredDeviceDataContext = ApiContext & { query: { deviceData: 'stored' } };

// Each of the page's two narrow reads is asked for by its own query and answers
// with that alone.
const devicesRead = (
  { homey, query }: DevicesReadContext,
): SettingsUiDevicesPayload | PreparationPayload | SettingsUiStoredDeviceDataPayload => {
  if (SettingsUiHomeScopeAdapter.includesStoredDeviceData(query)) {
    return { storedDeviceData: readPelsHost(homey)?.readStoredDeviceData() ?? null };
  }
  if (SettingsUiHomeScopeAdapter.includesModePreparation(query)
    && SettingsUiHomeScopeAdapter.parseRequestedScope(query).state === 'whole_home') {
    return {
      schedules: readPelsHost(homey)?.readSchedules(true)
        ?? { ok: false, error: 'Schedules are starting. Try again.' },
    };
  }
  return getSettingsUiDevicesPayload({ homey, query });
};

// Passive reads (including bootstrap and scoped Usage) keep their historical
// payload and never start catalogue discovery. Only the exact Main query asks.
const powerRead = async ({ homey, query }: DevicesReadContext): Promise<SettingsUiPowerPayload> => {
  const options = SettingsUiHomeScopeAdapter.parseTariffOptions(query);
  if (!options || SettingsUiHomeScopeAdapter.parseRequestedScope(query).state !== 'whole_home') {
    return getSettingsUiPowerPayload({ homey, query });
  }
  const host = readPelsHost(homey);
  const capacityTariffCatalogue = host
    ? await host.gridTariffOwner.readOptions(options.kind === 'company' ? options.companyOrgNo : undefined)
    : { kind: 'unavailable', reason: 'market' } as const;
  return { ...getSettingsUiPowerPayload({ homey, query }), capacityTariffCatalogue };
};

const coreRoutes = defineRoutes({
  ui_bootstrap: ({ homey }: ApiContext) => buildSettingsUiBootstrap({ homey }),
  // The three `?homeId=`-aware reads. The app-API transport hands every handler
  // `{ query, params, body }` alongside `homey` (the same seam `body` already
  // arrives on for ui_homes_save); `setup/settingsUiHomeScope.ts` owns the
  // complete classification of the raw bag, so this layer only forwards it.
  ui_devices: devicesRead,
  ui_plan: ({ homey, query }: ApiContext & { query?: unknown }) => getSettingsUiPlanPayload({ homey, query }),
  ui_power: powerRead,
  ui_device_diagnostics: ({ homey }: ApiContext) => getSettingsUiDeviceDiagnosticsPayload({ homey }),
  ui_device_log: ({ homey }: ApiContext) => getSettingsUiDeviceLogPayload({ homey }),
  ui_refresh_devices: ({ homey }: ApiContext) => refreshSettingsUiDevices({ homey }),
  ui_refresh_flow_conflicts: ({ homey }: ApiContext) => refreshSettingsUiFlowConflicts({ homey }),
  settings_ui_log: ({ homey, body }: ApiContext & { body?: unknown }) => logSettingsUiMessage({ homey, body }),
  ui_reset_power_stats: ({ homey }: ApiContext) => resetSettingsUiPowerStats({ homey }),
});

// The logging wrapper adds a Promise and forwards the query unchanged.
type DevicesRoute = {
  (context: ApiContext & { query?: undefined }): Promise<SettingsUiDevicesPayload>;
  (context: PreparationReadContext): Promise<PreparationPayload>;
  (context: StoredDeviceDataContext): Promise<SettingsUiStoredDeviceDataPayload>;
  (context: DevicesReadContext): Promise<
    SettingsUiDevicesPayload | PreparationPayload | SettingsUiStoredDeviceDataPayload
  >;
};

export const settingsUiCoreRoutes = coreRoutes as Omit<typeof coreRoutes, 'ui_devices'> & {
  ui_devices: DevicesRoute;
};
