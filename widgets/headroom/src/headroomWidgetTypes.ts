import type { MeterLayout } from '../../../packages/shared-domain/src/meterLayout';

export type HeadroomWidgetPriceChip = { label: string; tone: 'ok' | 'warn' };

/** Everything the tile prints, resolved by the payload builder. */
export type HeadroomWidgetReadyPayload = {
  state: 'ready';
  /** The gauge's figure and what it is: `4.2` and `kW now`. */
  figure: string;
  unit: string;
  /** The limit the figure is drawn against; `null` while none applies. */
  limit: string | null;
  meter: MeterLayout | null;
  line: string;
  /** The Overview hero's alarm: a limit is exceeded and the owner is needed. */
  alarming: boolean;
  priceChip: HeadroomWidgetPriceChip | null;
  /** The reading is old: the figures are the last known ones. */
  stale: boolean;
};

export type HeadroomWidgetEmptyPayload = {
  state: 'empty';
  subtitle: string;
};

export type HeadroomWidgetPayload = HeadroomWidgetReadyPayload | HeadroomWidgetEmptyPayload;
