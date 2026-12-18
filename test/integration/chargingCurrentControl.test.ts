import api from '../../api';
import { cleanupApps, createApp } from '../utils/appTestUtils';
import { saveChargingCurrent } from '../helpers/saveChargingCurrent';
import { normalizeUserFlowFacts } from '../../lib/flowApi/userFlows';
import { SteppedLoadTransportError } from '../../lib/ports/steppedLoadWrite';
import { HomeyRequestTimeoutError } from '../../lib/utils/errorUtils';
import { ChargingCurrentControl } from '../../lib/device/chargingCurrentControl';
import { HomeyActionAccess } from '../../lib/device/transport/homeyActionAccess';
import { setRestClient } from '../../lib/device/transport/managerHomeyApi';
import { getLogger } from '../../lib/logging/logger';
import { createChargingFlowWritesStore } from '../../lib/flowApi/acceptedFlowConflictStore';
import { IN_MEMORY_DATABASE, openUserdataDatabase } from '../../lib/store/userdataDatabase';
import type { TransportDeviceSnapshot } from '../../lib/device/transportDeviceSnapshot';
import { partialDouble } from '../helpers/partialDouble';
import type { HomeyDeviceLike } from '../../lib/utils/types';
import type { ChargingCurrentSetup } from '../../packages/contracts/src/chargingControl';
import { deviceControlSettingsFixture } from '../helpers/deviceControlSettingsFixture';
import { HOMEY_DEVICE_FIELDS } from '../helpers/homeyDevicePayload';
import { FlowActionCardInventory } from '../../lib/device/flowActionCardInventory';
import { newWriteAnswerTimes } from '../helpers/confirmationWindows';
import { stubHttpRequest } from '../helpers/httpRequestStub';

const selected: ChargingCurrentSetup = { method: 'built_in', confirmation: 'single_charger' };
const zaptec = (writable = false): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS, id: 'charger', name: 'Zaptec', class: 'evcharger',
  driverId: 'homey:app:com.zaptec:go2', data: { id: 'zaptec-id', installationId: 'installation' },
  capabilities: ['available_installation_current'], capabilitiesObj: { available_installation_current: { value: 16, setable: writable } } });
const futurehome = (): HomeyDeviceLike => ({ ...HOMEY_DEVICE_FIELDS, id: 'futurehome', name: 'Futurehome', class: 'evcharger',
  driverId: 'homey:app:no.futurehome:ev_charger', settings: { currentLimit: 16 },
  capabilities: ['evcharger_charging', 'evcharger_charging_state', 'measure_power'] });
function fixture(device = zaptec(), flowWritesStore = createChargingFlowWritesStore(openUserdataDatabase(IN_MEMORY_DATABASE))) {
  const values = new Map<string, unknown>();
  const settings = { get: (key: string) => values.get(key), getKeys: () => [...values.keys()],
    set: (key: string, value: unknown) => { values.set(key, value); }, unset: (key: string) => { values.delete(key); } };
  const inventory = [device];
  const get = vi.fn(async (_path: string): Promise<unknown> => ({}));
  setRestClient({ get, put: vi.fn() });
  const logger = { structuredLog: getLogger('test') };
  const homeyAccess = new HomeyActionAccess({ settings, api: { getLocalUrl: async () => 'http://homey.local' },
    cloud: { getHomeyId: async () => 'test' } }, logger, newWriteAnswerTimes());
  const control = new ChargingCurrentControl(settings, homeyAccess, new FlowActionCardInventory(logger), logger, () => inventory, () => ({ connected: true, revision: 0 }), flowWritesStore,
  deviceControlSettingsFixture({ devicePowerControlModes: { charger: 'automatic' } }));
  const access = control.access;
  return { inventory, control, access, get, values, flowWritesStore, settings };
}
const response = (body: unknown) => ({ status: 200, ok: true, headers: { get: () => 'test' }, json: async () => body });
afterEach(() => vi.unstubAllGlobals());

