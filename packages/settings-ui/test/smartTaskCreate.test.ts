import { smartTaskReportFixture } from './helpers/smartTaskReportFixture.ts';
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SETTINGS_UI_SMART_TASK_CREATE_PATH,
  SETTINGS_UI_SMART_TASK_CREATE_PREVIEW_PATH,
  SETTINGS_UI_SMART_TASK_DEVICES_PATH,
} from '../../contracts/src/settingsUi/paths.ts';
import type { SmartTaskCandidateDevice } from '../../contracts/src/smartTaskEdit.ts';
import { createEmptyDeferredObjectiveRoster } from '../../shared-domain/src/settings/deferredObjectiveSettings.ts';
import type { SmartTaskCreateSnapshot } from '../src/ui/smartTaskCreate.ts';

const callApiMock = vi.fn();
vi.mock('../src/ui/homey.ts', () => ({
  callApi: (...args: unknown[]) => callApiMock(...args),
  getHomeyTimezone: () => 'Europe/Oslo',
}));
let storedTasksLoaded = true;
const loadStoredTasksMock = vi.fn(async () => { storedTasksLoaded = true; });
vi.mock('../src/ui/deferredObjectiveSettings.ts', () => ({
  hasLoadedDeferredObjectiveSettings: () => storedTasksLoaded,
  loadDeferredObjectiveSettings: () => loadStoredTasksMock(),
}));
vi.mock('../src/ui/planSurfaceRefresh.ts', () => ({ refreshPlanSurface: vi.fn() }));
vi.mock('../src/ui/logging.ts', () => ({ logSettingsError: vi.fn(async () => undefined) }));

const { state } = await import('../src/ui/state.ts');
const controller = await import('../src/ui/smartTaskCreate.ts');

const HEATER: SmartTaskCandidateDevice = {
  deviceId: 'heater',
  deviceName: 'Water heater',
  kind: 'temperature',
  group: 'heating',
  unitSymbol: '°C',
  goalMin: 30,
  goalMax: 75,
  goalStep: 0.5,
  defaultGoal: 65,
  currentValue: 52,
  supportsLimitLowerPriority: false,
  offersQuickTargets: true,
  otherGoals: [],
};

const PREVIEW = {
  ok: true,
  deadlineAtMs: Date.UTC(2026, 9, 13, 5, 0, 0),
  deadlineLabel: 'Tomorrow 07:00',
  scheduledWindowLabel: '02:00–04:00',
  estimate: { status: 'on_track', budgetRole: 'none', costEstimate: null, costUnit: null },
};

const flush = async (): Promise<void> => { await new Promise((resolve) => { setTimeout(resolve, 0); }); };

const navigatedTo: string[] = [];
const recordNavigation = (event: MouseEvent): void => {
  const anchor = (event.target as Element | null)?.closest('a');
  if (!anchor) return;
  event.preventDefault();
  navigatedTo.push(anchor.getAttribute('href') ?? '');
};

// Every snapshot the controller hands the registered renderer: the flow's real
// output, which the Smart tasks page paints.
const paints: Array<SmartTaskCreateSnapshot | null> = [];
const openPanel = vi.fn();
const onCreatedFromSetup = vi.fn();

const answer = (byPath: Record<string, unknown>): void => {
  callApiMock.mockImplementation(async (_method: string, path: string) => {
    if (!(path in byPath)) throw new Error(`unexpected ${path}`);
    return byPath[path];
  });
};

const step = () => paints.at(-1)?.step;

