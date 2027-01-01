import { handleWidgetClientLog, type WidgetClientLogContext } from '../../_shared/widgetClientLogApi';
import { readPelsHost } from '../../../lib/app/pelsHost';
import { HEADROOM_WIDGET_COPY } from '../../../packages/shared-domain/src/headroomWidgetCopy';
import { buildHeadroomWidgetPayload } from './headroomWidgetPayload';
import type { HeadroomWidgetPayload } from './headroomWidgetTypes';

// The widget API handler runs app-side (like the settings-UI api handlers), so
// `homey.app` is the running PELS app.
type WidgetApiContext = {
  homey: {
    app: unknown;
  };
};

export const getHeadroom = async ({ homey }: WidgetApiContext): Promise<HeadroomWidgetPayload> => {
  const host = readPelsHost(homey);
  if (!host) return { state: 'empty', subtitle: HEADROOM_WIDGET_COPY.noDataSubtitle };
  return buildHeadroomWidgetPayload(host, Date.now());
};

export const logClientError = (context: WidgetClientLogContext): { ok: boolean } => (
  handleWidgetClientLog('headroom', context)
);
