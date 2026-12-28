// The per-device "Use solar surplus" control must be HIDDEN unless the home's surplus
// POOL can actually open (state.surplusPoolReachable) AND the device is a temperature
// device. That keeps it out of the no-solar majority's panels, off devices (EV / on-off)
// that cannot self-consume by raising a setpoint, and — the case the pool flag adds — out
// of homes with solar whose net never goes negative, where the runtime declines the
// posture and the toggle would switch on a feature that cannot engage.
import { withDescriptorIdentity } from './helpers/deviceSnapshotFixture.ts';
import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices';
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
        <div id="device-detail-native-wiring-row" hidden></div>
        <md-switch id="device-detail-native-wiring"></md-switch>
        <md-switch id="device-detail-managed"></md-switch>
        <small id="device-detail-managed-hint"></small>
        <div id="device-detail-temperature-control-disabled-row">
          <select id="device-detail-temperature-control-disabled">
            <option value="mode">Return to mode target</option>
            <option value="external">Keep the new temperature</option>
            <option value="update_mode">Save as current mode target</option>
          </select>
          <small id="device-detail-temperature-control-hint"></small>
        </div>
        <md-switch id="device-detail-controllable"></md-switch>
        <md-switch id="device-detail-price-opt"></md-switch>
        <section id="device-detail-surplus-section" style="display:none">
          <details id="device-detail-surplus-disclosure" open><summary id="device-detail-surplus-summary"></summary></details>
          <div class="md-switch-row" id="device-detail-surplus-opt-row" hidden>
            <md-switch id="device-detail-surplus-opt"></md-switch>
          </div>
          <div id="device-detail-surplus-temperature">
            <p id="device-detail-surplus-gate-hint" hidden></p>
            <div id="device-detail-surplus-fields">
              <md-filled-text-field id="device-detail-surplus-delta"></md-filled-text-field>
            </div>
          </div>
        </section>
        <md-switch id="device-detail-budget-exempt"></md-switch>
        <div id="device-detail-control-model-row">
          <select id="device-detail-control-model"></select>
        </div>
        <div id="device-detail-modes"></div>
        <p id="device-detail-modes-help"></p>
        <div id="device-detail-delta-section"></div>
        <p id="device-detail-delta-gate-hint"></p>
        <input id="device-detail-cheap-delta">
        <input id="device-detail-expensive-delta">
        <select id="device-detail-overshoot">
          <option value="turn_off">Turn off</option>
          <option value="set_temperature">Set to temperature</option>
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
        <details id="device-detail-diagnostics-disclosure">
          <summary>Advanced diagnostics</summary>
          <div id="device-detail-diagnostics-status"></div>
          <div id="device-detail-diagnostics-cards"></div>
        </details>
      </div>
    </div>
  `;
};

const buildDevice = (overrides: Partial<SettingsUiDeviceSnapshot> = {}): SettingsUiDeviceSnapshot => (withDescriptorIdentity<SettingsUiDeviceSnapshot>({ available: true, expectedPowerKw: 1, expectedPowerSource: 'default',
  id: 'heater-1',
  name: 'Hall Heater',
  targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
  deviceType: 'temperature',
  powerCapable: true,
  binaryControl: { on: true },
  capabilities: ['target_temperature', 'onoff'],
  ...overrides,
}));

const mockSiblings = () => {
  mockDeviceDetailCollaborators();
};

const openPanel = async (params: {
  hasManagedSolarDevice: boolean;
  hasExhibitedExport?: boolean;
  /** Defaults to "solar present ⇒ pool reachable", the ordinary home. Set it
   *  explicitly to cover the divergence: solar on the roof, no reachable pool. */
  surplusPoolReachable?: boolean;
  device: SettingsUiDeviceSnapshot;
  surplusWilling?: boolean;
}) => {
  const homeyModule = await import('../src/ui/homey.ts');
  homeyModule.setHomeyClient(createHomeyMock());
  const { initDeviceDetailHandlers, openDeviceDetail } = await import('../src/ui/deviceDetail/index.ts');
  const { state, defaultPriceOptimizationConfig } = await import('../src/ui/state.ts');

  state.latestDevices = [params.device];
  state.devicesLoaded = true;
  state.managedMap = { 'heater-1': true };
  state.controllableMap = { 'heater-1': true };
  state.budgetExemptMap = {};
  state.priceOptimizationSettings = params.surplusWilling
    ? { 'heater-1': { ...defaultPriceOptimizationConfig, surplusWilling: true } }
    : {};
  state.hasManagedSolarDevice = params.hasManagedSolarDevice;
  state.hasExhibitedExport = params.hasExhibitedExport ?? false;
  state.surplusPoolReachable = params.surplusPoolReachable
    ?? (params.hasManagedSolarDevice || params.hasExhibitedExport === true);
  state.capacityPriorities = { Home: { 'heater-1': 1 } };
  state.modeTargets = { Home: { 'heater-1': 20 } };
  state.activeMode = 'Home';
  state.editingMode = 'Home';
  state.loadedModeHomeId = 'main';

  initDeviceDetailHandlers();
  openDeviceDetail('heater-1');
  await flushPromises();
};

const surplusRow = () => document.querySelector('#device-detail-surplus-opt-row') as HTMLElement | null;
const surplusSwitch = () => document.querySelector('#device-detail-surplus-opt') as (HTMLElement & { disabled?: boolean }) | null;
const surplusSection = () => document.querySelector('#device-detail-surplus-section') as HTMLElement | null;

describe('device detail "Use solar surplus" gating', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
    mockSiblings();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('greys out the surplus switch when the home has no solar', async () => {
    await openPanel({ hasManagedSolarDevice: false, device: buildDevice() });
    expect(surplusRow()?.hidden).toBe(false);
    expect(surplusSwitch()?.disabled).toBe(true);
    expect((document.getElementById('device-detail-surplus-disclosure') as HTMLDetailsElement).open).toBe(false);
    expect(document.getElementById('device-detail-surplus-summary')?.textContent).toBe('Not available yet');
  });

  it('shows the surplus row on a managed temperature device when solar is present', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildDevice() });
    expect(surplusRow()?.hidden).toBe(false);
  });

  it('keeps mode and price control usable for a thermostat without power support', async () => {
    // PELS still sets such a thermostat's mode target and price shift; only
    // power limiting waits for a reading.
    await openPanel({ hasManagedSolarDevice: true, device: buildDevice({ powerCapable: false }), surplusWilling: true });
    for (const id of ['managed', 'price-opt']) {
      const control = document.getElementById(`device-detail-${id}`) as HTMLElement & { disabled: boolean };
      expect(control.disabled).toBe(false);
    }
    expect(document.getElementById('device-detail-managed-hint')?.textContent).not.toContain('power readings');
    expect(document.getElementById('device-detail-modes-help')?.textContent).not.toContain('power readings');
    const target = document.querySelector('.detail-mode-temp') as HTMLElement & { disabled: boolean };
    expect(target.disabled).toBe(false);
    const temperaturePolicy = document.getElementById('device-detail-temperature-control-disabled') as HTMLSelectElement;
    expect(temperaturePolicy.disabled).toBe(false);
    // The surplus lift reaches only a device with a power reading.
    const surplus = document.getElementById('device-detail-surplus-opt') as HTMLElement & { disabled: boolean };
    expect(surplus.disabled).toBe(true);
    expect(document.getElementById('device-detail-surplus-gate-hint')?.textContent).toContain('needs a power reading');
  });

  it('keeps supported controls usable before a current device reading arrives', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildDevice(), surplusWilling: true });
    for (const id of ['managed', 'price-opt', 'surplus-opt']) {
      const control = document.getElementById(`device-detail-${id}`) as HTMLElement & { disabled: boolean };
      expect(control.disabled).toBe(false);
    }
  });

  it('shows the surplus row for a meter-only PV home (exhibited export, no solar device)', async () => {
    await openPanel({ hasManagedSolarDevice: false, hasExhibitedExport: true, device: buildDevice() });
    expect(surplusRow()?.hidden).toBe(false);
  });

  it('hides the surplus row on a non-temperature device even when solar is present', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildDevice({ deviceType: 'onoff', capabilities: ['onoff'], targets: [] }) });
    expect(surplusRow()?.hidden).toBe(true);
  });

  it('reveals the surplus section only when solar is present and the toggle is on', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildDevice(), surplusWilling: true });
    expect(surplusSection()?.style.display).toBe('block');
  });

  it('keeps the card and its switch in view, and hides the boost field, while the toggle is off', async () => {
    // The switch is the feature and stays discoverable; the boost is its
    // setting, so it waits until the switch is on.
    await openPanel({ hasManagedSolarDevice: true, device: buildDevice() });
    expect(surplusSection()?.style.display).toBe('block');
    expect(surplusRow()?.hidden).toBe(false);
    expect((document.getElementById('device-detail-surplus-fields') as HTMLElement).hidden).toBe(true);
    expect((document.getElementById('device-detail-surplus-gate-hint') as HTMLElement).hidden).toBe(true);
  });

  it('shows the boost field once the toggle is on', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildDevice(), surplusWilling: true });
    expect((document.getElementById('device-detail-surplus-fields') as HTMLElement).hidden).toBe(false);
    const delta = document.querySelector('#device-detail-surplus-delta') as HTMLElement & { disabled?: boolean };
    expect(delta.disabled).toBe(false);
  });

  it('shows the surplus fields whenever the toggle is on, even with no reachable pool', async () => {
    // The escape hatch, mirrored from the row: reachability decides whether the
    // opt-in is OFFERED, but an install that opted in before the gate existed
    // must still be able to see and clear what it stored. Gating the fields
    // again here would leave an invisible persisted setting.
    await openPanel({
      hasManagedSolarDevice: false,
      surplusPoolReachable: false,
      device: buildDevice(),
      surplusWilling: true,
    });
    expect(surplusRow()?.hidden).toBe(false);
    expect(surplusSection()?.style.display).toBe('block');
  });

  it('greys out the switch on a solar home whose surplus pool cannot open', async () => {
    // Solar on the roof, but the whole-home net never goes negative — the state
    // every flow install whose Flow predates signed watts is in. The runtime
    // declines the `surplusOnly` posture there, so offering the toggle would
    // sell a feature that cannot engage.
    await openPanel({
      hasManagedSolarDevice: true,
      surplusPoolReachable: false,
      device: buildDevice(),
    });
    expect(surplusRow()?.hidden).toBe(false);
    expect(surplusSwitch()?.disabled).toBe(true);
  });
});