test('a relay and a missing device skip charging settings even with stale built-in choices', () => {
  const relay: HomeyDeviceLike = {
    ...HOMEY_DEVICE_FIELDS, id: 'relay', name: 'Relay', class: 'socket', capabilities: ['onoff'],
  };
  const { control, settings, values } = fixture(relay);
  values.set('charging_current_control', { relay: selected, missing: selected });
  const get = vi.spyOn(settings, 'get');
  const getKeys = vi.spyOn(settings, 'getKeys');

  expect(control.acceptFlowFacts({
    writes: new Map(), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {},
  })).toEqual(new Set());
  expect(() => control.assertControlAllowed(relay, 'onoff')).not.toThrow();
  for (const id of ['relay', 'missing']) {
    expect(control.routesBuiltIn(id)).toBe(false);
    const snapshot = partialDouble<TransportDeviceSnapshot>({
      id, controlAdapter: {
        kind: 'capability_adapter', activationRequired: false, activationEnabled: false, currentControl: 'built_in',
      },
    });
    expect(control.projectControl(snapshot).controlAdapter).not.toHaveProperty('currentControl');
  }
  expect(get).not.toHaveBeenCalledWith('charging_current_control');
  expect(getKeys).not.toHaveBeenCalled();
});

test('prefers a writable current capability without requiring an API key', async () => {
  const { control } = fixture(zaptec(true));
  await saveChargingCurrent(control, 'charger', selected);
  const write = vi.fn();
  expect((control.describe(await control.readFlows()))[0]?.usesHomeyApiKey).toBe(false);
  await control.writeCurrent(zaptec(true), 10, write);
  expect(write).toHaveBeenCalledExactlyOnceWith('available_installation_current', 10);
});

test('built-in control is selected without a saved choice, and a key alone cannot route read-only current', async () => {
  const { control, access } = fixture();
  stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
  await access.save({ key: 'private-key' });
  expect(control.setup('charger').method).toBe('built_in');
  expect(control.routesBuiltIn('charger')).toBe(false);
  // A charger that never had built-in control keeps its Flow ladder rather than falling back to its switch.
  expect(control.withdrawsCurrentLadder(zaptec())).toBe(false);
  expect((control.describe(await control.readFlows()))[0]?.usesHomeyApiKey).toBe(false);
});

test('a writable single charger routes built-in control once its installation is confirmed', async () => {
  const { control } = fixture(zaptec(true));
  expect(control.routesBuiltIn('charger')).toBe(false);
  expect(control.unusedBuiltInControl('charger', undefined)).toBe('not_set_up');
  await saveChargingCurrent(control, 'charger', selected);
  expect(control.routesBuiltIn('charger')).toBe(true);
});

test('a charger with no saved choice takes built-in control once a Flow scan finds no competing Flow', async () => {
  const { control, access } = fixture(futurehome());
  stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
  await access.save({ key: 'private-key' });
  expect(control.setup('futurehome').method).toBe('built_in');
  // Taking over a charger nobody enabled built-in control for waits for a Flow scan without a competing Flow.
  expect(control.routesBuiltIn('futurehome')).toBe(false);
  control.acceptFlowFacts(normalizeUserFlowFacts({}, {}));
  expect(control.routesBuiltIn('futurehome')).toBe(true);
});

test('a Flow choice saved while a built-in write is in flight is not overwritten by that write', async () => {
  const { control, access, get } = fixture(futurehome());
  stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
  await access.save({ key: 'private-key' });
  control.acceptFlowFacts(normalizeUserFlowFacts({}, {}));
  expect(control.routesBuiltIn('futurehome')).toBe(true);
  get.mockResolvedValue([{ id: 'homey:device:futurehome:currentLimit' }]);
  const declined = { method: 'flow', confirmation: 'none' } as const;
  vi.spyOn(access, 'runAction').mockImplementation(async () => {
    await saveChargingCurrent(control, 'futurehome', declined);
    return undefined as never;
  });
  await control.writeCurrent(futurehome(), 10, vi.fn());
  expect(control.setup('futurehome')).toEqual(declined);
  expect(control.routesBuiltIn('futurehome')).toBe(false);
});

test('a saved Flow choice stays a decline even when the Flow scan finds no current-setting Flow', async () => {
  const { control, values } = fixture(zaptec(true));
  const declined = { method: 'flow', confirmation: 'single_charger' } as const;
  values.set('charging_current_control', { charger: declined });
  control.acceptFlowFacts(normalizeUserFlowFacts({}, {}));
  expect(control.setup('charger')).toEqual(declined);
  expect(control.routesBuiltIn('charger')).toBe(false);
  await saveChargingCurrent(control, 'charger', selected);
  expect(control.routesBuiltIn('charger')).toBe(true);
});

