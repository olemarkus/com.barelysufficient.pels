import type { MdFilledSelect } from '@material/web/select/filled-select.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DevicePowerSetupEntry, DevicePowerSetupRead } from '../../contracts/src/settingsUi/devices.ts';
import { DEVICE_TEMPERATURE_SOURCES } from '../../shared-domain/src/settings/settingsKeys.ts';
import {
  renderDeviceTemperatureSetup, temperatureSourceHelp, withTemperatureSource,
} from '../src/ui/deviceTemperatureSetup.ts';

const write = vi.hoisted(() => vi.fn());
vi.mock('../src/ui/deviceDetail/settingsWrite.ts', () => ({ writeFreshSetting: write }));

const entry = (overrides: Partial<DevicePowerSetupEntry> = {}): DevicePowerSetupEntry => ({
  id: 'relay', name: 'Panel heater', homeId: 'main', configured: true, sourceId: null, sourceReady: true,
  usedBy: null, acceptsMeteringSocket: true, temperatureSource: { sourceId: null, usedAsSensor: false },
  ...overrides,
});

const sensors = [
  { id: 'aqara', name: 'WC sensor', available: true, temperatureC: 21.5 },
  { id: 'netatmo', name: 'Living room', available: false, temperatureC: 20 },
];

const setup = (overrides?: Partial<DevicePowerSetupEntry>): DevicePowerSetupRead => ({
  devices: [entry(overrides)],
  waitingForValue: [], meteringSockets: [],
  temperatureSensorsByHome: {
    main: [{ id: 'relay', name: 'Self', available: true, temperatureC: 21 }, ...sensors],
    other: [{ id: 'other-sensor', name: 'Another home', available: true, temperatureC: 20 }],
  },
});

const control = <T extends HTMLElement>(suffix = ''): T => {
  const element = document.getElementById(`device-detail-temperature-source${suffix}`);
  if (!element) throw new Error(`missing ${suffix}`);
  return element as T;
};

describe('room temperature sensor field', () => {
  beforeEach(() => {
    vi.resetModules();
    write.mockReset();
    document.body.innerHTML = `
      <div id="device-detail-temperature-source-field" hidden>
        <md-filled-select id="device-detail-temperature-source"></md-filled-select>
        <small id="device-detail-temperature-source-help"></small>
        <md-filled-tonal-button id="device-detail-temperature-source-save"></md-filled-tonal-button>
      </div>`;
  });

  it('says what choosing a sensor does, and what an unavailable one means', () => {
    expect(temperatureSourceHelp(undefined, '')).toContain('run this device as a thermostat');
    expect(temperatureSourceHelp(sensors[0], 'aqara')).toBe(
      'PELS turns the device on below the target temperature and off at it, using WC sensor.',
    );
    expect(temperatureSourceHelp(sensors[1], 'netatmo')).toBe(
      'Living room is unavailable. PELS keeps the device off until it reports again.',
    );
  });

  it('sets and clears one device\'s sensor without touching the others', () => {
    expect(withTemperatureSource({ other: 'aqara' }, 'relay', 'aqara')).toEqual({ other: 'aqara', relay: 'aqara' });
    expect(withTemperatureSource({ other: 'aqara', relay: 'aqara' }, 'relay', '')).toEqual({ other: 'aqara' });
    expect(() => withTemperatureSource({ aqara: 'x' }, 'relay', 'aqara')).toThrow();
  });

  it('is hidden for a device that is not offered a sensor', () => {
    renderDeviceTemperatureSetup('relay', () => setup({ temperatureSource: undefined }), async () => undefined);
    expect(control('-field').hidden).toBe(true);
  });

  it.each(['main', 'constructor', null])('keeps a saved sensor from another home visible only as missing (%s)', (homeId) => {
    renderDeviceTemperatureSetup('relay', () => setup({ homeId, temperatureSource: { sourceId: 'other-sensor', usedAsSensor: false } }),
      async () => undefined);
    const options = Array.from(control().querySelectorAll('md-select-option')).map((option) => option.textContent);
    expect(options).toEqual(homeId === 'main'
      ? ['None', 'WC sensor (21.5 °C)', 'Living room (unavailable)', 'Sensor no longer in Homey']
      : ['None', 'Sensor no longer in Homey']);
    expect(control('-help').textContent).toContain('The chosen sensor is no longer in Homey');
  });

  it('lists the sensors with their reading and saves the chosen one', async () => {
    const refresh = vi.fn(async () => undefined);
    write.mockImplementation(async ({ mutate }: { mutate: (current: object) => object }) => mutate({}));
    renderDeviceTemperatureSetup('relay', () => setup(), refresh);
    expect(control('-field').hidden).toBe(false);
    const options = Array.from(control().querySelectorAll('md-select-option')).map((option) => option.textContent);
    expect(options).toEqual(['None', 'WC sensor (21.5 °C)', 'Living room (unavailable)']);
    const save = control<HTMLElement & { disabled: boolean }>('-save');
    expect(save.disabled).toBe(true);
    const select = control<MdFilledSelect>();
    select.value = 'aqara';
    select.dispatchEvent(new Event('change'));
    expect(save.disabled).toBe(false);
    save.click();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ key: DEVICE_TEMPERATURE_SOURCES }));
    expect(await write.mock.results[0]?.value).toEqual({ relay: 'aqara' });
  });

  it('drops a device Homey no longer has that ran on the device now getting a sensor', async () => {
    const saved: object[] = [];
    write.mockImplementation(async ({ mutate }: { mutate: (current: object) => object }) => {
      saved.push(mutate({ gone: 'relay', other: 'netatmo' }));
      return true;
    });
    renderDeviceTemperatureSetup('relay', () => setup(), async () => undefined);
    const select = control<MdFilledSelect>();
    select.value = 'aqara';
    select.dispatchEvent(new Event('change'));
    control('-save').click();
    await vi.waitFor(() => expect(saved).toEqual([{ other: 'netatmo', relay: 'aqara' }]));
  });
});