describe('New smart task flow', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="deadlines-list-root"></div>
      <div id="deadlines-history-root"></div>
      <div id="smart-task-create-root" hidden></div>`;
    callApiMock.mockReset();
    navigatedTo.length = 0;
    paints.length = 0;
    openPanel.mockReset();
    onCreatedFromSetup.mockReset();
    storedTasksLoaded = true;
    loadStoredTasksMock.mockClear();
    state.smartTaskReport = smartTaskReportFixture(createEmptyDeferredObjectiveRoster());
    state.devicesLoaded = true;
    controller.registerSmartTaskCreateRenderer((snapshot) => { paints.push(snapshot); });
    controller.initSmartTaskCreateController(openPanel, onCreatedFromSetup);
    document.addEventListener('click', recordNavigation, true);
  });

  afterEach(() => {
    document.removeEventListener('click', recordNavigation, true);
  });

  it('lists the devices from the Smart tasks page and composes with the device’s default goal', async () => {
    answer({ [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] } });
    controller.openSmartTaskCreate({ kind: 'smart_tasks' });
    expect(step()?.kind).toBe('loading');
    await flush();
    expect(step()).toMatchObject({ kind: 'pick', devices: [HEATER] });
    controller.selectSmartTaskCreateDevice('heater');
    expect(step()).toMatchObject({ kind: 'compose', device: HEATER, draft: { goal: '65', readyBy: '07:00' } });
  });

  it('loads the stored tasks a failed boot load left out before offering a create', async () => {
    storedTasksLoaded = false;
    answer({ [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] } });
    controller.openSmartTaskCreate({ kind: 'smart_tasks' });
    await flush();
    expect(loadStoredTasksMock).toHaveBeenCalledTimes(1);
    expect(step()?.kind).toBe('pick');
  });

  it('marks a device with an open task in the picker, and says the flow is open for the composed device', async () => {
    state.deferredObjectiveSettings.objectivesByDeviceId.heater = {
      enabled: false, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 60,
      deadlineAtMs: Date.now() + 3_600_000,
    };
    answer({ [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] } });
    controller.openSmartTaskCreate({ kind: 'smart_tasks' });
    await flush();
    const current = step();
    expect(current?.kind === 'pick' && current.openTaskDeviceIds.has('heater')).toBe(true);
    expect(controller.isSmartTaskCreateOpenFor('heater')).toBe(false);
    delete state.deferredObjectiveSettings.objectivesByDeviceId.heater;
    controller.selectSmartTaskCreateDevice('heater');
    state.activePanel = 'deadlines';
    expect(controller.isSmartTaskCreateOpenFor('heater')).toBe(true);
    // A tab switch leaves the draft, but a device page opened elsewhere is not
    // one opened over the flow.
    state.activePanel = 'devices';
    expect(controller.isSmartTaskCreateOpenFor('heater')).toBe(false);
  });

  it('sends a device that already has an open task to that task instead', async () => {
    state.deferredObjectiveSettings.objectivesByDeviceId.heater = {
      enabled: true, kind: 'temperature', enforcement: 'soft', targetTemperatureC: 60,
      deadlineAtMs: Date.now() + 3_600_000,
    };
    answer({ [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] } });
    controller.openSmartTaskCreate({ kind: 'device', deviceId: 'heater', sourceTab: 'devices' });
    await flush();
    expect(paints.at(-1)).toBeNull();
    expect(navigatedTo).toEqual(['./?page=deadline-plan&deviceId=heater&edit=1']);
  });

  it('refuses to preview a goal outside the device’s range, without a request', async () => {
    answer({ [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] } });
    controller.openSmartTaskCreate({ kind: 'device', deviceId: 'heater', sourceTab: 'devices' });
    await flush();
    controller.setSmartTaskCreateGoal('90');
    await controller.requestSmartTaskCreatePreview();
    expect(paints.at(-1)?.errorLine).toBe('Enter a goal within this device’s range.');
    expect(callApiMock).toHaveBeenCalledTimes(1);
  });

  it('creates the task for the deadline the preview showed and opens it', async () => {
    answer({
      [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] },
      [SETTINGS_UI_SMART_TASK_CREATE_PREVIEW_PATH]: PREVIEW,
      [SETTINGS_UI_SMART_TASK_CREATE_PATH]: { ok: true },
    });
    controller.openSmartTaskCreate({ kind: 'device', deviceId: 'heater', sourceTab: 'devices' });
    await flush();
    controller.setSmartTaskCreatePermission('exemptFromBudget', true);
    await controller.requestSmartTaskCreatePreview();
    expect(step()?.kind).toBe('preview');
    await controller.submitSmartTaskCreate();
    expect(callApiMock).toHaveBeenLastCalledWith('POST', SETTINGS_UI_SMART_TASK_CREATE_PATH, {
      deviceId: 'heater',
      kind: 'temperature',
      target: 65,
      readyByLocalTime: '07:00',
      exemptFromBudget: true,
      limitLowerPriorityDevices: false,
      pauseLowerPriorityDevices: false,
      deadlineAtMs: PREVIEW.deadlineAtMs,
    });
    expect(paints.at(-1)).toBeNull();
    expect(navigatedTo).toEqual(['./?page=deadline-plan&deviceId=heater']);
  });

  it('carries a supported departure mode through preview and create and shows the fallback', async () => {
    const charger: SmartTaskCandidateDevice = {
      ...HEATER, deviceId: 'ev', kind: 'ev_soc', group: 'ev_charger',
      unitSymbol: '%', goalMin: 1, goalMax: 100, goalStep: 1, supportsDeparturePreheat: true,
    };
    answer({
      [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [charger] },
      [SETTINGS_UI_SMART_TASK_CREATE_PREVIEW_PATH]: {
        ...PREVIEW, estimate: { ...PREVIEW.estimate, departureTail: { kind: 'fallback' } },
      },
      [SETTINGS_UI_SMART_TASK_CREATE_PATH]: { ok: true },
    });
    controller.openSmartTaskCreate({ kind: 'device', deviceId: 'ev', sourceTab: 'devices' });
    await flush();
    controller.setSmartTaskCreateDepartureMode('preheat');
    await controller.requestSmartTaskCreatePreview();
    expect(callApiMock).toHaveBeenLastCalledWith('POST', SETTINGS_UI_SMART_TASK_CREATE_PREVIEW_PATH,
      expect.objectContaining({ departureMode: 'preheat' }));
    expect(step()).toMatchObject({ preview: { departureNotice: {
      tone: 'warn', line: expect.stringContaining('No final low-current window fits'),
    } } });
    controller.backFromSmartTaskCreate();
    expect(step()).toMatchObject({ draft: { departureMode: 'preheat' } });
    await controller.requestSmartTaskCreatePreview();
    await controller.submitSmartTaskCreate();
    expect(callApiMock).toHaveBeenLastCalledWith('POST', SETTINGS_UI_SMART_TASK_CREATE_PATH,
      expect.objectContaining({ departureMode: 'preheat', deadlineAtMs: PREVIEW.deadlineAtMs }));
  });

  it('returns to the device page it was opened from', async () => {
    answer({ [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] } });
    const opened = vi.fn();
    document.addEventListener('open-device-detail', opened);
    controller.openSmartTaskCreate({ kind: 'device', deviceId: 'heater', sourceTab: 'devices' });
    await flush();
    controller.backFromSmartTaskCreate();
    expect(openPanel).toHaveBeenCalledWith('devices');
    expect((opened.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({ deviceId: 'heater', focus: 'top' });
    document.removeEventListener('open-device-detail', opened);
  });

  it('opened from setup, goes straight to the device and returns to setup once the task is created', async () => {
    answer({
      [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] },
      [SETTINGS_UI_SMART_TASK_CREATE_PREVIEW_PATH]: PREVIEW,
      [SETTINGS_UI_SMART_TASK_CREATE_PATH]: { ok: true },
    });
    controller.dispatchOpenSmartTaskCreateFromSetup('heater');
    await flush();
    expect(openPanel).toHaveBeenCalledWith('deadlines');
    expect(step()?.kind).toBe('compose');
    await controller.requestSmartTaskCreatePreview();
    await controller.submitSmartTaskCreate();
    expect(paints.at(-1)).toBeNull();
    expect(onCreatedFromSetup).toHaveBeenCalledTimes(1);
    expect(openPanel).toHaveBeenLastCalledWith('devices', 'goals');
    expect(navigatedTo).toEqual([]);
  });

  it('opened from setup, returns to setup on Back', async () => {
    answer({ [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] } });
    controller.openSmartTaskCreate({ kind: 'setup', deviceId: 'heater' });
    await flush();
    controller.backFromSmartTaskCreate();
    expect(paints.at(-1)).toBeNull();
    expect(onCreatedFromSetup).not.toHaveBeenCalled();
    expect(openPanel).toHaveBeenLastCalledWith('devices', 'goals');
  });

  it('opens the device page over the flow on Change, and repaints when it closes', async () => {
    answer({ [SETTINGS_UI_SMART_TASK_DEVICES_PATH]: { state: 'ready', devices: [HEATER] } });
    const opened = vi.fn();
    document.addEventListener('open-device-detail', opened);
    controller.openSmartTaskCreate({ kind: 'device', deviceId: 'heater', sourceTab: 'devices' });
    await flush();
    controller.openSmartTaskCreateDeviceSettings();
    expect((opened.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({ deviceId: 'heater', focus: 'power-limit' });
    const before = paints.length;
    document.dispatchEvent(new CustomEvent('device-detail-closed'));
    expect(paints.length).toBe(before + 1);
    expect(step()?.kind).toBe('compose');
    document.removeEventListener('open-device-detail', opened);
  });
});
