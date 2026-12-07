import { readPelsHost } from '../../lib/app/pelsHost';
import { API_STARTING_MESSAGE, defineRoutes, type ApiContext } from './defineRoutes';

/**
 * A settings page from before battery recovery was retired may still post
 * here: PELS stops driving the named battery and drops its claim record,
 * writing nothing. The route stays so the app's API is unchanged.
 */
export const batteryRecoveryRoutes = defineRoutes({
  ui_battery_recovery: ({ homey, params }: ApiContext & { params: { deviceId: string }; body?: unknown }) => {
    const battery = readPelsHost(homey)?.batteryControl;
    if (!battery) throw new Error(API_STARTING_MESSAGE);
    return battery.dropClaim(params.deviceId);
  },
});
