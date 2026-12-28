import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HOMEY_ENERGY_METERS_PATH } from '../../contracts/src/settingsUi/paths.ts';
import { installHomeyMock } from './helpers/homeyApiMock.ts';
import {
  buildDom, buildSettingsHomeyState, flushPromises, releasePageResourcesAfterEachTest,
} from './helpers/settingsPage.ts';

releasePageResourcesAfterEachTest();

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  window.localStorage.clear();
  buildDom();
  document.querySelector('#limits-panel')!.insertAdjacentHTML('beforeend', `
    <div id="settings-homey-energy-meter-field" hidden>
      <md-filled-select id="settings-homey-energy-meter"></md-filled-select>
    </div>
  `);
});

afterEach(() => vi.mocked(window.scrollTo).mockRestore());

const openSettings = async (hasReading = false) => {
  const homey = installHomeyMock({
    settings: buildSettingsHomeyState({
      power_source: 'homey_energy',
      homey_energy_meter_device_id: 'han',
      ...(hasReading ? { power_tracker_state: { lastPowerW: 850, lastTimestamp: Date.now() } } : {}),
    }),
    uiState: {
      homeyEnergyMeters: [{ id: 'han', name: 'HAN meter' }],
      homes: { homes: [{ homeId: 'garage', name: 'Garage' }], membershipByDeviceId: {}, configDegraded: false },
    },
  });
  const { boot } = await import('../src/ui/boot.ts');
  await boot();
  const { showTab } = await import('../src/ui/tabNavigation.ts');
  const { selectHomeScope } = await import('../src/ui/homeScope.ts');
  const reads = () => homey.api.mock.calls.filter(([, path]) => path === HOMEY_ENERGY_METERS_PATH).length;
  return { showTab, selectHomeScope, reads };
};

it('keeps the saved meter on Overview and loads choices once per visit to Main limits', async () => {
  const { showTab, selectHomeScope, reads } = await openSettings();
  const { getChosenWholeHomeMeterId, getChosenWholeHomeMeterName } = await import('../src/ui/homeyEnergyMeter.ts');
  expect(getChosenWholeHomeMeterId()).toBe('han');
  expect(reads()).toBe(0);

  showTab('simulation');
  await flushPromises();
  expect(reads()).toBe(0);

  selectHomeScope('garage');
  showTab('limits');
  await flushPromises();
  expect(reads()).toBe(0);

  selectHomeScope('main');
  await flushPromises();
  expect(reads()).toBe(1);
  expect(getChosenWholeHomeMeterName()).toBe('HAN meter');

  showTab('overview');
  showTab('limits');
  await flushPromises();
  expect(reads()).toBe(2);
});

it.each([
  { hasReading: false, limitsReads: 1 },
  { hasReading: true, limitsReads: 0 },
])('loads meter choices on the power step and on Limits only while waiting for a reading ($hasReading)', async ({
  hasReading, limitsReads,
}) => {
  const { showTab, reads } = await openSettings(hasReading);
  showTab('limits', 'hardCap');
  await flushPromises();
  expect(reads()).toBe(limitsReads);
  showTab('limits', 'power');
  await flushPromises();
  expect(reads()).toBe(limitsReads + 1);
});
