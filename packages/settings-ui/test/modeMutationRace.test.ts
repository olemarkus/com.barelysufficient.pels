import { createHomeyMock } from './helpers/homeyApiMock';

const AREA_A = 'h_11111111';
const AREA_B = 'h_22222222';
const MEMBERSHIP: Record<string, string> = { 'device-a': AREA_A, 'device-two': AREA_A, 'device-b': AREA_B };

let selectedHomeId = AREA_A;

const setupDom = (): void => {
  document.body.innerHTML = `
    <div id="toast"></div>
    <md-filled-select id="mode-select"></md-filled-select>
    <div id="priority-list"></div>
    <p id="priority-empty" hidden></p>
    <button id="add-mode-button"></button>
    <button id="rename-mode-button"></button>
    <button id="delete-mode-button"></button>
    <div id="mode-name-editor" hidden>
      <md-filled-text-field id="mode-new"></md-filled-text-field>
      <button id="mode-name-confirm"></button>
      <button id="mode-name-cancel"></button>
    </div>
  `;
};

const install = async () => {
  vi.doMock('../src/ui/homeScope.ts', () => ({
    // The full scope state: mode edits also refresh the Current mode card,
    // which reads every home on the roster.
    getHomeScope: () => ({
      selectedHomeId,
      areas: [{ homeId: AREA_A, name: 'Area A' }, { homeId: AREA_B, name: 'Area B' }],
      membershipByDeviceId: MEMBERSHIP,
    }),
    getHomeIdForUiDevice: (id: string) => MEMBERSHIP[id] ?? 'main',
    readHomeMembership: () => ({ state: 'resolved', membershipByDeviceId: MEMBERSHIP }),
    subscribeToHomeScope: () => undefined,
  }));
  const homey = createHomeyMock({
    settings: {
      [`operating_mode:${AREA_A}`]: 'Home',
      [`capacity_priorities:${AREA_A}`]: {
        Home: { 'device-a': 1 },
        Away: { 'device-a': 1 },
      },
      [`mode_device_targets:${AREA_A}`]: {
        Home: { 'device-a': 21 },
        Away: { 'device-a': 16 },
      },
    },
  });
  const { setHomeyClient } = await import('../src/ui/homey.ts');
  setHomeyClient(homey);
  const { state } = await import('../src/ui/state.ts');
  const { homeScopeMembership } = await import('../src/ui/homeScopeMembership.ts');
  homeScopeMembership.membershipByDeviceId = MEMBERSHIP;
  state.loadedModeHomeId = AREA_A;
  state.activeMode = 'Home';
  state.editingMode = 'Home';
  state.capacityPriorities = {
    Home: { 'device-a': 1 },
    Away: { 'device-a': 1 },
  };
  state.modeTargets = {
    Home: { 'device-a': 21 },
    Away: { 'device-a': 16 },
  };
  state.modeAliases = {};
  state.latestDevices = [];
  return { homey, state };
};

const switchGlobalStateToAreaB = (state: Awaited<ReturnType<typeof install>>['state']): void => {
  selectedHomeId = AREA_B;
  state.loadedModeHomeId = AREA_B;
  state.activeMode = 'Sleep';
  state.editingMode = 'Sleep';
  state.capacityPriorities = { Sleep: { 'device-b': 1 } };
  state.modeTargets = { Sleep: { 'device-b': 17 } };
  state.modeAliases = {};
};

