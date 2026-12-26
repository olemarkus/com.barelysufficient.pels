// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { CREATE_SMART_TASK_WIDGET_COPY } from '../../packages/shared-domain/src/smartTaskCopy/createEditCopy';
import {
  SMART_TASK_EXTRA_PERMISSION_HINTS,
} from '../../packages/shared-domain/src/smartTaskCopy/permissionsCopy';
import { installWidget } from '../../widgets/create_smart_task/src/public/widgetApp';
import type { WidgetController, WidgetHomey, WidgetWindow } from '../../widgets/create_smart_task/src/public/widgetApp';
import type { CreateSmartTaskPreviewResponse } from '../../widgets/create_smart_task/src/createSmartTaskWidgetTypes';
import { registerHiddenGuardSuite } from '../cssTestUtils';

// Exercise the production markup so newly added inputs and actions are covered.
const WIDGET_MARKUP = new DOMParser().parseFromString(
  readFileSync('widgets/create_smart_task/public/index.html', 'utf8'),
  'text/html',
).body.innerHTML;

const flushPromises = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

const click = (selector: string): void => {
  (document.querySelector(selector) as HTMLElement).click();
};

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
const defer = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
};

const DEVICE_A = {
  deviceId: 'd1',
  deviceName: 'Heater',
  kind: 'temperature',
  unitSymbol: '°C',
  goalMin: 5,
  goalMax: 85,
  goalStep: 0.5,
  defaultGoal: 65,
  currentValue: 48,
};
const DEVICE_B = {
  ...DEVICE_A,
  deviceId: 'd2',
  deviceName: 'Water heater',
  defaultGoal: 70,
  currentValue: 55,
};

const EV_DEVICE = {
  deviceId: 'ev', deviceName: 'Garage charger', kind: 'ev_soc', unitSymbol: '%',
  goalMin: 1, goalMax: 100, goalStep: 1, defaultGoal: 80, currentValue: 58, offersQuickTargets: true,
};

const quickTarget = (target: number, readyByLocalTime: string, deadlineAtMs: number) => ({
  target, deadlineAtMs, readyByLocalTime, deadlineLabel: `Today ${readyByLocalTime}`,
  likelyFinishLocalTime: '00:50',
  estimate: {
    budgetRole: 'none' as const, status: 'on_track' as const, scheduledHours: [],
    projectedFinishAtMs: deadlineAtMs - 1, energyEstimateKWh: 16, energyExpectedKWh: null,
    costEstimate: 21, costUnit: 'kr',
  },
});

const OK_PREVIEW = {
  ok: true as const,
  deadlineAtMs: Date.now() + 60 * 60 * 1000,
  deadlineLabel: 'Today 07:00',
  scheduledWindowLabel: '02:00–04:00',
  estimate: {
    budgetRole: 'none' as const,
    status: 'on_track' as const,
    scheduledHours: [{ startsAtMs: Date.now(), endsAtMs: (Date.now()) + 3_600_000, plannedKWh: 2 }],
    projectedFinishAtMs: Date.now() + 2 * 60 * 60 * 1000,
    energyEstimateKWh: 2,
    energyExpectedKWh: 1.8,
    costEstimate: 3.4,
    costUnit: 'kr',
  },
};

// Each spec's widget is torn down after it: a created flash arms a reload
// timer that would otherwise fire once this file's DOM is gone.
const installedWidgets: WidgetController[] = [];
const install = (): WidgetController | null => {
  const controller = installWidget(window as WidgetWindow, document);
  if (controller) installedWidgets.push(controller);
  return controller;
};

