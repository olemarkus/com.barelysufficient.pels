/**
 * Turn figures typed in the settings UI ("Power when running") into
 * last-resort grants, once per boot.
 *
 * An on/off device's power comes from its meter, a metering socket or Homey
 * Energy, and an unmetered relay is a last-resort relay or not limited
 * (`notes/device-power-sources.md`). A typed figure on a relay PELS limits and
 * cannot measure becomes that relay's last-resort maximum. A typed figure
 * counts only on a device without on/off control that has a power reading
 * (`devicePowerEstimate.ts`); every other one is left in storage, so a
 * downgrade reads it again.
 *
 * Cheap by design: one pass over the typed figures (none on most installs),
 * reading only the device setup PELS already holds, and writing only when
 * something converts. Nothing is kept between boots: a figure that could not be
 * converted stays where it was, and the next boot looks again.
 */
import type { DevicePowerSetupEntry } from '../../packages/contracts/src/settingsUi/devices';
import type { DeviceExpectedPowerOverrides } from '../../packages/contracts/src/types';
import { isLastResortMaximumW, type LastResortDevices }
  from '../../packages/shared-domain/src/settings/lastResortDevices';
import type { DeviceControlSettings } from './deviceControlSettings';

/** The device-control facts the conversion reads. */
export type TypedPowerFigureConversionControl = Pick<
  DeviceControlSettings, 'managedDevices' | 'controllableDevices' | 'lastResortDevices'
>;

/**
 * The last-resort maximum each convertible typed figure becomes: a typed (not
 * Flow-set) figure on a managed device with power limiting on, whose setup
 * offers last resort without a meter (no reading, a usable switch, no socket).
 */
export function resolveTypedPowerFigureGrants(
  overrides: DeviceExpectedPowerOverrides,
  setupEntries: readonly DevicePowerSetupEntry[],
  control: TypedPowerFigureConversionControl,
): LastResortDevices {
  const entries = new Map(setupEntries.map((entry) => [entry.id, entry]));
  return Object.fromEntries(Object.entries(overrides).flatMap(([deviceId, override]) => {
    if (override.origin === 'flow') return [];
    const entry = entries.get(deviceId);
    const maximumW = Math.round(override.kw * 1000);
    const convertible = entry?.lastResortAvailable === true && !entry.sourceId && !entry.usedBy
      && control.managedDevices[deviceId] === true && control.controllableDevices[deviceId] === true
      && isLastResortMaximumW(maximumW);
    if (!convertible) return [];
    // An existing grant keeps its own maximum; the typed figure is only removed.
    return [[deviceId, control.lastResortDevices[deviceId] ?? maximumW]];
  }));
}

/** Whether any figure in the record was typed rather than set by a Flow. */
export const hasTypedPowerFigures = (overrides: DeviceExpectedPowerOverrides): boolean => (
  Object.values(overrides).some((override) => override.origin !== 'flow')
);
