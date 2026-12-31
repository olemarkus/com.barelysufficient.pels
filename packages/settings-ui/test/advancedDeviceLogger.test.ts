const setupDom = () => {
  document.body.innerHTML = [
    '<md-filled-select id="advanced-api-device-select"></md-filled-select>',
    '<md-outlined-button id="advanced-api-device-refresh"></md-outlined-button>',
    '<md-outlined-button id="advanced-api-device-log"></md-outlined-button>',
  ].join('');
};

const createSelectOption = (value: string, label: string): HTMLElement & { value: string } => {
  const option = document.createElement('md-select-option') as HTMLElement & { value: string };
  option.value = value;
  option.setAttribute('value', value);
  const headline = document.createElement('div');
  headline.slot = 'headline';
  headline.textContent = label;
  option.appendChild(headline);
  return option;
};

const flushPromises = async () => new Promise<void>((resolve) => {
  const queueMicrotaskFn = (globalThis as { queueMicrotask?: (cb: () => void) => void }).queueMicrotask;
  if (typeof queueMicrotaskFn === 'function') {
    queueMicrotaskFn(() => resolve());
    return;
  }
  if (typeof setImmediate === 'function') {
    setImmediate(() => resolve());
    return;
  }
  setTimeout(() => resolve(), 0);
});

vi.mock('../src/ui/homey.ts', () => ({
  callApi: vi.fn(),
}));

vi.mock('../src/ui/toast.ts', () => ({
  showToast: vi.fn().mockResolvedValue(undefined),
  showToastError: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/ui/logging.ts', () => ({
  logSettingsError: vi.fn().mockResolvedValue(undefined),
}));

