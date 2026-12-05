// The per-device "Leave off until turned on again" control is offered only for
// devices PELS can actually switch — i.e. ones with a binary control capability,
// which is exactly what the runtime detection requires (`isBinaryPlanDevice`).
// Power metadata is NOT the gate: a temperature-only or step-only device reports
// power while having no binary handle, and offering the switch there would
// persist a setting that can never take effect.
//
// The switch is additionally disabled — with a visible "why" — while Managed or
// Power-limit control is off, and warns (without blocking) while a smart task is
// active, since an explicit off action is meant to beat a smart task.
import { createHomeyMock } from './helpers/homeyApiMock';
import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices';
import { mockDeviceDetailCollaborators } from './helpers/deviceDetailCollaborators.ts';

const flushPromises = () => new Promise<void>((resolve) => {
  setTimeout(() => resolve(), 0);
});

const buildDom = () => {
  document.body.innerHTML = `
    <div id="toast"></div>
    <md-dialog id="temperature-control-confirm-dialog">
      <p id="temperature-control-confirm-message"></p>
      <ul id="temperature-control-confirm-consequences"></ul>
    </md-dialog>
    <div id="device-detail-overlay" hidden>
      <div id="device-detail-panel">
        <div id="device-detail-title"></div>
        <button id="device-detail-close"></button>
        <details id="device-detail-setup-disclosure"><summary></summary></details>
        <div id="device-detail-native-wiring-row" hidden></div>
        <md-switch id="device-detail-native-wiring"></md-switch>
        <md-switch id="device-detail-managed"></md-switch>
        <div class="md-switch-row" id="device-detail-controllable-row">
          <md-switch id="device-detail-controllable"></md-switch>
          <small class="field__hint" id="device-detail-start-rule" hidden></small>
        </div>
        <div class="md-switch-row" id="device-detail-temperature-control-disabled-row" hidden>
          <md-filled-select id="device-detail-temperature-control-disabled">
            <md-select-option value="mode"></md-select-option>
            <md-select-option value="external"></md-select-option>
            <md-select-option value="update_mode"></md-select-option>
            <md-select-option value="hold_until_change"></md-select-option>
          </md-filled-select>
          <small id="device-detail-temperature-control-hint"></small>
          <small id="device-detail-temperature-control-power-hint" hidden></small>
          <small id="device-detail-temperature-control-disabled-smart-task-hint" hidden></small>
        </div>
        <div class="md-switch-row" id="device-detail-start-policy-row" hidden>
          <md-switch id="device-detail-start-policy"></md-switch>
          <small class="field__hint" id="device-detail-start-policy-no-task-hint" hidden></small>
          <small class="field__hint" id="device-detail-start-policy-paused-hint" hidden></small>
        </div>
        <div class="md-switch-row" id="device-detail-respect-external-off-row" hidden>
          <md-switch id="device-detail-respect-external-off"></md-switch>
          <small class="field__hint" id="device-detail-respect-external-off-temperature-hint" hidden>This covers on and off only. PELS still sets this device’s temperature as usual, unless Keep the new temperature is selected above.</small>
          <small class="field__hint" id="device-detail-respect-external-off-power-limit-hint" hidden>Turn on Power-limit control above first — this setting applies when PELS controls whether the device runs.</small>
          <small class="field__hint" id="device-detail-respect-external-off-charging-activity-hint" hidden></small>
          <small class="field__hint" id="device-detail-respect-external-off-smart-task-hint" hidden>This device has an active smart task. In its booked hours, PELS can turn the device on when there is available power, even after it was turned off elsewhere.</small>
        </div>
        <md-switch id="device-detail-price-opt"></md-switch>
        <div class="md-switch-row" id="device-detail-surplus-opt-row" hidden>
          <md-switch id="device-detail-surplus-opt"></md-switch>
        </div>
        <div class="md-switch-row" id="device-detail-dump-load-row" hidden>
          <md-switch id="device-detail-dump-load-opt"></md-switch>
        </div>
        <section id="device-detail-surplus-section" style="display:none">
          <md-filled-text-field id="device-detail-surplus-delta"></md-filled-text-field>
        </section>
        <md-switch id="device-detail-budget-exempt"></md-switch>
        <div id="device-detail-control-model-row">
          <select id="device-detail-control-model"></select>
        </div>
        <section id="device-detail-modes-section">
          <p id="device-detail-modes-help"></p>
          <div id="device-detail-modes"></div>
        </section>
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
  const dialog = temperatureConfirmation();
  Object.assign(dialog, { open: false, returnValue: '', show: () => { dialog.open = true; } });
};

const temperatureConfirmation = () => document.querySelector('#temperature-control-confirm-dialog') as HTMLElement & {
  open: boolean; returnValue: string;
};
const finishTemperatureConfirmation = (value?: string) => {
  const dialog = temperatureConfirmation();
  if (value !== undefined) dialog.returnValue = value;
  dialog.open = false;
  dialog.dispatchEvent(new Event('close'));
};

const buildBinaryDevice = (overrides: Partial<SettingsUiDeviceSnapshot> = {}): SettingsUiDeviceSnapshot => ({
  id: 'heater-1',
  name: 'Water heater',
  targets: [],
  deviceType: 'onoff',
  deviceClass: 'socket',
  powerCapable: true,
  binaryControl: { on: true },
  binaryControllable: true,
  capabilities: ['onoff'],
  ...overrides,
}) as SettingsUiDeviceSnapshot;

const mockSiblings = () => {
  mockDeviceDetailCollaborators();
};

type OpenPanelParams = {
  device: SettingsUiDeviceSnapshot;
  managed?: boolean;
  controllable?: boolean;
  optedIn?: boolean;
  pelsOnly?: boolean;
  activeSmartTask?: boolean;
  storedOptInMap?: Record<string, unknown>;
  temperatureControlDisabled?: boolean;
  storedTemperatureControlDisabledMap?: Record<string, unknown>;
  modeTarget?: number;
  priceEnabled?: boolean;
  surplusWilling?: boolean;
  surplusPoolReachable?: boolean;
  priceSettingsLoaded?: boolean;
};

const openPanel = async (params: OpenPanelParams) => {
  const homeyModule = await import('../src/ui/homey.ts');
  const homey = createHomeyMock({ settings: {
    ...(params.storedOptInMap ? { respect_external_off_devices: params.storedOptInMap } : {}),
    ...(params.storedTemperatureControlDisabledMap
      ? { temperature_control_disabled_devices: params.storedTemperatureControlDisabledMap }
      : {}),
  } });
  homeyModule.setHomeyClient(homey);
  const { initDeviceDetailHandlers, openDeviceDetail } = await import('../src/ui/deviceDetail/index.ts');
  const { state } = await import('../src/ui/state.ts');

  const deviceId = params.device.id;
  state.latestDevices = [params.device];
  state.managedMap = { [deviceId]: params.managed ?? true };
  state.controllableMap = { [deviceId]: params.controllable ?? true };
  state.budgetExemptMap = {};
  state.respectExternalOffMap = params.optedIn ? { [deviceId]: true } : {};
  state.deviceStartPolicyMap = params.pelsOnly ? { [deviceId]: 'pels_only' } : {};
  state.temperatureControlDisabledMap = params.temperatureControlDisabled ? { [deviceId]: true } : {};
  state.priceOptimizationSettings = params.surplusWilling
    ? {
      [deviceId]: {
        enabled: false,
        cheapDelta: 0,
        expensiveDelta: 0,
        priceConfigured: false,
        surplusWilling: true,
        surplusDelta: 0,
        gridWhenPanelsStop: false,
      },
    }
    : params.priceEnabled
    ? {
      [deviceId]: {
        enabled: true,
        cheapDelta: 3,
        expensiveDelta: -2,
        priceConfigured: true,
        surplusWilling: false,
        surplusDelta: 2,
        gridWhenPanelsStop: false,
      },
    }
    : {};
  state.capacityPriorities = { Home: { [deviceId]: 1 } };
  state.modeTargets = { Home: params.modeTarget === undefined ? {} : { [deviceId]: params.modeTarget } };
  state.activeMode = 'Home';
  state.editingMode = 'Home';
  state.loadedModeHomeId = 'main';
  state.deviceSettingMapsLoaded = true;
  state.priceOptimizationSettingsLoaded = params.priceSettingsLoaded ?? true;
  state.devicesLoaded = true;
  state.surplusPoolReachable = params.surplusPoolReachable ?? true;
  if (params.activeSmartTask) {
    state.deferredObjectiveSettings = {
      objectivesByDeviceId: {
        [deviceId]: {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 65,
          deadlineAtMs: Date.now() + 60 * 60_000,
        },
      },
    } as typeof state.deferredObjectiveSettings;
  }

  // The real meter-area read, through the mock's default `/ui_homes` (one home):
  // a solar rule waits for it.
  const { refreshHomeBadges } = await import('../src/ui/homeBadges.ts');
  await refreshHomeBadges();
  initDeviceDetailHandlers();
  openDeviceDetail(deviceId);
  await flushPromises();
  return { state, homey, openDeviceDetail };
};

type MdSwitchLike = HTMLElement & { selected?: boolean; disabled?: boolean };
const row = () => document.querySelector('#device-detail-respect-external-off-row') as HTMLElement | null;
const toggle = () => document.querySelector('#device-detail-respect-external-off') as MdSwitchLike | null;
const powerLimitHint = () => document.querySelector('#device-detail-respect-external-off-power-limit-hint') as HTMLElement | null;
const smartTaskHint = () => document.querySelector('#device-detail-respect-external-off-smart-task-hint') as HTMLElement | null;
const chargingActivityHint = () => document.querySelector(
  '#device-detail-respect-external-off-charging-activity-hint',
) as HTMLElement | null;
const temperatureHint = () => document.querySelector('#device-detail-respect-external-off-temperature-hint') as HTMLElement | null;
const temperatureControlRow = () => document.querySelector(
  '#device-detail-temperature-control-disabled-row',
) as HTMLElement | null;
const temperatureControlToggle = () => document.querySelector(
  '#device-detail-temperature-control-disabled',
) as (HTMLElement & { value: string; disabled: boolean }) | null;
const temperatureControlSmartTaskHint = () => document.querySelector(
  '#device-detail-temperature-control-disabled-smart-task-hint',
) as HTMLElement | null;

const buildTemperatureBinaryDevice = (overrides: Partial<SettingsUiDeviceSnapshot> = {}): SettingsUiDeviceSnapshot => (
  buildBinaryDevice({
    deviceType: 'temperature',
    deviceClass: 'thermostat',
    targets: [{ id: 'target_temperature', value: 20, unit: '°C' }],
    capabilities: ['onoff', 'target_temperature', 'measure_temperature'],
    ...overrides,
  })
);

describe('device detail "Leave off until turned on again" gating', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
    mockSiblings();
  });

  const buildActivityCharger = () => buildBinaryDevice({
    id: 'charger-1',
    name: 'Car battery',
    deviceClass: 'evcharger',
    isEvCharger: true,
    capabilities: ['evcharger_charging', 'evcharger_charging_state'],
    controlAdapter: {
      kind: 'capability_adapter', activationRequired: false, activationEnabled: true,
      binaryAxis: 'charging_activity',
    },
  });

  it.each([false, true])('shows an unsupported charger switch disabled and off (stored opt-in %s)', async (optedIn) => {
    await openPanel({ device: buildActivityCharger(), optedIn });
    expect(row()?.hidden).toBe(false);
    expect(toggle()?.selected).toBe(false);
    expect(toggle()?.disabled).toBe(true);
    expect(chargingActivityHint()?.hidden).toBe(false);
    expect(powerLimitHint()?.hidden).toBe(true);
  });

  it('offers the switch when the activity adapter can distinguish a stop', async () => {
    const device = buildActivityCharger();
    await openPanel({ device: {
      ...device,
      controlAdapter: { ...device.controlAdapter!, activityOffEvidence: 'other' },
    } });
    expect(row()?.hidden).toBe(false);
    expect(toggle()?.disabled).toBe(false);
    expect(chargingActivityHint()?.hidden).toBe(true);
  });

  it('hides the charging-activity hint for an ordinary switch', async () => {
    await openPanel({ device: buildBinaryDevice() });
    expect(row()?.hidden).toBe(false);
    expect(chargingActivityHint()?.hidden).toBe(true);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows the row on a device PELS can switch', async () => {
    await openPanel({ device: buildBinaryDevice() });
    expect(row()?.hidden).toBe(false);
    expect(toggle()?.disabled).toBe(false);
  });

  it('shows the row on an EV charger, whose control capability is its own', async () => {
    await openPanel({
      device: buildBinaryDevice({
        deviceClass: 'evcharger',
        binaryControllable: true,
        isEvCharger: true,
        capabilities: ['evcharger_charging', 'evcharger_charging_state'],
      }),
    });
    expect(row()?.hidden).toBe(false);
  });

  it('hides the row on a device with no binary control capability', async () => {
    // Power metadata alone is not enough: detection rejects a non-binary device,
    // so the switch would persist a setting that never takes effect.
    await openPanel({
      device: buildBinaryDevice({
        deviceType: 'temperature',
        binaryControllable: false,
        targets: [{ id: 'target_temperature', value: 20, unit: '°C' }],
        capabilities: ['target_temperature'],
      }),
    });
    expect(row()?.hidden).toBe(true);
  });

  it('keeps the row visible (escape hatch) when opted in but the shape no longer qualifies', async () => {
    // The only opt-OUT must stay reachable, or the device is held off with no way back.
    await openPanel({
      device: buildBinaryDevice({ binaryControllable: false, capabilities: [] }),
      optedIn: true,
    });
    expect(row()?.hidden).toBe(false);
    expect(toggle()?.selected).toBe(true);
  });

  it('reflects the persisted opt-in on the switch', async () => {
    await openPanel({ device: buildBinaryDevice(), optedIn: true });
    expect(toggle()?.selected).toBe(true);
  });

  it('hides the row while Power-limit control is off', async () => {
    // While Power-limit control is off PELS never resumes the device, so there
    // is nothing to decide here: the row sits under that switch as its
    // sub-option (owner ruling 2026-10-10). Not a detection limit — detection
    // is plan-independent — and loosening it once invited owners to pair the
    // hold with a booking Flow that turns the device off, which leaves it off
    // for good.
    await openPanel({ device: buildBinaryDevice(), controllable: false });
    expect(row()?.hidden).toBe(true);
  });

  it('keeps an opted-in row while Power-limit control is off, saying why it does nothing now', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: false, optedIn: true });
    expect(row()?.hidden).toBe(false);
    expect(toggle()?.disabled).toBe(false);
    expect(powerLimitHint()?.hidden).toBe(false);
    expect(powerLimitHint()?.textContent).toContain('Power-limit control');
  });

  it('tells a thermostat owner the hold covers on and off only', async () => {
    // The hold says nothing about a setpoint: PELS keeps writing the mode
    // target while it leaves the device off, unless Keep the new temperature is
    // selected. An owner who tests the hold assumes PELS has let go entirely.
    await openPanel({ device: buildTemperatureBinaryDevice() });
    expect(temperatureHint()?.hidden).toBe(false);
    expect(temperatureHint()?.textContent).toContain('on and off only');
    expect(toggle()?.disabled).toBe(false);
  });

  it('hides the on/off-only hint on a device with no temperature target', async () => {
    await openPanel({ device: buildBinaryDevice() });
    expect(temperatureHint()?.hidden).toBe(true);
  });

  it('disables the switch on an unmanaged device without shouting about power limits', async () => {
    await openPanel({ device: buildBinaryDevice(), managed: false });
    expect(toggle()?.disabled).toBe(true);
    expect(powerLimitHint()?.hidden).toBe(true);
  });

  it('explains but does NOT block while a smart task is active', async () => {
    // A smart task's booked hours win over the hold; the hint says so, and the
    // hold still applies in every other hour.
    await openPanel({ device: buildBinaryDevice(), activeSmartTask: true });
    expect(toggle()?.disabled).toBe(false);
    expect(smartTaskHint()?.hidden).toBe(false);
    expect(smartTaskHint()?.textContent).toContain('In its booked hours, PELS can turn the device on');
  });

  it('keeps an opted-in switch toggleable when the device stops qualifying', async () => {
    // Power metadata disappears, native wiring becomes required, Managed goes
    // off — the row stays visible, but a DISABLED switch would leave no way to
    // remove the opt-in, and PELS would silently honour it again if the device
    // later qualified.
    await openPanel({ device: buildBinaryDevice(), optedIn: true, managed: false });
    expect(row()?.hidden).toBe(false);
    expect(toggle()?.selected).toBe(true);
    expect(toggle()?.disabled).toBe(false);
  });

  it('hides both hints when nothing is in the way', async () => {
    await openPanel({ device: buildBinaryDevice() });
    expect(powerLimitHint()?.hidden).toBe(true);
    expect(smartTaskHint()?.hidden).toBe(true);
  });
});

// "Only PELS starts this device" is the complement: it applies only while
// Power-limit control is OFF. With power limiting on PELS already decides when
// the device runs, the runtime does not apply the policy, and the row is hidden
// (owner ruling, 2026-09-25).
describe('device detail "Only PELS starts this device" row', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
    mockSiblings();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const startPolicyRow = () => document.querySelector('#device-detail-start-policy-row') as HTMLElement | null;
  const startPolicyToggle = () => document.querySelector('#device-detail-start-policy') as MdSwitchLike | null;
  const pausedHint = () => document.querySelector('#device-detail-start-policy-paused-hint') as HTMLElement | null;
  const noTaskHint = () => document.querySelector('#device-detail-start-policy-no-task-hint') as HTMLElement | null;

  it('is offered while Power-limit control is off, for a device with a Smart task', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: false, activeSmartTask: true });
    expect(startPolicyRow()?.hidden).toBe(false);
    expect(startPolicyToggle()?.disabled).toBe(false);
    expect(pausedHint()?.hidden).toBe(true);
  });

  it('is hidden for a device without a Smart task, where it would switch the device off for good', async () => {
    // Most homes never use Smart tasks; the device page is about power
    // limiting, and a task's own page links here (owner ruling 2026-10-10).
    await openPanel({ device: buildBinaryDevice(), controllable: false });
    expect(startPolicyRow()?.hidden).toBe(true);
  });

  it('is hidden while Power-limit control is on for a device not opted in', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: true });
    expect(startPolicyRow()?.hidden).toBe(true);
  });

  it('stays offered after a cleared task, on the history evidence the suggestion also uses', async () => {
    const { recordSmartTaskHistoryDevices } = await import('../src/ui/smartTaskUsage.ts');
    recordSmartTaskHistoryDevices(['heater-1']);
    await openPanel({ device: buildBinaryDevice(), controllable: false });
    expect(startPolicyRow()?.hidden).toBe(false);
  });

  it('is where the "Keep within Smart tasks" suggestion lands, with Setup open', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: false, activeSmartTask: true });
    const setup = document.querySelector('#device-detail-setup-disclosure') as HTMLDetailsElement;
    setup.open = false;
    const scrolled = vi.fn();
    const target = startPolicyRow();
    if (target) target.scrollIntoView = scrolled;
    const { openDeviceDetailAt } = await import('../src/ui/deviceDetail/index.ts');
    openDeviceDetailAt('heater-1', 'start-policy');
    expect(setup.open).toBe(true);
    expect(scrolled).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
  });

  it('says an opted-in device\u2019s setting is paused while power limiting is on, and can still clear it', async () => {
    // A Flow can turn power limiting off (`disable_device_capacity_control`), and
    // the stored choice applies again then, so the owner must be able to see it
    // and switch it off. The no-task warning would be false here: PELS starts the
    // device on capacity.
    await openPanel({ device: buildBinaryDevice(), controllable: true, pelsOnly: true });
    expect(startPolicyRow()?.hidden).toBe(false);
    expect(startPolicyToggle()?.selected).toBe(true);
    expect(startPolicyToggle()?.disabled).toBe(false);
    expect(pausedHint()?.hidden).toBe(false);
    expect(noTaskHint()?.hidden).toBe(true);
  });

  it('keeps the stored choice when power limiting pauses it, and applies it again when it goes off', async () => {
    const { state } = await openPanel({ device: buildBinaryDevice(), controllable: false, pelsOnly: true });
    expect(startPolicyToggle()?.selected).toBe(true);
    expect(noTaskHint()?.hidden).toBe(false);

    const powerLimit = document.querySelector('#device-detail-controllable') as MdSwitchLike;
    powerLimit.selected = true;
    powerLimit.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
    expect(pausedHint()?.hidden).toBe(false);
    expect(noTaskHint()?.hidden).toBe(true);
    expect(state.deviceStartPolicyMap).toEqual({ 'heater-1': 'pels_only' });

    powerLimit.selected = false;
    powerLimit.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
    expect(pausedHint()?.hidden).toBe(true);
    expect(startPolicyToggle()?.selected).toBe(true);
  });
});

describe('device detail start rule under Power-limit control', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
    mockSiblings();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const startRule = () => document.querySelector('#device-detail-start-rule') as HTMLElement | null;

  it('says PELS also turns the device on, including after it was turned off elsewhere', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: true });
    expect(startRule()?.hidden).toBe(false);
    expect(startRule()?.textContent)
      .toBe('PELS turns it on whenever power allows, even after it was turned off elsewhere.');
  });

  it('says an outside off holds with Leave off until turned on again', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: true, optedIn: true });
    expect(startRule()?.textContent)
      .toBe('PELS turns it on whenever power allows, unless it was turned off elsewhere.');
  });

  it('says when the rule applies while a Smart task is running, since the task decides then', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: false, activeSmartTask: true });
    expect(startRule()?.textContent).toBe(
      'When no smart task is running, PELS does not start it. If it is started elsewhere, PELS leaves it running.',
    );
  });

  it('says PELS does not start the device while Power-limit control is off', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: false });
    expect(startRule()?.textContent)
      .toBe('PELS does not start it. If it is started elsewhere, PELS leaves it running.');
  });

  it('says a device on Run on solar surplus runs on the surplus', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: true, surplusWilling: true });
    expect(startRule()?.textContent).toBe('PELS runs it on your solar surplus.');
  });

  it('does not claim solar running where no surplus can fund it: the runtime starts the device then', async () => {
    await openPanel({
      device: buildBinaryDevice(), controllable: true, surplusWilling: true, surplusPoolReachable: false,
    });
    expect(startRule()?.textContent)
      .toBe('PELS turns it on whenever power allows, even after it was turned off elsewhere.');
  });

  it('states the rule with Power-limit control off before the price settings load, since it reads none', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: false, priceSettingsLoaded: false });
    expect(startRule()?.textContent)
      .toBe('PELS does not start it. If it is started elsewhere, PELS leaves it running.');
  });

  it('waits for the price settings before stating a rule with Power-limit control on', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: true, priceSettingsLoaded: false });
    expect(startRule()?.hidden).toBe(true);
  });

  it('leaves Only PELS starts this device to its own row', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: false, pelsOnly: true });
    expect(startRule()?.hidden).toBe(true);
  });

  it('states nothing for an unmanaged device', async () => {
    await openPanel({ device: buildBinaryDevice(), managed: false });
    expect(startRule()?.hidden).toBe(true);
  });

  it('is where a Smart task\u2019s Change link lands, with Setup open', async () => {
    await openPanel({ device: buildBinaryDevice(), controllable: true });
    const setup = document.querySelector('#device-detail-setup-disclosure') as HTMLDetailsElement;
    setup.open = false;
    const scrolled = vi.fn();
    const target = document.querySelector('#device-detail-controllable-row') as HTMLElement;
    target.scrollIntoView = scrolled;
    const { openDeviceDetailAt } = await import('../src/ui/deviceDetail/index.ts');
    openDeviceDetailAt('heater-1', 'power-limit');
    expect(setup.open).toBe(true);
    expect(scrolled).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
  });
});

describe('device detail "Leave off until turned on again" write', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
    mockSiblings();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const flip = async (selected: boolean) => {
    const sw = toggle();
    if (!sw) throw new Error('switch missing');
    sw.selected = selected;
    sw.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
  };

  it('preserves other devices and drops stale false entries', async () => {
    const { homey } = await openPanel({
      device: buildBinaryDevice(),
      storedOptInMap: { 'other-1': true, 'stale-1': false },
    });
    await flip(true);
    expect(homey.__settingsStore.respect_external_off_devices).toEqual({
      'other-1': true,
      'heater-1': true,
    });
  });

  it('does not treat a malformed fresh read as authoritative', async () => {
    // The runtime rejects such a map wholesale and keeps its own last-good copy.
    // Building the write from it would persist a map derived from a corrupt
    // read; the UI's last-known map is the better evidence, so that is what the
    // change is applied to.
    const { state, homey } = await openPanel({
      device: buildBinaryDevice(),
      storedOptInMap: { 'other-1': true, 'junk-1': 'yes' },
    });
    state.respectExternalOffMap = { 'other-1': true };
    await flip(true);
    expect(homey.__settingsStore.respect_external_off_devices).toEqual({
      'other-1': true,
      'heater-1': true,
    });
  });

  it('appears, enabled, as soon as Power-limit control is turned on', async () => {
    // The row is the sub-option of Power-limit control. If the panel does not
    // re-sync on that write, the owner turns it on and the row stays hidden.
    await openPanel({ device: buildBinaryDevice(), controllable: false });
    expect(row()?.hidden).toBe(true);

    const powerLimit = document.querySelector('#device-detail-controllable') as MdSwitchLike;
    powerLimit.selected = true;
    powerLimit.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();

    expect(row()?.hidden).toBe(false);
    expect(toggle()?.disabled).toBe(false);
    expect(powerLimitHint()?.hidden).toBe(true);
  });

  it('opting out removes only this device, keeping the blob sparse', async () => {
    const { homey } = await openPanel({
      device: buildBinaryDevice(),
      optedIn: true,
      storedOptInMap: { 'other-1': true, 'heater-1': true },
    });
    await flip(false);
    expect(homey.__settingsStore.respect_external_off_devices).toEqual({ 'other-1': true });
  });
});

describe('device detail "Disable temperature control"', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
    mockSiblings();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('offers temperature choices even without a binary control', async () => {
    await openPanel({ device: buildTemperatureBinaryDevice() });
    expect(temperatureControlRow()?.hidden).toBe(false);

    vi.resetModules();
    buildDom();
    mockSiblings();
    await openPanel({ device: buildTemperatureBinaryDevice({ binaryControllable: false, capabilities: ['target_temperature'] }) });
    expect(temperatureControlRow()?.hidden).toBe(false);
  });

  it('blocks opt-in during an active Smart task but keeps opt-out reachable', async () => {
    await openPanel({ device: buildTemperatureBinaryDevice(), activeSmartTask: true });
    expect(temperatureControlToggle()?.querySelector('[value="external"]')?.hasAttribute('disabled')).toBe(true);
    expect(temperatureControlSmartTaskHint()?.hidden).toBe(false);

    vi.resetModules();
    buildDom();
    mockSiblings();
    await openPanel({
      device: buildTemperatureBinaryDevice({ binaryControllable: false, capabilities: ['target_temperature'] }),
      activeSmartTask: true,
      temperatureControlDisabled: true,
    });
    expect(temperatureControlRow()?.hidden).toBe(false);
    expect(temperatureControlToggle()?.value).toBe('external');
    expect(temperatureControlToggle()?.disabled).toBe(false);
  });

  it('refreshes the blocker when a Smart task is created and cleared while open', async () => {
    const { state } = await openPanel({ device: buildTemperatureBinaryDevice() });
    expect(temperatureControlToggle()?.disabled).toBe(false);

    state.deferredObjectiveSettings = {
      objectivesByDeviceId: {
        'heater-1': {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 65,
          deadlineAtMs: Date.now() + 60 * 60_000,
        },
      },
    } as typeof state.deferredObjectiveSettings;
    document.dispatchEvent(new CustomEvent('deferred-objectives-updated'));
    expect(temperatureControlToggle()?.querySelector('[value="external"]')?.hasAttribute('disabled')).toBe(true);

    state.deferredObjectiveSettings = { objectivesByDeviceId: {} };
    document.dispatchEvent(new CustomEvent('deferred-objectives-updated'));
    expect(temperatureControlToggle()?.disabled).toBe(false);
  });

  it('persists a strict sparse map without deleting another device', async () => {
    const { homey } = await openPanel({
      device: buildTemperatureBinaryDevice(),
      storedTemperatureControlDisabledMap: { 'other-1': true, stale: false },
    });
    const sw = temperatureControlToggle();
    if (!sw) throw new Error('temperature-control switch missing');
    sw.value = 'external';
    sw.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
    expect(homey.__settingsStore.temperature_control_modes).toEqual({ 'heater-1': 'external' });
    expect(homey.__settingsStore.temperature_control_disabled_devices).toEqual({ 'other-1': true, stale: false });
  });

  it('saves as current mode target while keeping mode targets editable and disabling price adjustments', async () => {
    const { state, homey } = await openPanel({ device: buildTemperatureBinaryDevice(), priceEnabled: true });
    homey.__settingsStore.temperature_control_modes = { other: 'external' };
    const select = temperatureControlToggle();
    if (!select) throw new Error('temperature control missing');
    select.value = 'update_mode';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(temperatureConfirmation().open).toBe(true);
    expect(select.value).toBe('mode');
    expect(homey.__settingsStore.temperature_control_modes).toEqual({ other: 'external' });
    expect(temperatureConfirmation().textContent).toContain('Price-based temperature adjustments will stop.');
    finishTemperatureConfirmation('confirm');
    await flushPromises();
    expect(homey.__settingsStore.temperature_control_modes).toEqual({ other: 'external', 'heater-1': 'update_mode' });
    expect(state.temperatureControlDisabledMap['heater-1']).toBe(false);
    expect((document.querySelector('#device-detail-price-opt') as MdSwitchLike).disabled).toBe(true);
    expect((document.querySelector('#device-detail-price-opt') as MdSwitchLike).selected).toBe(false);
    expect(document.querySelector('#device-detail-temperature-control-power-hint')?.textContent)
      .toContain('still limits');
    const modeInput = document.querySelector<MdSwitchLike>('.detail-mode-temp[data-mode="Home"]');
    expect(modeInput).not.toBeNull();
    expect(modeInput?.disabled).toBe(false);
  });

  it('keeps power limiting when a temperature-only device saves changes as its mode target', async () => {
    // "Save as current mode target" switches off the offsets, not the limit: the
    // owner's limited temperature still applies, so nothing to warn about and no
    // dialog. Only "Keep the new temperature" takes the setpoint away.
    const { homey } = await openPanel({ device: buildTemperatureBinaryDevice({
      capabilities: ['target_temperature', 'measure_temperature'], binaryControl: undefined, binaryControllable: false,
    }) });
    const select = temperatureControlToggle()!;
    select.value = 'update_mode';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
    expect(temperatureConfirmation().open).toBe(false);
    expect(homey.__settingsStore.temperature_control_modes).toEqual({ 'heater-1': 'update_mode' });
    expect((document.querySelector('#device-detail-controllable') as MdSwitchLike).disabled).toBe(false);
    expect(document.querySelector('#device-detail-temperature-control-power-hint')?.textContent)
      .toContain('still limits');
  });

  it('explains that keeping the new temperature on a temperature-only device removes power limiting', async () => {
    await openPanel({ device: buildTemperatureBinaryDevice({
      capabilities: ['target_temperature', 'measure_temperature'], binaryControl: undefined, binaryControllable: false,
    }) });
    const select = temperatureControlToggle()!;
    select.value = 'external';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(temperatureConfirmation().textContent).toContain('no longer be able to limit');
    finishTemperatureConfirmation('confirm');
    await flushPromises();
    expect((document.querySelector('#device-detail-controllable') as MdSwitchLike).disabled).toBe(true);
    expect(document.querySelector('#device-detail-temperature-control-power-hint')?.textContent).toContain('cannot limit');
  });

  it('saves Keep until the next change without disabling price adjustments or power limiting', async () => {
    const { homey } = await openPanel({ device: buildTemperatureBinaryDevice(), priceEnabled: true });
    const select = temperatureControlToggle()!;
    select.value = 'hold_until_change';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();

    expect(temperatureConfirmation().open).toBe(false);
    expect(homey.__settingsStore.temperature_control_modes).toEqual({ 'heater-1': 'hold_until_change' });
    expect((document.querySelector('#device-detail-price-opt') as MdSwitchLike).disabled).toBe(false);
    expect((document.querySelector('#device-detail-price-opt') as MdSwitchLike).selected).toBe(true);
    expect((document.querySelector('#device-detail-controllable') as MdSwitchLike).disabled).toBe(false);
    expect(document.querySelector('#device-detail-temperature-control-power-hint')?.textContent)
      .toContain('still limits');
  });

  it.each(['update_mode', 'hold_until_change'])('blocks setting %s during an active Smart task', async (choice) => {
    const { homey } = await openPanel({ device: buildTemperatureBinaryDevice(), activeSmartTask: true });
    const select = temperatureControlToggle()!;
    expect(select.querySelector(`[value="${choice}"]`)?.hasAttribute('disabled')).toBe(true);
    select.value = choice;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
    expect(homey.__settingsStore.temperature_control_modes).toBeUndefined();
  });

  it('warns that a hand-set temperature is not saved while limited, and leaves everything saved on Cancel', async () => {
    // Saving as current mode target keeps the configured limit in force; what
    // the owner needs to hear is the one thing it changes for a limited device.
    const { state, homey } = await openPanel({ device: buildTemperatureBinaryDevice() });
    const limiting = { 'heater-1': { action: 'set_temperature' as const, temperature: 16, coolingTemperature: 28 } };
    state.shedBehaviors = limiting;
    homey.__settingsStore.overshoot_behaviors = limiting;
    const select = temperatureControlToggle()!;
    select.value = 'update_mode';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(temperatureConfirmation().open).toBe(true);
    expect(temperatureConfirmation().textContent).toContain('not saved as the mode target');
    expect(homey.__settingsStore.temperature_control_modes).toBeUndefined();
    finishTemperatureConfirmation('cancel');
    await flushPromises();
    expect(select.value).toBe('mode');
    expect(homey.__settingsStore.temperature_control_modes).toBeUndefined();
    expect(homey.__settingsStore.overshoot_behaviors).toEqual(limiting);
  });

  it('never reuses confirmation when a later dialog is dismissed', async () => {
    const { state, homey } = await openPanel({ device: buildTemperatureBinaryDevice(), priceEnabled: true });
    state.priceOptimizationSettings['heater-1'].surplusWilling = true;
    const select = temperatureControlToggle()!;
    select.value = 'update_mode';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(temperatureConfirmation().textContent).toContain('Solar-surplus temperature adjustments will stop.');
    finishTemperatureConfirmation('confirm');
    await flushPromises();
    select.value = 'mode';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
    expect(temperatureConfirmation().open).toBe(false);
    expect(homey.__settingsStore.temperature_control_modes).toEqual({ 'heater-1': 'mode' });
    select.value = 'external';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(temperatureConfirmation().returnValue).toBe('');
    finishTemperatureConfirmation();
    await flushPromises();
    expect(homey.__settingsStore.temperature_control_modes).toEqual({ 'heater-1': 'mode' });
  });

  it('does not save a confirmation after the device panel closes', async () => {
    const { homey } = await openPanel({ device: buildTemperatureBinaryDevice(), priceEnabled: true });
    const select = temperatureControlToggle()!;
    select.value = 'update_mode';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector<HTMLElement>('#device-detail-close')!.click();
    window.dispatchEvent(new PopStateEvent('popstate'));
    finishTemperatureConfirmation('confirm');
    await flushPromises();
    expect(homey.__settingsStore.temperature_control_modes).toBeUndefined();
  });

  it('writes the new policy independently of a malformed legacy map', async () => {
    const { homey } = await openPanel({
      device: buildTemperatureBinaryDevice(),
      storedTemperatureControlDisabledMap: { '': true, 'other-1': true },
    });
    const sw = temperatureControlToggle();
    if (!sw) throw new Error('temperature-control switch missing');
    sw.value = 'external';
    sw.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
    expect(homey.__settingsStore.temperature_control_modes).toEqual({ 'heater-1': 'external' });
  });

  it('makes target-changing controls unavailable without deleting their settings', async () => {
    const { state } = await openPanel({
      device: buildTemperatureBinaryDevice(),
      temperatureControlDisabled: true,
      modeTarget: 22,
      priceEnabled: true,
    });

    expect((document.querySelector('#device-detail-price-opt') as MdSwitchLike).disabled).toBe(true);
    expect((document.querySelector('#device-detail-price-opt') as MdSwitchLike).selected).toBe(false);
    expect(document.querySelector<HTMLElement>('#device-detail-modes-section')?.hidden).toBe(false);
    expect((document.querySelector('.detail-mode-temp') as MdSwitchLike | null)?.disabled).toBe(true);
    expect((document.querySelector('.detail-mode-temp') as HTMLElement & { value?: string })?.value).toBe('22');
    expect(document.querySelector('#device-detail-modes-help')?.textContent).toContain('won’t apply');
    expect(state.modeTargets.Home?.['heater-1']).toBe(22);
    expect(state.priceOptimizationSettings['heater-1']?.enabled).toBe(true);
  });

  it('keeps the saved authority until a pending change succeeds', async () => {
    const { state, homey } = await openPanel({ device: buildTemperatureBinaryDevice(), priceEnabled: true });
    const callbacks: Array<(error: Error | null) => void> = [];
    homey.set.mockImplementationOnce((_key, _value, callback) => { if (callback) callbacks.push(callback); });
    const sw = temperatureControlToggle();
    if (!sw) throw new Error('temperature-control switch missing');
    sw.value = 'external';
    sw.dispatchEvent(new Event('change', { bubbles: true }));

    finishTemperatureConfirmation('confirm');
    await flushPromises();
    expect(state.temperatureControlDisabledMap['heater-1']).toBeUndefined();
    expect(sw.disabled).toBe(true);
    expect((document.querySelector('#device-detail-price-opt') as MdSwitchLike).disabled).toBe(false);
    callbacks[0]?.(new Error('save failed'));
    await flushPromises();
    expect(state.temperatureControlDisabledMap['heater-1']).toBeUndefined();
    expect(temperatureControlToggle()?.value).toBe('mode');
    expect(temperatureControlToggle()?.disabled).toBe(false);
    expect((document.querySelector('#device-detail-price-opt') as MdSwitchLike).disabled).toBe(false);
    expect(document.querySelector('#device-detail-modes-help')?.textContent).toContain('PELS will set');
  });

  it('keeps another device disabled while its serialized save is pending', async () => {
    const { state, homey, openDeviceDetail } = await openPanel({
      device: buildTemperatureBinaryDevice(),
      priceEnabled: true,
    });
    const callbacks: Array<(error: Error | null) => void> = [];
    homey.set.mockImplementation((key, value, callback) => {
      homey.__settingsStore[key] = value;
      if (callback) callbacks.push(callback);
    });

    const first = temperatureControlToggle();
    if (!first) throw new Error('temperature-control switch missing');
    first.value = 'external';
    first.dispatchEvent(new Event('change', { bubbles: true }));
    finishTemperatureConfirmation('confirm');
    await flushPromises();

    const secondDevice = buildTemperatureBinaryDevice({ id: 'heater-2', name: 'Second heater' });
    state.latestDevices = [...state.latestDevices, secondDevice];
    state.managedMap['heater-2'] = true;
    state.controllableMap['heater-2'] = true;
    state.priceOptimizationSettings['heater-2'] = {
      enabled: true,
      cheapDelta: 3,
      expensiveDelta: -2,
      priceConfigured: true,
      surplusWilling: false,
      surplusDelta: 2,
      gridWhenPanelsStop: false,
    };
    openDeviceDetail('heater-2');
    const second = temperatureControlToggle();
    if (!second) throw new Error('second temperature-control switch missing');
    second.value = 'external';
    second.dispatchEvent(new Event('change', { bubbles: true }));

    finishTemperatureConfirmation('confirm');
    await flushPromises();
    expect(second.disabled).toBe(true);
    callbacks[0]?.(null);
    await flushPromises();

    expect(state.temperatureControlDisabledMap['heater-1']).toBe(true);
    expect(second.disabled).toBe(true);
    callbacks[1]?.(null);
    await flushPromises();
    expect(state.temperatureControlDisabledMap).toMatchObject({ 'heater-1': true, 'heater-2': true });
  });
});
