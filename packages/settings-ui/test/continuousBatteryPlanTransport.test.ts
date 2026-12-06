import { DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG as defaults } from '../../shared-domain/src/settings/continuousBatteryPlan.ts';

const callApi = vi.fn();
const getApiReadModel = vi.fn();
const getSettingFresh = vi.fn();
const setSetting = vi.fn();
const invalidateApiCache = vi.fn();
vi.mock('../src/ui/homey.ts', () => ({ callApi, getApiReadModel, getSettingFresh, setSetting, invalidateApiCache }));
const { loadBatteryEfficiencyMeasurement, loadContinuousBatteryPlan, saveContinuousBatteryPlanConfig } = await import('../src/ui/deviceDetail/continuousBatteryPlanTransport.ts');

const key = 'continuous_battery_plan';
const config = { ...defaults, enabled: true, priceUnit: 'EUR' };
const waiting = { status: 'waiting', config, reason: 'prices_unavailable' };

beforeEach(() => {
  callApi.mockReset().mockResolvedValue({ priceTimeline: { state: 'ready', priceUnit: 'EUR' } });
  getApiReadModel.mockReset().mockResolvedValue({ inverterDevices: [], continuousBatteryPlans: { battery: waiting } });
  getSettingFresh.mockReset().mockResolvedValue({});
  setSetting.mockReset().mockResolvedValue(undefined);
  invalidateApiCache.mockClear();
});

const priceSchedule = { state: 'charging_for_target', canCharge: true, canTrade: true, followsHome: false };

function publishPriceSchedule(schedule: unknown) {
  getApiReadModel.mockResolvedValue({ continuousBatteryPlans: {
    battery: { status: 'price_only', config, authority: 'price-settings', schedule },
  } });
}

test.each([
  null, [], {}, { setpointW: '2500', validUntilMs: 2000 }, { setpointW: 2500, validUntilMs: '2000' },
  { setpointW: Infinity, validUntilMs: 2000 }, { setpointW: 2500, validUntilMs: NaN },
])('rejects a present unusable battery command at the transport', async (command) => {
  publishPriceSchedule({ ...priceSchedule, command });
  await expect(loadContinuousBatteryPlan('battery')).rejects.toThrow('Invalid battery plan response.');
});

test.each([['holding', 0], ['discharging_for_trade', -750]])(
  'reads a bounded %s command with only its browser-visible fields', async (state, setpointW) => {
    const command = { setpointW, validUntilMs: 2000 };
    publishPriceSchedule({ ...priceSchedule, state, command: { ...command, trade: {}, bound: {} } });
    const read = await loadContinuousBatteryPlan('battery');
    expect(read.status === 'price_only' && read.schedule.command).toEqual(command);
  },
);

test.each(['off', 'waiting_for_battery'])('accepts the %s state without a command', async (state) => {
  publishPriceSchedule({ ...priceSchedule, state });
  await expect(loadContinuousBatteryPlan('battery')).resolves.toMatchObject({ schedule: { ...priceSchedule, state } });
});

test('accepts the smart-task planning wait reason', async () => {
  const pendingTasks = { ...waiting, reason: 'smart_tasks_planning' };
  getApiReadModel.mockResolvedValue({ inverterDevices: [], continuousBatteryPlans: { battery: pendingTasks } });
  expect(await loadContinuousBatteryPlan('battery')).toEqual(pendingTasks);
});

test('reads the owner result from the existing shared device read model', async () => {
  expect(await loadContinuousBatteryPlan('battery')).toEqual(waiting);
  expect(getApiReadModel).toHaveBeenCalledExactlyOnceWith('/ui_devices');
  expect(callApi).not.toHaveBeenCalled();
});

test.each([
  { continuousBatteryPlans: {} },
  { continuousBatteryPlans: { battery: waiting }, homeScope: { state: 'unavailable' } },
  { continuousBatteryPlans: { battery: { ...waiting, config: { ...config, usableCapacityKWh: Number.NaN } } } },
])('refuses an unavailable or malformed device read rather than showing planning off', async (payload) => {
  getApiReadModel.mockResolvedValue(payload);
  await expect(loadContinuousBatteryPlan('battery')).rejects.toThrow('unavailable');
});