describe('advanced device logger', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    setupDom();
  });

  it('loads Homey devices into the logger select', async () => {
    const homey = await import('../src/ui/homey.ts') as unknown as { callApi: ReturnType<typeof vi.fn> };
    const toast = await import('../src/ui/toast.ts') as unknown as { showToast: ReturnType<typeof vi.fn>; showToastError: ReturnType<typeof vi.fn> };
    homey.callApi.mockResolvedValue([
      { id: 'dev-1', name: 'Pump', class: 'pump' },
    ]);

    const advanced = await import('../src/ui/advanced.ts');
    await advanced.refreshAdvancedDeviceLogger();

    const select = document.querySelector('#advanced-api-device-select') as HTMLSelectElement;
    const logButton = document.querySelector('#advanced-api-device-log') as HTMLButtonElement;

    expect(homey.callApi).toHaveBeenCalledWith('GET', '/homey_devices');
    expect(select.options.length).toBe(2);
    expect(select.options[1].value).toBe('dev-1');
    expect(select.options[1].textContent).toContain('Pump');
    expect(logButton.disabled).toBe(false);
    expect(toast.showToast).not.toHaveBeenCalled();
  });

  it('sets displayText on every option so the closed field is never blank on first paint', async () => {
    // md-select reads `firstSelectedOption.displayText` synchronously while
    // resolving its value; relying on the `[slot="headline"]` slot alone races
    // first paint and leaves the closed field empty. Each option must therefore
    // carry an explicit, non-empty `displayText` — including the placeholder.
    const homey = await import('../src/ui/homey.ts') as unknown as { callApi: ReturnType<typeof vi.fn> };
    homey.callApi.mockResolvedValue([{ id: 'dev-1', name: 'Pump', class: 'pump' }]);

    const advanced = await import('../src/ui/advanced.ts');
    await advanced.refreshAdvancedDeviceLogger();

    const options = Array.from(
      document.querySelectorAll('#advanced-api-device-select md-select-option'),
    ) as (HTMLElement & { displayText?: string })[];

    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      expect(option.displayText).toBeTruthy();
      expect(option.displayText).toBe(option.querySelector('[slot="headline"]')?.textContent);
    }
    // Placeholder (index 0) is the case that regressed — assert it explicitly.
    expect(options[0].displayText).toBe('Select a device');
  });

  it('filters out invalid Homey API devices without a name', async () => {
    const homey = await import('../src/ui/homey.ts') as unknown as { callApi: ReturnType<typeof vi.fn> };
    homey.callApi.mockResolvedValue([
      { id: 'dev-1', name: 'Pump', class: 'pump' },
      { id: 'dev-2' },
      { name: 'No id' },
    ]);

    const advanced = await import('../src/ui/advanced.ts');
    await advanced.refreshAdvancedDeviceLogger();

    const select = document.querySelector('#advanced-api-device-select') as HTMLSelectElement;

    expect(select.options.length).toBe(2);
    expect(select.options[1].value).toBe('dev-1');
    expect(select.options[1].textContent).toContain('Pump');
  });

  it('warns when no device is selected', async () => {
    const homey = await import('../src/ui/homey.ts') as unknown as { callApi: ReturnType<typeof vi.fn> };
    const toast = await import('../src/ui/toast.ts') as unknown as { showToast: ReturnType<typeof vi.fn>; showToastError: ReturnType<typeof vi.fn> };
    homey.callApi.mockResolvedValue([{ id: 'dev-1', name: 'Pump' }]);

    const advanced = await import('../src/ui/advanced.ts');
    advanced.initAdvancedDeviceLoggerHandlers();
    await advanced.refreshAdvancedDeviceLogger();

    const logButton = document.querySelector('#advanced-api-device-log') as HTMLButtonElement;
    logButton.click();
    await flushPromises();

    expect(toast.showToast).toHaveBeenCalledWith('Select a device first.', 'warn');
    expect(homey.callApi).not.toHaveBeenCalledWith('POST', '/log_homey_device', expect.anything());
  });

  it('warns when device is missing from cache', async () => {
    const homey = await import('../src/ui/homey.ts') as unknown as { callApi: ReturnType<typeof vi.fn> };
    const toast = await import('../src/ui/toast.ts') as unknown as { showToast: ReturnType<typeof vi.fn>; showToastError: ReturnType<typeof vi.fn> };
    homey.callApi.mockResolvedValue([{ id: 'dev-1', name: 'Pump' }]);

    const advanced = await import('../src/ui/advanced.ts');
    advanced.initAdvancedDeviceLoggerHandlers();
    await advanced.refreshAdvancedDeviceLogger();

    const select = document.querySelector('#advanced-api-device-select') as HTMLSelectElement;
    select.appendChild(createSelectOption('dev-2', 'Stale device'));
    select.value = 'dev-2';

    const logButton = document.querySelector('#advanced-api-device-log') as HTMLButtonElement;
    logButton.click();
    await flushPromises();

    expect(toast.showToast).toHaveBeenCalledWith('Device not found. Refresh the list and try again.', 'warn');
  });

  it('logs the selected Homey device', async () => {
    const homey = await import('../src/ui/homey.ts') as unknown as { callApi: ReturnType<typeof vi.fn> };
    const toast = await import('../src/ui/toast.ts') as unknown as { showToast: ReturnType<typeof vi.fn>; showToastError: ReturnType<typeof vi.fn> };
    homey.callApi.mockImplementation((method: string) => {
      if (method === 'GET') {
        return Promise.resolve([{ id: 'dev-1', name: 'Pump' }]);
      }
      if (method === 'POST') {
        return Promise.resolve({ ok: true });
      }
      return Promise.resolve(null);
    });

    const advanced = await import('../src/ui/advanced.ts');
    advanced.initAdvancedDeviceLoggerHandlers();
    await advanced.refreshAdvancedDeviceLogger();

    const select = document.querySelector('#advanced-api-device-select') as HTMLSelectElement;
    const logButton = document.querySelector('#advanced-api-device-log') as HTMLButtonElement;
    select.value = 'dev-1';

    logButton.click();
    await flushPromises();

    expect(homey.callApi).toHaveBeenCalledWith('POST', '/log_homey_device', { id: 'dev-1' });
    expect(toast.showToast).toHaveBeenCalledWith(
      expect.stringContaining('Device payload written to logs'),
      'ok',
    );
  });

  it('shows an error when the API call fails', async () => {
    const homey = await import('../src/ui/homey.ts') as unknown as { callApi: ReturnType<typeof vi.fn> };
    const toast = await import('../src/ui/toast.ts') as unknown as { showToast: ReturnType<typeof vi.fn>; showToastError: ReturnType<typeof vi.fn> };
    homey.callApi.mockImplementation((method: string) => {
      if (method === 'GET') {
        return Promise.resolve([{ id: 'dev-1', name: 'Pump' }]);
      }
      if (method === 'POST') {
        return Promise.reject(new Error('boom'));
      }
      return Promise.resolve(null);
    });

    const advanced = await import('../src/ui/advanced.ts');
    advanced.initAdvancedDeviceLoggerHandlers();
    await advanced.refreshAdvancedDeviceLogger();

    const select = document.querySelector('#advanced-api-device-select') as HTMLSelectElement;
    select.value = 'dev-1';
    const logButton = document.querySelector('#advanced-api-device-log') as HTMLButtonElement;
    logButton.click();
    await flushPromises();

    expect(toast.showToastError).toHaveBeenCalled();
  });
});