test('a car without saved consent is not routed through built-in control', async () => {
  const tesla: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS, id: 'tesla', name: 'Tesla', class: 'sensor',
    driverId: 'homey:app:com.tesla.car:battery',
    capabilities: ['charging_on', 'charging_state', 'measure_charge_power', 'measure_soc_level'] };
  const { control, access } = fixture(tesla);
  stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
  await access.save({ key: 'private-key' });
  control.acceptFlowFacts(normalizeUserFlowFacts({}, {}));
  expect(control.routesBuiltIn('tesla')).toBe(false);
  await saveChargingCurrent(control, 'tesla', { method: 'built_in', confirmation: 'vehicle' });
  expect(control.routesBuiltIn('tesla')).toBe(true);
});

test.each([false, true])('native target power supersedes saved current control only with a usable ladder: %s', async (usable) => {
  const { control, inventory } = fixture(zaptec(true));
  await saveChargingCurrent(control, 'charger', selected);
  expect(control.routesBuiltIn('charger')).toBe(true);
  inventory[0] = {
    ...zaptec(true),
    capabilities: ['available_installation_current', 'target_power', 'target_power_mode'],
    capabilitiesObj: {
      ...zaptec(true).capabilitiesObj,
      target_power: { value: 6440, setable: true, min: 0, max: 12747, step: usable ? 230 : undefined, excludeMax: 2391 },
      target_power_mode: { value: 'homey', setable: true },
    },
  };
  expect(control.routesBuiltIn('charger')).toBe(!usable);
  expect(control.setup('charger')).toEqual(selected);
  expect((control.describe(await control.readFlows()))[0]?.currentRoute).toBe(usable ? 'flow' : 'built_in');
});

test('an API key cannot enable built-in control for read-only Zaptec current', async () => {
  const { control, access } = fixture();
  stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
  await access.save({ key: 'private-key' });
  expect((control.describe(await control.readFlows()))[0]).toMatchObject({ capabilityWritable: false, supportsAppAction: false });
  await expect(saveChargingCurrent(control, 'charger', selected)).rejects.toThrow('Update the charger app');
  expect(control.routesBuiltIn('charger')).toBe(false);
  expect(control.withdrawsCurrentLadder(zaptec())).toBe(false);
});

test('a saved read-only Zaptec built-in route routes nothing, asks for an app update and can be changed to a Flow', async () => {
  const { control, access, values, get } = fixture();
  stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
  await access.save({ key: 'private-key' });
  values.set('charging_current_control', { charger: selected });
  expect(control.routesBuiltIn('charger')).toBe(false);
  expect(control.withdrawsCurrentLadder(zaptec())).toBe(true);
  expect(control.unusedBuiltInControl('charger', undefined)).toBe('needs_app_update');
  expect((control.describe(await control.readFlows()))[0]?.currentRoute).toBe('flow');
  const action = vi.spyOn(access, 'runAction');
  const write = vi.fn();
  await expect(control.writeCurrent(zaptec(), 10, write)).rejects.toThrow('not enabled');
  expect(action).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalledWith('manager/flow/flowcardaction');
  expect(control.setup('charger').method).toBe('built_in');
  await saveChargingCurrent(control, 'charger', { ...selected, method: 'flow' });
  expect(control.setup('charger').method).toBe('flow');
  expect(control.withdrawsCurrentLadder(zaptec())).toBe(false);
});

test('a saved read-only Zaptec built-in route resumes on its own once the app makes current writable', async () => {
  const { control, values, inventory } = fixture();
  values.set('charging_current_control', { charger: selected });
  expect(control.withdrawsCurrentLadder(zaptec())).toBe(true);
  inventory[0] = zaptec(true);
  expect(control.withdrawsCurrentLadder(zaptec(true))).toBe(false);
  expect(control.routesBuiltIn('charger')).toBe(true);
  expect(control.unusedBuiltInControl('charger', undefined)).toBe('none');
});

