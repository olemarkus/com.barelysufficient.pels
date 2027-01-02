import type { DeviceExpectedPowerOverrides } from '../../packages/contracts/src/types';
import type { ExpectedPowerOverridesRead } from './devicePowerPeak';

/**
 * The settings-persisted device state this layer owns, as the two calls that
 * touch it. The learned peaks live in the userdata store instead
 * (`lib/device/learnedPowerPeakStore.ts`).
 *
 * `SettingsRepository` (`setup/settingsRepository.ts`) implements this on top
 * of `homey.settings` and structurally satisfies it; the port is declared here
 * because the values are the device layer's, and because a domain module may
 * not name a type from `setup/` (`no-lib-to-setup`).
 *
 * Every read distinguishes resolved state, including genuinely empty records,
 * from unavailable settings. An unavailable read leaves accepted state intact.
 */
export type DevicePersistencePort = {
  loadExpectedPowerOverrides(): ExpectedPowerOverridesRead;
  saveExpectedPowerOverrides(overrides: DeviceExpectedPowerOverrides): void;
};
