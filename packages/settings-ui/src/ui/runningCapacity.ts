import type { SettingsUiPowerPayload } from '../../../contracts/src/settingsUi/power.ts';
import { commitCapacityScalars, syncDryRunBannerVisibility } from './capacity.ts';
import { classifyCapacityScalarsRead } from './capacityScalarsRead.ts';

/**
 * The capacity block the running app reports with the bootstrap, so the first
 * page says whether PELS is simulating. `loadCapacitySettings` follows with the
 * saved one.
 */
export const acceptRunningCapacity = (power: SettingsUiPowerPayload | undefined): void => {
  const running = classifyCapacityScalarsRead(power?.capacityScalars);
  if (running.state !== 'resolved') return;
  commitCapacityScalars(running.scalars);
  syncDryRunBannerVisibility();
};