test('refuses an installation-wide command when another charger is discovered', async () => {
  const { control, inventory } = fixture(zaptec(true));
  await saveChargingCurrent(control, 'charger', selected);
  inventory.push({ ...zaptec(true), id: 'second-charger' });
  const write = vi.fn();
  await expect(control.writeCurrent(zaptec(true), 10, write)).rejects.toThrow('single-charger');
  expect(write).not.toHaveBeenCalled();
});

test('requires explicit single-charger confirmation even with only one device in inventory', async () => {
  const { control } = fixture(zaptec(true));
  await saveChargingCurrent(control, 'charger', { ...selected, confirmation: 'none' });
  expect(control.routesBuiltIn('charger')).toBe(false);
  await expect(control.writeCurrent(zaptec(true), 10, vi.fn())).rejects.toThrow('single-charger');
});

test.each(['ordinary', 'advanced'])('finds a current-setting app action in an enabled %s Flow', async (kind) => {
  const { control, get } = fixture(zaptec(true));
  const card = { id: 'homey:app:com.zaptec:go2_installation_current_control', args: { device: { id: 'charger' } } };
  get.mockImplementation(async (path) => {
    if (kind === 'ordinary' && path === 'manager/flow/flow/') return { bridge: { name: 'Current bridge', actions: [card] } };
    if (kind === 'advanced' && path === 'manager/flow/advancedflow/') return { bridge: { name: 'Current bridge', cards: { action: { ...card, type: 'action' } } } };
    return {};
  });
  expect((control.describe(await control.readFlows()))[0]).toMatchObject({ flowCheck: 'conflict', flowNames: ['Current bridge'] });
  await expect(saveChargingCurrent(control, 'charger', selected)).rejects.toThrow('Remove');
});

test('unreadable Flow inventory cannot enable built-in control', async () => {
  const { control, get } = fixture(zaptec(true)); get.mockRejectedValue(new Error('unavailable'));
  await expect(saveChargingCurrent(control, 'charger', selected)).rejects.toThrow('check again');
});

test('a battery-level reporting Flow does not block current control', async () => {
  const { control, get } = fixture(zaptec(true));
  get.mockImplementation(async (path) => path === 'manager/flow/flow/' ? {
    soc: { actions: [{ id: 'homey:app:com.barelysufficient.pels:report_evcharger_battery_level', args: { device: { id: 'charger' } } }] },
  } : {});
  await expect(saveChargingCurrent(control, 'charger', selected)).resolves.toBeUndefined();
});

test.each(['missing key', 'conflicting Flow', 'unreadable Flows'])('Tesla control can be revoked with %s', async (failure) => {
  const tesla: HomeyDeviceLike = { ...HOMEY_DEVICE_FIELDS, id: 'tesla', name: 'Tesla', class: 'sensor',
    driverId: 'homey:app:com.tesla.car:battery',
    capabilities: ['charging_on', 'charging_state', 'measure_charge_power', 'measure_soc_level'] };
  const { control, access, get } = fixture(tesla);
  stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
  await access.save({ key: 'private-key' });
  await saveChargingCurrent(control, 'tesla', { method: 'built_in', confirmation: 'vehicle' });
  if (failure === 'missing key') access.remove();
  else if (failure === 'unreadable Flows') get.mockRejectedValue(new Error('Unavailable'));
  else get.mockImplementation(async (path) => path === 'manager/flow/flow/' ? {
    bridge: { actions: [{ id: 'homey:device:tesla:charge_current' }] },
  } : {});
  await saveChargingCurrent(control, 'tesla', { method: 'built_in', confirmation: 'none' });
  expect(control.setup('tesla')).toEqual({ method: 'built_in', confirmation: 'none' });
  expect(() => control.assertControlAllowed(tesla)).toThrow('confirmed stationary AC charging session');
  const regrant = saveChargingCurrent(control, 'tesla', { method: 'built_in', confirmation: 'vehicle' });
  // Consent also covers commands while a Flow sets the current, so it saves while that Flow holds built-in back.
  if (failure === 'conflicting Flow') await expect(regrant).resolves.toBeUndefined();
  else await expect(regrant).rejects.toThrow();
});


