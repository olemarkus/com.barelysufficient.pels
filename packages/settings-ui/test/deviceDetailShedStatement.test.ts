// The limiting card renders a statement instead of a radiogroup whenever the
// action resolution leaves nothing to choose (single option, limiting switched
// off, or no power reading at all). These tests drive the real
// setDeviceDetailShedBehavior against stub DOM handles and assert which of the
// two presentations wins and with which sentence.

import { withDescriptorIdentity } from './helpers/deviceSnapshotFixture.ts';
import type { SettingsUiDeviceSnapshot } from '../../contracts/src/settingsUi/devices';

type StubOption = { disabled: boolean; hidden: boolean };

const buildDevice = (
  overrides: Partial<SettingsUiDeviceSnapshot> = {},
): SettingsUiDeviceSnapshot => (withDescriptorIdentity<SettingsUiDeviceSnapshot>({
  available: true,
  id: 'device-1',
  name: 'Device',
  targets: [],
  binaryControl: { on: true },
  capabilities: ['measure_power', 'onoff'],
  // The producer stamps this for every device it parses; `supportsPowerDevice`
  // reads it and no longer infers power capability from `expectedPowerKw`, which
  // is now present on every snapshot and so says nothing about capability.
  powerCapable: true,
  expectedPowerKw: 1.5, expectedPowerSource: 'default',
  ...overrides,
}));

const loadShedStatementHarness = async () => {
  vi.resetModules();

  const options: Record<string, StubOption & { removeAttribute: () => void; setAttribute: () => void }> = {
    turn_off: { disabled: false, hidden: false, removeAttribute: () => {}, setAttribute: () => {} },
    set_temperature: { disabled: false, hidden: false, removeAttribute: () => {}, setAttribute: () => {} },
    set_step: { disabled: false, hidden: false, removeAttribute: () => {}, setAttribute: () => {} },
  };
  const shedAction = {
    value: '',
    disabled: false,
    querySelector: (selector: string) => {
      const match = /value="([^"]+)"/u.exec(selector);
      return match ? options[match[1]] : null;
    },
    dispatchEvent: () => true,
    addEventListener: () => {},
  };
  const statement = { textContent: '', hidden: true };
  const segmented = { hidden: false };
  const segmentedLabel = { hidden: false };
  const hint = { hidden: false, textContent: '' };
  const shedTemp = { value: '', disabled: false };
  const shedTempRow = { hidden: true };
  const shedCoolingTemp = { value: '', disabled: false };
  const shedCoolingTempRow = { hidden: true };
  const shedStepRow = { hidden: true };
  const shedStep = { innerHTML: '', disabled: false, addEventListener: () => {} };

  vi.doMock('../src/ui/dom.ts', () => ({
    deviceDetailShedAction: shedAction,
    deviceDetailShedStatement: statement,
    deviceDetailShedSegmented: segmented,
    deviceDetailShedSegmentedLabel: segmentedLabel,
    deviceDetailShedHint: hint,
    deviceDetailShedTemp: shedTemp,
    deviceDetailShedTempRow: shedTempRow,
    deviceDetailShedCoolingTemp: shedCoolingTemp,
    deviceDetailShedCoolingTempRow: shedCoolingTempRow,
    deviceDetailShedStep: shedStep,
    deviceDetailShedStepRow: shedStepRow,
  }));
  vi.doMock('../src/ui/homey.ts', () => ({
    getSettingFresh: vi.fn(),
    getSetting: vi.fn().mockResolvedValue({}),
    setSetting: vi.fn().mockResolvedValue(undefined),
  }));
  vi.doMock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn() }));
  vi.doMock('../src/ui/toast.ts', () => ({ showToast: vi.fn().mockResolvedValue(undefined), showToastError: vi.fn() }));

  const module = await import('../src/ui/deviceDetail/shedBehavior.ts');
  const { resolvePowerLimitingSummary: summary } = await import('../src/ui/deviceDetail/sectionSummaries.ts');
  const { state } = await import('../src/ui/state.ts');
  state.shedBehaviors = {};
  state.controllableMap = {};
  state.managedMap = {};
  state.temperatureControlDisabledMap = {};
  state.deviceTargetPowerConfigs = {};
  state.deviceControlProfiles = {};

  const render = (device: SettingsUiDeviceSnapshot) => {
    module.setDeviceDetailShedBehavior(device.id, device, () => {});
  };

  return { state, statement, segmented, segmentedLabel, hint, shedAction, options, render, summary };
};

afterEach(() => {
  vi.clearAllMocks();
});

