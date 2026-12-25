import type { SettingsPort } from '../ports/homeyRuntime';
import {
  resolveSolarHouseReserveW, SOLAR_HOUSE_RESERVE_W,
} from '../../packages/shared-domain/src/settings/solarHouseReserve';

/**
 * What a home without a whole-home meter would draw from the grid before its
 * managed devices, kW: the power the owner keeps for the house, less what the
 * panels produce now. Negative while there is solar to spare. The planner adds
 * its devices' own draw and a home battery's measured charge. An estimate for
 * the surplus allocator only, never recorded or shown as a meter reading.
 *
 * `generationW` is the observer's fresh production reading, `undefined` when
 * there is none. That counts as no production, so no device starts on a guess.
 */
export function estimateNetBeforeDevicesKw(
  settings: Pick<SettingsPort, 'get'>, generationW: number | undefined,
): number {
  return (resolveSolarHouseReserveW(settings.get(SOLAR_HOUSE_RESERVE_W)) - (generationW ?? 0)) / 1000;
}
