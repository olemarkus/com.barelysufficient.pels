import type { DevicePowerSetupEntry } from '../../../contracts/src/settingsUi/devices.ts';
import { DEVICE_TEMPERATURE_SOURCES } from '../../../shared-domain/src/settings/settingsKeys.ts';
import {
  readDeviceTemperatureSources, type DeviceTemperatureSources,
} from '../../../shared-domain/src/settings/deviceTemperatureSources.ts';
import { formatDisplayDeviceName } from '../../../shared-domain/src/displayDeviceName.ts';
import { createSelectOption } from './materialSelectOption.ts';
import { getHomeyTimezone } from './homey.ts';
import { writeFreshSetting } from './deviceDetail/settingsWrite.ts';

// The room sensor field under Room sensor: an on/off device with no
// setpoint of its own can be run by PELS as a thermostat on another device's
// temperature reading.

const NONE = 'pels-no-sensor';
type Select = HTMLElement & { value: string; disabled: boolean };
type Button = HTMLElement & { disabled: boolean };

const formatTemperature = (value: number): string => `${value.toLocaleString(undefined, {
  minimumFractionDigits: 1, maximumFractionDigits: 1,
})} °C`;

type Sensor = NonNullable<DevicePowerSetupEntry['temperatureSource']>['sensors'][number];

const sensorLabel = (sensor: Sensor): string => {
  const name = formatDisplayDeviceName(sensor.name);
  if (!sensor.available) return `${name} (unavailable)`;
  return `${name} (${formatTemperature(sensor.temperatureC)})`;
};

/** What the field says under the chosen sensor. */
export function temperatureSourceHelp(entry: DevicePowerSetupEntry, selected: string): string {
  if (!selected) {
    return 'Choose a sensor to let PELS run this device as a thermostat. It turns the device on below the target '
      + 'temperature and off at it.';
  }
  const sensor = entry.temperatureSource?.sensors.find(({ id }) => id === selected);
  if (!sensor) return 'The chosen sensor is no longer in Homey. PELS keeps the device off. Choose another sensor.';
  const name = formatDisplayDeviceName(sensor.name);
  if (!sensor.available) return `${name} is unavailable. PELS keeps the device off until it reports again.`;
  const action = `PELS turns the device on below the target temperature and off at it, using ${name}.`;
  if (sensor.temperatureChangedAtMs === undefined) return action;
  try {
    const changed = new Intl.DateTimeFormat('en-GB', {
      timeZone: getHomeyTimezone(),
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(sensor.temperatureChangedAtMs);
    return `${action} Temperature last changed on ${changed}.`;
  } catch (error) {
    if (error instanceof RangeError) return action;
    throw error;
  }
}

/** The saved map with `deviceId` set to `sensorId`, or its entry removed for none. */
export function withTemperatureSource(
  current: DeviceTemperatureSources, deviceId: string, sensorId: string,
): DeviceTemperatureSources {
  const rest = Object.fromEntries(Object.entries(current).filter(([id]) => id !== deviceId));
  const next = sensorId ? { ...rest, [deviceId]: sensorId } : rest;
  const valid = readDeviceTemperatureSources(next);
  if (!valid) throw new Error('This sensor cannot be used for this device.');
  return valid;
}

class TemperatureSourceForm {
  private deviceId = '';
  private draft: string | undefined;
  private saving = false;
  private renderedOptions = '';

  constructor(
    readonly root: HTMLElement,
    private readonly select: Select,
    private readonly help: HTMLElement,
    private readonly save: Button,
    private readonly readEntry: (id: string) => DevicePowerSetupEntry | undefined,
    private readonly refresh: () => Promise<unknown>,
  ) {
    select.addEventListener('change', () => {
      this.draft = select.value === NONE ? '' : select.value;
      this.render();
    });
    save.addEventListener('click', () => { void this.submit(); });
  }

  show(deviceId: string | undefined): void {
    if (deviceId !== this.deviceId && !this.saving) {
      this.deviceId = deviceId ?? '';
      this.draft = undefined;
    }
    this.render();
  }

  render(): void {
    const entry = this.readEntry(this.deviceId);
    this.root.hidden = !entry?.temperatureSource;
    // The field is all its section holds.
    const section = this.root.closest<HTMLElement>('section');
    if (section) section.hidden = this.root.hidden;
    if (!entry?.temperatureSource) return;
    const accepted = entry.temperatureSource.sourceId ?? '';
    const selected = this.draft ?? accepted;
    const options = [
      { value: NONE, label: 'None' },
      ...entry.temperatureSource.sensors.map((sensor) => ({ value: sensor.id, label: sensorLabel(sensor) })),
      ...(selected && !entry.temperatureSource.sensors.some(({ id }) => id === selected)
        ? [{ value: selected, label: 'Sensor no longer in Homey' }] : []),
    ];
    const signature = JSON.stringify(options);
    if (signature !== this.renderedOptions) {
      this.select.replaceChildren(...options.map(({ value, label }) => createSelectOption(value, label)));
      this.renderedOptions = signature;
    }
    const value = selected || NONE;
    if (this.select.value !== value) this.select.value = value;
    this.select.disabled = this.saving;
    this.help.textContent = temperatureSourceHelp(entry, selected);
    this.save.disabled = this.saving || selected === accepted;
  }

  private async submit(): Promise<void> {
    const entry = this.readEntry(this.deviceId);
    if (!entry || this.saving || this.draft === undefined) return;
    const deviceId = entry.id;
    const sensorId = this.draft;
    this.saving = true;
    this.render();
    try {
      const saved = await writeFreshSetting<DeviceTemperatureSources>({
        key: DEVICE_TEMPERATURE_SOURCES,
        context: 'device setup',
        logMessage: 'Failed to save the room temperature sensor',
        toastMessage: 'Could not save the room temperature sensor.',
        fallbackValue: {},
        readFresh: readDeviceTemperatureSources,
        mutate: (current) => withTemperatureSource(current, deviceId, sensorId),
      });
      if (saved) await this.refresh();
      if (saved && this.deviceId === deviceId) this.draft = undefined;
    } finally {
      this.saving = false;
      this.render();
    }
  }
}

let form: TemperatureSourceForm | undefined;

function formFor(
  readEntry: (id: string) => DevicePowerSetupEntry | undefined, refresh: () => Promise<unknown>,
): TemperatureSourceForm | undefined {
  if (form?.root.isConnected) return form;
  const root = document.getElementById('device-detail-temperature-source-field');
  const select = document.getElementById('device-detail-temperature-source') as Select | null;
  const help = document.getElementById('device-detail-temperature-source-help');
  const save = document.getElementById('device-detail-temperature-source-save') as Button | null;
  if (!root || !select || !help || !save) return undefined;
  form = new TemperatureSourceForm(root, select, help, save, readEntry, refresh);
  return form;
}

/** Show the room sensor field for the device whose page is open. */
export function renderDeviceTemperatureSetup(
  deviceId: string | undefined,
  readEntry: (id: string) => DevicePowerSetupEntry | undefined,
  refresh: () => Promise<unknown>,
): void {
  formFor(readEntry, refresh)?.show(deviceId);
}

/** Re-render after the setup read changed. */
export function refreshDeviceTemperatureSetup(): void {
  form?.render();
}
