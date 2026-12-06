import { withDescriptorIdentity } from './helpers/deviceSnapshotFixture.ts';
import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices';
import type { SteppedLoadDescriptorProbe } from '../../contracts/src/types';
import { DEVICE_EXPECTED_POWER_OVERRIDES } from '../../shared-domain/src/settings/settingsKeys';
import { createHomeyMock } from './helpers/homeyApiMock';
import { mockDeviceDetailCollaborators } from './helpers/deviceDetailCollaborators.ts';

const flushPromises = () => new Promise<void>((resolve) => {
  setTimeout(() => resolve(), 0);
});

const buildDom = () => {
  document.body.innerHTML = `
    <div id="toast"></div>
    <div id="device-detail-overlay" hidden>
      <div id="device-detail-panel">
        <div id="device-detail-title"></div>
        <button id="device-detail-close"></button>
        <details id="device-detail-setup-disclosure"><summary></summary></details>
        <md-switch id="device-detail-managed"></md-switch>
        <md-switch id="device-detail-controllable"></md-switch>
        <md-switch id="device-detail-price-opt"></md-switch>
        <md-switch id="device-detail-budget-exempt"></md-switch>
        <div id="device-detail-control-model-row">
          <select id="device-detail-control-model"></select>
        </div>
        <div id="device-detail-expected-power-row" hidden>
          <input id="device-detail-expected-power">
          <small id="device-detail-expected-power-source"></small>
        </div>
        <div id="device-detail-modes"></div>
        <div id="device-detail-delta-section"></div>
        <input id="device-detail-cheap-delta">
        <input id="device-detail-expensive-delta">
        <select id="device-detail-overshoot">
          <option value="turn_off">Turn off</option>
        </select>
        <div id="device-detail-overshoot-temp-row"></div>
        <input id="device-detail-overshoot-temp">
        <div id="device-detail-overshoot-step-row"></div>
        <select id="device-detail-overshoot-step"></select>
        <section id="device-detail-stepped-section" hidden>
          <div id="device-detail-stepped-steps"></div>
          <button id="device-detail-stepped-add-step" type="button"></button>
          <button id="device-detail-stepped-save" type="button"></button>
          <button id="device-detail-stepped-reset" type="button"></button>
        </section>
      </div>
    </div>
  `;
};

type TestDevice = SettingsUiDeviceSnapshot & SteppedLoadDescriptorProbe;

const buildDevice = (overrides: Partial<TestDevice> = {}): TestDevice => (withDescriptorIdentity<TestDevice>({
  available: true,
  id: 'heater-1',
  name: 'Hall Heater',
  targets: [],
  // A metered thermostat without on/off control: the device the field is for.
  deviceType: 'temperature',
  powerCapable: true,
  binaryControllable: false,
  expectedPowerKw: 1,
  expectedPowerSource: 'default',
  capabilities: ['target_temperature', 'measure_temperature', 'measure_power'],
  ...overrides,
}));

const mockCollaborators = () => {
  mockDeviceDetailCollaborators();
};

const openDetailFor = async (device: TestDevice, persistedSettings: Record<string, unknown> = {}) => {
  mockCollaborators();
  const homeyModule = await import('../src/ui/homey.ts');
  const homey = createHomeyMock({ settings: persistedSettings });
  homeyModule.setHomeyClient(homey);
  const { initDeviceDetailHandlers, openDeviceDetail } = await import('../src/ui/deviceDetail/index.ts');
  const { state } = await import('../src/ui/state.ts');

  state.latestDevices = [device];
  state.managedMap = { [device.id]: true };
  state.controllableMap = { [device.id]: true };
  state.budgetExemptMap = {};
  state.priceOptimizationSettings = {};
  state.deviceControlProfiles = {};
  state.deviceTargetPowerConfigs = {};
  state.deviceExpectedPowerOverrides = {};
  state.capacityPriorities = { Home: { [device.id]: 1 } };
  state.modeTargets = { Home: {} };
  state.activeMode = 'Home';
  state.editingMode = 'Home';

  initDeviceDetailHandlers();
  openDeviceDetail(device.id);
  await flushPromises();

  return { homey, state };
};

const field = () => document.querySelector('#device-detail-expected-power') as HTMLInputElement;
const row = () => document.querySelector('#device-detail-expected-power-row') as HTMLElement;
const sourceLine = () => document.querySelector('#device-detail-expected-power-source') as HTMLElement;

