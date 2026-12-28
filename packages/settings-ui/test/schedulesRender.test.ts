import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleEntry } from '../../contracts/src/schedules.ts';
import type { SmartTaskCandidateDevice } from '../../contracts/src/smartTaskEdit.ts';
import { editScheduleDraft } from '../src/ui/scheduleDraft.ts';
import type { SchedulesViewSnapshot } from '../src/ui/schedulesTypes.ts';
import { renderSchedules, SCHEDULE_UNMANAGED_REASON, type SchedulesActions } from '../src/ui/views/Schedules.tsx';
import { SMART_TASK_EXTRA_PERMISSION_LABELS } from '../../shared-domain/src/smartTaskCopy/permissionsCopy.ts';

const HEATER: SmartTaskCandidateDevice = {
  deviceId: 'heater', deviceName: 'Water heater', kind: 'temperature', group: 'heating',
  unitSymbol: '°C', goalMin: 30, goalMax: 75, goalStep: 0.5, defaultGoal: 65, currentValue: 40,
  supportsLimitLowerPriority: false, offersQuickTargets: false, otherGoals: [],
};
const CHARGER: SmartTaskCandidateDevice = {
  deviceId: 'charger', deviceName: 'Charger', kind: 'energy', group: 'ev_charger',
  unitSymbol: 'kWh', goalMin: 0.1, goalMax: 200, goalStep: 0.1, defaultGoal: 20, currentValue: null,
  supportsLimitLowerPriority: false, offersQuickTargets: false,
  otherGoals: [{ kind: 'ev_soc', unitSymbol: '%', goalMin: 1, goalMax: 100, goalStep: 1 }],
};
const actions: SchedulesActions = {
  onRetry: vi.fn(), onNew: vi.fn(), onEdit: vi.fn(), onBack: vi.fn(), onDraftChange: vi.fn(),
  onSelectAction: vi.fn(), onDevice: vi.fn(), onRepeat: vi.fn(), onDay: vi.fn(), onConditionMode: vi.fn(),
  onSave: vi.fn(), onDelete: vi.fn(), onToggle: vi.fn(), onModeGroup: vi.fn(), onDeviceGroup: vi.fn(), onFilter: vi.fn(),
  onViewPreparation: vi.fn(),
};
const savedEntry = (): ScheduleEntry => ({
  schedule: {
    id: 'water', name: 'Overnight water', enabled: true, at: '21:00',
    repeat: { type: 'weekly', days: [1, 2, 3, 4, 5, 6, 7] }, condition: { type: 'any' },
    action: { type: 'task', task: {
      deviceId: 'heater', kind: 'temperature', target: 65, readyByLocalTime: '07:00',
      exemptFromBudget: true, limitLowerPriorityDevices: true, pauseLowerPriorityDevices: false,
    } },
  },
  modeReferences: [], state: 'on', reason: '', nextAtMs: 1, nextLabel: 'Tomorrow 21:00', lastResult: '', lastLabel: '',
});
const snapshotFor = (entry: ScheduleEntry): SchedulesViewSnapshot => ({
  load: 'ready', busy: false, error: '', filter: 'all', devices: [HEATER], unmanagedDeviceNames: {},
  read: {
    timeZone: 'Europe/Oslo', modes: ['Home'],
    controls: { modeChangesEnabled: true, disabledTaskDeviceIds: [] }, entries: [entry],
  },
  editor: { kind: 'existing', draft: editScheduleDraft(entry.schedule, '2026-11-02'), timeConflict: false, nameSet: true, timeSet: true },
});
const mounts: HTMLElement[] = [];
const paint = (mount: HTMLElement, snapshot: SchedulesViewSnapshot): void => {
  act(() => renderSchedules(mount, snapshot, actions));
};
const mountView = (snapshot: SchedulesViewSnapshot): HTMLElement => {
  const mount = document.createElement('div');
  document.body.append(mount);
  mounts.push(mount);
  paint(mount, snapshot);
  return mount;
};

