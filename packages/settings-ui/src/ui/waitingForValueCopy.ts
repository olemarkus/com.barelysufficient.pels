import type { DeviceWaitingForValue, MissingControlValue } from '../../../contracts/src/settingsUi/devices.ts';

/** Where a device stands whose controls hold no usable value in Homey. */
export const NO_VALUE_YET = 'No value in Homey yet';

const VALUE_LABELS: Record<MissingControlValue, string> = {
  on_off: 'on/off state',
  charging: 'charging state',
  target_temperature: 'target temperature',
  temperature: 'measured temperature',
  thermostat_mode: 'thermostat mode',
};

const VALUE_STEPS: Record<MissingControlValue, string> = {
  on_off: 'Turn it on or off once in Homey.',
  charging: 'Start or stop charging once in Homey.',
  target_temperature: 'Set its target temperature once in Homey.',
  temperature: 'Its app or a Flow has to report a temperature.',
  thermostat_mode: 'Choose its mode once in Homey.',
};

const joinLabels = (labels: readonly string[]): string => (
  labels.length < 2 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`
);

/** Why PELS cannot use the device yet, and what gives it a value. */
export const waitingForValueReason = (
  { available, missing }: Pick<DeviceWaitingForValue, 'available' | 'missing'>,
): string => {
  const cause = `Homey has no usable ${joinLabels(missing.map((value) => VALUE_LABELS[value]))} for this device.`;
  if (!available) return `${cause} Homey reports it as unavailable, so check it in Homey first.`;
  return [cause, ...missing.map((value) => VALUE_STEPS[value]), 'Then select Refresh devices.'].join(' ');
};
