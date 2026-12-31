import type { DeviceDataHolder } from '../ports/deviceDataHolder';
import type { SettingsPort } from '../ports/homeyRuntime';
import { createSettingsHolder, perDeviceMap, type SettingsHolderPort } from '../utils/settingsHolder';
import {
  PRICE_MIN_DIFF_ORE,
  PRICE_OPTIMIZATION_ENABLED,
  PRICE_OPTIMIZATION_SETTINGS,
  PRICE_THRESHOLD_PERCENT,
} from '../utils/settingsKeys';
import type {
  PriceOptimizationConfig,
  PriceOptimizationConfigMapRead,
  PriceOptimizationSetupRead,
} from '../../packages/contracts/src/priceOptimizationSettings';
import {
  classifyPriceOptimizationConfigMap,
  encodePriceAdjustment,
  type PriceAdjustmentKind,
} from '../../packages/shared-domain/src/settings/priceOptimization';
import { isUnknownRecord } from '../../packages/shared-domain/src/recordGuards';

export type PriceOptimizationDeviceSettings = Record<string, PriceOptimizationConfig>;

/**
 * Domain-owned read boundary for the price-optimization *configuration* keys:
 * the global enabled toggle, the per-device cheap/expensive deltas, and the
 * threshold / min-diff scalars. Consumers depend on this type, never on
 * `homey.settings` — {@link createPriceOptimizationSettingsStore} below owns
 * the raw reads + normalization (guarding persisted garbage and applying
 * canonical defaults), so the coordinator only ever sees typed values.
 *
 * An unavailable persisted blob is named explicitly, letting the caller keep
 * its last-known-good map rather than dropping it (the historical
 * `loadPriceOptimizationSettings` semantics). The combined-prices *state* blob
 * is a separate seam and not owned here.
 */
export type PriceOptimizationSettingsStore = {
  isEnabled(): boolean;
  readDeviceSettings(): PriceOptimizationConfigMapRead;
  readSetup(): PriceOptimizationSetupRead;
  /**
   * Whether any device follows prices: Respond to prices on and Price on for
   * at least one device. A read that does not come back counts as yes, the
   * answer that keeps PELS from moving the price source by itself.
   */
  devicesFollowPrices(): boolean;
  getThresholdPercent(): number;
  getMinDiffOre(): number;
};

const DEFAULT_THRESHOLD_PERCENT = 25;
const DEFAULT_MIN_DIFF_ORE = 0;

const readNumberOrDefault = (value: unknown, fallback: number): number => (
  typeof value === 'number' && Number.isFinite(value) ? value : fallback
);

/**
 * The settings-backed {@link PriceOptimizationSettingsStore}: the sole owner of
 * the reads for the price-optimization configuration keys plus the validation
 * and defaults that snap persisted garbage to canonical values. It lives here
 * rather than in `setup/` because deciding that a non-finite `cheapDelta` is
 * garbage is a price-domain judgement, not wiring.
 */
