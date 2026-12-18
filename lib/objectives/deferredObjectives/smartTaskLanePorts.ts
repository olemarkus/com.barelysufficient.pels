import { isKnownTimeZone } from '../../../packages/shared-domain/src/utils/dateUtils';

export type TaskClock = { getTimezone?: () => string };

/** Read the Homey clock only when a request needs a local time. */
export function readTaskTimeZone(clock: TaskClock | undefined): string | null {
  try {
    const zone = clock?.getTimezone?.();
    return typeof zone === 'string' && zone.length > 0 && isKnownTimeZone(zone) ? zone : null;
  } catch {
    return null;
  }
}

/** Request-boundary ports shared by create, edit and widget lanes. A missing
 * app during startup is an unavailable request, never an invalid candidate. */
export type SmartTaskLanePorts<Host> = {
  host: Host | null;
  clock: TaskClock | undefined;
};
