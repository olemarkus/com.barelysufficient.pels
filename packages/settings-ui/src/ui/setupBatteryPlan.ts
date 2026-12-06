import { isMainPriceOnly } from './operatingMode.ts';
import { describeBatteryPriceJob } from './setupBatteryPriceSchedule.ts';
import type {
  ContinuousBatteryPlanConfig, ContinuousBatteryPlanConfigs,
} from '../../../contracts/src/continuousBatteryPlan.ts';
import {
  DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG, isBatteryPlanUnitSettled,
} from '../../../shared-domain/src/settings/continuousBatteryPlan.ts';
import { isHomeBatteryClassKey } from '../../../shared-domain/src/batteryOrSolarRole.ts';
import type { SettingsUiDeviceListItem } from './deviceUtils.ts';
import { resolveBatteryPlanControlBlock } from './deviceDetail/continuousBatteryPlan.tsx';
import {
  loadBatteryPlanPriceUnit, loadSavedContinuousBatteryPlanConfigs, saveContinuousBatteryPlanConfig,
} from './deviceDetail/continuousBatteryPlanTransport.ts';
import { resolveManagedState, state } from './state.ts';
import type { DeviceDetailFocus } from './cardActivation.ts';
import { publishSetupBatteryPlans, publishSetupBatteryPlansUnavailable } from './setupPathFacts.ts';

/**
 * The battery plan as `Choose what PELS does` offers it: the same
 * `continuous_battery_plan` setting the battery's device page writes, through
 * the same save. The page shows only whether the plan is on and the battery's
 * usable capacity, which the plan cannot run without; everything else keeps
 * what the device page saved, or its form defaults.
 *
 * The saved map is read here, not from the plan read model: that read fills a
 * battery never saved with the form default (10 kWh), and a capacity PELS
 * assumed must not be offered as the owner's. A battery with no saved entry has
 * no known capacity, so the owner enters it before the plan can be turned on.
 */
type SavedBatteryPlans =
  | { state: 'loading' | 'unavailable' }
  | { state: 'ready'; configs: ContinuousBatteryPlanConfigs };

let saved: SavedBatteryPlans = { state: 'loading' };
let generation = 0;
const listeners = new Set<() => void>();

/** Repaint whoever shows the battery plan once the saved map arrives or changes. */
export const onSetupBatteryPlansChange = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

const publish = (next: SavedBatteryPlans): void => {
  saved = next;
  if (next.state === 'ready') publishSetupBatteryPlans(next.configs);
  else if (next.state === 'unavailable') publishSetupBatteryPlansUnavailable();
  for (const listener of listeners) listener();
};

/** A complete map accepted by the save transport supersedes pending reads. */
export const acceptSetupBatteryPlans = (configs: ContinuousBatteryPlanConfigs): void => {
  generation += 1;
  publish({ state: 'ready', configs });
};

/** Read again, preserving an accepted map on failure; an initial failure is unavailable. */
export const loadSetupBatteryPlans = async (): Promise<void> => {
  const current = ++generation;
  try {
    const configs = await loadSavedContinuousBatteryPlanConfigs();
    if (current === generation) publish({ state: 'ready', configs });
  } catch {
    if (current === generation && saved.state !== 'ready') publish({ state: 'unavailable' });
  }
};

// Device refresh is also the recovery action when setup has no accepted plan read.
export const retrySetupBatteryPlans = async (): Promise<void> => {
  if (saved.state !== 'unavailable') return;
  publish({ state: 'loading' });
  await loadSetupBatteryPlans();
};

/** The battery's saved plan settings, or `null` while none were ever saved (or the map is unread). */
const readSavedConfig = (deviceId: string): ContinuousBatteryPlanConfig | null => (
  saved.state === 'ready' && Object.hasOwn(saved.configs, deviceId) ? saved.configs[deviceId] ?? null : null
);

export type SetupBatteryGoal =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'blocked'; reason: string; focus: DeviceDetailFocus }
  | { state: 'observe_only'; reason: string }
  | { state: 'price_schedule'; summary: string | null }
  /**
   * `capacityKWh` is the saved usable capacity, `null` while none was ever
   * saved; `simulating` while Simulation mode holds back battery commands;
   * `othersPlanned` while another battery's plan is on, so they plan together
   * in priority order.
   */
  | { state: 'ready'; enabled: boolean; capacityKWh: number | null; simulating: boolean; othersPlanned: boolean };

/** The battery row's state, or `null` for a device that is not a home battery. */
export const resolveSetupBatteryGoal = (device: SettingsUiDeviceListItem): SetupBatteryGoal | null => {
  if (!isHomeBatteryClassKey(device.deviceClass)) return null;
  switch (device.batteryControl) {
    case 'controlled_through_local_device':
      return {
        state: 'observe_only',
        reason: 'Add or select the battery’s local network device in Homey to let PELS control it.',
      };
    case 'observe_only':
    case 'not_battery':
      return { state: 'observe_only', reason: 'This Homey device does not offer battery control.' };
    case 'watch_only':
      return { state: 'observe_only', reason: 'The battery app did not accept control.' };
    case 'needs_local_api':
      return { state: 'blocked', reason: 'Turn on Local API in the battery’s own app.', focus: 'battery' };
    case 'recovery_required':
      return {
        state: 'blocked',
        reason: 'Restore the battery’s own control before setting up a plan.',
        focus: 'battery-recovery',
      };
    case 'not_reporting':
      return {
        state: 'blocked',
        reason: 'Open the battery’s Homey app and check that it reports power and charge level.',
        focus: 'battery',
      };
    case 'needs_homey_api_key':
      return {
        state: 'blocked',
        reason: 'Add a Homey API key with Flow permission to let PELS execute the battery plan.',
        focus: 'battery-api-key',
      };
    case 'drivable':
      break;
  }
  return resolveControllableBatteryGoal(device);
};