test('a writable current capability timeout preserves its transport error', async () => {
  const { control } = fixture(zaptec(true));
  await saveChargingCurrent(control, 'charger', selected);
  const timeout = new HomeyRequestTimeoutError('PUT', '/api/manager/devices/device/charger/capability/available_installation_current');
  const command = control.writeCurrent(zaptec(true), 10, vi.fn().mockRejectedValue(timeout));
  await expect(command).rejects.toBe(timeout);
});

test('an app-action current timeout preserves its transport error', async () => {
  const { control, access, get } = fixture(futurehome());
  stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
  await access.save({ key: 'private-key' });
  await saveChargingCurrent(control, 'futurehome', { method: 'built_in', confirmation: 'none' });
  get.mockResolvedValue([{ id: 'homey:device:futurehome:currentLimit' }]);
  const timeout = new HomeyRequestTimeoutError('POST', '/api/manager/flow/flowcardaction/current/run');
  vi.spyOn(access, 'runAction').mockRejectedValue(timeout);
  const capabilityWrite = vi.fn();
  const command = control.writeCurrent(futurehome(), 10, capabilityWrite);
  await expect(command).rejects.toBeInstanceOf(SteppedLoadTransportError);
  await expect(command).rejects.toMatchObject({ transport: 'homey_action', cause: timeout });
  expect(capabilityWrite).not.toHaveBeenCalled();
});

test('a Futurehome charger runs its own current-limit action with no capability and no scope confirmation', async () => {
  const { control, access, get } = fixture(futurehome());
  const fetchMock = vi.fn().mockResolvedValueOnce(response({ intersectedScopes: ['homey.flow'] }))
    .mockResolvedValueOnce(response({ error: null }));
  stubHttpRequest(fetchMock);
  expect((control.describe(await control.readFlows()))[0]).toMatchObject({ scope: 'charger', capabilityWritable: false, supportsAppAction: true, flowCheck: 'clear', usesHomeyApiKey: false });
  await access.save({ key: 'private-key' });
  await expect(saveChargingCurrent(control, 'futurehome', { method: 'built_in', confirmation: 'single_charger' }))
    .rejects.toThrow('Confirm the control scope');
  await saveChargingCurrent(control, 'futurehome', { method: 'built_in', confirmation: 'none' });
  expect((control.describe(await control.readFlows()))[0]?.usesHomeyApiKey).toBe(true);
  get.mockResolvedValue([{ id: 'homey:device:futurehome:currentLimit' }]);
  const capabilityWrite = vi.fn();
  await expect(control.writeCurrent(futurehome(), 10, capabilityWrite)).resolves.toBe('homey_action');
  expect(capabilityWrite).not.toHaveBeenCalled();
  expect(String(fetchMock.mock.calls[1]![0])).toContain('homey%3Adevice%3Afuturehome%3AcurrentLimit');
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ args: { value: 10 } });
});

