import { h, render } from 'preact';
import { act } from 'preact/test-utils';
import { ChargingPhasesView, chargingPhaseStatusText } from '../src/ui/views/ChargingPhases.tsx';
import { renderChargingPhases } from '../src/ui/deviceDetail/chargingPhases.tsx';
import type { SettingsUiDeviceDetailItem } from '../src/ui/deviceUtils.ts';
import { state } from '../src/ui/state.ts';
import type { ChargingPhaseRead } from '../../contracts/src/chargingPhases.ts';

const read: Extract<ChargingPhaseRead, { kind: 'supported' }> = {
  kind: 'supported', deviceId: 'garage', mode: 'charger', installationConfirmed: false,
  status: { kind: 'charger' },
};

beforeEach(() => { document.body.innerHTML = '<div id="phases"></div><div id="device-detail-charging-phases"></div>'; });
afterEach(() => {
  render(null, document.getElementById('phases')!);
  render(null, document.getElementById('device-detail-charging-phases')!);
  state.chargingPhaseSettings = {};
});

const saveButton = () => document.querySelector<HTMLElement>('md-outlined-button')!;
const choose = async (label: string, value: string) => act(async () => {
  const field = [...document.querySelectorAll<HTMLElement & { value: string; label: string }>('md-filled-select')]
    .find((element) => element.label === label)!;
  field.value = value;
  field.dispatchEvent(new Event('change'));
});

test('shows missing readings on recognized chargers without offering phase changes', () => {
  const root = document.getElementById('device-detail-charging-phases')!;
  const device = { chargingPhaseControl: { kind: 'unsupported' } } as SettingsUiDeviceDetailItem;
  const refresh = vi.fn();
  act(() => renderChargingPhases(read.deviceId, device, refresh));
  expect(root.hidden).toBe(true);

  act(() => renderChargingPhases(read.deviceId, {
    ...device, missingChargingPhaseReadings: ['phase_setting', 'phase_power'],
  }, refresh));
  expect(root.hidden).toBe(false);
  expect(root.textContent).toContain('PELS is waiting for the phase setting and power on each phase.');
  expect(root.querySelector('md-filled-select')).toBeNull();
  expect(root.querySelector('md-outlined-button')).toBeNull();
});

test('lets an owner hand back a saved mode when readings disappear and recovers after they return', () => {
  const root = document.getElementById('device-detail-charging-phases')!;
  const device = {
    chargingPhaseControl: { ...read, mode: 'automatic', installationConfirmed: true },
  } as SettingsUiDeviceDetailItem;
  const refresh = vi.fn();
  state.chargingPhaseSettings = { [read.deviceId]: { mode: 'automatic', installationConfirmed: true } };

  act(() => renderChargingPhases(read.deviceId, { ...device, missingChargingPhaseReadings: ['total_power'] }, refresh));
  expect(root.hidden).toBe(false);
  expect(root.textContent).toContain('PELS is waiting for total charging power.');
  expect(root.querySelector('md-filled-select')).toBeNull();
  expect(root.querySelector('md-outlined-button')?.textContent).toBe('Leave to charger');

  state.chargingPhaseSettings = {};
  act(() => renderChargingPhases(read.deviceId, {
    ...device, missingChargingPhaseReadings: ['total_power'],
    chargingPhaseControl: { ...read, status: { kind: 'releasing' } },
  }, refresh));
  expect(root.textContent).toContain('PELS is waiting for total charging power.');
  expect(root.textContent).toContain('Returning phase control to the charger');
  expect(root.querySelector('md-outlined-button')).toBeNull();

  act(() => renderChargingPhases(read.deviceId, device, refresh));
  expect(root.textContent).not.toContain('PELS is waiting for');
  expect(root.querySelector('md-filled-select')).toBeTruthy();
});

test('requires an explicit house phase and installation confirmation before enabling physical control', async () => {
  const onSave = vi.fn(async () => true);
  act(() => render(h(ChargingPhasesView, { read, singlePhase: 'unselected', onSave }), document.getElementById('phases')!));
  await choose('Charging phases', 'automatic');
  expect(saveButton().hasAttribute('disabled')).toBe(true);
  await choose('House phase', 'L2');
  expect(saveButton().hasAttribute('disabled')).toBe(true);
  await act(async () => {
    const confirmation = document.querySelector<HTMLElement & { selected: boolean }>('md-switch')!;
    confirmation.selected = true;
    confirmation.dispatchEvent(new Event('change'));
  });
  expect(saveButton().hasAttribute('disabled')).toBe(false);
  await act(async () => saveButton().click());
  expect(onSave).toHaveBeenCalledWith('automatic', 'L2');
});

test('allows returning control to the charger without confirming an installation', async () => {
  const onSave = vi.fn(async () => true);
  act(() => render(h(ChargingPhasesView, { read, singlePhase: 'unselected', onSave }), document.getElementById('phases')!));
  expect(saveButton().hasAttribute('disabled')).toBe(false);
  await act(async () => saveButton().click());
  expect(onSave).toHaveBeenCalledWith('charger', 'unselected');
});

test('keeps the chosen setting visible when saving fails', async () => {
  const onSave = vi.fn(async () => false);
  act(() => render(h(ChargingPhasesView, { read, singlePhase: 'L1', onSave }), document.getElementById('phases')!));
  await act(async () => saveButton().click());
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('could not be saved');
  expect(document.querySelector<HTMLElement & { value: string }>('md-filled-select')?.value).toBe('charger');
});

test('describes a pending request as a transition rather than completed charging', () => {
  expect(chargingPhaseStatusText({ kind: 'switching', from: 3, to: 1 })).toBe('Changing to one phase…');
  expect(chargingPhaseStatusText({ kind: 'releasing' })).toContain('Returning phase control');
});

test('uses a house phase changed by another control before saving the selected mode', async () => {
  const onSave = vi.fn(async () => true);
  const root = document.getElementById('phases')!;
  const configured = { ...read, mode: 'automatic' as const, installationConfirmed: true };
  await act(async () => render(h(ChargingPhasesView, { read: configured, singlePhase: 'L1', onSave }), root));
  await choose('Charging phases', 'single');
  await act(async () => render(h(ChargingPhasesView, { read: configured, singlePhase: 'L2', onSave }), root));
  await act(async () => saveButton().click());
  expect(onSave).toHaveBeenCalledWith('single', 'L2');
});