const repaintDeviceDetail = () => document.dispatchEvent(new Event('devices-updated'));

const enterWatts = (value: string) => {
  field().value = value;
  field().dispatchEvent(new Event('change', { bubbles: true }));
};

const typeAndCommit = async (value: string) => {
  enterWatts(value);
  await flushPromises();
};

describe('device detail power when running', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('prefills the resolved figure in watts, and leaves a device still learning to the Power section head', async () => {
    await openDetailFor(buildDevice({ expectedPowerKw: 1.38, expectedPowerSource: 'default', measuredPowerKw: 0.8 }));

    expect(row().hidden).toBe(false);
    expect(field().value).toBe('1380');
    expect(sourceLine().hidden).toBe(true);
  });

  it('shows only for a device without on/off control that has a power reading', async () => {
    const { renderExpectedPowerField } = await import('../src/ui/deviceDetail/expectedPower.ts');
    renderExpectedPowerField(buildDevice({ binaryControllable: true, binaryControl: { on: true }, capabilities: ['onoff', 'measure_power'] }));
    expect(row().hidden).toBe(true);
    renderExpectedPowerField(buildDevice({ powerCapable: false, capabilities: ['target_temperature', 'measure_temperature'] }));
    expect(row().hidden).toBe(true);
    renderExpectedPowerField(buildDevice());
    expect(row().hidden).toBe(false);
  });

  it('names a measured source without inviting a correction', async () => {
    await openDetailFor(buildDevice({ expectedPowerKw: 2.1, expectedPowerSource: 'measured-peak' }));

    expect(field().value).toBe('2100');
    expect(sourceLine().textContent).toBe('PELS measured this while the device was running.');
  });

  it('keeps the saved watts visible through stale repaints until the runtime publishes the manual figure', async () => {
    const { homey, state } = await openDetailFor(buildDevice({
      expectedPowerKw: 6.598,
      expectedPowerSource: 'measured-peak',
    }));

    await typeAndCommit('2500');
    repaintDeviceDetail();

    expect(homey.set).toHaveBeenCalledWith(
      DEVICE_EXPECTED_POWER_OVERRIDES,
      { 'heater-1': { kw: 2.5, ts: expect.any(Number), origin: 'settings' } },
      expect.any(Function),
    );
    expect(state.deviceExpectedPowerOverrides['heater-1']?.kw).toBe(2.5);
    expect(field().value).toBe('2500');
    expect(sourceLine().hidden).toBe(true);

    state.latestDevices = [buildDevice({ expectedPowerKw: 2.5, expectedPowerSource: 'manual' })];
    repaintDeviceDetail();

    expect(field().value).toBe('2500');
    expect(sourceLine().hidden).toBe(false);
    expect(sourceLine().textContent).toBe('This is your figure.');
  });

  it('keeps a later edit while an earlier serialized write settles', async () => {
    const { homey, state } = await openDetailFor(buildDevice());
    const finishSaves: Array<() => void> = [];
    const delaySave = (key: string, value: unknown, callback: (error: Error | null) => void) => {
      finishSaves.push(() => {
        homey.__settingsStore[key] = value;
        callback(null);
      });
    };
    homey.set.mockImplementationOnce(delaySave).mockImplementationOnce(delaySave);

    await typeAndCommit('2400');
    await typeAndCommit('2600');
    expect(finishSaves).toHaveLength(1);

    finishSaves[0]();
    await flushPromises();
    state.latestDevices = [buildDevice({ expectedPowerKw: 2.4, expectedPowerSource: 'manual' })];
    repaintDeviceDetail();

    expect(finishSaves).toHaveLength(2);
    expect(field().value).toBe('2600');
    expect(sourceLine().hidden).toBe(true);

    finishSaves[1]();
    await flushPromises();
    state.latestDevices = [buildDevice({ expectedPowerKw: 2.6, expectedPowerSource: 'manual' })];
    repaintDeviceDetail();

    expect(field().value).toBe('2600');
    expect(sourceLine().hidden).toBe(false);
  });

  it('restores the runtime figure when the write fails', async () => {
    const { homey } = await openDetailFor(buildDevice({
      expectedPowerKw: 6.598,
      expectedPowerSource: 'measured-peak',
    }));
    homey.set.mockImplementationOnce((_key, _value, callback) => callback(new Error('write failed')));

    await typeAndCommit('2500');

    expect(field().value).toBe('6598');
    expect(sourceLine().hidden).toBe(false);
    expect(sourceLine().textContent).toBe('PELS measured this while the device was running.');
  });

  it('shows the latest projection after a bounded wait without a runtime update', async () => {
    await openDetailFor(buildDevice({ expectedPowerSource: 'measured-peak' }));

    vi.useFakeTimers();
    try {
      enterWatts('2500');
      await vi.advanceTimersByTimeAsync(0);
      expect(field().value).toBe('2500');
      expect(sourceLine().hidden).toBe(true);

      await vi.advanceTimersByTimeAsync(12000);
      expect(field().value).toBe('1000');
      expect(sourceLine().hidden).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps other devices figures when writing one', async () => {
    const { homey } = await openDetailFor(buildDevice(), {
      [DEVICE_EXPECTED_POWER_OVERRIDES]: { 'other-1': { kw: 3, ts: 10 } },
    });

    await typeAndCommit('2400');

    expect(homey.set).toHaveBeenCalledWith(
      DEVICE_EXPECTED_POWER_OVERRIDES,
      {
        'other-1': { kw: 3, ts: 10 },
        'heater-1': { kw: 2.4, ts: expect.any(Number), origin: 'settings' },
      },
      expect.any(Function),
    );
  });

  it('clears back to automatic when the field is emptied', async () => {
    const { homey, state } = await openDetailFor(
      buildDevice({ expectedPowerKw: 2.4, expectedPowerSource: 'manual' }),
      { [DEVICE_EXPECTED_POWER_OVERRIDES]: { 'heater-1': { kw: 2.4, ts: 10 } } },
    );

    expect(field().value).toBe('2400');
    expect(sourceLine().textContent).toBe('This is your figure.');

    await typeAndCommit('   ');

    expect(homey.set).toHaveBeenCalledWith(
      DEVICE_EXPECTED_POWER_OVERRIDES,
      {},
      expect.any(Function),
    );
    expect(state.deviceExpectedPowerOverrides['heater-1']).toBeUndefined();
    repaintDeviceDetail();
    expect(field().value).toBe('');
    expect(sourceLine().hidden).toBe(true);

    state.latestDevices = [buildDevice({ expectedPowerKw: 6.598, expectedPowerSource: 'measured-peak' })];
    repaintDeviceDetail();

    expect(field().value).toBe('6598');
    expect(sourceLine().hidden).toBe(false);
    expect(sourceLine().textContent).toBe('PELS measured this while the device was running.');
  });

  it('refuses a non-positive entry instead of silently clearing the figure', async () => {
    const { homey } = await openDetailFor(
      buildDevice({ expectedPowerKw: 2.4, expectedPowerSource: 'manual' }),
      { [DEVICE_EXPECTED_POWER_OVERRIDES]: { 'heater-1': { kw: 2.4, ts: 10 } } },
    );

    await typeAndCommit('0');

    expect(homey.set).not.toHaveBeenCalledWith(
      DEVICE_EXPECTED_POWER_OVERRIDES,
      expect.anything(),
      expect.any(Function),
    );
    // Re-rendered from the device, so the owner sees the figure still standing.
    expect(field().value).toBe('2400');
  });

  it('hides the field for a stepped load, which is sized per configured step', async () => {
    await openDetailFor(buildDevice({
      controlModel: 'stepped_load',
      steppedLoadProfile: {
        steps: [{ id: 'step_1', planningPowerW: 1000 }],
      },
    }));

    expect(row().hidden).toBe(true);
  });

  it('shows the field for a native candidate whose stepped activation is still off', async () => {
    // A suggestion is not a control model. With activation off the device is
    // sized as a whole, so its figure still applies.
    await openDetailFor(buildDevice({
      controlAdapter: { kind: 'capability_adapter', activationRequired: true, activationEnabled: false },
      suggestedSteppedLoadProfile: {
        steps: [{ id: 'off', planningPowerW: 0 }, { id: 'max', planningPowerW: 2000 }],
      },
    }));

    expect(row().hidden).toBe(false);
  });

  it('hides the field again once that native stepped activation is enabled', async () => {
    await openDetailFor(buildDevice({
      controlAdapter: {
        kind: 'capability_adapter',
        activationAvailable: true,
        activationRequired: true,
        activationEnabled: true,
      },
      suggestedSteppedLoadProfile: {
        steps: [{ id: 'off', planningPowerW: 0 }, { id: 'max', planningPowerW: 2000 }],
      },
    }));

    expect(row().hidden).toBe(true);
  });
});
