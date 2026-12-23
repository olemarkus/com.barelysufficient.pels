import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';
import { readPelsHost } from '../../lib/app/pelsHost';
import { InverterClaimStore } from '../../lib/executor/inverterClaimStore';
import { normalizeError } from '../../lib/utils/errorUtils';
import { API_STARTING_MESSAGE, defineRoutes, type ApiContext } from './defineRoutes';

export const HOMEY_API_KEY_CLAIMS_UNREADABLE_MESSAGE
  = 'PELS could not check whether any batteries still need the key, so it was kept. Try again in a minute.';

export const HOMEY_API_KEY_INVERTER_HELD_MESSAGE
  = 'PELS kept the key because an inverter still needs it to get its earlier setting back. '
  + 'Turn off its switch under Avoid paying to export, wait a few minutes and try again.';
export const HOMEY_API_KEY_INVERTERS_UNREADABLE_MESSAGE
  = 'PELS could not check whether any inverters still need the key, so it was kept. Try again in a minute.';

/** A key Homey refuses can hand nothing back, so it never holds the removal. */
function assertNoInverterNeedsKey(homey: ApiContext['homey'], access: ReturnType<typeof chargingAccess>): void {
  if (access.status().state === 'permission_denied') return;
  const hold = new InverterClaimStore(homey.settings).zeroExportHold();
  if (hold === 'held') throw new Error(HOMEY_API_KEY_INVERTER_HELD_MESSAGE);
  if (hold === 'unreadable') throw new Error(HOMEY_API_KEY_INVERTERS_UNREADABLE_MESSAGE);
}

function chargingAccess(homey: ApiContext['homey']) {
  const transport = readPelsHost(homey)?.deviceManager;
  if (!transport) throw new Error(API_STARTING_MESSAGE);
  return transport.chargingAccess;
}

type AccessContext = ApiContext & { query?: unknown; body?: unknown };

const isDeyeAccess = (query: unknown): boolean => isUnknownRecord(query) && query.provider === 'deye';

function deyeDischargeHold(homey: ApiContext['homey']) {
  const hold = readPelsHost(homey)?.deyeDischargeHold;
  if (!hold) throw new Error(API_STARTING_MESSAGE);
  return hold;
}

export const chargingControlRoutes = defineRoutes({
  ui_charging_current: ({ homey }: ApiContext) => {
    const host = readPelsHost(homey);
    if (!host?.deviceManager) throw new Error(API_STARTING_MESSAGE);
    return host.readChargingCurrentForUi();
  },
  ui_charging_current_save: async (
    { homey, params, body }: ApiContext & { params: { deviceId: string }; body?: unknown },
  ) => {
    const host = readPelsHost(homey);
    if (!host?.deviceManager) throw new Error(API_STARTING_MESSAGE);
    await host.saveChargingCurrentForUi(params.deviceId, body);
    try {
      await host.refreshTargetDevicesSnapshot();
    } catch (error) {
      // The owner has committed the route and already gates commands and Flow
      // reports. A projection failure must not report that this save failed.
      host.getApiStructuredLogger()?.warn({
        event: 'charging_control_snapshot_refresh_failed', deviceId: params.deviceId, err: normalizeError(error),
      });
    }
  },
  ui_charging_access: ({ homey, query }: AccessContext) => (
    isDeyeAccess(query) ? deyeDischargeHold(homey).status() : chargingAccess(homey).status()
  ),
  ui_charging_access_check: ({ homey, body, query }: AccessContext) => {
    if (!isDeyeAccess(query)) return chargingAccess(homey).check();
    const hold = deyeDischargeHold(homey);
    if (!isUnknownRecord(body) || body.provider !== 'deye') return hold.status();
    if (body.action === 'disable') return hold.disable();
    if (body.action === 'acknowledge') return hold.acknowledge(body);
    return hold.status();
  },
  ui_charging_access_save: ({ homey, body, query }: AccessContext) => (
    isDeyeAccess(query) ? deyeDischargeHold(homey).save(body) : chargingAccess(homey).save(body)
  ),
  // PELS stops driving every battery that runs on the key before it goes
  // (`stopBeforeHomeyApiKeyRemoval`). An inverter it holds at zero export keeps
  // the key until its earlier setting is back.
  ui_charging_access_remove: async ({ homey, query }: AccessContext) => {
    if (isDeyeAccess(query)) return deyeDischargeHold(homey).status();
    const access = chargingAccess(homey);
    const batteryControl = readPelsHost(homey)?.batteryControl;
    if (!batteryControl) throw new Error(API_STARTING_MESSAGE);
    assertNoInverterNeedsKey(homey, access);
    const removal = await batteryControl.stopBeforeHomeyApiKeyRemoval(() => { access.remove(); });
    if (removal === 'claim_records_unreadable') throw new Error(HOMEY_API_KEY_CLAIMS_UNREADABLE_MESSAGE);
    return access.status();
  },
});