describe('limiting card statement vs radiogroup', () => {
  // The preset's amp ladder is exactly what the planner parks at an intermediate
  // charging level, so a bare pause sentence here would contradict the Overview
  // card reading `Limited to 16 A` for the same charger.
  it('renders the lower-the-level statement for an EV-preset charger', async () => {
    const { state, statement, segmented, hint, render, summary } = await loadShedStatementHarness();
    const device = buildDevice({ deviceClass: 'evcharger', deviceType: 'onoff' });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };
    state.deviceTargetPowerConfigs = {
      [device.id]: { enabled: true, preset: 'ev_charger_1_phase', min: 0, max: 7360, step: 460 },
    };

    render(device);

    expect(statement.hidden).toBe(false);
    expect(statement.textContent).toBe(
      'When limiting this charger, PELS lowers the charging level, '
      + 'and pauses charging only if lowering is not enough. It resumes when power allows.',
    );
    expect(summary(device)).toBe('On · lowers the charging level when limiting');
    expect(segmented.hidden).toBe(true);
    expect(hint.hidden).toBe(true);
  });

  // No preset means no charging levels to lower, so pausing really is the whole
  // of it and the older sentence stays true.
  it('keeps the pause statement for a charger with no level preset', async () => {
    const { state, statement, segmented, hint, render, summary } = await loadShedStatementHarness();
    const device = buildDevice({
      deviceClass: 'evcharger',
      deviceType: 'onoff',
      suggestedSteppedLoadProfile: { steps: [{ id: '6a', planningPowerW: 1380 }, { id: '10a', planningPowerW: 2300 }] },
    });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };

    render(device);

    expect(statement.hidden).toBe(false);
    expect(statement.textContent).toBe(
      'When limiting this charger, PELS pauses charging and resumes it when power allows.',
    );
    expect(summary(device)).toBe('On · pauses charging when limiting');
    expect(segmented.hidden).toBe(true);
    expect(hint.hidden).toBe(true);
  });

  it('describes a stepped charger that cannot pause through a binary control', async () => {
    const { state, statement, segmented, render, summary } = await loadShedStatementHarness();
    const device = buildDevice({
      deviceClass: 'evcharger', deviceType: 'onoff', binaryControllable: false, capabilities: ['measure_power'],
      steppedLoadProfile: { steps: [{ id: '6a', planningPowerW: 1380 }, { id: '10a', planningPowerW: 2300 }] },
    });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };
    state.shedBehaviors = { [device.id]: { action: 'set_step' } };

    render(device);

    expect(statement.textContent).toBe(
      'When limiting this charger, PELS lowers the charging level and raises it again when power allows.',
    );
    expect(summary(device)).toBe('On · lowers the charging level when limiting');
    expect(segmented.hidden).toBe(true);
  });

  // Turn off vs the lowest level is only the floor: PELS lowers the level first,
  // so the hint says so instead of reading as the one thing PELS does.
  it('explains the floor choice for a stepped charger that can also pause', async () => {
    const { state, segmented, hint, render } = await loadShedStatementHarness();
    const device = buildDevice({
      deviceClass: 'evcharger', deviceType: 'onoff',
      steppedLoadProfile: { steps: [{ id: '6a', planningPowerW: 1380 }, { id: '10a', planningPowerW: 2300 }] },
    });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };

    render(device);

    expect(segmented.hidden).toBe(false);
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toBe(
      'PELS lowers the charging level first. This sets what it does when the lowest level is still too much.',
    );
  });

  it('keeps the radiogroup for a thermostat with a genuine choice', async () => {
    const { state, statement, segmented, hint, render, summary } = await loadShedStatementHarness();
    const device = buildDevice({
      deviceClass: 'thermostat',
      deviceType: 'temperature',
      targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
    });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };
    state.shedBehaviors = { [device.id]: { action: 'set_temperature', temperature: 18, coolingTemperature: 28 } };

    render(device);

    expect(statement.hidden).toBe(true);
    expect(segmented.hidden).toBe(false);
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toBe('PELS uses this action when it needs to lower power.');
    expect(summary(device)).toBe('On · lowers to 18° when limiting');
  });

  it('states that PELS will not limit when Power-limit control is off', async () => {
    const { state, statement, render, summary } = await loadShedStatementHarness();
    const device = buildDevice({ deviceClass: 'evcharger', deviceType: 'onoff' });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: false };
    state.deviceTargetPowerConfigs = {
      [device.id]: { enabled: true, preset: 'ev_charger_3_phase', min: 0, max: 22080, step: 1380 },
    };

    render(device);

    expect(statement.hidden).toBe(false);
    expect(statement.textContent).toBe('Power-limit control is off — PELS will not limit this charger.');
    expect(summary(device)).toBe('Off');
  });

  it('renders the turn-off statement for a plain binary device', async () => {
    const { state, statement, segmented, render, summary } = await loadShedStatementHarness();
    const device = buildDevice({ deviceClass: 'socket', deviceType: 'onoff' });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };

    render(device);

    expect(statement.hidden).toBe(false);
    expect(statement.textContent).toBe(
      'When limiting this device, PELS turns it off and turns it back on when power allows.',
    );
    expect(segmented.hidden).toBe(true);
    expect(summary(device)).toBe('On · turns off when limiting');
  });

  it('keeps the step-down summary for a non-charger stepped device', async () => {
    const { state, summary } = await loadShedStatementHarness();
    const device = buildDevice({
      deviceClass: 'waterheater',
      steppedLoadProfile: { steps: [{ id: 'low', planningPowerW: 500 }, { id: 'high', planningPowerW: 1000 }] },
    });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };
    state.shedBehaviors = { [device.id]: { action: 'set_step' } };

    expect(summary(device)).toBe('On · steps down when limiting');
  });

  it('names disabled temperature control when it forced the single option', async () => {
    const { state, statement, render } = await loadShedStatementHarness();
    const device = buildDevice({
      deviceClass: 'thermostat',
      deviceType: 'temperature',
      binaryControllable: true,
      targets: [{ id: 'target_temperature', value: 21, unit: '°C' }],
    });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };
    state.temperatureControlDisabledMap = { [device.id]: true };

    render(device);

    expect(statement.hidden).toBe(false);
    expect(statement.textContent).toBe(
      'Temperature control is off for this device. '
      + 'When limiting it, PELS turns it off and turns it back on when power allows.',
    );
  });

  // The segmented control must show an action the device actually offers. A
  // saved action whose option is hidden used to be written to `.value` anyway,
  // leaving the control with NEITHER visible option checked while the runtime
  // turned the device off — a state that is neither what is saved nor what
  // happens.
  it('shows turn off for a stepped device whose saved set_temperature option is hidden', async () => {
    const {
      state, statement, segmented, shedAction, options, render,
    } = await loadShedStatementHarness();
    const device = buildDevice({
      deviceClass: 'boiler',
      deviceType: 'temperature',
      targets: [{ id: 'target_temperature', value: 65, unit: '°C' }],
      steppedLoadProfile: { steps: [{ id: 'off', planningPowerW: 0 }, { id: 'low', planningPowerW: 1_000 }] },
    });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };
    // A stepped water heater whose setpoint another Flow owns: the ladder stays,
    // the setpoint arm goes.
    state.temperatureControlDisabledMap = { [device.id]: true };
    state.shedBehaviors = { [device.id]: { action: 'set_temperature', temperature: 45, coolingTemperature: 28 } };

    render(device);

    // Two real options, so the owner gets the chooser rather than a statement.
    expect(statement.hidden).toBe(true);
    expect(segmented.hidden).toBe(false);
    expect(options.turn_off.hidden).toBe(false);
    expect(options.set_step.hidden).toBe(false);
    expect(options.set_temperature.hidden).toBe(true);
    expect(shedAction.value).toBe('turn_off');
  });

  it('shows turn off for a device whose saved set_step option is hidden', async () => {
    const { state, shedAction, options, render } = await loadShedStatementHarness();
    // The mirror case: a plain binary device carrying a saved step action, e.g.
    // one whose stepped control model was switched back off.
    const device = buildDevice({ deviceClass: 'kettle', deviceType: 'onoff' });
    state.managedMap = { [device.id]: true };
    state.controllableMap = { [device.id]: true };
    state.shedBehaviors = { [device.id]: { action: 'set_step' } };

    render(device);

    expect(options.set_step.hidden).toBe(true);
    expect(shedAction.value).toBe('turn_off');
  });

  it('states that PELS does not limit a device without power support', async () => {
    const { state, statement, render } = await loadShedStatementHarness();
    const device = buildDevice({
      deviceClass: 'sensor',
      deviceType: 'onoff',
      capabilities: [],
      // `powerCapable: false` is the producer's own answer, and the only one that
      // means "no power support" now — `expectedPowerKw` is resolved for every
      // device, so its presence stopped carrying that signal.
      powerCapable: false,
    });
    state.managedMap = { [device.id]: true };

    render(device);

    expect(statement.hidden).toBe(false);
    expect(statement.textContent).toBe('PELS does not limit this device.');
  });
});
