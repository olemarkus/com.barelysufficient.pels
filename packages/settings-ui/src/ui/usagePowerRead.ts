import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import { classifyPowerReadingsFact } from '../../../shared-domain/src/powerReadingsBanner.ts';
import { resolveHomeScopedRead, type HomeScopedRead } from '../../../contracts/src/homeScopedRead.ts';
import { SETTINGS_UI_POWER_PATH } from '../../../contracts/src/settingsUi/paths.ts';
import { type SettingsUiPowerPayload } from '../../../contracts/src/settingsUi/power.ts';
import { getApiReadModel, hasCachedApiReadModel, homeScopedApiUri } from './homey.ts';
import { getHomeScope } from './homeScope.ts';
import { logSettingsError } from './logging.ts';
import { resolvePowerStatusRead } from './powerStatusRead.ts';
import { classifyCapacityPeak } from './capacityPeakRead.ts';
import { classifyCapacityScalarsRead } from './capacityScalarsRead.ts';
import { isUnknownRecord } from '../../../shared-domain/src/recordGuards.ts';

/**
 * The scope-following `ui_power` read (multi-home). Named for the Usage
 * surface that introduced it; the Overview's plan refresh reuses it
 * (`planRedesign.ts`) so both scope-aware surfaces share one discrimination.
 *
 * Main selection keeps the historical whole-home request byte for byte: the
 * BARE `/ui_power` URI and the same `apiCache` entry every existing
 * invalidation site sweeps. The untyped Homey callback answer must be a
 * complete unscoped power envelope before it is served; nullish, partial, or
 * scoped answers are unavailable rather than fabricated Main-home data.
 *
 * A selected meter area reads the `?homeId=` variant and MUST discriminate the
 * producer's `homeScope` before any flat field: the scoped endpoints answer
 * every non-serving case with the empty shape plus `unavailable`, so an
 * undiscriminated read would render fabricated zeros as that area's history.
 * `resolveHomeScopedRead` makes the flat fields unreachable until then, and
 * also verifies the resolved id IS the requested one — a misrouted payload
 * resolved for another home would otherwise render that home's figures under
 * this area's chip.
 *
 * BOTH branches own the complete classification of their read — a THROWN
 * fetch included (root AGENTS.md, "Validation belongs at the boundary").
 * Letting a rejection propagate would abort the caller's render pass before
 * the honest-state flip: an area→Main switch with a cold bare cache would
 * leave Main's chip sitting over the previous area's figures. A read that got
 * no answer is `failed`, apart from `unavailable`, which is an answer: figures
 * already on screen for the same home outlive the first, not the second.
 */
export type UsagePowerRead = HomeScopedRead<SettingsUiPowerPayload> | { readonly state: 'failed' };

const hasOwn = (value: Record<string, unknown>, key: string): boolean => (
  Object.prototype.hasOwnProperty.call(value, key)
);

/**
 * The Main power ENVELOPE, status member excluded: `status` is classified
 * per-member below (`resolvePowerStatusRead`), never envelope-rejected — an
 * unclassifiable status (a legacy raw blob across version skew, say) is the
 * seam's own `read_failed`, while the tracker beside it is perfectly valid
 * usage history the panel must keep serving. Only a malformed envelope itself
 * refuses the read.
 */
type MainPowerEnvelope = Omit<SettingsUiPowerPayload, 'status' | 'capacityPeak' | 'capacityScalars'>
  & { status: unknown; capacityPeak: unknown; capacityScalars: unknown };

const isMainPowerEnvelope = (value: unknown): value is MainPowerEnvelope => {
  if (!isUnknownRecord(value) || hasOwn(value, 'homeScope')) return false;
  if (!hasOwn(value, 'tracker') || !hasOwn(value, 'readings')) return false;
  if (!isUnknownRecord(value.tracker)) return false;
  if (classifyPowerReadingsFact(value.readings) === null) return false;
  return value.hasManagedSolarDevice === undefined || typeof value.hasManagedSolarDevice === 'boolean';
};

const resolveMainPowerRead = (value: unknown): HomeScopedRead<SettingsUiPowerPayload> => {
  if (!isMainPowerEnvelope(value)) return { state: 'unavailable' };
  // Each producer-resolved block is classified here, at the one transport
  // seam, so the served payload satisfies its contract rather than asserting it.
  return {
    state: 'served',
    payload: {
      ...value,
      status: resolvePowerStatusRead(value.status),
      capacityPeak: classifyCapacityPeak(value.capacityPeak),
      capacityScalars: classifyCapacityScalarsRead(value.capacityScalars),
    },
  };
};

/** Whether `readUsagePower` would answer from what the page already holds. */
export const isUsagePowerCached = (): boolean => (
  hasCachedApiReadModel(homeScopedApiUri(SETTINGS_UI_POWER_PATH, getHomeScope().selectedHomeId))
);

export const readUsagePower = async (): Promise<UsagePowerRead> => {
  const { selectedHomeId } = getHomeScope();
  if (selectedHomeId === MAIN_HOME_ID) {
    try {
      return resolveMainPowerRead(await getApiReadModel<unknown>(SETTINGS_UI_POWER_PATH));
    } catch (caught) {
      void logSettingsError('Failed to read the whole home\'s power data', caught, 'usagePowerRead');
      return { state: 'failed' };
    }
  }
  try {
    return resolveHomeScopedRead(
      await getApiReadModel<SettingsUiPowerPayload>(
        homeScopedApiUri(SETTINGS_UI_POWER_PATH, selectedHomeId),
      ),
      selectedHomeId,
    );
  } catch (caught) {
    void logSettingsError('Failed to read the meter area\'s power data', caught, 'usagePowerRead');
    return { state: 'failed' };
  }
};