afterEach(() => {
  act(() => { for (const mount of mounts.splice(0)) render(null, mount); });
  document.body.replaceChildren();
});

describe('Schedule editor state', () => {
  it.each([
    { state: 'invalid' as const, label: 'Needs attention', reason: 'This mode is no longer available. Edit the schedule.' },
    { state: 'finished' as const, label: 'Finished', reason: 'No future triggers' },
    { state: 'paused' as const, label: 'Paused', reason: 'Scheduled tasks for this device are off.' },
  ])('shows the saved $state state while the enabled draft is edited', ({ state, label, reason }) => {
    const entry = { ...savedEntry(), state, reason, nextAtMs: null, nextLabel: '' };
    const snapshot = snapshotFor(entry);
    const mount = mountView(snapshot);
    const status = mount.querySelector('[aria-label="Saved schedule status"]');
    expect(status?.textContent).toContain(`Saved schedule: ${label}`);
    expect(status?.textContent).toContain(reason);
    expect(mount.textContent).not.toContain('Runs at the times below.');
    expect(mount.textContent).not.toContain('Schedule on');
    if (!snapshot.editor) throw new Error('Missing editor');
    snapshot.editor.draft.at = '20:00';
    snapshot.editor.draft.enabled = false;
    paint(mount, snapshot);
    expect(status?.textContent).toContain(`Saved schedule: ${label}`);
    expect(mount.querySelector('.schedule-editor__enabled')?.textContent).toContain('Save to apply changes.');
  });

  it('does not claim a new draft is already saved or running', () => {
    const snapshot = snapshotFor(savedEntry());
    if (!snapshot.editor || !snapshot.read) throw new Error('Missing editor');
    snapshot.editor.kind = 'new';
    snapshot.read.entries = [];
    const mount = mountView(snapshot);
    expect(mount.querySelector('[aria-label="Saved schedule status"]')).toBeNull();
    expect(mount.querySelector('.schedule-editor__enabled')?.textContent).toContain('Enabled');
    expect(mount.textContent).not.toContain('Runs at the times below.');
    expect(mount.textContent).not.toContain('Saved, with no future actions.');
  });
});