describe('create smart task widget browser', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/');
    delete (window as WidgetWindow).Homey;
    delete (window as WidgetWindow).onHomeyReady;
    document.body.innerHTML = WIDGET_MARKUP;
  });

  afterEach(() => {
    for (const controller of installedWidgets.splice(0)) controller.destroy();
    document.body.className = '';
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  describe('editable task inputs', () => {
    const enter = (selector: string, value: string): void => {
      const input = document.querySelector(selector) as HTMLInputElement | HTMLSelectElement;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    const connect = async (
      calls: { path: string; body: unknown }[],
      device = DEVICE_A,
      preview: CreateSmartTaskPreviewResponse = OK_PREVIEW,
    ): Promise<void> => {
      const homey: WidgetHomey = {
        api: async (method, path, body) => {
          if (method === 'GET') return { state: 'ready', devices: [device] };
          calls.push({ path, body });
          return path === '/preview' ? preview : { ok: true };
        },
      };
      install();
      (window as WidgetWindow).onHomeyReady?.(homey as never);
      await flushPromises();
      click('[data-device-button]');
    };

    test('custom goal and time survive preview, editing and creation with the previewed deadline', async () => {
      const calls: { path: string; body: unknown }[] = [];
      await connect(calls);
      expect(document.querySelector('[data-departure-field]')?.hasAttribute('hidden')).toBe(true);
      enter('[data-goal-value]', '67.5');
      enter('[data-ready-by-input]', '06:45');
      expect(document.querySelector('[data-ready-by-echo]')?.textContent).toContain('06:45');
      click('[data-preview-btn]');
      await flushPromises();
      expect(calls[0]).toMatchObject({ path: '/preview', body: { target: 67.5, readyByLocalTime: '06:45' } });
      expect(document.querySelector('[data-preview-device]')?.textContent).toBe(DEVICE_A.deviceName);
      expect(document.querySelector('[data-preview-goal]')?.textContent).toContain('67.5 °C');
      expect(document.querySelector('[data-preview-goal]')?.textContent).toContain(OK_PREVIEW.deadlineLabel);
      click('[data-preview-edit]');
      expect((document.querySelector('[data-goal-value]') as HTMLInputElement).value).toBe('67.5');
      expect((document.querySelector('[data-ready-by-input]') as HTMLInputElement).value).toBe('06:45');
      click('[data-preview-btn]');
      await flushPromises();
      click('[data-create-btn]');
      await flushPromises();
      expect(calls[2]).toMatchObject({ path: '/create', body: {
        target: 67.5, readyByLocalTime: '06:45', deadlineAtMs: OK_PREVIEW.deadlineAtMs,
      } });
    });

    test('shows no charging preference for an energy task on a compatible charger', async () => {
      const energyGoal = { ...EV_DEVICE, kind: 'energy', unitSymbol: 'kWh', offersQuickTargets: false,
        supportsDeparturePreheat: true };
      const calls: { path: string; body: unknown }[] = [];
      await connect(calls, energyGoal);
      expect(document.querySelector('[data-departure-field]')?.hasAttribute('hidden')).toBe(true);
      click('[data-preview-btn]');
      await flushPromises();
      expect(calls[0]?.body).not.toHaveProperty('departureMode');
    });

    test('carries the final charging preference through preview, edit and create', async () => {
      const calls: { path: string; body: unknown }[] = [];
      const device = { ...EV_DEVICE, offersQuickTargets: false, supportsDeparturePreheat: true };
      const deadlineAtMs = Date.parse('2026-12-09T06:00:00Z');
      const hourMs = 3_600_000;
      const startsAtMs = deadlineAtMs - hourMs;
      const tailAtMs = deadlineAtMs - hourMs / 4;
      const line = 'Final low-current window reserved 06:45–07:00.';
      await connect(calls, device, {
        ...OK_PREVIEW, deadlineAtMs, departureNotice: { line, tone: 'info' },
        estimate: { ...OK_PREVIEW.estimate,
          scheduledHours: [{ startsAtMs, endsAtMs: deadlineAtMs, plannedKWh: 2 }],
          departureTail: { kind: 'scheduled', startsAtMs: tailAtMs, targetBeforePercent: 78 },
          priceSeries: [
            { startsAtMs: startsAtMs - hourMs, endsAtMs: startsAtMs, price: 1 },
            { startsAtMs, endsAtMs: deadlineAtMs, price: 2 },
          ],
        },
      });
      const field = document.querySelector('[data-departure-field]') as HTMLElement;
      const select = document.querySelector('[data-departure-select]') as HTMLSelectElement;
      expect(field.hidden).toBe(false);
      expect(select.labels?.[0]?.textContent).toBe('When to charge');
      expect([...select.options].map((option) => option.textContent)).toEqual([
        'Cheapest times', 'Close to ready-by', 'Final charge near ready-by',
      ]);
      expect(select.value).toBe('ordinary');
      enter('[data-departure-select]', 'preheat');
      expect(document.querySelector('[data-departure-hint]')?.textContent).toContain('Turn on preheating in your car separately.');
      click('[data-preview-btn]');
      await flushPromises();
      expect(calls[0]).toMatchObject({ path: '/preview', body: { departureMode: 'preheat' } });
      expect(document.querySelector('[data-preview-departure]')?.textContent).toBe(line);
      expect(document.querySelector('[data-preview-cost-subtext]')?.hasAttribute('hidden')).toBe(true);
      expect(document.querySelector('[data-preview-chart-departure]')?.hasAttribute('hidden')).toBe(false);
      expect(document.querySelector('.pchart__departure')?.getAttribute('width')).toBe('57.5');
      for (const label of document.querySelectorAll('.pchart__axis')) {
        expect(label.textContent).toMatch(/^\d{2}:\d{2}$/);
      }
      click('[data-preview-edit]');
      expect(select.value).toBe('preheat');
      click('[data-preview-btn]');
      await flushPromises();
      click('[data-create-btn]');
      await flushPromises();
      expect(calls[2]).toMatchObject({ path: '/create', body: { departureMode: 'preheat', deadlineAtMs } });
    });

    test('shows fallback beside feasibility when a final charging window does not fit', async () => {
      const device = { ...EV_DEVICE, offersQuickTargets: false, supportsDeparturePreheat: true };
      const line = 'No final low-current window fits. PELS uses its usual price-based schedule.';
      await connect([], device, {
        ...OK_PREVIEW, departureNotice: { line, tone: 'warn' },
        estimate: { ...OK_PREVIEW.estimate, status: 'cannot_meet', departureTail: { kind: 'fallback' } },
      });
      enter('[data-departure-select]', 'preheat');
      click('[data-preview-btn]');
      await flushPromises();
      expect(document.querySelector('[data-preview-chart]')?.hasAttribute('hidden')).toBe(true);
      expect(document.querySelector('[data-preview-departure]')?.textContent).toBe(line);
      expect(document.querySelector('[data-preview-feasibility]')?.hasAttribute('hidden')).toBe(false);
    });

    test.each(['', '90', '65.25'])('invalid goal %s cannot send a preview or silently use the last goal', async (goal) => {
      const calls: { path: string; body: unknown }[] = [];
      await connect(calls);
      enter('[data-goal-value]', goal);
      expect((document.querySelector('[data-preview-btn]') as HTMLButtonElement).disabled).toBe(true);
      expect(document.querySelector('[data-compose-error]')?.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.invalidGoal);
      click('[data-preview-btn]');
      await flushPromises();
      expect(calls).toHaveLength(0);
    });

    test('a cleared ready-by time requires another time before previewing', async () => {
      const calls: { path: string; body: unknown }[] = [];
      await connect(calls);
      enter('[data-ready-by-input]', '');
      expect((document.querySelector('[data-preview-btn]') as HTMLButtonElement).disabled).toBe(true);
      click('[data-preview-btn]');
      await flushPromises();
      expect(calls).toHaveLength(0);
    });
  });

  // FIX A (Ft7H6): a real boot (NOT ?preview=1) where the SDK bridge never
  // supplies an API client must never show canned sample devices as if real,
  // and must never let create report success without a real /create call.
  describe('real boot with no API client', () => {
    test('shows a not-ready state instead of canned sample devices, so create is unreachable', async () => {
      const controller = install();
      expect(controller).not.toBeNull();
      // No onHomeyReady → bootstrapWithoutHomey wires the controller with null.
      await flushPromises();

      const list = document.querySelector('[data-device-list]') as HTMLElement;
      const empty = document.querySelector('[data-picker-empty]') as HTMLElement;
      // The picker shows the transient "connecting" copy, NOT the sample rows —
      // with no device to select, the user can never reach preview/create.
      expect(list.hidden).toBe(true);
      expect(list.querySelectorAll('[data-device-button]')).toHaveLength(0);
      expect(empty.hidden).toBe(false);
      expect(empty.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.notReady);

      // The widget never enters the success state on a real boot with no client.
      const root = document.getElementById('widget-root') as HTMLElement;
      expect(root.dataset.view).toBe('picker');
    });

    // Even if a client is briefly present for the device list + preview but then
    // disappears (or /create transport fails) before create, create must report
    // the failure and NOT flash "Created". Here the client's /create always
    // rejects with `unavailable`, standing in for "no real create happened".
    test('create with a failing /create reports an error, never a created flash', async () => {
      const previewResponse = {
        ok: true as const,
        deadlineAtMs: Date.now() + 60 * 60 * 1000,
        deadlineLabel: 'Today 07:00',
        scheduledWindowLabel: '02:00–04:00',
        estimate: {
          budgetRole: 'none' as const,
          status: 'on_track' as const,
          scheduledHours: [{ startsAtMs: Date.now(), endsAtMs: (Date.now()) + 3_600_000, plannedKWh: 2 }],
          projectedFinishAtMs: Date.now() + 2 * 60 * 60 * 1000,
          energyEstimateKWh: 2,
          energyExpectedKWh: 1.8,
          costEstimate: 3.4,
          costUnit: 'kr',
        },
      };
      const createCalls: unknown[] = [];
      const homey: WidgetHomey = {
        api: async (method: string, path: string, body?: unknown) => {
          if (method === 'GET' && path === '/devices') {
            return {
              state: 'ready',
              devices: [{
                deviceId: 'd1',
                deviceName: 'Heater',
                kind: 'temperature',
                unitSymbol: '°C',
                goalMin: 5,
                goalMax: 85,
                goalStep: 0.5,
                defaultGoal: 65,
                currentValue: 48,
              }],
            };
          }
          if (method === 'POST' && path === '/preview') return previewResponse;
          if (method === 'POST' && path === '/create') {
            createCalls.push(body);
            return { ok: false, reason: 'unavailable' };
          }
          throw new Error(`unexpected api ${method} ${path}`);
        },
        ready: () => undefined,
      };

      const controller = install();
      expect(controller).not.toBeNull();
      // The Homey SDK bridge wires the real client in via onHomeyReady.
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(homey);
      await flushPromises();

      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();
      click('[data-create-btn]');
      await flushPromises();

      // A real /create round-trip was attempted (it failed) — and the failure is
      // surfaced as an error, never an optimistic "Created".
      expect(createCalls).toHaveLength(1);
      const root = document.getElementById('widget-root') as HTMLElement;
      expect(root.dataset.view).not.toBe('created');
      const createdView = document.querySelector('[data-created-view]') as HTMLElement;
      expect(createdView.hidden).toBe(true);
      const errorEl = document.querySelector('[data-preview-error]') as HTMLElement;
      expect(errorEl.hidden).toBe(false);
      expect(errorEl.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.createError);
    });
  });

  // A failed device fetch must surface the distinct ERROR state (not collapse
  // into the calm "no eligible devices" empty state) and offer a tap-to-retry
  // affordance that re-runs the load in place — so a stuck load recovers without
  // closing and reopening the widget.
  describe('device-fetch error offers tap-to-retry', () => {
    test('a failed /devices shows the error subtitle + a retry button; retry reloads in place', async () => {
      let devicesCalls = 0;
      const homey: WidgetHomey = {
        api: async (method: string, path: string) => {
          if (method === 'GET' && path === '/devices') {
            devicesCalls += 1;
            // First fetch fails; the retry tap re-runs the load and succeeds.
            if (devicesCalls === 1) throw new Error('boom');
            return { state: 'ready', devices: [DEVICE_A] };
          }
          throw new Error(`unexpected api ${method} ${path}`);
        },
        ready: () => undefined,
      };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(homey);
      await flushPromises();

      const list = document.querySelector('[data-device-list]') as HTMLElement;
      const empty = document.querySelector('[data-picker-empty]') as HTMLElement;
      const hint = document.querySelector('[data-picker-empty-hint]') as HTMLElement;
      const retry = document.querySelector('[data-picker-retry]') as HTMLButtonElement;
      // The error state: the failure subtitle is shown, the eligibility hint is
      // NOT (this is not the "no devices yet" dead-end), and the retry button is
      // visible with the shared retry copy.
      expect(empty.hidden).toBe(false);
      expect(empty.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.loadError);
      expect(hint.hidden).toBe(true);
      expect(retry.hidden).toBe(false);
      expect(retry.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.loadErrorRetry);
      expect(list.hidden).toBe(true);

      // Tapping retry re-runs the load; the second fetch succeeds and the device
      // list renders in place — no reopen needed.
      retry.click();
      await flushPromises();
      expect(devicesCalls).toBe(2);
      expect(retry.hidden).toBe(true);
      expect(empty.hidden).toBe(true);
      expect(list.hidden).toBe(false);
      expect(list.querySelectorAll('[data-device-button]')).toHaveLength(1);
    });

    test('the calm "no eligible devices" empty state shows the hint and NO retry button', async () => {
      const homey: WidgetHomey = {
        api: async (method: string, path: string) => {
          if (method === 'GET' && path === '/devices') {
            return {
              state: 'empty',
              subtitle: CREATE_SMART_TASK_WIDGET_COPY.emptyNoDevices,
              hint: CREATE_SMART_TASK_WIDGET_COPY.emptyNoDevicesHint,
            };
          }
          throw new Error(`unexpected api ${method} ${path}`);
        },
        ready: () => undefined,
      };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(homey);
      await flushPromises();

      const empty = document.querySelector('[data-picker-empty]') as HTMLElement;
      const hint = document.querySelector('[data-picker-empty-hint]') as HTMLElement;
      const retry = document.querySelector('[data-picker-retry]') as HTMLButtonElement;
      expect(empty.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.emptyNoDevices);
      expect(hint.hidden).toBe(false);
      expect(hint.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.emptyNoDevicesHint);
      // No retry on the calm dead-end: retrying changes nothing.
      expect(retry.hidden).toBe(true);
    });
  });

  // FIX Fu-Ev: the Create button must read as work-in-progress ("Creating…")
  // while the /create round-trip is PENDING, and must only ever show the success
  // label after a confirmed `{ ok: true }` — never while pending or after a
  // failure.
  describe('create button never shows success while pending or failed', () => {
    test('PENDING shows the progress label, not the success label', async () => {
      const createGate = defer<{ ok: boolean; reason?: string }>();
      const homey: WidgetHomey = {
        api: async (method: string, path: string) => {
          if (method === 'GET' && path === '/devices') return { state: 'ready', devices: [DEVICE_A] };
          if (method === 'POST' && path === '/preview') return OK_PREVIEW;
          if (method === 'POST' && path === '/create') return createGate.promise;
          throw new Error(`unexpected api ${method} ${path}`);
        },
        ready: () => undefined,
      };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(homey);
      await flushPromises();

      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();
      click('[data-create-btn]');
      await flushPromises();

      // While /create is in flight the button reads "Creating…" (disabled),
      // never the "Smart task created" success label, and the success view is
      // not shown.
      const createBtn = document.querySelector('[data-create-btn]') as HTMLButtonElement;
      expect(createBtn.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.creating);
      expect(createBtn.textContent).not.toBe(CREATE_SMART_TASK_WIDGET_COPY.created);
      expect(createBtn.disabled).toBe(true);
      const root = document.getElementById('widget-root') as HTMLElement;
      expect(root.dataset.view).toBe('preview');

      // Only once a confirmed { ok: true } lands does the success view render.
      createGate.resolve({ ok: true });
      await flushPromises();
      expect(root.dataset.view).toBe('created');
      const createdMsg = document.querySelector('[data-created-msg]') as HTMLElement;
      expect(createdMsg.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.created);
    });

    test('a failed /create shows the error and leaves the button on its create label, never "created"', async () => {
      const homey: WidgetHomey = {
        api: async (method: string, path: string) => {
          if (method === 'GET' && path === '/devices') return { state: 'ready', devices: [DEVICE_A] };
          if (method === 'POST' && path === '/preview') return OK_PREVIEW;
          if (method === 'POST' && path === '/create') return { ok: false, reason: 'write_conflict' };
          throw new Error(`unexpected api ${method} ${path}`);
        },
        ready: () => undefined,
      };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(homey);
      await flushPromises();

      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();
      click('[data-create-btn]');
      await flushPromises();

      const root = document.getElementById('widget-root') as HTMLElement;
      expect(root.dataset.view).toBe('preview');
      const createBtn = document.querySelector('[data-create-btn]') as HTMLButtonElement;
      // write_conflict (transient save refusal — goal was valid) shows the
      // bespoke retry line, not the goal-blaming generic createError, and the
      // button reverts to its create label — never "created".
      expect(createBtn.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.createButton);
      expect(createBtn.textContent).not.toBe(CREATE_SMART_TASK_WIDGET_COPY.created);
      const errorEl = document.querySelector('[data-preview-error]') as HTMLElement;
      expect(errorEl.hidden).toBe(false);
      expect(errorEl.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.writeConflict);
    });
  });

  describe('preview verdicts gate create honestly', () => {
    const previewWith = (estimate: Record<string, unknown>): CreateSmartTaskPreviewResponse => ({
      ok: true,
      deadlineAtMs: Date.now() + 60 * 60 * 1000,
      deadlineLabel: 'Today 07:00',
      scheduledWindowLabel: '',
      estimate: {
        scheduledHours: [],
        projectedFinishAtMs: null,
        energyEstimateKWh: null,
        energyExpectedKWh: null,
        costEstimate: null,
        ...estimate,
      },
    } as unknown as CreateSmartTaskPreviewResponse);

    const buildHomey = (previewResponse: CreateSmartTaskPreviewResponse, createCalls: unknown[] = []): WidgetHomey => ({
      api: async (method: string, path: string, body?: unknown) => {
        if (method === 'GET' && path === '/devices') return { state: 'ready', devices: [DEVICE_A] };
        if (method === 'POST' && path === '/preview') return previewResponse;
        if (method === 'POST' && path === '/create') { createCalls.push(body); return { ok: true }; }
        throw new Error(`unexpected api ${method} ${path}`);
      },
      ready: () => undefined,
    });

    test('cannot-finish preview warns and can be created explicitly', async () => {
      const createCalls: unknown[] = [];
      const cannotMeetPreview = {
        ...OK_PREVIEW,
        estimate: { ...OK_PREVIEW.estimate, status: 'cannot_meet' as const },
      };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey(cannotMeetPreview, createCalls));
      await flushPromises();

      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();

      const statusLine = document.querySelector('[data-preview-feasibility]') as HTMLElement;
      expect(statusLine.hidden).toBe(false);
      expect(statusLine.textContent).toContain('Cannot finish');
      expect((document.querySelector('[data-preview-unavailable]') as HTMLElement).hidden).toBe(true);
      const createBtn = document.querySelector('[data-create-btn]') as HTMLButtonElement;
      expect(createBtn.disabled).toBe(false);
      expect(createBtn.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.createAnywayButton);
      expect(document.querySelector('[data-preview-warning-hint]')?.textContent)
        .toBe(CREATE_SMART_TASK_WIDGET_COPY.cannotMeetHint);

      click('[data-create-btn]');
      await flushPromises();
      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]).toMatchObject({ deviceId: DEVICE_A.deviceId, target: 65, deadlineAtMs: OK_PREVIEW.deadlineAtMs });
    });

    test('unavailable preview uses the backend reason instead of always blaming missing prices', async () => {
      const createCalls: unknown[] = [];
      const unavailablePreview = previewWith({
        status: 'unavailable',
        unavailableReason: 'missing_reading',
      });
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey(unavailablePreview, createCalls));
      await flushPromises();

      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();

      const statusLine = document.querySelector('[data-preview-unavailable]') as HTMLElement;
      expect(statusLine.textContent).toBe('Can’t preview this yet. PELS needs a current device reading.');
      expect(statusLine.textContent).not.toContain('prices published');
      const createBtn = document.querySelector('[data-create-btn]') as HTMLButtonElement;
      expect(createBtn.disabled).toBe(true);

      click('[data-create-btn]');
      await flushPromises();
      expect(createCalls).toHaveLength(0);
    });

    test('needs_observation shows the observe-the-device copy and cannot be created yet', async () => {
      const unavailablePreview = previewWith({
        status: 'unavailable',
        unavailableReason: 'needs_observation',
      });
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey(unavailablePreview));
      await flushPromises();

      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();

      const statusLine = document.querySelector('[data-preview-unavailable]') as HTMLElement;
      expect(statusLine.hidden).toBe(false);
      expect(statusLine.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.previewNeedsObservation);
      expect(statusLine.textContent).not.toBe(CREATE_SMART_TASK_WIDGET_COPY.previewUnavailable);
      expect((document.querySelector('[data-create-btn]') as HTMLButtonElement).disabled).toBe(true);
    });

    test('an unavailable preview with no reason keeps the generic line', async () => {
      const unavailablePreview = previewWith({ status: 'unavailable' });
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey(unavailablePreview));
      await flushPromises();

      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();

      const statusLine = document.querySelector('[data-preview-unavailable]') as HTMLElement;
      expect(statusLine.hidden).toBe(false);
      expect(statusLine.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.previewUnavailable);
    });

    test('an already-met goal shows the goal-met copy, not the missing-data line', async () => {
      const satisfiedPreview = previewWith({ status: 'satisfied' });
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey(satisfiedPreview));
      await flushPromises();

      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();

      const statusLine = document.querySelector('[data-preview-feasibility]') as HTMLElement;
      expect(statusLine.hidden).toBe(false);
      expect(statusLine.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.previewSatisfied);
      expect((document.querySelector('[data-preview-unavailable]') as HTMLElement).hidden).toBe(true);
    });
  });

  // FIX Fu-Ey: a slow preview/create that resolves AFTER the user backed out or
  // switched devices must be ignored (latest-request-wins) so it can't replace
  // the current view with a stale preview the user could then Create from.
  describe('stale preview/create responses are ignored after navigation', () => {
    test('a preview resolving after the user switched devices does not clobber the current view', async () => {
      const previewGates: Array<Deferred<typeof OK_PREVIEW>> = [];
      const homey: WidgetHomey = {
        api: async (method: string, path: string) => {
          if (method === 'GET' && path === '/devices') {
            return { state: 'ready', devices: [DEVICE_A, DEVICE_B] };
          }
          if (method === 'POST' && path === '/preview') {
            const gate = defer<typeof OK_PREVIEW>();
            previewGates.push(gate);
            return gate.promise;
          }
          throw new Error(`unexpected api ${method} ${path}`);
        },
        ready: () => undefined,
      };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(homey);
      await flushPromises();

      // Select device A, fire its preview (still pending), then back out and
      // select device B — landing on B's compose view.
      click('[data-device-button][data-device-id="d1"]');
      click('[data-preview-btn]');
      await flushPromises();
      expect(previewGates).toHaveLength(1);
      click('[data-preview-back]');
      click('[data-device-button][data-device-id="d2"]');

      const root = document.getElementById('widget-root') as HTMLElement;
      expect(root.dataset.view).toBe('compose');
      const composeTitle = document.querySelector('[data-compose-title]') as HTMLElement;
      expect(composeTitle.textContent).toBe(DEVICE_B.deviceName);

      // Device A's stale preview now resolves — it must be dropped: the view
      // stays on device B's compose, not flipped to a preview.
      previewGates[0].resolve(OK_PREVIEW);
      await flushPromises();
      expect(root.dataset.view).toBe('compose');
      expect(composeTitle.textContent).toBe(DEVICE_B.deviceName);
    });
  });

  describe('feasibility warning', () => {
    const buildHomeyWithPreview = (preview: unknown): WidgetHomey => ({
      api: async (method: string, path: string) => {
        if (method === 'GET' && path === '/devices') return { state: 'ready', devices: [DEVICE_A] };
        if (method === 'POST' && path === '/preview') return preview;
        throw new Error(`unexpected api ${method} ${path}`);
      },
      ready: () => undefined,
    });

    test('an at_risk verdict surfaces the warning, not the missing-price line, and still allows create', async () => {
      const atRiskPreview = {
        ...OK_PREVIEW,
        estimate: { ...OK_PREVIEW.estimate, status: 'at_risk' as const },
      };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomeyWithPreview(atRiskPreview));
      await flushPromises();
      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();

      const feasibility = document.querySelector('[data-preview-feasibility]') as HTMLElement;
      expect(feasibility.hidden).toBe(false);
      expect(feasibility.textContent).toBe(CREATE_SMART_TASK_WIDGET_COPY.atRisk);
      // The "no prices published" line must NOT also show — at-risk is a
      // feasibility verdict, not a missing-price gap.
      const unavailable = document.querySelector('[data-preview-unavailable]') as HTMLElement;
      expect(unavailable.hidden).toBe(true);
      // At-risk remains a user decision.
      const createBtn = document.querySelector('[data-create-btn]') as HTMLButtonElement;
      expect(createBtn.disabled).toBe(false);
    });

    test('an on_track verdict shows no feasibility warning', async () => {
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomeyWithPreview(OK_PREVIEW));
      await flushPromises();
      click('[data-device-button]');
      click('[data-preview-btn]');
      await flushPromises();

      const feasibility = document.querySelector('[data-preview-feasibility]') as HTMLElement;
      expect(feasibility.hidden).toBe(true);
    });
  });

  describe('extra permissions', () => {
    const steppedDevice = { ...DEVICE_A, deviceId: 'd-step', deviceName: 'EV charger', supportsLimitLowerPriority: true };
    const plainDevice = { ...DEVICE_A, supportsLimitLowerPriority: false };
    const buildHomey = (devices: unknown[], createCalls: unknown[]): WidgetHomey => ({
      api: async (method: string, path: string, body?: unknown) => {
        if (method === 'GET' && path === '/devices') return { state: 'ready', devices };
        if (method === 'POST' && path === '/preview') return OK_PREVIEW;
        if (method === 'POST' && path === '/create') { createCalls.push(body); return { ok: true }; }
        throw new Error(`unexpected api ${method} ${path}`);
      },
      ready: () => undefined,
    });
    const input = (sel: string): HTMLInputElement => document.querySelector(sel) as HTMLInputElement;

    test('hides the disclosure when every permission already stands unconditionally', async () => {
      const device = { ...steppedDevice, rescue: {
        exemptFromBudget: 'always', limitLowerPriorityDevices: 'always', pauseLowerPriorityDevices: 'always',
      } };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey([device], []));
      await flushPromises();
      click('[data-device-button]');
      expect((document.querySelector('[data-extra-perms]') as HTMLElement).hidden).toBe(true);
    });

    test('offers conditional grants as upgrades, suppresses always grants, and carries reserve through Back', async () => {
      const createCalls: unknown[] = [];
      const device = { ...steppedDevice, rescue: {
        exemptFromBudget: 'always', limitLowerPriorityDevices: 'at_risk', pauseLowerPriorityDevices: 'at_risk',
      } };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey([device], createCalls));
      await flushPromises();
      click('[data-device-button]');
      expect((document.querySelector('[data-perm-budget]') as HTMLElement).hidden).toBe(true);
      expect((document.querySelector('[data-perm-limit]') as HTMLElement).hidden).toBe(false);
      expect((document.querySelector('[data-perm-reserve]') as HTMLElement).hidden).toBe(false);
      expect(document.querySelector('[data-perm-reserve-hint]')?.textContent)
        .toBe(SMART_TASK_EXTRA_PERMISSION_HINTS.pauseLowerPriorityDevices);
      click('[data-perm-reserve-input]');
      click('[data-preview-btn]');
      await flushPromises();
      click('[data-preview-back]');
      expect(input('[data-perm-reserve-input]').checked).toBe(true);
      click('[data-preview-btn]');
      await flushPromises();
      click('[data-create-btn]');
      await flushPromises();
      expect(createCalls[0]).toMatchObject({ pauseLowerPriorityDevices: true });
      expect(createCalls[0]).not.toHaveProperty('exemptFromBudget');
      expect(createCalls[0]).not.toHaveProperty('limitLowerPriorityDevices');
    });

    test('offers limit-lower-priority for an eligible device on its own, and sends it without the budget exemption', async () => {
      const createCalls: unknown[] = [];
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey([steppedDevice], createCalls));
      await flushPromises();
      click('[data-device-button]');

      expect((document.querySelector('[data-perm-limit]') as HTMLElement).hidden).toBe(false);
      expect(input('[data-perm-limit-input]').disabled).toBe(false);
      // Each toggle says what it does, including that limit keeps to the budget.
      expect(document.querySelector('[data-perm-budget-hint]')?.textContent)
        .toBe(SMART_TASK_EXTRA_PERMISSION_HINTS.exemptFromBudget);
      expect(document.querySelector('[data-perm-limit-hint]')?.textContent)
        .toBe(SMART_TASK_EXTRA_PERMISSION_HINTS.limitLowerPriorityDevices);
      click('[data-perm-limit-input]');
      click('[data-preview-btn]');
      await flushPromises();
      click('[data-create-btn]');
      await flushPromises();

      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]).toMatchObject({ limitLowerPriorityDevices: true });
      expect(createCalls[0]).not.toHaveProperty('exemptFromBudget');
    });

    test('hides limit-lower-priority for an ineligible device; a budget-only create omits it', async () => {
      const createCalls: unknown[] = [];
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey([plainDevice], createCalls));
      await flushPromises();
      click('[data-device-button]');

      expect((document.querySelector('[data-perm-limit]') as HTMLElement).hidden).toBe(true);
      click('[data-perm-budget-input]');
      click('[data-preview-btn]');
      await flushPromises();
      click('[data-create-btn]');
      await flushPromises();

      expect(createCalls[0]).toMatchObject({ exemptFromBudget: true });
      expect(createCalls[0]).not.toHaveProperty('limitLowerPriorityDevices');
    });

    test('turning budget exemption back off leaves limit-lower-priority on', async () => {
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(buildHomey([steppedDevice], []));
      await flushPromises();
      click('[data-device-button]');

      click('[data-perm-budget-input]');
      click('[data-perm-limit-input]');
      click('[data-perm-budget-input]');
      expect(input('[data-perm-budget-input]').checked).toBe(false);
      expect(input('[data-perm-limit-input]').checked).toBe(true);
      expect(input('[data-perm-limit-input]').disabled).toBe(false);
    });
  });

  // Homey widgets don't scroll internally, so the widget sizes its iframe to the
  // rendered content via Homey.setHeight, driven by a ResizeObserver. jsdom ships
  // neither a ResizeObserver nor real layout, so install a controllable fake and
  // stub the measured height to exercise the reporting contract.
  describe('iframe height (Homey.setHeight)', () => {
    let triggers: Array<() => void>;
    const installFakeResizeObserver = (): void => {
      triggers = [];
      // A real (non-arrow) function so `new widgetWindow.ResizeObserver(...)`
      // constructs; returning an object makes `new` yield that observer stub.
      const Fake = function FakeResizeObserver(cb: ResizeObserverCallback) {
        return {
          observe: (): number => triggers.push(() => cb([], {} as ResizeObserver)),
          unobserve: (): undefined => undefined,
          disconnect: (): undefined => undefined,
        };
      };
      (window as WidgetWindow).ResizeObserver = Fake as unknown as typeof ResizeObserver;
    };
    const stubRootHeight = (px: number): void => {
      const root = document.getElementById('widget-root') as HTMLElement;
      vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({ height: px } as DOMRect);
    };

    afterEach(() => {
      delete (window as WidgetWindow).ResizeObserver;
      document.body.style.padding = '';
    });

    test('reports content height plus body padding (rounded up), deduping repeats', async () => {
      installFakeResizeObserver();
      stubRootHeight(412.2);
      // Homey's .homey-widget-small pads the body around the root; the reported
      // height must include it or the iframe clips each view's bottom.
      document.body.style.paddingTop = '8px';
      document.body.style.paddingBottom = '8px';
      const setHeight = vi.fn();
      const homey: WidgetHomey = {
        api: async () => ({ state: 'ready', devices: [DEVICE_A] }),
        ready: () => undefined,
        setHeight,
      };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(homey);
      await flushPromises();

      triggers[0]();
      expect(setHeight).toHaveBeenCalledWith(429); // ceil(412.2 + 8 + 8)

      triggers[0](); // unchanged height → no redundant setHeight
      expect(setHeight).toHaveBeenCalledTimes(1);
    });

    test('starts sizing only after Homey.ready(), which ignores an earlier setHeight', async () => {
      installFakeResizeObserver();
      stubRootHeight(300);
      const order: string[] = [];
      const homey: WidgetHomey = {
        api: async () => ({ state: 'ready', devices: [DEVICE_A] }),
        ready: () => { order.push('ready'); },
        setHeight: () => { order.push('setHeight'); },
      };
      install();
      ((window as WidgetWindow).onHomeyReady as ((homey: unknown) => void) | undefined)?.(homey);
      expect(triggers).toHaveLength(0);
      await flushPromises();
      triggers[0]();
      expect(order).toEqual(['ready', 'setHeight']);
    });

    test('the no-Homey boot never observes or sizes', async () => {
      installFakeResizeObserver();
      install();
      // onHomeyReady never fires → bootstrapWithoutHomey wires a null client.
      await flushPromises();
      expect(triggers).toHaveLength(0);
    });
  });
});