test('current actions reuse one card inventory read, and a missing card reads it once more after a minute', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const { control, access, get } = fixture(futurehome());
    stubHttpRequest(vi.fn().mockResolvedValueOnce(response({ intersectedScopes: ['homey.flow'] }))
      .mockResolvedValue(response({ error: null })));
    await access.save({ key: 'private-key' });
    await saveChargingCurrent(control, 'futurehome', { method: 'built_in', confirmation: 'none' });
    const cardReads = () => get.mock.calls.filter(([path]) => path === 'manager/flow/flowcardaction').length;
    // The app is still starting and has not registered its card yet.
    get.mockResolvedValue([]);
    await expect(control.writeCurrent(futurehome(), 10, vi.fn())).rejects.toThrow('unavailable in Homey');
    expect(cardReads()).toBe(1);

    get.mockResolvedValue([{ id: 'homey:device:futurehome:currentLimit' }]);
    vi.setSystemTime(Date.now() + 30_000);
    await expect(control.writeCurrent(futurehome(), 10, vi.fn())).rejects.toThrow('unavailable in Homey');
    expect(cardReads()).toBe(1);
    vi.setSystemTime(Date.now() + 30_000);
    await expect(control.writeCurrent(futurehome(), 10, vi.fn())).resolves.toBe('homey_action');
    expect(cardReads()).toBe(2);

    await control.writeCurrent(futurehome(), 12, vi.fn());
    await control.writeCurrent(futurehome(), 14, vi.fn());
    expect(cardReads()).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test('ordinary charging setup reads report only accepted Flow evidence, without reading the API', async () => {
  const { control, get } = fixture(futurehome());
  get.mockImplementation(async (path) => path === 'manager/flow/flow/'
    ? { limit: { name: 'Charger limit', actions: [{ id: 'homey:device:futurehome:currentLimit' }] } } : {});
  const initialReads = get.mock.calls.length;
  expect(control.describeAccepted()[0]).toMatchObject({ flowCheck: 'unavailable' });
  expect(get).toHaveBeenCalledTimes(initialReads);
  const read = await control.readFlows();
  expect(read.status).toBe('ok');
  if (read.status !== 'ok') throw new Error('Expected readable Flows');
  const previous = control.acceptedFlowWrites;
  control.acceptFlowFacts(read.facts);
  const afterScan = get.mock.calls.length;
  expect(control.describeAccepted()[0]).toMatchObject({ flowCheck: 'conflict', flowNames: ['Charger limit'] });
  control.restoreFlowWrites(previous);
  expect(control.describeAccepted()[0]).toMatchObject({ flowCheck: 'unavailable' });
  expect(get).toHaveBeenCalledTimes(afterScan);
});

describe('charging setup save through the Homey API', () => {
  afterEach(async () => cleanupApps());

  function setupSave() {
    const app = createApp();
    const { control, access, get, values } = fixture(futurehome());
    const refreshRouteViews = vi.fn().mockResolvedValue(undefined);
    app.deviceManager = partialDouble<typeof app.deviceManager>({
      chargingCurrentControl: control, getSnapshot: () => [], refreshRouteViews,
    });
    const rebuildPlanFromCache = vi.fn().mockResolvedValue({ failed: false });
    app.planService = partialDouble<typeof app.planService>({ rebuildPlanFromCache });
    vi.spyOn(app, 'refreshTargetDevicesSnapshot').mockResolvedValue(undefined);
    const context = { homey: app.homey, params: { deviceId: 'futurehome' },
      body: { method: 'built_in', confirmation: 'none' } };
    return { control, access, get, values, context, rebuildPlanFromCache, refreshRouteViews };
  }

  const addCurrentFlow = (get: ReturnType<typeof setupSave>['get']) => {
    get.mockImplementation(async (path) => path === 'manager/flow/flow/'
      ? { limit: { name: 'Charger limit', actions: [{ id: 'homey:device:futurehome:currentLimit' }] } } : {});
  };

  test('a save accepts a new conflict even though ordinary reads keep the accepted route', async () => {
    const { control, access, get, context, refreshRouteViews } = setupSave();
    stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
    await access.save({ key: 'private-key' });
    control.acceptFlowFacts(normalizeUserFlowFacts({}, {}));
    addCurrentFlow(get);
    get.mockClear();

    expect((await api.ui_charging_current(context))[0]).toMatchObject({ flowCheck: 'clear', currentRoute: 'built_in' });
    expect(get).not.toHaveBeenCalled();

    await api.ui_charging_current_save(context);
    expect(get).toHaveBeenCalledTimes(2);
    expect(refreshRouteViews).toHaveBeenCalledExactlyOnceWith(new Set(['futurehome']));
    expect((await api.ui_charging_current(context))[0]).toMatchObject({ flowCheck: 'conflict', currentRoute: 'flow' });
    const write = vi.fn();
    await expect(control.writeCurrent(futurehome(), 10, write)).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
  });

  test('an unreadable inventory blocks activation and still allows selecting Flow', async () => {
    const { get, context, values } = setupSave();
    get.mockRejectedValue(new Error('Unavailable'));
    await expect(api.ui_charging_current_save(context)).rejects.toThrow('could not read Homey Flows');
    expect(values.has('charging_current_control')).toBe(false);
    await api.ui_charging_current_save({ ...context, body: { method: 'flow', confirmation: 'none' } });
    expect(values.get('charging_current_control')).toMatchObject({ futurehome: { method: 'flow' } });
  });

  test('a failed Flow apply rolls back and blocks saving a new built-in choice', async () => {
    const { control, access, get, context, values, rebuildPlanFromCache } = setupSave();
    stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
    await access.save({ key: 'private-key' });
    control.acceptFlowFacts(normalizeUserFlowFacts({}, {}));
    addCurrentFlow(get);
    rebuildPlanFromCache.mockResolvedValueOnce({ failed: true });

    await expect(api.ui_charging_current_save(context)).rejects.toThrow('could not read Homey Flows');
    expect(rebuildPlanFromCache).toHaveBeenCalledTimes(1);
    expect(control.acceptedFlowWrites.size).toBe(0);
    expect(values.has('charging_current_control')).toBe(false);
  });
});

test('a Futurehome current-limit action in a Flow blocks built-in control', async () => {
  const { control, get } = fixture(futurehome());
  get.mockImplementation(async (path) => path === 'manager/flow/flow/'
    ? { limit: { name: 'Charger limit', actions: [{ id: 'homey:device:futurehome:currentLimit' }] } } : {});
  expect((control.describe(await control.readFlows()))[0]).toMatchObject({ flowCheck: 'conflict', flowNames: ['Charger limit'] });
});

test('a Flow found setting the current after built-in control was selected holds it back until the Flow is gone', async () => {
  const { control } = fixture(zaptec(true));
  await saveChargingCurrent(control, 'charger', selected);
  const writing = { writes: new Map([['charger', new Map([['available_installation_current', new Map([['f1', 'Night charge']])]])]]), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {} };
  const clear = { writes: new Map(), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {} };
  const snapshot = { id: 'charger', controlAdapter: { kind: 'capability_adapter' as const, activationRequired: false, activationEnabled: false } };

  expect(control.routesBuiltIn('charger')).toBe(true);
  expect(control.acceptFlowFacts(writing)).toEqual(new Set(['charger']));
  // The owner's selection is kept; the current goes through the Flow.
  expect(control.setup('charger').method).toBe('built_in');
  expect(control.routesBuiltIn('charger')).toBe(false);
  expect(control.projectControl(snapshot as never).controlAdapter).not.toHaveProperty('currentControl');
  // A retained snapshot projected again loses the built-in flag it carried.
  const retained = { ...snapshot, controlAdapter: { ...snapshot.controlAdapter, currentControl: 'built_in' as const } };
  expect(control.projectControl(retained as never).controlAdapter).not.toHaveProperty('currentControl');
  const write = vi.fn();
  await expect(control.writeCurrent(zaptec(true), 10, write)).rejects.toThrow('not enabled');
  expect(write).not.toHaveBeenCalled();
  expect(control.acceptFlowFacts(writing)).toEqual(new Set());

  // A failed re-projection restores the previous list.
  const held = control.acceptedFlowWrites;
  expect(control.acceptFlowFacts(clear)).toEqual(new Set(['charger']));
  expect(control.restoreFlowWrites(held)).toEqual(new Set(['charger']));
  expect(control.routesBuiltIn('charger')).toBe(false);

  expect(control.acceptFlowFacts(clear)).toEqual(new Set(['charger']));
  expect(control.routesBuiltIn('charger')).toBe(true);
  await control.writeCurrent(zaptec(true), 10, write);
  expect(write).toHaveBeenCalledExactlyOnceWith('available_installation_current', 10);
});

test('the setup read reports a Flow it finds and the route last accepted, and accepts nothing itself', async () => {
  const { control, get } = fixture(zaptec(true));
  await saveChargingCurrent(control, 'charger', selected);
  const card = { id: 'homey:device:charger:available_installation_current' };
  get.mockImplementation(async (path) => (path.includes('advancedflow')
    ? { a: { name: 'Night charge', enabled: true, cards: { c: { ...card, type: 'action' } } } } : {}));
  const flows = await control.readFlows();
  expect(control.describe(flows)[0]).toMatchObject({ flowCheck: 'conflict', currentRoute: 'built_in' });
  expect(control.routesBuiltIn('charger')).toBe(true);
  // A successful conflict scan accepts the list before the ordinary setup read.
  if (flows.status === 'ok') control.acceptFlowFacts(flows.facts);
  expect(control.describe(flows)[0]).toMatchObject({ flowCheck: 'conflict', currentRoute: 'flow', setup: { method: 'built_in' } });
});

test('an accepted current-setting Flow clears the published key dependency', async () => {
  const { control, get, access } = fixture(futurehome());
  stubHttpRequest(vi.fn().mockResolvedValue(response({ intersectedScopes: ['homey.flow'] })));
  await access.save({ key: 'private-key' });
  await saveChargingCurrent(control, 'futurehome', { method: 'built_in', confirmation: 'none' });
  const card = { id: 'homey:device:futurehome:currentLimit' };
  get.mockImplementation(async (path) => (path.includes('advancedflow')
    ? { a: { name: 'Night charge', enabled: true, cards: { c: { ...card, type: 'action' } } } } : {}));
  const flows = await control.readFlows();
  expect(control.describe(flows)[0]).toMatchObject({ flowCheck: 'conflict', currentRoute: 'built_in', usesHomeyApiKey: true });
  expect(control.routesBuiltIn('futurehome')).toBe(true);
  // A successful conflict scan accepts the list before the ordinary setup read.
  if (flows.status === 'ok') control.acceptFlowFacts(flows.facts);
  expect(control.describe(flows)[0]).toMatchObject({ flowCheck: 'conflict', currentRoute: 'flow', setup: { method: 'built_in' }, usesHomeyApiKey: false });
});

test('a held-back route stays held back across a restart on the same store', async () => {
  const first = fixture(zaptec(true));
  await saveChargingCurrent(first.control, 'charger', selected);
  first.control.acceptFlowFacts({
    writes: new Map([['charger', new Map([['available_installation_current', new Map([['f1', 'Night charge']])]])]]),
    evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {},
  });

  const restarted = fixture(zaptec(true), first.flowWritesStore);
  restarted.values.set('charging_current_control', first.values.get('charging_current_control'));
  expect(restarted.control.setup('charger').method).toBe('built_in');
  expect(restarted.control.routesBuiltIn('charger')).toBe(false);
});

test('an unreadable store is rewritten by the next accepted scan, even one with no conflict', () => {
  const write = vi.fn();
  const store = { read: () => { throw new Error('disk'); }, write };
  const { control } = fixture(zaptec(true), store);
  control.acceptFlowFacts({ writes: new Map(), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {} });
  // The store writes only the rows that changed, so saving the empty list clears what it still holds.
  expect(write).toHaveBeenCalledExactlyOnceWith(new Map());
});

test('a charger with neither built-in control nor a current-setting Flow has no current route', async () => {
  const { control, inventory } = fixture(zaptec(true));
  const writing = { writes: new Map([['charger', new Map([['available_installation_current', new Map([['f1', 'Night charge']])]])]]), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {} };
  const clear = { writes: new Map(), evSocReporters: [], powerUsageReporters: { flowCount: 0 }, steppedLoadCards: {} };

  expect(control.unusedBuiltInControl('charger', undefined)).toBe('not_set_up');
  expect(control.unusedBuiltInControl('heater', undefined)).toBe('none');
  // The owner's Flow sets the current.
  control.acceptFlowFacts(writing);
  expect(control.unusedBuiltInControl('charger', undefined)).toBe('none');
  control.acceptFlowFacts(clear);
  // Built-in control sets it.
  await saveChargingCurrent(control, 'charger', selected);
  expect(control.unusedBuiltInControl('charger', undefined)).toBe('none');
  await saveChargingCurrent(control, 'charger', { method: 'flow', confirmation: 'none' });
  expect(control.unusedBuiltInControl('charger', undefined)).toBe('not_set_up');
  // A shared installation is left to the Flow that coordinates it.
  inventory.push({ ...zaptec(true), id: 'second', data: { id: 'second-id', installationId: 'installation' } });
  expect(control.unusedBuiltInControl('charger', undefined)).toBe('none');
});

test('a Flow holding built-in control back is named before an unfinished setup', () => {
  const { control } = fixture(zaptec(true));
  expect(control.unusedBuiltInControl('charger', undefined)).toBe('not_set_up');
  expect(control.unusedBuiltInControl('charger', { flowConflict: { conflictingCapabilities: ['x'] } })).toBe('held_by_flow');
  expect(control.unusedBuiltInControl('heater', {})).toBe('none');
});
