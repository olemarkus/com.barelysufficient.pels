import { formatEnergyGoalRunTime } from '../src/ui/energyGoalRunTime.ts';
import { state, type SettingsUiDeviceView } from '../src/ui/state.ts';

const list = (overrides: Partial<SettingsUiDeviceView> = {}): void => {
  state.latestDevices = [{
    id: 'relay', expectedPowerKw: 2, expectedPowerSource: 'homey-energy', isEvCharger: false, ...overrides,
  } as SettingsUiDeviceView];
};

describe('energy goal run time', () => {
  it.each([
    ['6', 2, 'About 3 h at 2'], ['5', 2, 'About 2 h 30 min at 2'], ['0.1', 0.06, 'About 1 h 40 min at 60'],
    ['0.1', 9, 'About 5 min at 9'],
  ])('states %s kWh at %s kW', (goal, expectedPowerKw, expected) => {
    list({ expectedPowerKw });
    expect(formatEnergyGoalRunTime('relay', goal)?.startsWith(expected)).toBe(true);
  });

  it('says nothing without a goal, a known power, or a steady draw', () => {
    list();
    expect(formatEnergyGoalRunTime('relay', '')).toBeNull();
    list({ expectedPowerSource: 'default' });
    expect(formatEnergyGoalRunTime('relay', '6')).toBeNull();
    list({ isEvCharger: true });
    expect(formatEnergyGoalRunTime('relay', '6')).toBeNull();
  });
});
