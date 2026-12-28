import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices.ts';
import type { PowerFigureCheck } from '../../contracts/src/powerFigureCheck.ts';
import {
  resolveLastResortMaximumRecommendations, resolvePowerFigureRecommendations,
} from '../src/ui/powerFigureRecommendations.ts';
import { acceptDevicePowerSetup } from '../src/ui/devicePowerSetup.ts';
import { state } from '../src/ui/state.ts';

const device = (check: PowerFigureCheck | undefined, overrides: Partial<SettingsUiDeviceSnapshot> = {}) => ({
  id: 'vvb',
  name: 'VVB',
  available: true,
  expectedPowerKw: check?.figureKw ?? 2,
  expectedPowerSource: 'measured-peak',
  targets: [],
  ...(check ? { powerFigureCheck: check } : {}),
  ...overrides,
} as SettingsUiDeviceSnapshot);

const recommend = (check: PowerFigureCheck, overrides: Partial<SettingsUiDeviceSnapshot> = {}) => {
  const [recommendation] = resolvePowerFigureRecommendations([device(check, overrides)]);
  return recommendation;
};

describe('power figure recommendations', () => {
  it('sends every disputed figure to the device page, where its power source is named', () => {
    const recommendation = recommend({ measuredKw: 4.465, figureKw: 2.6, figure: 'device_reading' });
    expect(recommendation).toEqual(expect.objectContaining({
      id: 'power-figure:vvb', version: 26, category: 'recommendation',
      title: 'Check the power for VVB',
      actionLabel: 'Open device',
      target: { kind: 'device', deviceId: 'vvb', focus: 'power' },
    }));
    expect(recommendation?.body).toContain('VVB reports 2.6 kW while it runs, but your home has often dropped about 4.5 kW');
    expect(recommendation?.body).toContain('Other devices can add to that drop');
    expect(recommendation?.body).toContain('If 2.6 kW is right, dismiss this.');
    for (const figure of ['flow', 'load_setting', 'homey_energy'] as const) {
      expect(recommend({ measuredKw: 3, figureKw: 0.4, figure })).toEqual(expect.objectContaining({
        actionLabel: 'Open device', target: { kind: 'device', deviceId: 'vvb', focus: 'power' },
      }));
    }
    expect(recommend({ measuredKw: 3, figureKw: 2, figure: 'homey_energy' })?.body)
      .toContain('so check the figure before changing “Energy used when on” for it in Homey.');
  });

  it('keeps a dismissal while the figure stands, however the measured median moves', () => {
    const before = recommend({ measuredKw: 4.46, figureKw: 2.6, figure: 'flow' });
    const after = recommend({ measuredKw: 4.53, figureKw: 2.6, figure: 'flow' });
    const changed = recommend({ measuredKw: 4.53, figureKw: 3, figure: 'flow' });
    expect(after?.version).toBe(before?.version);
    expect(changed?.version).not.toBe(before?.version);
  });

  it('sends a Flow-set figure to its Flow', () => {
    expect(recommend({ measuredKw: 3, figureKw: 2, figure: 'flow' })?.body)
      .toContain('a Flow sets its figure to 2.0 kW. Other devices can add to that drop, '
        + 'so check the figure before changing it in that Flow.');
  });

  it('sends levels below the device draw to the levels, in watts below 1 kW', () => {
    const recommendation = recommend(
      { measuredKw: 0.9, figureKw: 0.2, figure: 'highest_level' },
      { name: 'Termostat Bad', targets: [{ id: 'target_temperature', value: 22, unit: '°C' }] } as Partial<SettingsUiDeviceSnapshot>,
    );
    expect(recommendation).toEqual(expect.objectContaining({
      actionLabel: 'Review levels', target: { kind: 'device', deviceId: 'vvb', focus: 'levels' },
    }));
    expect(recommendation?.body).toContain('has drawn up to 900 W, but its highest level is 200 W');
  });

  it('says nothing for a device PELS does not doubt, and never uses an em dash', () => {
    expect(resolvePowerFigureRecommendations([device(undefined)])).toEqual([]);
    for (const figure of ['flow', 'load_setting', 'homey_energy', 'device_reading', 'highest_level'] as const) {
      expect(recommend({ measuredKw: 3, figureKw: 1, figure })?.body).not.toContain('—');
    }
  });

  it('leaves a default figure to the Maximum power recommendation or to learning', () => {
    expect(recommend({ measuredKw: 3, figureKw: 1, figure: 'default' })).toBeUndefined();
  });
});

describe('last-resort maximum recommendation', () => {
  const relay = device(undefined, {
    id: 'relay', name: 'Floor heating relay', powerCapable: false, binaryControllable: true, capabilities: ['onoff'],
  });
  const setup = (lastResortAvailable: boolean, lastResortMaximumW?: number) => acceptDevicePowerSetup({ waitingForValue: [], meteringSockets: [], temperatureSensorsByHome: {}, devices: [{
    id: 'relay', name: 'Floor heating relay', homeId: 'main', configured: true, sourceId: null, sourceReady: false,
    usedBy: null, acceptsMeteringSocket: true, lastResortAvailable, defaultBinarySwitchAvailable: true, lastResortMaximumW,
  }] });

  it('asks a managed relay with Power-limit control on and no Maximum power for one', () => {
    setup(true);
    state.managedMap = { relay: true };
    state.controllableMap = { relay: true };
    expect(resolveLastResortMaximumRecommendations([relay])).toEqual([expect.objectContaining({
      id: 'last-resort-maximum:relay', category: 'recommendation', title: 'Set a Maximum power for Floor heating relay',
      actionLabel: 'Open device', target: { kind: 'device', deviceId: 'relay', focus: 'power' },
    })]);
  });

  it('asks nothing with Power-limit control off, once a maximum is saved, or where last resort is not offered', () => {
    state.managedMap = { relay: true };
    state.controllableMap = {};
    setup(true);
    expect(resolveLastResortMaximumRecommendations([relay])).toEqual([]);
    state.controllableMap = { relay: true };
    setup(true, 2000);
    expect(resolveLastResortMaximumRecommendations([relay])).toEqual([]);
    setup(false);
    expect(resolveLastResortMaximumRecommendations([relay])).toEqual([]);
  });
});