describe('Scheduled charging preferences', () => {
  const chargeEntry = (departureMode?: 'preheat'): ScheduleEntry => {
    const entry = savedEntry();
    return { ...entry, schedule: { ...entry.schedule, action: { type: 'task', task: {
      deviceId: CHARGER.deviceId, kind: 'ev_soc', target: 80, readyByLocalTime: '07:00', departureMode,
    } } } };
  };
  const departureField = (mount: HTMLElement) => Array.from(
    mount.querySelectorAll<HTMLElement & { label: string; value: string }>('md-filled-select'),
  ).find((field) => field.label === 'When to charge') ?? null;
  const options = (mount: HTMLElement) => Array.from(
    departureField(mount)?.querySelectorAll<HTMLElement & { value: string; disabled: boolean }>('md-select-option') ?? [],
  );
  const modes = (mount: HTMLElement) => options(mount).map((option) => option.value);
  const finalChargeOption = (mount: HTMLElement) => options(mount).find((option) => option.value === 'preheat');

  it('offers charging preferences for a retained battery target even when the charger defaults to energy', () => {
    const snapshot = { ...snapshotFor(chargeEntry()), devices: [CHARGER] };
    const mount = mountView(snapshot);
    expect(modes(mount)).toEqual(['ordinary', 'latest', 'preheat']);
    expect(finalChargeOption(mount)?.disabled).toBe(true);
    expect(finalChargeOption(mount)?.textContent).toContain('Needs built-in current control from 6 A');

    paint(mount, { ...snapshot, devices: [{ ...CHARGER, supportsDeparturePreheat: true }] });
    expect(finalChargeOption(mount)?.disabled).toBe(false);
    expect(mount.textContent).not.toContain('Needs built-in current control');
    const field = departureField(mount);
    if (!field) throw new Error('Missing charging preference field');
    field.value = 'latest';
    field.dispatchEvent(new Event('change', { bubbles: true }));
    expect(actions.onDraftChange).toHaveBeenCalledWith({ departureMode: 'latest' });
  });

  it('shows no charging preference for a schedule saved without one', () => {
    const snapshot = { ...snapshotFor(chargeEntry()), devices: [CHARGER] };
    const mount = mountView(snapshot);
    expect(departureField(mount)?.value).toBe('');
    paint(mount, { ...snapshot, editor: null });
    expect(mount.querySelector('[data-schedule-id="water"]')?.textContent).not.toContain('Cheapest times');
  });

  it('retains a saved final charge choice when the charger cannot currently schedule it', () => {
    const snapshot = { ...snapshotFor(chargeEntry('preheat')), devices: [CHARGER] };
    const mount = mountView(snapshot);
    expect(modes(mount)).toEqual(['ordinary', 'latest', 'preheat']);
    expect(departureField(mount)?.value).toBe('preheat');
    expect(mount.textContent).toContain('This charger cannot schedule a final low-current charge right now.');
    paint(mount, { ...snapshot, editor: null });
    expect(mount.querySelector('[data-schedule-id="water"]')?.textContent)
      .toContain('Ready by 07:00 · Final charge near ready-by');
  });

  it('omits the charging selector for a temperature or energy target', () => {
    const snapshot = snapshotFor(savedEntry());
    const mount = mountView(snapshot);
    expect(departureField(mount)).toBeNull();
    const entry = chargeEntry();
    entry.schedule.action = { type: 'task', task: {
      deviceId: CHARGER.deviceId, kind: 'energy', target: 20, readyByLocalTime: '07:00',
    } };
    paint(mount, { ...snapshotFor(entry), devices: [CHARGER] });
    expect(departureField(mount)).toBeNull();
  });
});

describe('Schedule list rows', () => {
  it('names a device PELS no longer manages and says how to get its schedule running', () => {
    // The schedule owner only reports that the device cannot take the task.
    const snapshot: SchedulesViewSnapshot = {
      ...snapshotFor({
        ...savedEntry(), state: 'invalid', nextAtMs: null, nextLabel: '',
        reason: 'This device is not available for this Smart task. Edit the schedule.',
      }),
      devices: [], unmanagedDeviceNames: { heater: 'Water heater' }, editor: null,
    };
    const mount = mountView(snapshot);
    const row = mount.querySelector('[data-schedule-id="water"]');
    expect(row?.textContent).toContain('Water heater · 65 °C');
    expect(row?.textContent).toContain(SCHEDULE_UNMANAGED_REASON);
    expect(row?.textContent).not.toContain('not available for this Smart task');
    expect(mount.textContent).not.toContain('Unavailable device');
  });

  it('keeps the schedule owner’s reason for a device that is managed or unknown to the device list', () => {
    const reason = 'This device is not available for this Smart task. Edit the schedule.';
    const snapshot: SchedulesViewSnapshot = {
      ...snapshotFor({ ...savedEntry(), state: 'invalid', nextAtMs: null, nextLabel: '', reason }),
      devices: [], editor: null,
    };
    const row = mountView(snapshot).querySelector('[data-schedule-id="water"]');
    expect(row?.textContent).toContain(reason);
    expect(row?.textContent).toContain('Unavailable device');
  });

  it('names the last occurrence and its result without saying a skipped one ran', () => {
    const snapshot = snapshotFor({
      ...savedEntry(), lastLabel: 'Mon 2 Nov, 21:00', lastResult: 'Skipped because the ready-by time had already passed.',
    });
    snapshot.editor = null;
    const row = mountView(snapshot).querySelector('[data-schedule-id="water"]');
    expect(row?.textContent).toContain('Last: Mon 2 Nov, 21:00 · Skipped because the ready-by time had already passed.');
    expect(row?.textContent).not.toContain('Last run');
  });
});

