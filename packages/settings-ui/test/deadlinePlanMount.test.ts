// Regression: when `/ui_bootstrap`, `/ui_devices`, or `/ui_prices` failed,
// the deadline-plan page rendered "Smart task data is not available
// for this device." with no clue what actually went wrong, and the client
// did not log the failure either. The error card now embeds the underlying
// transport message and the failure round-trips to the app log via
// `logSettingsError`, so the user and the app log can see the real cause.

const callApiMock = vi.fn();
const logSettingsErrorMock = vi.fn().mockResolvedValue(undefined);
const logSettingsWarnMock = vi.fn().mockResolvedValue(undefined);

vi.mock('../src/ui/homey.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/ui/homey.ts')>('../src/ui/homey.ts');
  return {
    ...actual,
    callApi: (...args: unknown[]) => callApiMock(...args),
    getHomeyClient: () => null,
  };
});

vi.mock('../src/ui/logging.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/ui/logging.ts')>('../src/ui/logging.ts');
  return {
    ...actual,
    logSettingsError: (...args: unknown[]) => logSettingsErrorMock(...args),
    logSettingsWarn: (...args: unknown[]) => logSettingsWarnMock(...args),
  };
});

import {
  mountDeadlinePlan,
  unmountDeadlinePlan,
  setDeadlinePlanCloseHandler,
  type DeadlinePlanCloseOptions,
} from '../src/ui/deadlinePlanMount.ts';

afterEach(unmountDeadlinePlan);

const setLocation = (search: string) => {
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: { ...window.location, search, assign: () => {} },
  });
};

const installRoot = () => {
  while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
  const main = document.createElement('main');
  main.id = 'deadline-plan-root';
  main.setAttribute('aria-live', 'polite');
  document.body.appendChild(main);
};

beforeEach(() => {
  callApiMock.mockReset();
  logSettingsErrorMock.mockReset().mockResolvedValue(undefined);
  logSettingsWarnMock.mockReset().mockResolvedValue(undefined);
  installRoot();
  setLocation('?deviceId=dev_test');
});

describe('mountDeadlinePlan boot failure', () => {
  it('renders the underlying transport error and forwards it to logSettingsError', async () => {
    const cause = new Error('Homey api GET /ui_bootstrap failed: Network request failed');
    callApiMock.mockRejectedValue(cause);

    await mountDeadlinePlan();

    const surface = document.getElementById('deadline-plan-root');
    expect(surface).not.toBeNull();
    const text = surface?.textContent ?? '';
    // The error card includes both the framing line and the actual cause so
    // the user can read the failure without opening DevTools.
    expect(text).toContain('Smart task data could not be loaded');
    expect(text).toContain('Homey api GET /ui_bootstrap failed: Network request failed');
    // And the failure round-trips so it shows up in the app log instead of
    // disappearing into a swallowed catch.
    expect(logSettingsErrorMock).toHaveBeenCalledExactlyOnceWith(
      'Failed to load smart task boot data',
      cause,
      'mountDeadlinePlan',
    );
  });

  it('retries a failed device read even after the initial bootstrap accepted a report', async () => {
    vi.useFakeTimers();
    try {
      const roster = { objectivesByDeviceId: {} };
      const readDevices = vi.fn()
        .mockRejectedValueOnce(new Error('device inventory unavailable'))
        .mockResolvedValue({ devices: [] });
      callApiMock.mockImplementation(async (_method: string, path: string) => {
        if (path === '/ui_devices') return readDevices();
        if (path === '/ui_bootstrap') return {
          deferredObjectives: roster,
          deferredObjectiveActivePlans: {
            version: 2, plansByDeviceId: {}, liveUpdate: { sessionId: 'live', sequence: 1, roster },
          },
        };
        return { entriesByDeviceId: {} };
      });

      await mountDeadlinePlan();
      const surface = document.getElementById('deadline-plan-root');
      expect(surface?.textContent).toContain('device inventory unavailable');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(readDevices).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(readDevices).toHaveBeenCalledTimes(2);
      expect(surface?.textContent).not.toContain('device inventory unavailable');
      expect(callApiMock).toHaveBeenCalledWith('GET', '/ui_deferred_objective_history');
    } finally {
      unmountDeadlinePlan();
      vi.useRealTimers();
    }
  });

  it('history-detail route surfaces the underlying error and logs it too', async () => {
    setLocation('?deviceId=dev_test&historyId=entry-1');
    const cause = new Error('Homey api GET /ui_deferred_objective_history failed: Network request failed');
    callApiMock.mockRejectedValue(cause);

    await mountDeadlinePlan();

    const surface = document.getElementById('deadline-plan-root');
    const text = surface?.textContent ?? '';
    expect(text).toContain('Smart task data could not be loaded');
    expect(text).toContain('Homey api GET /ui_deferred_objective_history failed: Network request failed');
    expect(logSettingsErrorMock).toHaveBeenCalledExactlyOnceWith(
      'Failed to load smart task history detail',
      cause,
      'mountHistoryDetail',
    );
  });

  it('history-detail error renders a Try again control that re-fetches', async () => {
    setLocation('?deviceId=dev_test&historyId=entry-1');
    const cause = new Error('Homey api GET /ui_deferred_objective_history failed: Network request failed');
    callApiMock.mockRejectedValueOnce(cause);
    callApiMock.mockResolvedValueOnce({ entriesByDeviceId: { dev_test: [] } });

    await mountDeadlinePlan();

    const surface = document.getElementById('deadline-plan-root');
    const retry = surface?.querySelector<HTMLElement>('.plan-card__retry');
    expect(retry).not.toBeNull();
    retry?.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(callApiMock).toHaveBeenCalledTimes(2);
  });

  it('clicking Try again swaps to loading so the retry control cannot fire twice', async () => {
    setLocation('?deviceId=dev_test&historyId=entry-1');
    const cause = new Error('Homey api GET /ui_deferred_objective_history failed: Network request failed');
    // Initial fetch fails, the retry fetch never resolves so the loading
    // surface persists. A second click against the same captured handler
    // would still fire if the button stayed in the DOM; the assertion below
    // proves the button is gone after the first click.
    callApiMock.mockRejectedValueOnce(cause);
    callApiMock.mockReturnValueOnce(new Promise(() => {}));

    await mountDeadlinePlan();

    const surface = document.getElementById('deadline-plan-root');
    const retry = surface?.querySelector<HTMLElement>('.plan-card__retry');
    expect(retry).not.toBeNull();
    retry?.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(surface?.querySelector('.plan-card__retry')).toBeNull();
    expect(surface?.textContent ?? '').toContain('Loading smart task');
    expect(callApiMock).toHaveBeenCalledTimes(2);
  });
});

