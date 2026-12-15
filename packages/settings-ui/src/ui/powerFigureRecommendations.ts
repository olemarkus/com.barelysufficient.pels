import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { supportsTemperatureDevice, type SettingsUiDeviceDetailItem } from './deviceUtils.ts';
import type { SetupRecommendation } from './recommendationsModel.ts';
import { resolveUnreadPowerNeed } from './devicePowerNeed.ts';

/** A power figure as the owner reads it: watts below 1 kW, else kW to one decimal. */
const formatPowerFigure = (kw: number): string => (
  kw < 1 ? `${Math.round(kw * 100) * 10} W` : `${kw.toFixed(1)} kW`
);

/**
 * A device PELS sees draw well above the figure it plans it with
 * (`powerFigureCheck`, `lib/device/powerFigureCheck.ts`). PELS sets that figure
 * aside each time it turns the device back on, so a low one lets a restore run
 * the home past its limit. The owner may know better, so this asks: dismissing
 * it says the figure is right. Its version is that figure in 100 W steps, so
 * a dismissal holds while the figure stands, however the measured median
 * moves between switch-offs, and it returns once the figure changes. The caller passes
 * managed devices only.
 */
export const resolvePowerFigureRecommendations = (
  devices: readonly SettingsUiDeviceDetailItem[],
): SetupRecommendation[] => devices.flatMap((device): SetupRecommendation[] => {
  const check = device.powerFigureCheck;
  if (!check) return [];
  const name = formatDisplayDeviceName(device.name);
  const measuredKw = Math.round(check.measuredKw * 10) / 10;
  const measured = formatPowerFigure(measuredKw);
  const figure = formatPowerFigure(check.figureKw);
  const base = {
    id: `power-figure:${encodeURIComponent(device.id)}`,
    version: Math.max(1, Math.round(check.figureKw * 10)),
    category: 'recommendation',
    title: `Check the power for ${name}`,
  } as const;
  const openPower = {
    actionLabel: 'Open device',
    target: { kind: 'device', deviceId: device.id, focus: 'power' },
  } as const;
  const seen = `PELS has often seen about ${measured} leave your home when it turned ${name} off`;
  const checkFirst = 'Other devices can add to that drop, so check the figure before';
  const dismiss = `If ${figure} is right, dismiss this.`;
  switch (check.figure) {
    case 'flow':
      return [{
        ...base,
        ...openPower,
        body: `${seen}, but a Flow sets its figure to ${figure}. ${checkFirst} changing it in that Flow. ${dismiss}`,
      }];
    case 'load_setting':
      return [{
        ...base,
        ...openPower,
        body: `${seen}, but its own settings in Homey say ${figure}. ${checkFirst} `
          + `correcting that setting in Homey. ${dismiss}`,
      }];
    case 'homey_energy':
      return [{
        ...base,
        ...openPower,
        body: `${seen}, but Homey Energy says ${figure}. ${checkFirst} `
          + `changing “Energy used when on” for it in Homey. ${dismiss}`,
      }];
    case 'device_reading':
      return [{
        ...base,
        ...openPower,
        body: `${name} reports ${figure} while it runs, but your home has often dropped about `
          + `${measured} when PELS turned it off. Other devices can add to that drop, but `
          + `${name}’s reading may also be low, for example from how it is wired, `
          + `or come from a power setting in its app. ${dismiss}`,
      }];
    // A default figure is either a device still learning its running power, which
    // needs nothing, or one without a reading, which the Maximum power
    // recommendation or its card already covers.
    case 'default':
      return [];
    case 'highest_level':
      return [{
        ...base,
        body: `${name} has drawn up to ${measured}, but its highest level is ${figure}, so PELS sets too little `
          + 'aside each time it turns it back on.'
          + (supportsTemperatureDevice(device) ? ' Without levels, PELS controls it by its temperature.' : '')
          + ` ${dismiss}`,
        actionLabel: 'Review levels',
        target: { kind: 'device', deviceId: device.id, focus: 'levels' },
      }];
    default:
      return [];
  }
});

/**
 * A device the owner asked PELS to limit that has no power reading and no
 * Maximum power yet: last resort is how PELS can limit it, and its card says
 * the same. Dismissible, since leaving it unlimited is the owner's call.
 */
export const resolveLastResortMaximumRecommendations = (
  devices: readonly SettingsUiDeviceDetailItem[],
): SetupRecommendation[] => devices.flatMap((device): SetupRecommendation[] => {
  if (resolveUnreadPowerNeed(device) !== 'maximum_power') return [];
  const name = formatDisplayDeviceName(device.name);
  return [{
    id: `last-resort-maximum:${encodeURIComponent(device.id)}`,
    version: 1,
    category: 'recommendation',
    title: `Set a Maximum power for ${name}`,
    body: 'PELS has no power reading for it. Enter a Maximum power under Power so PELS can limit it as a last resort.',
    actionLabel: 'Open device',
    target: { kind: 'device', deviceId: device.id, focus: 'power' },
  }];
});