describe('Scheduled task permissions', () => {
  it('shows saved grants on list rows before the editor is opened', () => {
    const snapshot = snapshotFor(savedEntry());
    snapshot.editor = null;
    const mount = mountView(snapshot);
    const row = mount.querySelector('[data-schedule-id="water"]');
    expect(row?.textContent).toContain(`Extra permissions: ${SMART_TASK_EXTRA_PERMISSION_LABELS.exemptFromBudget}`);
    expect(row?.textContent).toContain(SMART_TASK_EXTRA_PERMISSION_LABELS.limitLowerPriorityDevices);
    expect(row?.textContent).not.toContain(SMART_TASK_EXTRA_PERMISSION_LABELS.pauseLowerPriorityDevices);
  });

  it('opens saved grants initially and keeps their summary visible after manual collapse and draft changes', () => {
    const snapshot = snapshotFor(savedEntry());
    const mount = mountView(snapshot);
    const disclosure = mount.querySelector<HTMLDetailsElement>('details.smart-task-edit__permissions');
    const summary = mount.querySelector('.smart-task-edit__permissions-granted');
    expect(disclosure?.open).toBe(true);
    expect(disclosure?.contains(summary)).toBe(false);
    expect(summary?.textContent).toContain(SMART_TASK_EXTRA_PERMISSION_LABELS.exemptFromBudget);
    if (!disclosure || !snapshot.editor) throw new Error('Missing permissions editor');
    disclosure.open = false;
    snapshot.editor.draft.permissions.exemptFromBudget = false;
    paint(mount, snapshot);
    expect(disclosure.open).toBe(false);
    expect(summary?.textContent).not.toContain(SMART_TASK_EXTRA_PERMISSION_LABELS.exemptFromBudget);
    expect(summary?.textContent).toContain(SMART_TASK_EXTRA_PERMISSION_LABELS.limitLowerPriorityDevices);
  });

  it('does not reopen a new draft disclosure when its grants change', () => {
    const snapshot = snapshotFor(savedEntry());
    if (!snapshot.editor || !snapshot.read) throw new Error('Missing editor');
    snapshot.editor.kind = 'new';
    snapshot.read.entries = [];
    const mount = mountView(snapshot);
    const disclosure = mount.querySelector<HTMLDetailsElement>('details.smart-task-edit__permissions');
    expect(disclosure?.open).toBe(false);
    snapshot.editor.draft.permissions.pauseLowerPriorityDevices = true;
    paint(mount, snapshot);
    expect(disclosure?.open).toBe(false);
    expect(mount.querySelector('.smart-task-edit__permissions-granted')?.textContent)
      .toContain(SMART_TASK_EXTRA_PERMISSION_LABELS.pauseLowerPriorityDevices);
  });

  it('keeps a standing limit grant visible for revocation when the device no longer supports a new grant', () => {
    const snapshot = snapshotFor(savedEntry());
    const mount = mountView(snapshot);
    const limitSwitch = mount.querySelector<HTMLElement & { selected: boolean }>(
      'md-switch[aria-label="May limit lower-priority devices"]',
    );
    expect(limitSwitch?.hasAttribute('disabled')).toBe(false);
    if (!limitSwitch || !snapshot.editor) throw new Error('Missing limit permission');
    limitSwitch.selected = false;
    limitSwitch.dispatchEvent(new Event('change', { bubbles: true }));
    expect(actions.onDraftChange).toHaveBeenCalledWith({ permissions: {
      exemptFromBudget: true, limitLowerPriorityDevices: false, pauseLowerPriorityDevices: false,
    } });
    snapshot.editor.draft.permissions.limitLowerPriorityDevices = false;
    paint(mount, snapshot);
    expect(mount.querySelector('md-switch[aria-label="May limit lower-priority devices"]')).toBe(limitSwitch);
    expect(limitSwitch.hasAttribute('disabled')).toBe(true);
  });
});