test.each([
  { status: 'measuring', cycles: 2, cyclesNeeded: 3 },
  { status: 'measured', roundTripEfficiency: 0.87, cycles: 5 },
])('reads the owner efficiency measurement from the same device read model', async (measurement) => {
  getApiReadModel.mockResolvedValue({ continuousBatteryPlans: { battery: waiting }, batteryEfficiencyMeasurements: { battery: measurement } });
  expect(await loadBatteryEfficiencyMeasurement('battery')).toEqual(measurement);
});

test.each([
  {},
  { batteryEfficiencyMeasurements: { battery: { status: 'measured', roundTripEfficiency: 1.4, cycles: 5 } } },
  { batteryEfficiencyMeasurements: { battery: { status: 'measuring', cycles: -1, cyclesNeeded: 3 } } },
  { batteryEfficiencyMeasurements: Object.create({ battery: { status: 'measuring', cycles: 1, cyclesNeeded: 3 } }) },
])('reads an absent or malformed efficiency measurement as unavailable', async (payload) => {
  getApiReadModel.mockResolvedValue(payload);
  expect(await loadBatteryEfficiencyMeasurement('battery')).toEqual({ status: 'unavailable' });
});

test('accepts a selling plan and refuses one whose selling decision is malformed', async () => {
  const period = {
    startsAtMs: 0, durationMs: 3_600_000, batteryPowerKW: -2, energyBeforeKWh: 4, energyAfterKWh: 2,
    gridImportKWh: 0, gridExportKWh: 2, importCost: 0, exportRevenue: 2, wearCost: 0.06, reason: 'export_energy',
    storesSurplus: false,
  };
  const selling = {
    status: 'planned', config: { ...config, exportPolicy: { kind: 'price_export', netExportCeilingKW: 3 } },
    generatedAtMs: 0, priceUnit: 'EUR', unpricedSolarExport: false,
    plan: { status: 'planned', periods: [period], importCost: 0, exportRevenue: 2, wearCost: 0.06, energyCost: -1.94,
      terminalEnergyValue: 0, objectiveCost: -1.94, terminalEnergyKWh: 2, resolutionKWh: 0.05 },
    exportDecision: { kind: 'selling', estimatedSavings: 0.4, netExportCeilingKW: 3 },
  };
  getApiReadModel.mockResolvedValue({ continuousBatteryPlans: { battery: selling } });
  expect(await loadContinuousBatteryPlan('battery')).toEqual(selling);
  for (const exportDecision of [undefined, { kind: 'selling' }, { kind: 'waiting', reason: 'later' }, { kind: 'household_only' }]) {
    getApiReadModel.mockResolvedValue({ continuousBatteryPlans: { battery: { ...selling, exportDecision } } });
    await expect(loadContinuousBatteryPlan('battery')).rejects.toThrow('Invalid battery plan response');
  }
  // A household-only plan carries no decision at all.
  const householdOnly = { ...selling, config };
  getApiReadModel.mockResolvedValue({ continuousBatteryPlans: { battery: householdOnly } });
  await expect(loadContinuousBatteryPlan('battery')).rejects.toThrow('Invalid battery plan response');
  const withoutDecision: Record<string, unknown> = { ...householdOnly };
  delete withoutDecision.exportDecision;
  getApiReadModel.mockResolvedValue({ continuousBatteryPlans: { battery: withoutDecision } });
  expect(await loadContinuousBatteryPlan('battery')).toEqual(withoutDecision);
});

test('returns the parsed config, not the wire copy', async () => {
  const legacy: Record<string, unknown> = { ...config };
  delete legacy.exportPolicy;
  getApiReadModel.mockResolvedValue({ continuousBatteryPlans: { battery: { ...waiting, config: { ...legacy, priceUnit: ' EUR ' } } } });
  expect((await loadContinuousBatteryPlan('battery')).config).toEqual(config);
});

test('does not resolve inherited map entries as battery plans', async () => {
  getApiReadModel.mockResolvedValue({ continuousBatteryPlans: Object.create({ battery: waiting }) });
  await expect(loadContinuousBatteryPlan('battery')).rejects.toThrow('unavailable');
});

test('preserves invisible settings entries and invalidates the existing device cache after save', async () => {
  const hidden = { ...defaults, usableCapacityKWh: 17, priceUnit: 'øre' };
  getSettingFresh.mockResolvedValue({ invisible: hidden });
  expect(await saveContinuousBatteryPlanConfig('battery', config)).toEqual(config);
  expect(getSettingFresh).toHaveBeenCalledExactlyOnceWith(key);
  expect(setSetting).toHaveBeenCalledExactlyOnceWith(key, { invisible: hidden, battery: config });
  expect(callApi).toHaveBeenCalledExactlyOnceWith('GET', '/ui_prices');
  expect(invalidateApiCache).toHaveBeenCalledWith('/ui_devices');
});