describe('create smart task widget quick targets', () => {
  const QUICK = { state: 'ready', targets: [
    quickTarget(70, '23:30', Date.now() + 5 * 3_600_000),
    quickTarget(80, '01:30', Date.now() + 7 * 3_600_000),
  ] };

  const connect = async (
    quickResponse: unknown,
    calls: { path: string; body: unknown }[],
  ): Promise<void> => {
    document.body.innerHTML = WIDGET_MARKUP;
    const homey: WidgetHomey = {
      api: async (method, path, body) => {
        if (method === 'GET') return { state: 'ready', devices: [EV_DEVICE] };
        calls.push({ path, body });
        if (path === '/quick_targets') return quickResponse;
        return path === '/preview' ? OK_PREVIEW : { ok: true };
      },
    };
    install();
    (window as WidgetWindow).onHomeyReady?.(homey as never);
    await flushPromises();
    click('[data-device-button]');
    await flushPromises();
  };

  afterEach(() => {
    for (const controller of installedWidgets.splice(0)) controller.destroy();
    document.body.innerHTML = '';
    delete (window as WidgetWindow).onHomeyReady;
  });

  test('shows each target with its deadline and creates the tapped one with that deadline', async () => {
    const calls: { path: string; body: unknown }[] = [];
    await connect(QUICK, calls);
    expect(calls[0]).toEqual({ path: '/quick_targets', body: { deviceId: 'ev', kind: 'ev_soc' } });
    expect(document.getElementById('widget-root')?.dataset.view).toBe('quick');
    const boxes = [...document.querySelectorAll('[data-quick-target]')].map((box) => [
      box.querySelector('[data-quick-target-value]')?.textContent,
      box.querySelector('[data-quick-target-by]')?.textContent,
    ]);
    expect(boxes).toEqual([['70%', 'by 23:30'], ['80%', 'by 01:30']]);
    expect(document.querySelector('[data-quick-finish]')?.textContent)
      .toBe('Ready by Today 23:30 · likely done around 00:50');
    click('[data-quick-index="1"]');
    expect(document.querySelector('[data-quick-index="1"]')?.getAttribute('aria-pressed')).toBe('true');
    click('[data-quick-start]');
    await flushPromises();
    expect(calls[1]).toEqual({ path: '/create', body: {
      deviceId: 'ev', kind: 'ev_soc', target: 80, readyByLocalTime: '01:30', deadlineAtMs: QUICK.targets[1]!.deadlineAtMs,
    } });
    expect(document.getElementById('widget-root')?.dataset.view).toBe('created');
  });

  test('Customize opens the goal form on the selected goal, and Back returns to the timed targets', async () => {
    const calls: { path: string; body: unknown }[] = [];
    await connect(QUICK, calls);
    click('[data-quick-index="1"]');
    click('[data-quick-customize]');
    expect((document.querySelector('[data-goal-value]') as HTMLInputElement).value).toBe('80');
    // Not the box's 01:30: a bare time resolves to its next occurrence, which
    // may be a day earlier than the box's deadline.
    expect((document.querySelector('[data-ready-by-input]') as HTMLInputElement).value).toBe('07:00');
    const departure = document.querySelector('[data-departure-select]') as HTMLSelectElement;
    expect([...departure.options].map((option) => option.value)).toEqual(['ordinary', 'latest']);
    departure.value = 'latest';
    departure.dispatchEvent(new Event('change', { bubbles: true }));
    click('[data-preview-btn]');
    await flushPromises();
    expect(calls[1]).toMatchObject({ path: '/preview', body: { departureMode: 'latest' } });
    expect(document.querySelector('[data-preview-departure]')?.textContent).toBe('Close to ready-by');
    click('[data-preview-edit]');
    expect(departure.value).toBe('latest');
    click('[data-compose-back]');
    expect(document.getElementById('widget-root')?.dataset.view).toBe('quick');
    expect(document.querySelector('[data-quick-index="1"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(calls.filter((call) => call.path === '/quick_targets')).toHaveLength(1);
  });

  test('a refused request says why on the quick step and keeps Customize', async () => {
    const calls: { path: string; body: unknown }[] = [];
    await connect({ state: 'rejected', reason: 'device_in_sub_home' }, calls);
    expect(document.getElementById('widget-root')?.dataset.view).toBe('quick');
    expect(document.querySelector('[data-quick-error]')?.hasAttribute('hidden')).toBe(false);
    expect((document.querySelector('[data-quick-start]') as HTMLButtonElement).disabled).toBe(true);
    expect((document.querySelector('[data-quick-customize]') as HTMLButtonElement).disabled).toBe(false);
  });

  test('with no target to time (no car connected) it opens the goal form, whose Back is the device list', async () => {
    const calls: { path: string; body: unknown }[] = [];
    await connect({ state: 'unavailable', reason: 'invalid_session' }, calls);
    expect(document.getElementById('widget-root')?.dataset.view).toBe('compose');
    expect((document.querySelector('[data-ready-by-input]') as HTMLInputElement).value).toBe('07:00');
    click('[data-compose-back]');
    expect(document.getElementById('widget-root')?.dataset.view).toBe('picker');
  });

  test('a charger without a car can still be created from the goal form', async () => {
    const calls: { path: string; body: unknown }[] = [];
    document.body.innerHTML = WIDGET_MARKUP;
    const noCarPreview = { ...OK_PREVIEW, estimate: {
      ...OK_PREVIEW.estimate, status: 'unavailable' as const, unavailableReason: 'invalid_session' as const,
      scheduledHours: [], costEstimate: null,
    } };
    const homey: WidgetHomey = {
      api: async (method, path, body) => {
        if (method === 'GET') return { state: 'ready', devices: [{ ...EV_DEVICE, offersQuickTargets: false }] };
        calls.push({ path, body });
        return path === '/preview' ? noCarPreview : { ok: true };
      },
    };
    install();
    (window as WidgetWindow).onHomeyReady?.(homey as never);
    await flushPromises();
    click('[data-device-button]');
    click('[data-preview-btn]');
    await flushPromises();
    expect((document.querySelector('[data-create-btn]') as HTMLButtonElement).disabled).toBe(false);
  });

  test('says where the car stops while the goal sits above the limit its app reports', async () => {
    document.body.innerHTML = WIDGET_MARKUP;
    const homey: WidgetHomey = {
      api: async (method) => (method === 'GET'
        ? { state: 'ready', devices: [{ ...EV_DEVICE, offersQuickTargets: false, carChargeLimitPercent: 70 }] }
        : OK_PREVIEW),
    };
    install();
    (window as WidgetWindow).onHomeyReady?.(homey as never);
    await flushPromises();
    click('[data-device-button]');
    const note = document.querySelector('[data-goal-car-limit]') as HTMLElement;
    expect(note.hidden).toBe(false);
    expect(note.textContent)
      .toBe('Your car is set to stop at 70%. PELS charges it to 70%. Raise the car’s charge limit to reach this target.');
    const goal = document.querySelector('[data-goal-value]') as HTMLInputElement;
    goal.value = '70';
    goal.dispatchEvent(new Event('input', { bubbles: true }));
    expect(note.hidden).toBe(true);
  });
});

// The renderer switches steps (.picker-view/.compose-view/.preview-view/
// .created-view) and toggles the device list (.rows) plus the empty/context/
// preview lines by setting the `hidden` attribute, so a hidden step would
// stack on top of the visible one and the widget reads as frozen / unresponsive
// to taps without the blanket reset. See test/cssTestUtils.ts for the shared
// parsing + guard assertions.
registerHiddenGuardSuite({
  name: 'create smart task widget hidden-element CSS',
  cssRelativePath: 'widgets/create_smart_task/public/index.css',
});