// PR 8 polish: clicking the "Review device" recourse on a missed history
// entry must close the deadline-plan view first, then dispatch
// `open-device-detail` once the close path has settled. Dispatching
// synchronously raced popstate and only worked by luck of overlay z-index
// ordering; the router now exposes an `onSettled` callback so the
// dispatcher can sequence the overlay open after the unmount + tab switch.
describe('recourse dispatcher (history-detail "Review device")', () => {
  // Ensure the document-level recourse-click handler is bound before each
  // test in this block, independent of prior describe order. `mountDeadlinePlan`
  // binds it once per session via `recourseHandlerBound`; a single failing
  // mount with a rejected callApi exercises the binding without coupling to
  // the boot-failure tests above.
  beforeEach(async () => {
    callApiMock.mockRejectedValue(new Error('binding-only mount'));
    await mountDeadlinePlan();
  });

  it('defers open-device-detail until the close handler invokes onSettled', () => {
    const events: string[] = [];
    let capturedOnSettled: (() => void) | null = null;

    // Stub close handler — records the call and captures onSettled instead
    // of running it. This pins the contract: the dispatcher must hand a
    // callback to the router, not dispatch open-device-detail inline.
    setDeadlinePlanCloseHandler((options?: DeadlinePlanCloseOptions) => {
      events.push(`close:${options?.fallbackTab ?? ''}`);
      capturedOnSettled = options?.onSettled ?? null;
    });
    document.addEventListener('open-device-detail', () => {
      events.push('open-device-detail');
    });

    // Install a recourse button matching the producer's data-* contract.
    installRoot();
    const button = document.createElement('button');
    button.setAttribute('data-deadline-recourse-tab', 'overview');
    button.setAttribute('data-deadline-recourse-device-id', 'dev_water_heater');
    document.body.appendChild(button);

    button.click();

    // Close fired first; overlay open has NOT yet been dispatched.
    expect(events).toEqual(['close:overview']);
    expect(typeof capturedOnSettled).toBe('function');

    // Router signals close settled → overlay opens.
    capturedOnSettled!();
    expect(events).toEqual(['close:overview', 'open-device-detail']);
  });

  it('omits onSettled when the recourse has no device-id (budget-exhausted branch)', () => {
    let capturedOptions: DeadlinePlanCloseOptions | undefined;
    setDeadlinePlanCloseHandler((options?: DeadlinePlanCloseOptions) => {
      capturedOptions = options;
    });

    installRoot();
    const button = document.createElement('button');
    button.setAttribute('data-deadline-recourse-tab', 'budget');
    // No data-deadline-recourse-device-id — budget branch has no overlay.
    document.body.appendChild(button);

    button.click();

    expect(capturedOptions?.fallbackTab).toBe('budget');
    expect(capturedOptions?.onSettled).toBeUndefined();
  });

  // A future regression that strips `deviceId` upstream from an `overview`-
  // targeted recourse would silently lose the device-detail overlay deep
  // link. The JSX producer always emits the attribute (`deviceId ?? ''`), so
  // the regression surfaces as an empty-string attribute, not an absent one.
  // The dispatcher routes that through `logSettingsWarn` so the degradation
  // shows up in the app log instead of vanishing.
  it('warns when an overview recourse fires with an empty deviceId', () => {
    setDeadlinePlanCloseHandler(() => {});

    installRoot();
    const button = document.createElement('button');
    button.setAttribute('data-deadline-recourse-tab', 'overview');
    button.setAttribute('data-deadline-recourse-device-id', '');
    document.body.appendChild(button);

    button.click();

    expect(logSettingsWarnMock).toHaveBeenCalledExactlyOnceWith(
      'Smart-task overview recourse clicked with empty deviceId; degrading to tab-only landing',
      undefined,
      'deadlinePlanRecourseDispatcher',
    );
  });

  // Budget/Settings recourses legitimately ship no deviceId (the JSX writes
  // `''` for them). The dispatcher must NOT warn on those — otherwise every
  // "Open Budget" / "Open Settings" click would spam the operator log. The
  // earlier "omits onSettled" test already pins the no-attribute path; this
  // one pins the empty-string-attribute path (which is what production JSX
  // actually emits).
  it('does not warn when a budget recourse has an empty deviceId attribute', () => {
    setDeadlinePlanCloseHandler(() => {});

    installRoot();
    const button = document.createElement('button');
    button.setAttribute('data-deadline-recourse-tab', 'budget');
    button.setAttribute('data-deadline-recourse-device-id', '');
    document.body.appendChild(button);

    button.click();

    expect(logSettingsWarnMock).not.toHaveBeenCalled();
  });
});