test('publishes the complete accepted plan map immediately after saving, without another read', async () => {
  const hidden = { ...defaults, usableCapacityKWh: 17, priceUnit: 'øre' };
  getSettingFresh.mockResolvedValueOnce({ invisible: hidden }).mockRejectedValue(new Error('later reads fail'));
  const accepted = vi.fn();
  document.addEventListener('continuous-battery-plan-changed', accepted);
  try {
    await saveContinuousBatteryPlanConfig('battery', config);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect((accepted.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({ invisible: hidden, battery: config });
    expect(getSettingFresh).toHaveBeenCalledTimes(1);
    setSetting.mockRejectedValueOnce(new Error('save failed'));
    getSettingFresh.mockResolvedValueOnce({ invisible: hidden });
    await expect(saveContinuousBatteryPlanConfig('battery', config)).rejects.toThrow('save failed');
    expect(accepted).toHaveBeenCalledTimes(1);
  } finally {
    document.removeEventListener('continuous-battery-plan-changed', accepted);
  }
});

test('confirms a null first read with uncached owner bootstrap before the first save', async () => {
  getSettingFresh.mockResolvedValue(null);
  callApi.mockImplementation(async (_method: string, path: string) => path === '/ui_bootstrap'
    ? { settings: { [key]: {} } } : { priceTimeline: { state: 'ready', priceUnit: 'EUR' } });
  await saveContinuousBatteryPlanConfig('battery', config);
  expect(callApi).toHaveBeenCalledWith('GET', '/ui_bootstrap');
  expect(getApiReadModel).not.toHaveBeenCalled();
  expect(setSetting).toHaveBeenCalledWith(key, { battery: config });
});

test('a fresh owner map after a WebView miss preserves entries not shown in the roster', async () => {
  getSettingFresh.mockResolvedValue(undefined);
  callApi.mockResolvedValue({ settings: { [key]: { invisible: { ...defaults, priceUnit: 'EUR' } } } });
  await saveContinuousBatteryPlanConfig('battery', { ...config, enabled: false });
  expect(setSetting).toHaveBeenCalledWith(key, {
    invisible: { ...defaults, priceUnit: 'EUR' }, battery: { ...config, enabled: false },
  });
});

test.each([null, undefined, { battery: { ...config, roundTripEfficiency: 0 } }])(
  'refuses an unavailable owner bootstrap map after a null fresh read', async (ownerMap) => {
    getSettingFresh.mockResolvedValue(null);
    callApi.mockResolvedValue({ settings: { [key]: ownerMap } });
    await expect(saveContinuousBatteryPlanConfig('battery', config)).rejects.toThrow('unavailable');
    expect(setSetting).not.toHaveBeenCalled();
  },
);

test('a malformed fresh map does not fall back to bootstrap or an earlier accepted map', async () => {
  getSettingFresh.mockResolvedValue({ invisible: { enabled: true } });
  await expect(saveContinuousBatteryPlanConfig('battery', config)).rejects.toThrow('could not be read');
  expect(callApi).not.toHaveBeenCalled();
  expect(setSetting).not.toHaveBeenCalled();
});

test('saves a second enabled battery beside the first, keeping the complete map', async () => {
  getSettingFresh.mockResolvedValue({ invisible: config });
  await saveContinuousBatteryPlanConfig('battery', config);
  expect(setSetting).toHaveBeenCalledWith(key, { invisible: config, battery: config });
});

test('checks the live unit before enabling and preserves old economics when disabling', async () => {
  callApi.mockResolvedValue({ priceTimeline: { state: 'ready', priceUnit: 'øre' } });
  await expect(saveContinuousBatteryPlanConfig('battery', config)).rejects.toThrow('price unit changed');
  expect(setSetting).not.toHaveBeenCalled();
  callApi.mockClear();
  await saveContinuousBatteryPlanConfig('battery', { ...config, enabled: false });
  expect(callApi).not.toHaveBeenCalled();
  expect(setSetting).toHaveBeenCalledWith(key, { battery: { ...config, enabled: false } });
});
