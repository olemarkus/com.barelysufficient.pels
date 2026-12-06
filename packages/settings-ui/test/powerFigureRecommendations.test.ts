import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices.ts';
import type { PowerFigureCheck } from '../../contracts/src/powerFigureCheck.ts';
import { resolvePowerFigureRecommendations } from '../src/ui/powerFigureRecommendations.ts';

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
    expect(recommendation?.body).toContain('VVB reports 2.6 kW while it runs, but your home drops about 4.5 kW');
    expect(recommendation?.body).toContain('If 2.6 kW is right, dismiss this.');
    for (const figure of ['flow', 'load_setting', 'homey_energy', 'default'] as const) {
      expect(recommend({ measuredKw: 3, figureKw: 0.4, figure })).toEqual(expect.objectContaining({
        actionLabel: 'Open device', target: { kind: 'device', deviceId: 'vvb', focus: 'power' },
      }));
    }
    expect(recommend({ measuredKw: 3, figureKw: 2, figure: 'homey_energy' })?.body)
      .toContain('Homey Energy says 2.0 kW. Change “Energy used when on” for it in Homey.');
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
      .toContain('a Flow sets its figure to 2.0 kW. Change the figure in that Flow.');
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
    for (const figure of ['flow', 'load_setting', 'homey_energy', 'device_reading', 'default', 'highest_level'] as const) {
      expect(recommend({ measuredKw: 3, figureKw: 1, figure })?.body).not.toContain('—');
    }
  });
});
