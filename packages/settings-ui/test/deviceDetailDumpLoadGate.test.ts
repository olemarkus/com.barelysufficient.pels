import { smartTaskReportFixture } from './helpers/smartTaskReportFixture.ts';
// The per-device "Run on solar surplus" (dump-load) control gates on the FULL
// candidacy: home has a tracked solar device, the device is a managed,
// manageable (canManageDevice — fixed for this section from day one), plain
// binary device — not temperature, not stepped, not EV. The switch is disabled
// only while Power-limit control is off; an active smart task does not lock it
// (owner ruling 2026-11-17: the device keeps running on surplus between the
// periods the task books).
// Also covers the blob round-trip: enabling writes the full valid entry
// {enabled:false, cheapDelta:0, expensiveDelta:0, surplusWilling:true}.
import { createHomeyMock } from './helpers/homeyApiMock';
import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices';
import { mockDeviceDetailCollaborators } from './helpers/deviceDetailCollaborators.ts';

const flushPromises = () => new Promise<void>((resolve) => {
  setTimeout(() => resolve(), 0);
});

const buildDom = () => {
  document.body.innerHTML = `
    <div id="toast"></div>
    <select id="settings-power-source"><option value="homey_energy">Homey Energy</option><option value="flow">Flow</option>
      <option value="__pels_power_source_unset__">Not selected</option></select>
    <div id="device-detail-overlay" hidden>
      <div id="device-detail-panel">
        <div id="device-detail-title"></div>
        <button id="device-detail-close"></button>
        <details id="device-detail-setup-disclosure"><summary></summary></details>
        <div id="device-detail-native-wiring-row" hidden></div>
        <md-switch id="device-detail-native-wiring"></md-switch>
        <md-switch id="device-detail-managed"></md-switch>
        <md-switch id="device-detail-controllable"></md-switch>
        <md-switch id="device-detail-price-opt"></md-switch>
        <div class="md-switch-row" id="device-detail-surplus-opt-row" hidden>
          <md-switch id="device-detail-surplus-opt"></md-switch>
        </div>
        <div class="md-switch-row" id="device-detail-dump-load-row" hidden>
          <md-switch id="device-detail-dump-load-opt"></md-switch>
          <small class="field__hint" id="device-detail-dump-load-power-limit-hint" hidden>Turn on Power-limit control above first — PELS needs it to switch this device on and off.</small>
        </div>
        <small class="field__hint" id="device-detail-solar-pending-hint" hidden></small>
        <section id="device-detail-surplus-section" style="display:none">
          <md-filled-text-field id="device-detail-surplus-delta"></md-filled-text-field>
        </section>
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

// A plain binary (on/off) device — no temperature target, no stepped control,
// not an EV. `powerCapable` makes it manageable.
const buildBinaryDevice = (overrides: Partial<SettingsUiDeviceSnapshot> = {}): SettingsUiDeviceSnapshot => ({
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
  hasManagedSolarDevice: boolean;
  hasExhibitedExport?: boolean;
  /** Defaults to "solar present ⇒ pool reachable", the ordinary home. Set it
   *  explicitly to cover the divergence: solar on the roof, no reachable pool. */
  surplusPoolReachable?: boolean;
  device: SettingsUiDeviceSnapshot;
  managed?: boolean;
  controllable?: boolean;
  surplusWilling?: boolean;
  activeSmartTask?: boolean;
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
        gridWhenPanelsStop: false,
      },
    }
    : {};
  state.hasManagedSolarDevice = params.hasManagedSolarDevice;
  state.hasExhibitedExport = params.hasExhibitedExport ?? false;
  state.surplusPoolReachable = params.surplusPoolReachable
    ?? (params.hasManagedSolarDevice || params.hasExhibitedExport === true);
  state.capacityPriorities = { Home: { [deviceId]: 1 } };
  state.modeTargets = { Home: {} };
  state.activeMode = 'Home';
  state.editingMode = 'Home';
  if (params.activeSmartTask) {
    state.smartTaskReport = smartTaskReportFixture({
      objectivesByDeviceId: {
        [deviceId]: {
          enabled: true,
          kind: 'temperature',
          enforcement: 'soft',
          targetTemperatureC: 65,
          deadlineAtMs: Date.now() + 60 * 60_000,
        },
      },
    } as typeof state.deferredObjectiveSettings);
  }

  initDeviceDetailHandlers();
  openDeviceDetail(deviceId);
  await flushPromises();
  return { state };
};

type MdSwitchLike = HTMLElement & { selected?: boolean; disabled?: boolean };
const dumpLoadRow = () => document.querySelector('#device-detail-dump-load-row') as HTMLElement | null;
const dumpLoadSwitch = () => document.querySelector('#device-detail-dump-load-opt') as MdSwitchLike | null;
const dumpLoadPowerLimitHint = () => document.querySelector('#device-detail-dump-load-power-limit-hint') as HTMLElement | null;

describe('device detail "Run on solar surplus" (dump-load) gating', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
    mockSiblings();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('greys the switch out and names what is missing in a home without solar', async () => {
    await openPanel({ hasManagedSolarDevice: false, device: buildBinaryDevice() });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.disabled).toBe(true);
    expect(document.querySelector('#device-detail-solar-pending-hint')?.textContent)
      .toContain('use a whole-home meter that reports grid export');
  });

  it('says solar control is on its way, under the greyed switch, before the first surplus', async () => {
    const pendingHint = () => document.querySelector('#device-detail-solar-pending-hint') as HTMLElement | null;
    await openPanel({ hasManagedSolarDevice: true, surplusPoolReachable: false, device: buildBinaryDevice() });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.disabled).toBe(true);
    expect(pendingHint()?.hidden).toBe(false);
    expect(pendingHint()?.textContent)
      .toBe('Solar control is available once PELS sees your solar produce more than the home is using.');
  });

  it.each([['flow', true], ['__pels_power_source_unset__', false]] as const)(
    'shows Flow meter guidance for source %s only if Flow is selected', async (source, explainsFlow) => {
      (document.querySelector('#settings-power-source') as HTMLSelectElement).value = source;
      await openPanel({ hasManagedSolarDevice: true, surplusPoolReachable: false, device: buildBinaryDevice() });
      expect(document.querySelector('#device-detail-solar-pending-hint')?.textContent
        ?.includes('Your Flow must send net import, negative when exporting.')).toBe(explainsFlow);
    },
  );

  it('omits solar setup guidance for a device in a meter area', async () => {
    const device = buildBinaryDevice();
    const { homeScopeMembership } = await import('../src/ui/homeScopeMembership.ts');
    homeScopeMembership.membershipByDeviceId = { [device.id]: 'garage' };
    await openPanel({ hasManagedSolarDevice: false, device });
    const hint = document.querySelector<HTMLElement>('#device-detail-solar-pending-hint');
    expect(hint?.hidden).toBe(true);
  });

  it('shows one missing prerequisite at a time, and none once the switch works', async () => {
    const pendingHint = () => document.querySelector('#device-detail-solar-pending-hint') as HTMLElement | null;
    await openPanel({ hasManagedSolarDevice: false, device: buildBinaryDevice(), controllable: false });
    expect(pendingHint()?.hidden).toBe(false);
    expect(dumpLoadPowerLimitHint()?.hidden).toBe(true);
    await openPanel({ hasManagedSolarDevice: true, device: buildBinaryDevice() });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(pendingHint()?.hidden).toBe(true);
  });

  it('shows the row on a managed plain binary device when solar is present', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildBinaryDevice() });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.disabled).toBe(false);
  });

  it('shows the row for a meter-only PV home (exhibited export, no solar device)', async () => {
    await openPanel({ hasManagedSolarDevice: false, hasExhibitedExport: true, device: buildBinaryDevice() });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.disabled).toBe(false);
  });

  it('reflects the persisted opt-in on the switch', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildBinaryDevice(), surplusWilling: true });
    expect(dumpLoadSwitch()?.selected).toBe(true);
  });

  it('hides the row on a temperature device (that modality gets the setpoint lift instead)', async () => {
    await openPanel({
      hasManagedSolarDevice: true,
      device: buildBinaryDevice({
        deviceType: 'temperature',
        targets: [{ id: 'target_temperature', value: 20, unit: '°C' }],
        capabilities: ['target_temperature', 'onoff'],
      }),
    });
    expect(dumpLoadRow()?.hidden).toBe(true);
  });

  it('hides the row on an EV charger', async () => {
    await openPanel({
      hasManagedSolarDevice: true,
      device: buildBinaryDevice({
        deviceClass: 'evcharger',
        binaryControllable: true,
        isEvCharger: true,
        capabilities: ['evcharger_charging', 'evcharger_charging_state'],
      }),
    });
    expect(dumpLoadRow()?.hidden).toBe(true);
  });

  it('hides the row on a stepped/continuous-controlled device', async () => {
    await openPanel({
      hasManagedSolarDevice: true,
      device: buildBinaryDevice({
        targetPowerConfig: { enabled: true },
      } as Partial<SettingsUiDeviceSnapshot>),
    });
    expect(dumpLoadRow()?.hidden).toBe(true);
  });

  it('hides the row on a device without a binary control capability', async () => {
    await openPanel({
      hasManagedSolarDevice: true,
      device: buildBinaryDevice({ binaryControllable: false, capabilities: [] }),
    });
    expect(dumpLoadRow()?.hidden).toBe(true);
  });

  it('hides the row on an unmanaged device', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildBinaryDevice(), managed: false });
    expect(dumpLoadRow()?.hidden).toBe(true);
  });

  it('keeps the row visible (escape hatch) when opted in but the solar device has disappeared', async () => {
    // The only opt-OUT must stay reachable even after the home's solar device
    // goes away — otherwise the device is held off forever with no way back.
    await openPanel({ hasManagedSolarDevice: false, device: buildBinaryDevice(), surplusWilling: true });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.selected).toBe(true);
    expect(dumpLoadSwitch()?.disabled).toBe(false);
  });

  it('greys the switch out on a solar home whose surplus pool cannot open', async () => {
    // Solar present, but no surplus can ever be allocated — the flow install
    // whose Flow predates signed watts. The runtime declines the posture, so
    // the toggle must decline with it.
    await openPanel({
      hasManagedSolarDevice: true,
      surplusPoolReachable: false,
      device: buildBinaryDevice(),
    });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.disabled).toBe(true);
  });

  it('keeps the row visible for an already opted-in device so the setting can be cleared', async () => {
    // Escape hatch, and it matters more than it used to: an install that opted
    // in before the pool-reachability gate existed still needs to see and turn
    // off the setting.
    await openPanel({
      hasManagedSolarDevice: true,
      surplusPoolReachable: false,
      device: buildBinaryDevice(),
      surplusWilling: true,
    });
    expect(dumpLoadRow()?.hidden).toBe(false);
  });

  it('greys the switch out for a non-opted-in device when the solar device disappears', async () => {
    await openPanel({ hasManagedSolarDevice: false, device: buildBinaryDevice() });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.disabled).toBe(true);
  });

  it('keeps the switch usable while the device has an active smart task', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildBinaryDevice(), activeSmartTask: true });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.disabled).toBe(false);
    expect(dumpLoadPowerLimitHint()?.hidden).toBe(true);
  });

  it('hides the power-limit hint when the switch is enabled', async () => {
    await openPanel({ hasManagedSolarDevice: true, device: buildBinaryDevice() });
    expect(dumpLoadSwitch()?.disabled).toBe(false);
    expect(dumpLoadPowerLimitHint()?.hidden).toBe(true);
  });

  it('disables the switch with the power-limit hint when Power-limit control is off', async () => {
    // Runtime gates surplusOnly on isCapacityControlEnabled (managed AND controllable);
    // with power-limiting off the toggle would silently do nothing, so surface why.
    await openPanel({ hasManagedSolarDevice: true, device: buildBinaryDevice(), controllable: false });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.disabled).toBe(true);
    expect(dumpLoadPowerLimitHint()?.hidden).toBe(false);
    expect(dumpLoadPowerLimitHint()?.textContent).toContain('Power-limit control');
  });

  it('is disabled by Power-limit control off, not by a smart task, when both apply', async () => {
    await openPanel({
      hasManagedSolarDevice: true,
      device: buildBinaryDevice(),
      controllable: false,
      activeSmartTask: true,
    });
    expect(dumpLoadSwitch()?.disabled).toBe(true);
    expect(dumpLoadPowerLimitHint()?.hidden).toBe(false);
  });

  it('reflects the opted-in state while disabled by power-limit-off (honest, not hidden)', async () => {
    await openPanel({
      hasManagedSolarDevice: true,
      device: buildBinaryDevice(),
      controllable: false,
      surplusWilling: true,
    });
    expect(dumpLoadRow()?.hidden).toBe(false);
    expect(dumpLoadSwitch()?.selected).toBe(true);
    expect(dumpLoadSwitch()?.disabled).toBe(true);
    expect(dumpLoadPowerLimitHint()?.hidden).toBe(false);
  });
});

describe('device detail "Run on solar surplus" blob round-trip', () => {
  beforeEach(() => {
    vi.resetModules();
    buildDom();
    mockSiblings();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  const toggle = async (selected: boolean) => {
    const sw = dumpLoadSwitch();
    if (!sw) throw new Error('dump-load switch missing');
    sw.selected = selected;
    sw.dispatchEvent(new Event('change', { bubbles: true }));
    await flushPromises();
  };

  it('enabling writes the FULL valid entry with zero deltas and price-response off', async () => {
    const { state } = await openPanel({ hasManagedSolarDevice: true, device: buildBinaryDevice() });
    const { savePriceOptimizationSettings } = await import('../src/ui/priceOptimization.ts');
    await toggle(true);
    expect(state.priceOptimizationSettings['pump-1']).toEqual({
      enabled: false,
      cheapDelta: 0,
      expensiveDelta: 0,
      priceConfigured: false,
      surplusWilling: true,
      surplusDelta: 0,
      gridWhenPanelsStop: false,
    });
    expect(savePriceOptimizationSettings).toHaveBeenCalled();
  });

  it('disabling flips only surplusWilling and preserves the rest of an existing entry', async () => {
    const { state } = await openPanel({
      hasManagedSolarDevice: true,
      device: buildBinaryDevice(),
      surplusWilling: true,
    });
    await toggle(false);
    expect(state.priceOptimizationSettings['pump-1']).toEqual({
      enabled: false,
      cheapDelta: 0,
      expensiveDelta: 0,
      priceConfigured: false,
      surplusWilling: false,
      surplusDelta: 0,
      gridWhenPanelsStop: false,
    });
  });

  it('lets the user opt OUT via the escape hatch when the solar device has disappeared', async () => {
    // Escape hatch: opted in, but the home no longer has a solar device. The
    // opt-out must still save (the save handler gates on device SHAPE, not the
    // solar-offer gate) — otherwise the device would be held off forever.
    const { state } = await openPanel({
      hasManagedSolarDevice: false,
      device: buildBinaryDevice(),
      surplusWilling: true,
    });
    await toggle(false);
    expect(state.priceOptimizationSettings['pump-1']?.surplusWilling).toBe(false);
  });

  it('rolls the optimistic write back when the save fails', async () => {
    const { state } = await openPanel({ hasManagedSolarDevice: true, device: buildBinaryDevice() });
    const { savePriceOptimizationSettings } = await import('../src/ui/priceOptimization.ts');
    (savePriceOptimizationSettings as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('boom'));
    await toggle(true);
    expect(state.priceOptimizationSettings['pump-1']).toBeUndefined();
    expect(dumpLoadSwitch()?.selected).toBe(false);
  });
});
