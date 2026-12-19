import { getLogger } from '../logging/logger';
import { normalizeError } from '../utils/errorUtils';
import type { CurrentPriceSample } from './priceLevelUtils';

const logger = getLogger('price/levels');
type Listener = (sample: CurrentPriceSample) => void;

/**
 * Main's last successful price-clock read, shared by every Insights device.
 * Before the first read there is nothing to replay. UNKNOWN is a resolved
 * gap in the series and must reach both early and late subscribers.
 */
export class CurrentPriceLevels {
  private latest?: CurrentPriceSample;
  private readonly listeners = new Set<Listener>();

  read(): CurrentPriceSample | undefined {
    return this.latest;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    if (this.latest !== undefined) this.notify(listener, this.latest);
    return () => { this.listeners.delete(listener); };
  }

  publish(sample: CurrentPriceSample): void {
    this.latest = sample;
    for (const listener of this.listeners) this.notify(listener, sample);
  }

  private notify(listener: Listener, sample: CurrentPriceSample): void {
    try {
      listener(sample);
    } catch (error) {
      logger.warn({ event: 'price_level_listener_failed', err: normalizeError(error) });
    }
  }
}

/** A driver can start before the price coordinator or outlive the app. */
export function currentPriceLevelsOf(app: unknown): Pick<CurrentPriceLevels, 'subscribe' | 'read'> | null {
  if (!app || typeof app !== 'object' || !('currentPriceLevels' in app)) return null;
  const source = app.currentPriceLevels;
  return source instanceof CurrentPriceLevels ? source : null;
}
