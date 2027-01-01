import { layoutMeter } from '../../../../packages/shared-domain/src/meterLayout';
import type { HeadroomWidgetReadyPayload } from '../headroomWidgetTypes';

// Design-preview payloads for the `?preview=1` path, selected by `?state=`.
// They follow what the payload builder returns for each kind of answer.
export const PREVIEW_HEADROOM_PAYLOADS = {
  available: {
    state: 'ready',
    figure: '3.2',
    unit: 'kW now',
    limit: 'Reduces near 7.0 kW',
    meter: layoutMeter({ value: 3.2, limit: 7 }),
    line: '3.8 kW available',
    alarming: false,
    priceChip: { label: 'Price low', tone: 'ok' },
    stale: false,
  },
  holding: {
    state: 'ready',
    figure: '7.1',
    unit: 'kW now',
    limit: 'Reduces near 7.0 kW',
    meter: layoutMeter({ value: 7.1, limit: 7 }),
    line: 'Holding back 2 devices',
    alarming: false,
    priceChip: { label: 'Price high', tone: 'warn' },
    stale: false,
  },
  phase: {
    state: 'ready',
    figure: '24',
    unit: 'A on L1',
    limit: 'Main fuse 25 A',
    meter: layoutMeter({ value: 24, limit: 25 }),
    line: 'Holding back 1 device',
    alarming: false,
    priceChip: null,
    stale: false,
  },
  over: {
    state: 'ready',
    figure: '12.4',
    unit: 'kWh expected',
    limit: 'Target 10.0 kWh',
    meter: layoutMeter({ value: 12.4, limit: 10, alarming: true }),
    line: 'Heading over your target',
    alarming: true,
    priceChip: { label: 'Price high', tone: 'warn' },
    stale: false,
  },
  stale: {
    state: 'ready',
    figure: '3.2',
    unit: 'kW now',
    limit: 'Reduces near 7.0 kW',
    meter: layoutMeter({ value: 3.2, limit: 7 }),
    line: 'No recent power reading',
    alarming: false,
    priceChip: null,
    stale: true,
  },
} satisfies Record<string, HeadroomWidgetReadyPayload>;

const isPreviewState = (state: string | null): state is keyof typeof PREVIEW_HEADROOM_PAYLOADS => (
  state !== null && Object.prototype.hasOwnProperty.call(PREVIEW_HEADROOM_PAYLOADS, state)
);

export const resolveHeadroomPreviewPayload = (state: string | null): HeadroomWidgetReadyPayload => (
  PREVIEW_HEADROOM_PAYLOADS[isPreviewState(state) ? state : 'available']
);
