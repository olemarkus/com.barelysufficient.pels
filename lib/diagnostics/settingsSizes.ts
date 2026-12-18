import { compareTextByCodeUnits } from '../../packages/shared-domain/src/textOrder';
/** The app's settings as Homey holds them, read for their size only. */
export type SettingsSizeSource = {
  getKeys(): string[];
  get(key: string): unknown;
};

export type SettingsSizes = {
  keys: number;
  /** All values as JSON. */
  bytes: number;
  /** The largest values, largest first. */
  largest: Array<{ key: string; bytes: number }>;
};

const LARGEST_KEYS = 12;

const jsonBytes = (value: unknown): number => {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json);
};

/**
 * How much the app's settings hold. Homey keeps every setting in the app's
 * memory and copies a value on each read, so a large key costs heap twice.
 */
export const readSettingsSizes = (settings: SettingsSizeSource): SettingsSizes => {
  const sizes = settings.getKeys().map((key) => ({ key, bytes: jsonBytes(settings.get(key)) }))
    .sort((left, right) => right.bytes - left.bytes || compareTextByCodeUnits(left.key, right.key));
  return {
    keys: sizes.length,
    bytes: sizes.reduce((total, entry) => total + entry.bytes, 0),
    largest: sizes.slice(0, LARGEST_KEYS),
  };
};