const resolveControllableBatteryGoal = (device: SettingsUiDeviceListItem): SetupBatteryGoal => {
  const priceOnly = isMainPriceOnly();
  const reason = resolveBatteryPlanControlBlock(device, priceOnly);
  if (reason !== '') {
    return { state: 'blocked', reason, focus: resolveManagedState(device.id) ? 'power-limit' : 'managed' };
  }
  if (saved.state !== 'ready') return { state: saved.state };
  const config = readSavedConfig(device.id);
  if (priceOnly) return {
    state: 'price_schedule', summary: describeBatteryPriceJob(config?.priceOnly, Date.now()),
  };
  const othersPlanned = Object.entries(saved.configs).some(([id, other]) => id !== device.id && other.enabled);
  return config === null
    ? { state: 'ready', enabled: false, capacityKWh: null, simulating: state.dryRun, othersPlanned }
    : {
      state: 'ready', enabled: config.enabled, capacityKWh: config.usableCapacityKWh, simulating: state.dryRun,
      othersPlanned,
    };
};

/** How many batteries' plans are saved on; 0 while the map has not been read. */
export const countSetupBatteryPlansOn = (): number => (
  saved.state === 'ready' ? Object.values(saved.configs).filter(config => config.enabled).length : 0
);

/** The saved metered battery plan. Meter-independent schedules have their own consent. */
export const isSetupBatteryPlanOn = (id: string): boolean => readSavedConfig(id)?.enabled === true;

/** Describe only the battery work authorized for the current Main home control. */
export const describeSetupBatteryJob = (device: SettingsUiDeviceListItem, limitable: boolean): string | null => {
  if (isMainPriceOnly()) {
    return device.batteryControl === 'drivable'
      ? describeBatteryPriceJob(readSavedConfig(device.id)?.priceOnly, Date.now()) : null;
  }
  return isSetupBatteryPlanOn(device.id) && limitable ? 'Plan charging with PELS on' : null;
};

const prepareEnabledBatteryPlan = async (
  deviceId: string, capacityKWh: number | null, base: ContinuousBatteryPlanConfig,
): Promise<ContinuousBatteryPlanConfig> => {
  if (capacityKWh === null) throw new Error('Enter the battery’s usable capacity first.');
  const priceUnit = await loadBatteryPlanPriceUnit();
  const device = state.latestDevices.find(({ id }) => id === deviceId);
  if (!base.enabled && (!device || resolveSetupBatteryGoal(device)?.state !== 'ready')) {
    throw new Error('Battery control is unavailable. Review battery setup and try again.');
  }
  const unitless = !isBatteryPlanUnitSettled(base);
  if (!unitless && base.priceUnit.trim().toLowerCase() !== priceUnit.trim().toLowerCase()) {
    throw new Error('The electricity price unit changed. Review the wear allowance on the battery’s device page.');
  }
  return {
    ...base,
    enabled: true,
    usableCapacityKWh: capacityKWh,
    priceUnit,
    wearCostPerKWh: unitless ? 0 : base.wearCostPerKWh,
  };
};

/**
 * Turn the battery's plan on with this usable capacity, or off. Turning it on
 * keeps the rest of what the device page saved; a battery never saved starts
 * from the form defaults with no wear allowance, as its device page does. A
 * wear allowance saved in another price unit is not carried over silently: the
 * owner reviews it on the device page.
 */
export const saveSetupBatteryPlan = async (
  deviceId: string,
  enabled: boolean,
  capacityKWh: number | null,
): Promise<void> => {
  if (saved.state !== 'ready') throw new Error('Battery settings could not be read. Try again.');
  const configs = saved.configs;
  const current = readSavedConfig(deviceId);
  let accepted: ContinuousBatteryPlanConfig | null = null;
  const base = current ?? DEFAULT_CONTINUOUS_BATTERY_PLAN_CONFIG;
  if (!enabled) {
    if (current !== null) accepted = await saveContinuousBatteryPlanConfig(deviceId, { ...current, enabled: false });
  } else {
    const config = await prepareEnabledBatteryPlan(deviceId, capacityKWh, base);
    accepted = await saveContinuousBatteryPlanConfig(deviceId, config);
  }
  if (accepted !== null) {
    // A successful save supersedes any earlier read, even if the follow-up fails.
    const latest = saved.state === 'ready' ? saved.configs : configs;
    acceptSetupBatteryPlans({ ...latest, [deviceId]: accepted });
  }
  await loadSetupBatteryPlans();
};

