import { smartTaskReportFixture } from './helpers/smartTaskReportFixture.ts';
// The per-device "Charge on solar surplus" / "Match solar surplus" control gates
// on the same full candidacy the runtime producer does
// (`resolveSurplusPostureForDevice`, then `resolveSurplusTrackingPosture`):
// the home's surplus pool must be reachable, and the device must be managed,
// manageable, non-temperature, and carry a usable step ladder. The switch is
// additionally disabled while the device has an active smart task (mirroring the
// plan-side `admittedDeviceIds` exclusion) or while Power-limit control is off
// (the posture would be inert at runtime).
//
// Also covers the thing that makes this control honest rather than just
// present: the label follows the device kind, because what happens differs.
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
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
        <md-switch id="device-detail-managed"></md-switch>
        <md-switch id="device-detail-controllable"></md-switch>
        <md-switch id="device-detail-price-opt"></md-switch>
        <div class="md-switch-row" id="device-detail-surplus-track-row" hidden>
          <md-switch id="device-detail-surplus-track-opt"></md-switch>
          <span id="device-detail-surplus-track-label"></span>
          <small id="device-detail-surplus-track-hint"></small>
          <small id="device-detail-surplus-track-power-limit-hint" hidden></small>
        </div>
        <div class="md-switch-row" id="device-detail-surplus-grid-row" hidden>
          <md-switch id="device-detail-surplus-grid-opt"></md-switch>
          <span id="device-detail-surplus-grid-label"></span>
          <small id="device-detail-surplus-grid-hint"></small>
        </div>
        <small id="device-detail-surplus-grid-unreadable-hint" hidden></small>
        <div id="device-detail-expected-power-row">
          <input id="device-detail-expected-power">
          <small id="device-detail-expected-power-source"></small>
        </div>
        <md-switch id="device-detail-budget-exempt"></md-switch>
        <div id="device-detail-control-model-row">
          <select id="device-detail-control-model"></select>
        </div>
        <div id="device-detail-modes"></div>
        <div id="device-detail-delta-section"></div>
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
      </div>
    </div>
  `;
};

// A one-phase EV charger ladder: off, then the 6 A rung the preset actually
// carries (1380 W), then two above it.
const evLadder = {
  steps: [
    { id: 'off', planningPowerW: 0 },
    { id: '6a', planningPowerW: 1380, planningCurrentA: 6 },
    { id: '10a', planningPowerW: 2300, planningCurrentA: 10 },
    { id: '16a', planningPowerW: 3680, planningCurrentA: 16 },
  ],
};

const buildCharger = (overrides: Partial<SettingsUiDeviceSnapshot> = {}): SettingsUiDeviceSnapshot => ({
  id: 'charger-1',
  name: 'Charger',
  targets: [],
  deviceClass: 'evcharger',
  isEvCharger: true,
  powerCapable: true,
  controlModel: 'stepped_load',
  steppedLoadProfile: evLadder,
  capabilities: ['evcharger_charging'],
  ...overrides,
}) as SettingsUiDeviceSnapshot;

const buildSteppedHeater = (
  overrides: Partial<SettingsUiDeviceSnapshot> = {},
): SettingsUiDeviceSnapshot => ({
  id: 'heater-1',
  name: 'Garage heater',
  targets: [],
  deviceClass: 'heater',
  powerCapable: true,
  controlModel: 'stepped_load',
  steppedLoadProfile: {
    steps: [
      { id: 'off', planningPowerW: 0 },
      { id: 'low', planningPowerW: 800 },
      { id: 'high', planningPowerW: 2000 },
    ],
  },
  capabilities: [],
  ...overrides,
}) as SettingsUiDeviceSnapshot;

const buildBinaryPump = (
  overrides: Partial<SettingsUiDeviceSnapshot> = {},
): SettingsUiDeviceSnapshot => ({
  id: 'pump-1',
  name: 'Pool Pump',
  targets: [],
  deviceType: 'onoff',
  deviceClass: 'socket',
  powerCapable: true,
  binaryControl: { on: false },
  binaryControllable: true,
  capabilities: ['onoff'],
  ...overrides,
}) as SettingsUiDeviceSnapshot;

const mockSiblings = () => {
  mockDeviceDetailCollaborators();
};

type OpenPanelParams = {
  device: SettingsUiDeviceSnapshot;
  surplusPoolReachable?: boolean;
  managed?: boolean;
  controllable?: boolean;
  surplusWilling?: boolean;
  gridWhenPanelsStop?: boolean;
  /** Whether a solar device in Homey reports production (default yes). */
  hasSolarDevice?: boolean;
  activeSmartTask?: boolean;
  /** An unsaved control-mode draft, as the panel's own store would hold it. */
  storedTargetPowerConfig?: Record<string, unknown>;
};

const openPanel = async (params: OpenPanelParams) => {
  const homeyModule = await import('../src/ui/homey.ts');
  homeyModule.setHomeyClient(createHomeyMock());
  const { initDeviceDetailHandlers, openDeviceDetail } = await import('../src/ui/deviceDetail/index.ts');
  const { state } = await import('../src/ui/state.ts');

  const deviceId = params.device.id;
  state.latestDevices = [params.device];
  state.devicesLoaded = true;
  state.managedMap = { [deviceId]: params.managed ?? true };
  state.controllableMap = { [deviceId]: params.controllable ?? true };
  state.budgetExemptMap = {};
  state.priceOptimizationSettings = params.surplusWilling
    ? {
      [deviceId]: {
        enabled: false,
        cheapDelta: 0,
        expensiveDelta: 0,
        priceConfigured: false,
        surplusWilling: true,
        surplusDelta: 0,
        gridWhenPanelsStop: params.gridWhenPanelsStop ?? false,
      },
    }
    : {};
  state.deviceTargetPowerConfigs = params.storedTargetPowerConfig
    ? { [deviceId]: params.storedTargetPowerConfig }
    : {};
  state.hasManagedSolarDevice = params.hasSolarDevice ?? true;
  state.hasExhibitedExport = true;
  state.surplusPoolReachable = params.surplusPoolReachable ?? true;
  state.capacityPriorities = { Home: { [deviceId]: 1 } };
  state.modeTargets = { Home: {} };
  state.activeMode = 'Home';
  state.editingMode = 'Home';
  if (params.activeSmartTask) {
    state.smartTaskReport = smartTaskReportFixture({
      objectivesByDeviceId: {
        [deviceId]: {
          enabled: true,
          kind: 'ev_soc',
          enforcement: 'soft',
          targetPercent: 80,
          deadlineAtMs: Date.now() + 60 * 60_000,
        },
      },
    } as typeof state.deferredObjectiveSettings);
  } else {
    state.smartTaskReport = smartTaskReportFixture({
      objectivesByDeviceId: {},
    } as typeof state.deferredObjectiveSettings);
  }

  initDeviceDetailHandlers();
  openDeviceDetail(deviceId);
  await flushPromises();
  return { state };
};

type MdSwitchLike = HTMLElement & { selected?: boolean; disabled?: boolean };
const trackRow = () => document.querySelector('#device-detail-surplus-track-row') as HTMLElement | null;
const trackSwitch = () => document.querySelector('#device-detail-surplus-track-opt') as MdSwitchLike | null;
const trackLabel = () => document.querySelector('#device-detail-surplus-track-label') as HTMLElement | null;
const powerLimitHint = () => document.querySelector('#device-detail-surplus-track-power-limit-hint') as HTMLElement | null;
const gridRow = () => document.querySelector('#device-detail-surplus-grid-row') as HTMLElement | null;
const gridSwitch = () => document.querySelector('#device-detail-surplus-grid-opt') as MdSwitchLike | null;

describe('device detail solar-surplus tracking gating', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
    mockSiblings();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows the row on a managed stepped charger when the pool is reachable', async () => {
    await openPanel({ device: buildCharger() });
    expect(trackRow()?.hidden).toBe(false);
    expect(trackSwitch()?.disabled).toBe(false);
  });

  it('takes a charger missing solar control to its Control model setting', async () => {
    const device = buildCharger({ controlModel: 'binary_power', steppedLoadProfile: undefined });
    await openPanel({ device });
    const { resolveSolarSetupAction } = await import('../src/ui/setupDevices.ts');
    const { dispatchOpenDeviceDetail } = await import('../src/ui/cardActivation.ts');
    const action = resolveSolarSetupAction(device);

    expect(trackRow()?.hidden).toBe(true);
    expect(action).toMatchObject({
      label: 'Charge on solar surplus',
      actionLabel: 'Set up solar control',
      focus: 'control-model',
    });
    expect(action?.hint).toContain('“EV 1-phase” or “EV 3-phase”');
    expect(action?.hint).toContain('Control model');

    const controlRow = document.querySelector<HTMLElement>('#device-detail-control-model-row')!;
    const scrolled = vi.fn();
    controlRow.scrollIntoView = scrolled;
    dispatchOpenDeviceDetail(device.id, action!.focus);
    expect(document.querySelector<HTMLDetailsElement>('#device-detail-setup-disclosure')?.open).toBe(true);
    expect(scrolled).toHaveBeenCalled();
    expect(document.activeElement).toBe(document.querySelector('#device-detail-control-model'));
  });

  it('takes a charger with an EV preset to its available solar control', async () => {
    const device = buildCharger({ controlModel: 'binary_power', steppedLoadProfile: undefined });
    await openPanel({ device, storedTargetPowerConfig: { preset: 'ev_charger_1_phase', enabled: true } });
    const { resolveSolarSetupAction } = await import('../src/ui/setupDevices.ts');

    expect(resolveSolarSetupAction(device)).toMatchObject({
      actionLabel: 'Charge on solar surplus',
      hint: null,
      focus: 'solar',
    });
    expect(trackRow()?.hidden).toBe(false);
    expect(trackSwitch()?.disabled).toBe(false);
  });

  it('keeps solar available on a default-mode charger with a usable ladder', async () => {
    const device = buildCharger({ controlModel: 'binary_power' });
    await openPanel({ device });
    const { resolveSolarSetupAction } = await import('../src/ui/setupDevices.ts');

    expect(resolveSolarSetupAction(device)).toMatchObject({
      actionLabel: 'Charge on solar surplus',
      hint: null,
      focus: 'solar',
    });
    expect(trackRow()?.hidden).toBe(false);
    expect(trackSwitch()?.disabled).toBe(false);
  });

  // Switching a charger to an EV amp preset clears its local step profile
  // (`applyLocalDeviceControlProfile(id, null)`) until the next refetch; the
  // runtime builds the ladder from the preset, so the control stays.
  it('keeps the row on a charger just switched to an EV amp preset', async () => {
    const switched = buildCharger({ controlModel: 'binary_power', steppedLoadProfile: undefined });
    await openPanel({ device: switched, storedTargetPowerConfig: { preset: 'ev_charger_1_phase', enabled: true } });
    expect(trackRow()?.hidden).toBe(false);
  });

  it('keeps the row on a device just switched to Continuous', async () => {
    const switched = buildSteppedHeater({ controlModel: 'binary_power', steppedLoadProfile: undefined });
    await openPanel({ device: switched, storedTargetPowerConfig: { min: 500, max: 2000, step: 500 } });
    expect(trackRow()?.hidden).toBe(false);
  });

  it('hides the row when the preset is turned off and no ladder is left', async () => {
    const switched = buildCharger({ controlModel: 'binary_power', steppedLoadProfile: undefined });
    await openPanel({ device: switched, storedTargetPowerConfig: { preset: 'ev_charger_1_phase', enabled: false } });
    expect(trackRow()?.hidden).toBe(true);
  });

  it('greys the switch out when no surplus can arrive yet', async () => {
    await openPanel({ device: buildCharger(), surplusPoolReachable: false });
    expect(trackRow()?.hidden).toBe(false);
    expect(trackSwitch()?.disabled).toBe(true);
  });

  it('keeps the row reachable for an opted-in device even with no reachable pool', async () => {
    // The escape hatch: an owner whose solar device disappeared must still be
    // able to turn the setting back off.
    await openPanel({
      device: buildCharger(),
      surplusPoolReachable: false,
      surplusWilling: true,
    });
    expect(trackRow()?.hidden).toBe(false);
    expect(trackSwitch()?.disabled).toBe(false);
  });

  it('hides the row on an unmanaged device', async () => {
    const device = buildCharger();
    await openPanel({ device, managed: false });
    const { resolveSolarSetupAction } = await import('../src/ui/setupDevices.ts');
    expect(trackRow()?.hidden).toBe(true);
    expect(resolveSolarSetupAction(device)).toMatchObject({
      actionLabel: 'Set up solar control',
      hint: 'Turn on Managed by PELS first.',
      focus: 'managed',
    });
  });

  it('hides the row on a plain binary device — that is the dump load\'s modality', async () => {
    await openPanel({ device: buildBinaryPump() });
    expect(trackRow()?.hidden).toBe(true);
  });

  it('disables the switch while Power-limit control is off, and says why', async () => {
    const device = buildCharger();
    await openPanel({ device, controllable: false });
    const { resolveSolarSetupAction } = await import('../src/ui/setupDevices.ts');
    expect(trackSwitch()?.disabled).toBe(true);
    expect(powerLimitHint()?.hidden).toBe(false);
    expect(resolveSolarSetupAction(device)).toMatchObject({
      actionLabel: 'Set up solar control',
      hint: 'Turn on Power-limit control under Power.',
      focus: 'power-limit',
    });
  });

  it('takes a heater following manual temperature changes to its temperature policy', async () => {
    const device = buildSteppedHeater({
      deviceType: 'temperature', controlModel: 'temperature_target',
      targets: [{ id: 'target_temperature', value: 18, unit: '°C' }],
    });
    const { state } = await openPanel({ device });
    state.temperatureControlModes = { [device.id]: 'update_mode' };
    const { resolveSolarSetupAction } = await import('../src/ui/setupDevices.ts');

    expect(resolveSolarSetupAction(device)).toMatchObject({
      label: 'Use solar surplus',
      actionLabel: 'Set up solar control',
      hint: 'Choose “Return to mode target” under “When the temperature changes outside PELS”.',
      focus: 'temperature-policy',
    });
  });

  it('keeps the switch usable while a smart task runs: the charger still takes solar between its periods', async () => {
    await openPanel({ device: buildCharger(), activeSmartTask: true });
    expect(trackRow()?.hidden).toBe(false);
    expect(trackSwitch()?.disabled).toBe(false);
    expect(powerLimitHint()?.hidden).toBe(true);
  });

  describe('Charge from the grid when the panels stop', () => {
    it('stays hidden while "Charge on solar surplus" is off', async () => {
      await openPanel({ device: buildCharger(), hasSolarDevice: false });
      expect(gridRow()?.hidden).toBe(true);
      expect((document.querySelector('#device-detail-surplus-grid-unreadable-hint') as HTMLElement).hidden)
        .toBe(true);
    });

    it('shows under "Charge on solar surplus" once it is on, with the saved choice', async () => {
      await openPanel({ device: buildCharger(), surplusWilling: true, gridWhenPanelsStop: true });
      expect(gridRow()?.hidden).toBe(false);
      expect(gridSwitch()?.selected).toBe(true);
      expect(gridSwitch()?.disabled).toBe(false);
      expect(document.querySelector('#device-detail-surplus-grid-label')?.textContent)
        .toBe('Charge from the grid when the panels stop');
      expect((document.querySelector('#device-detail-surplus-grid-unreadable-hint') as HTMLElement).hidden)
        .toBe(true);
    });

    it('shows the disabled switch and setup hint without a solar production device', async () => {
      await openPanel({ device: buildCharger(), surplusWilling: true, hasSolarDevice: false });
      expect(trackRow()?.hidden).toBe(false);
      expect(gridRow()?.hidden).toBe(false);
      expect(gridSwitch()?.selected).toBe(false);
      expect(gridSwitch()?.disabled).toBe(true);
      const hint = document.querySelector('#device-detail-surplus-grid-unreadable-hint') as HTMLElement;
      expect(hint.hidden).toBe(false);
      expect(hint.textContent).toContain('Add your solar panels or inverter to Homey');
    });

    it('stays visible there once on, and says what it waits for', async () => {
      await openPanel({
        device: buildCharger(), surplusWilling: true, gridWhenPanelsStop: true, hasSolarDevice: false,
      });
      expect(gridRow()?.hidden).toBe(false);
      expect(gridSwitch()?.selected).toBe(true);
      expect(gridSwitch()?.disabled).toBe(false);
      const hint = document.querySelector('#device-detail-surplus-grid-unreadable-hint') as HTMLElement;
      expect(hint.hidden).toBe(false);
      expect(hint.textContent).toContain('Until then, it waits for surplus.');
    });

    it('is not offered on a stepped device that is not a charger', async () => {
      await openPanel({ device: buildSteppedHeater(), surplusWilling: true });
      expect(trackRow()?.hidden).toBe(false);
      expect(gridRow()?.hidden).toBe(true);
    });

    it('is disabled with the surplus switch while Power-limit control is off', async () => {
      await openPanel({ device: buildCharger(), surplusWilling: true, controllable: false });
      expect(gridRow()?.hidden).toBe(false);
      expect(gridSwitch()?.disabled).toBe(true);
    });

    it('saves the choice into the charger\'s entry', async () => {
      const { state } = await openPanel({ device: buildCharger(), surplusWilling: true });
      const control = gridSwitch()!;
      control.selected = true;
      control.dispatchEvent(new Event('change'));
      await flushPromises();
      expect(state.priceOptimizationSettings['charger-1']).toMatchObject({
        surplusWilling: true, gridWhenPanelsStop: true,
      });
    });
  });

  describe('copy', () => {
    it('labels a charger by what happens to it', async () => {
      await openPanel({ device: buildCharger() });
      expect(trackLabel()?.textContent).toBe('Charge on solar surplus');
    });

    it('labels a non-charger stepped device differently, because what happens differs', async () => {
      await openPanel({ device: buildSteppedHeater() });
      expect(trackLabel()?.textContent).toBe('Match solar surplus');
    });

  });
});


it('keeps an unsaved power figure when accepted charging setup changes', async () => {
  vi.resetModules();
  buildDom();
  mockSiblings();
  await openPanel({ device: buildBinaryPump({ expectedPowerKw: 0.8, expectedPowerSource: 'default' }) });
  const field = document.getElementById('device-detail-expected-power') as HTMLInputElement;
  field.value = '1500';
  const { CHARGING_SETUP_UPDATED } = await import('../src/ui/chargingSetupFacts.ts');
  document.dispatchEvent(new Event(CHARGING_SETUP_UPDATED));
  expect(field.value).toBe('1500');
});