export const createPriceOptimizationSettingsStore = (
  settings: SettingsPort,
): PriceOptimizationSettingsStore => ({
  isEnabled(): boolean {
    return settings.get(PRICE_OPTIMIZATION_ENABLED) !== false;
  },
  readDeviceSettings(): PriceOptimizationConfigMapRead {
    try {
      const raw = settings.get(PRICE_OPTIMIZATION_SETTINGS);
      if (raw === null || raw === undefined) {
        const keys = settings.getKeys();
        if (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string')
          || keys.includes(PRICE_OPTIMIZATION_SETTINGS)) return { state: 'unavailable' };
        return { state: 'resolved', settings: {} };
      }
      return classifyPriceOptimizationConfigMap(raw);
    } catch {
      return { state: 'unavailable' };
    }
  },
  readSetup(): PriceOptimizationSetupRead {
    try {
      const keys = settings.getKeys();
      const enabled = keys.includes(PRICE_OPTIMIZATION_ENABLED)
        ? settings.get(PRICE_OPTIMIZATION_ENABLED)
        : true;
      if (typeof enabled !== 'boolean') return { state: 'unavailable' };

      if (!keys.includes(PRICE_OPTIMIZATION_SETTINGS)) {
        return {
          state: 'resolved',
          setup: { enabled, configuredDeviceIds: [], solarSurplusDeviceIds: [] },
        };
      }

      const deviceSettings = classifyPriceOptimizationConfigMap(settings.get(PRICE_OPTIMIZATION_SETTINGS));
      if (deviceSettings.state === 'unavailable') return deviceSettings;
      const entries = Object.entries(deviceSettings.settings);
      return {
        state: 'resolved',
        setup: {
          enabled,
          configuredDeviceIds: entries
            .filter(([, config]) => config.priceConfigured)
            .map(([deviceId]) => deviceId),
          solarSurplusDeviceIds: entries
            .filter(([, config]) => config.surplusWilling === true)
            .map(([deviceId]) => deviceId),
        },
      };
    } catch {
      return { state: 'unavailable' };
    }
  },
  devicesFollowPrices(): boolean {
    try {
      if (settings.get(PRICE_OPTIMIZATION_ENABLED) === false) return false;
      const raw = settings.get(PRICE_OPTIMIZATION_SETTINGS);
      if (raw === null || raw === undefined) {
        return settings.getKeys().includes(PRICE_OPTIMIZATION_SETTINGS);
      }
      const read = classifyPriceOptimizationConfigMap(raw);
      return read.state === 'unavailable' || Object.values(read.settings).some((setting) => setting.enabled);
    } catch {
      return true;
    }
  },
  getThresholdPercent(): number {
    return readNumberOrDefault(settings.get(PRICE_THRESHOLD_PERCENT), DEFAULT_THRESHOLD_PERCENT);
  },
  getMinDiffOre(): number {
    return readNumberOrDefault(settings.get(PRICE_MIN_DIFF_ORE), DEFAULT_MIN_DIFF_ORE);
  },
});

export type DevicePriceAdjustmentWrite =
  | 'written' | 'unchanged' | 'out_of_range' | 'price_control_off' | 'unavailable';

/**
 * Saves one of a device's price adjustments, as the device's Price response
 * fields do, encoded by the key's shared owner (`encodePriceAdjustment`).
 *
 * Only while Price-based control is on for the device, which is when the
 * settings UI lets the owner edit these fields. A device with no price
 * settings at all is the same answer: creating an entry would also decide
 * whether price-based control is on, a different setting than this edit names.
 * Every other device's entry is written back exactly as it was read.
 */
export function writeDevicePriceAdjustment(
  settings: SettingsPort,
  deviceId: string,
  kind: PriceAdjustmentKind,
  sizeC: number,
): DevicePriceAdjustmentWrite {
  const encoded = encodePriceAdjustment(kind, sizeC);
  if (encoded === null) return 'out_of_range';
  let raw: unknown;
  try {
    raw = settings.get(PRICE_OPTIMIZATION_SETTINGS);
    if (raw === null || raw === undefined) {
      return settings.getKeys().includes(PRICE_OPTIMIZATION_SETTINGS) ? 'unavailable' : 'price_control_off';
    }
  } catch {
    return 'unavailable';
  }
  const read = classifyPriceOptimizationConfigMap(raw);
  if (read.state === 'unavailable' || !isUnknownRecord(raw)) return 'unavailable';
  const entry = raw[deviceId];
  if (!Object.hasOwn(read.settings, deviceId) || !isUnknownRecord(entry) || !read.settings[deviceId]?.enabled) {
    return 'price_control_off';
  }
  if (entry[encoded.field] === encoded.value) return 'unchanged';
  settings.set(PRICE_OPTIMIZATION_SETTINGS, { ...raw, [deviceId]: { ...entry, [encoded.field]: encoded.value } });
  return 'written';
}

/** The per-device price settings as clearable device data. */
export const createPriceOptimizationDataHolder = (settings: SettingsHolderPort): DeviceDataHolder => (
  createSettingsHolder(settings, PRICE_OPTIMIZATION_SETTINGS, perDeviceMap(
    (raw) => classifyPriceOptimizationConfigMap(raw).state === 'resolved',
  ))
);
