import { handleWidgetClientLog, type WidgetClientLogContext } from '../../_shared/widgetClientLogApi';
import type { StarvationRescueHostApi } from '../../../packages/contracts/src/widgetHostApi';
import { confirmRescue, previewRescue } from '../../../lib/objectives/deferredObjectives/starvationRescueRequests';
import { buildStarvationRescueDevicesPayload } from './starvationRescueWidgetPayload';
import type {
  StarvationRescueCreateResponse,
  StarvationRescuePreviewResponse,
} from './starvationRescueWidgetTypes';

type WidgetApiContext = {
  homey: {
    app?: StarvationRescueHostApi;
    clock?: { getTimezone?: () => string };
  };
};

type WidgetApiBody = { body?: unknown };

export const getStarvationRescueDevices = async (
  { homey }: WidgetApiContext,
): Promise<ReturnType<typeof buildStarvationRescueDevicesPayload>> => {
  const devices = typeof homey.app?.getStarvedRescueDevices === 'function'
    ? homey.app.getStarvedRescueDevices()
    : null;
  const notListed = typeof homey.app?.getLimitedNotListedDevices === 'function'
    ? homey.app.getLimitedNotListedDevices()
    : null;
  return buildStarvationRescueDevicesPayload({ devices, notListed });
};

export const previewStarvationRescue = async (
  { homey, body }: WidgetApiContext & WidgetApiBody,
): Promise<StarvationRescuePreviewResponse> => previewRescue({ host: homey.app ?? null, clock: homey.clock }, body);

export const createStarvationRescue = async (
  { homey, body }: WidgetApiContext & WidgetApiBody,
): Promise<StarvationRescueCreateResponse> => confirmRescue(homey.app ?? null, body);

export const logClientError = (context: WidgetClientLogContext): { ok: boolean } => (
  handleWidgetClientLog('starvation_rescue', context)
);