describe('mode mutations stay bound to their starting meter area', () => {
  beforeEach(() => {
    vi.resetModules();
    selectedHomeId = AREA_A;
    window.history.replaceState(null, '', '/');
    setupDom();
  });

  it.each(['Home', ' Home '])('edits the resolved active mode during priority setup (%s)', async (mode) => {
    const { homey, state } = await install();
    homey.__settingsStore[`operating_mode:${AREA_A}`] = mode;
    state.editingMode = 'Away';
    window.history.replaceState(null, '', '/?setup=priorities');
    const { loadModeAndPriorities } = await import('../src/ui/modes.ts');
    await loadModeAndPriorities();
    expect(state.activeMode).toBe('Home');
    expect(state.editingMode).toBe('Home');
  });

  it('does not save an inactive mode from priority setup while the mode reload is pending', async () => {
    const { homey, state } = await install();
    state.editingMode = 'Away';
    window.history.replaceState(null, '', '/?setup=priorities');
    const row = document.createElement('li');
    row.className = 'device-row';
    row.dataset.deviceId = 'device-a';
    document.querySelector('#priority-list')?.append(row);
    const toast = await import('../src/ui/toast.ts');
    const warning = vi.spyOn(toast, 'showToast').mockResolvedValue(undefined);
    const writeError = vi.spyOn(toast, 'showToastError').mockResolvedValue(undefined);
    const { savePriorities } = await import('../src/ui/modePrioritySave.ts');
    const saves = await import('../src/ui/setupJourneyState.ts');
    await expect(savePriorities()).resolves.toEqual({ status: 'not-saved' });
    expect(homey.set).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      'The active mode changed. Check the priority order before continuing.', 'warn',
    );
    expect(writeError).not.toHaveBeenCalled();
    warning.mockRestore();
    writeError.mockRestore();
    await expect(saves.waitForSetupSaves()).rejects.toThrow('could not be saved');
  });

  it('shows pending priorities during a first catalog load, then hides the message when ready', async () => {
    const { homey, state } = await install();
    state.loadedModeHomeId = null;
    let finish!: () => void;
    const get = homey.get.getMockImplementation()!;
    homey.get.mockImplementation((key, callback) => {
      if (key === `capacity_priorities:${AREA_A}`) {
        finish = () => get(key, callback);
        return;
      }
      get(key, callback);
    });
    const { loadModeAndPriorities, renderPriorities } = await import('../src/ui/modes.ts');
    const pending = loadModeAndPriorities();
    expect(document.querySelector('#priority-empty')?.textContent).toBe('Loading priorities…');
    expect(document.querySelector('#priority-empty')?.hasAttribute('hidden')).toBe(false);
    await vi.waitFor(() => expect(finish).toBeDefined());
    finish();
    await pending;
    state.managedMap = { 'device-a': true };
    renderPriorities([{
      id: 'device-a', name: 'Heater', available: true, targets: [], deviceType: 'onoff', deviceClass: 'heater',
      managed: true, binaryControllable: true, powerCapable: true, expectedPowerKw: 1, expectedPowerSource: 'default',
      capabilities: [], controllable: true, budgetExempt: false,
      isEvCharger: false, isBatteryOrSolar: false, batteryControl: 'not_battery',
      batteryTakenOver: false, batteryUsesHomeyApiKey: false,
    }]);
    expect(document.querySelector('#priority-empty')?.hasAttribute('hidden')).toBe(true);
    renderPriorities([]);
    expect(document.querySelector('#priority-empty')?.textContent).toContain('No managed devices.');
  });

  it.each([false, true])('waits for a setup reorder and retains a failed save gate (failure=%s)', async (fail) => {
    const { homey } = await install();
    window.history.replaceState(null, '', '/?setup=priorities');
    const row = document.createElement('li');
    row.className = 'device-row';
    row.dataset.deviceId = 'device-a';
    document.querySelector('#priority-list')?.append(row);
    let finish!: () => void;
    homey.set.mockImplementation((_key, _value, callback) => {
      finish = () => callback?.(fail ? new Error('offline') : null);
    });
    const { savePriorities } = await import('../src/ui/modePrioritySave.ts');
    const saves = await import('../src/ui/setupJourneyState.ts');
    const pending = savePriorities();
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(saves.setupSavePending()).toBe(true);
    finish();
    await expect(pending).resolves.toMatchObject({ status: fail ? 'not-saved' : 'saved' });
    expect(saves.setupSavePending()).toBe(false);
    if (fail) await expect(saves.waitForSetupSaves()).rejects.toThrow('could not be saved');
    else await expect(saves.waitForSetupSaves()).resolves.toBeUndefined();
  });

  it('renames from an immutable catalog after Showing changes mid-write', async () => {
    const { homey, state } = await install();
    let releaseFirstWrite: (() => void) | undefined;
    const writes: Array<[string, unknown]> = [];
    homey.set.mockImplementation((key, value, callback) => {
      writes.push([key, structuredClone(value)]);
      if (!releaseFirstWrite) {
        releaseFirstWrite = () => callback?.(null);
        return;
      }
      callback?.(null);
    });
    const { renameMode } = await import('../src/ui/modes.ts');

    const rename = renameMode('Home', 'Cozy');
    await vi.waitFor(() => expect(releaseFirstWrite).toBeDefined());
    switchGlobalStateToAreaB(state);
    releaseFirstWrite?.();
    await rename;

    expect(writes.every(([key]) => key.endsWith(`:${AREA_A}`))).toBe(true);
    expect(writes.some(([, value]) => JSON.stringify(value).includes('device-b'))).toBe(false);
    expect(state.capacityPriorities).toEqual({ Sleep: { 'device-b': 1 } });
  });

  it('commits the captured priority order without mutating a different home', async () => {
    const { homey, state } = await install();
    document.querySelector('#priority-list')?.replaceChildren(
      Object.assign(document.createElement('div'), { className: 'device-row' }),
      Object.assign(document.createElement('div'), { className: 'device-row' }),
    );
    const rows = Array.from(document.querySelectorAll<HTMLElement>('#priority-list .device-row'));
    const [firstRow, secondRow] = rows;
    if (!firstRow || !secondRow) throw new Error('priority rows not installed');
    firstRow.dataset.deviceId = 'device-two';
    secondRow.dataset.deviceId = 'device-a';
    state.capacityPriorities = { ...state.capacityPriorities, Home: { 'device-a': 1, 'device-two': 2 } };

    let finishWrite!: () => void;
    homey.set.mockImplementation((_key, _value, callback) => {
      finishWrite = () => callback?.(null);
    });
    const { savePriorities } = await import('../src/ui/modes.ts');
    const pendingSave = savePriorities();

    await vi.waitFor(() => expect(homey.set).toHaveBeenCalledOnce());
    expect(state.capacityPriorities.Home).toEqual({ 'device-a': 1, 'device-two': 2 });
    expect(homey.set).toHaveBeenCalledWith(
      `capacity_priorities:${AREA_A}`,
      {
        Away: { 'device-a': 1 },
        Home: { 'device-a': 2, 'device-two': 1 },
      },
      expect.any(Function),
    );

    switchGlobalStateToAreaB(state);
    finishWrite();
    await expect(pendingSave).resolves.toEqual({
      status: 'saved',
      homeId: AREA_A,
      mode: 'Home',
      deviceIds: ['device-two', 'device-a'],
    });
    expect(state.capacityPriorities).toEqual({ Sleep: { 'device-b': 1 } });
  });

  it('keeps a loaded Main catalog when a priority save encounters a transient missing read', async () => {
    const { homey, state } = await install();
    selectedHomeId = 'main';
    state.loadedModeHomeId = 'main';
    const row = document.createElement('div');
    row.className = 'device-row';
    row.dataset.deviceId = 'device-main';
    document.querySelector('#priority-list')?.replaceChildren(row);
    state.capacityPriorities = {
      Home: { 'device-main': 1 },
      Away: { 'device-main': 1 },
    };
    const source = state.modePriorityCatalog;
    homey.get.mockImplementation((_key, callback) => callback?.(null, null));
    const { savePriorities } = await import('../src/ui/modes.ts');

    await expect(savePriorities()).resolves.toEqual({ status: 'not-saved' });

    expect(homey.set).not.toHaveBeenCalled();
    expect(state.modePriorityCatalog).toBe(source);
  });

  it('rebases queued mode-priority saves onto the latest persisted catalog', async () => {
    const { homey, state } = await install();
    const installRows = (deviceIds: readonly string[]): void => {
      document.querySelector('#priority-list')?.replaceChildren(
        ...deviceIds.map((deviceId) => {
          const row = document.createElement('div');
          row.className = 'device-row';
          row.dataset.deviceId = deviceId;
          return row;
        }),
      );
    };
    installRows(['device-two', 'device-a']);
    state.capacityPriorities = { ...state.capacityPriorities, Home: { 'device-a': 1, 'device-two': 2 } };
    state.capacityPriorities = { ...state.capacityPriorities, Away: { 'device-a': 1, 'device-two': 2 } };

    let releaseFirstWrite!: () => void;
    let writeCount = 0;
    homey.set.mockImplementation((key, value, callback) => {
      homey.__settingsStore[key] = structuredClone(value);
      writeCount += 1;
      if (writeCount === 1) {
        releaseFirstWrite = () => callback?.(null);
        return;
      }
      callback?.(null);
    });
    const { savePriorities } = await import('../src/ui/modes.ts');
    const homeSave = savePriorities();
    await vi.waitFor(() => expect(writeCount).toBe(1));

    state.editingMode = 'Away';
    installRows(['device-a', 'device-two']);
    const awaySave = savePriorities();
    releaseFirstWrite();
    await Promise.all([homeSave, awaySave]);

    expect(homey.__settingsStore[`capacity_priorities:${AREA_A}`]).toEqual({
      Home: { 'device-a': 2, 'device-two': 1 },
      Away: { 'device-a': 1, 'device-two': 2 },
    });
  });

  it('adds from an immutable catalog after Showing changes mid-read', async () => {
    const { homey, state } = await install();
    const pending: Array<() => void> = [];
    homey.get.mockImplementation((key, callback) => {
      if (
        key === `capacity_priorities:${AREA_A}`
        || key === `mode_device_targets:${AREA_A}`
      ) {
        const value = homey.__settingsStore[key];
        pending.push(() => callback(null, value));
        return;
      }
      callback(null, homey.__settingsStore[key] ?? null);
    });
    const { initModeHandlers } = await import('../src/ui/modes.ts');
    initModeHandlers();

    document.querySelector<HTMLButtonElement>('#add-mode-button')?.click();
    const input = document.querySelector('#mode-new') as HTMLElement & { value: string };
    input.value = 'Cozy';
    document.querySelector<HTMLButtonElement>('#mode-name-confirm')?.click();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    switchGlobalStateToAreaB(state);
    pending.forEach((release) => release());
    await vi.waitFor(() => expect(homey.set).toHaveBeenCalledTimes(2));

    const writes = homey.set.mock.calls.map(([key, value]) => [key, value] as const);
    expect(writes.every(([key]) => key.endsWith(`:${AREA_A}`))).toBe(true);
    expect(writes.some(([, value]) => JSON.stringify(value).includes('device-b'))).toBe(false);
    expect(state.capacityPriorities).toEqual({ Sleep: { 'device-b': 1 } });
  });

  it('locks same-area mode mutations while one is pending', async () => {
    const { homey } = await install();
    const pending: Array<() => void> = [];
    homey.get.mockImplementation((key, callback) => {
      if (
        key === `capacity_priorities:${AREA_A}`
        || key === `mode_device_targets:${AREA_A}`
      ) {
        const value = homey.__settingsStore[key];
        pending.push(() => callback(null, value));
        return;
      }
      callback(null, homey.__settingsStore[key] ?? null);
    });
    const { applyTargetChange, initModeHandlers, savePriorities } = await import('../src/ui/modes.ts');
    initModeHandlers();

    document.querySelector<HTMLButtonElement>('#add-mode-button')?.click();
    const input = document.querySelector('#mode-new') as HTMLElement & { value: string };
    const confirm = document.querySelector<HTMLElement>('#mode-name-confirm');
    input.value = 'Cozy';
    confirm?.click();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(confirm?.hasAttribute('disabled')).toBe(true);

    input.value = 'Dropped';
    confirm?.dispatchEvent(new Event('click'));
    await applyTargetChange('device-a', '19');
    await savePriorities();
    pending.forEach((release) => release());
    await vi.waitFor(() => expect(homey.set).toHaveBeenCalledTimes(2));

    const writes = homey.set.mock.calls.map(([, value]) => JSON.stringify(value));
    expect(writes.every((value) => value.includes('Cozy'))).toBe(true);
    expect(writes.every((value) => !value.includes('Dropped'))).toBe(true);
    await vi.waitFor(() => expect(confirm?.hasAttribute('disabled')).toBe(false));
  });

  it('does not overwrite a malformed persisted catalog while adding a mode', async () => {
    const { homey } = await install();
    homey.__settingsStore[`capacity_priorities:${AREA_A}`] = 'malformed';
    const { initModeHandlers } = await import('../src/ui/modes.ts');
    initModeHandlers();

    document.querySelector<HTMLButtonElement>('#add-mode-button')?.click();
    const input = document.querySelector('#mode-new') as HTMLElement & { value: string };
    const confirm = document.querySelector<HTMLElement>('#mode-name-confirm');
    input.value = 'Cozy';
    confirm?.click();

    await vi.waitFor(() => expect(homey.get).toHaveBeenCalledWith(
      `capacity_priorities:${AREA_A}`,
      expect.any(Function),
    ));
    await Promise.resolve();
    expect(homey.set).not.toHaveBeenCalled();
  });

  it('deletes from an immutable catalog after Showing changes mid-write', async () => {
    const { homey, state } = await install();
    let releaseActiveWrite: (() => void) | undefined;
    const writes: Array<[string, unknown]> = [];
    homey.set.mockImplementation((key, value, callback) => {
      writes.push([key, structuredClone(value)]);
      if (key === `operating_mode:${AREA_A}` && !releaseActiveWrite) {
        releaseActiveWrite = () => callback?.(null);
        return;
      }
      callback?.(null);
    });
    const { initModeHandlers } = await import('../src/ui/modes.ts');
    initModeHandlers();
    const select = document.querySelector('#mode-select') as HTMLElement & { value: string };
    select.value = 'Home';

    document.querySelector<HTMLButtonElement>('#delete-mode-button')?.click();
    await vi.waitFor(() => expect(releaseActiveWrite).toBeDefined());
    switchGlobalStateToAreaB(state);
    releaseActiveWrite?.();
    await vi.waitFor(() => expect(homey.set).toHaveBeenCalledTimes(3));

    expect(writes.every(([key]) => key.endsWith(`:${AREA_A}`))).toBe(true);
    expect(writes.some(([, value]) => JSON.stringify(value).includes('device-b'))).toBe(false);
    expect(state.capacityPriorities).toEqual({ Sleep: { 'device-b': 1 } });
  });
});
