import type { CapacityTariffStatus } from '../../packages/contracts/src/capacityTariff';
import type { HomeOperatingMode } from '../../packages/contracts/src/homeOperatingMode';
import type { NorwayMonthlyCapacityRead } from '../../packages/contracts/src/norwayMonthlyCapacity';
import type { PriceSetupRead } from '../../packages/contracts/src/settingsUi/prices';
import type { SettingsUiHubMarketRead } from '../../packages/contracts/src/settingsUi/webApp';
import type { HomeTrackerPersistence } from '../power/homeTrackerPersistence';
import { MAIN_HOME_ID } from '../utils/settingsKeys';
import type { AppContext } from './appContext';
import { readHomeOperatingMode } from './mainControlMode';
import type { PelsHost } from './pelsHost';

export type InsightsGroup = 'modeDevices' | 'power' | 'limits' | 'dailyBudget' | 'prices'
  | 'monthlyCapacity' | 'monthPeak' | 'peakHours' | 'solar';

export type InsightsApplicability =
  | { readonly state: 'selected' }
  | { readonly state: 'optional' | 'hidden' | 'unknown'; readonly reason: string };

export type InsightsSetup = 'ready' | 'no_meter_reading' | 'no_price_source' | 'unknown';
export type InsightsConfiguration = {
  readonly groups: Readonly<Record<InsightsGroup, InsightsApplicability>>;
  readonly setup: InsightsSetup;
};

export type InsightsHost = {
  readInsightsSetup(): InsightsSetup;
  readInsightsConfiguration(purpose?: 'suggestions'): Promise<InsightsConfiguration>;
};

export function insightsHostOf(app: unknown): InsightsHost | null {
  if (!app || typeof app !== 'object') return null;
  const host = app as Partial<InsightsHost>;
  return typeof host.readInsightsSetup === 'function' && typeof host.readInsightsConfiguration === 'function'
    ? host as InsightsHost : null;
}

type InsightsSource = Pick<PelsHost,
  'readPriceSetup' | 'readExportPriceSetup' | 'readPriceOptimizationSetup' | 'readNorwayMonthlyCapacity'
> & { readonly mainTracker: Pick<HomeTrackerPersistence, 'readMeterSetup'> };

type InsightsContext = Pick<AppContext,
  'homey' | 'getCapacityScalars' | 'capacitySettingsStore' | 'batteryControl' | 'deviceManager'
  | 'homeMembership' | 'deviceReads' | 'resolveManagedState' | 'dailyBudgetService'
>;

const selected = { state: 'selected' } as const;
const unknown = { state: 'unknown', reason: 'PELS could not read these settings. Check again.' } as const;
const optional = (reason: string): InsightsApplicability => ({ state: 'optional', reason });
const hidden = (reason: string): InsightsApplicability => ({ state: 'hidden', reason });
const priceOnly = optional('PELS runs price-only in this home.');

function mainDevices(context: InsightsContext): Set<string> | undefined {
  const { deviceManager, homeMembership, batteryControl } = context;
  // Until the first full refresh the transport cannot distinguish a managed
  // load from a solar device (always observed) or a read-only battery.
  const batteries = deviceManager?.readHomeBatteryDevices();
  if (!deviceManager || batteries?.status !== 'resolved' || !homeMembership?.isOwnershipReady()
    || homeMembership.hasPendingOwnershipGeneration()
    || homeMembership.getConfiguredMeterSources().state === 'unavailable') return undefined;
  const devices = context.deviceReads.deviceIds().map((id) => ({ id }));
  const main = homeMembership.filterDevicesForHome(devices, MAIN_HOME_ID);
  return new Set(main.filter(({ id }) => !deviceManager.isSolarDevice(id) && context.resolveManagedState(id)
    && (!batteries.deviceIds.has(id) || batteryControl?.readControlCapability(id) === 'drivable')).map(({ id }) => id));
}

type Mode = HomeOperatingMode | undefined;

/**
 * What the device still needs from setup: a meter reading in a metered home,
 * a confirmed price source in a price-only one. A home that manages no devices
 * is not incomplete: its managed-device readings are a true 0.
 */
function setupStep(
  mode: Mode, meter: HomeTrackerPersistence['readMeterSetup'], price: PriceSetupRead | undefined,
): InsightsSetup {
  if (!mode) return 'unknown';
  if (mode === 'metered') {
    const reading = meter();
    if (reading === 'unknown') return 'unknown';
    if (reading === 'never') return 'no_meter_reading';
  } else {
    if (price?.state !== 'resolved') return 'unknown';
    // Defaults supply readings, but price-only control needs a source the
    // user confirmed. A Swedish price area completes the automatic source.
    const { source, sweden } = price.setup;
    const configured = source.scheme === 'sweden' ? sweden?.priceArea : source.basis.kind === 'chosen';
    if (!configured) return 'no_price_source';
  }
  return 'ready';
}

/** The live warning needs neither a plan nor a market or tariff lookup. */
export function readInsightsSetup(context: InsightsContext, source: InsightsSource): InsightsSetup {
  const mode = readHomeOperatingMode(context.homey.settings)?.mode;
  const price = mode === 'price_only' ? source.readPriceSetup() : undefined;
  return setupStep(mode, source.mainTracker.readMeterSetup, price);
}

function monthlyCapacity(read: NorwayMonthlyCapacityRead): InsightsApplicability {
  if (read.state === 'ready') return selected;
  if (read.state === 'hidden') return hidden('Monthly capacity needs a Norwegian hourly peak demand target.');
  if (read.reason === 'grid_company') return optional('Choose your grid company in PELS settings.');
  if (read.reason === 'timezone') return optional('Monthly capacity needs the Norwegian time zone.');
  return optional('The monthly capacity tariff is unavailable.');
}

function limitsOff(market: SettingsUiHubMarketRead): InsightsApplicability {
  if (market.state === 'resolved') {
    if (market.country === 'NL' || market.country === 'FR') return optional('Turn on Main fuse in PELS settings.');
    if (market.country === 'SE') return optional('The peak demand target is off in PELS.');
  }
  return optional('Turn on a peak demand target, grid import limit or daily budget in PELS settings.');
}

function whenEnabled(flag: boolean | undefined, off: InsightsApplicability): InsightsApplicability {
  if (flag === undefined) return unknown;
  return flag ? selected : off;
}

function peakHours(tariff: CapacityTariffStatus): InsightsApplicability {
  if (tariff.kind === 'peakHours') return selected;
  if (tariff.kind === 'available') return optional('Turn on Lower target in peak hours in PELS settings.');
  return hidden('Choose a Swedish peak hours tariff.');
}

function capacityGroups(
  context: InsightsContext, source: InsightsSource, mode: Mode, market: SettingsUiHubMarketRead,
) {
  if (mode === 'price_only') {
    const unavailable = hidden('PELS runs price-only in this home.');
    return { limits: priceOnly, dailyBudget: priceOnly, monthlyCapacity: unavailable, monthPeak: unavailable,
      peakHours: unavailable };
  }
  const enabled = mode && context.dailyBudgetService?.isEnabled();
  const dailyBudget = whenEnabled(enabled, optional('Daily budget is off in PELS.'));
  if (!mode || !context.capacitySettingsStore.hasAcceptedScalars()) {
    return { dailyBudget, limits: enabled ? selected : unknown, monthlyCapacity: unknown,
      monthPeak: unknown, peakHours: unknown };
  }
  // The installed ceiling includes Main fuse. Reading the store here would
  // accept settings outside the capacity reloader's write cycle.
  const scalars = context.getCapacityScalars();
  const tariff = context.capacitySettingsStore.tariffStatus(scalars, Date.now());
  const limited = scalars.gridImportCeiling.kind === 'on' || scalars.capacityEnabled || enabled;
  return {
    dailyBudget,
    limits: whenEnabled(limited, limitsOff(market)),
    monthlyCapacity: monthlyCapacity(source.readNorwayMonthlyCapacity()),
    monthPeak: scalars.capacityEnabled && scalars.periodMinutes === 15
      ? selected : hidden('Month peak needs a 15-minute peak demand target.'),
    peakHours: peakHours(tariff),
  };
}

function solarGroup(source: InsightsSource, mode: Mode, devices: Set<string> | undefined): InsightsApplicability {
  const price = source.readExportPriceSetup();
  if (price.state === 'resolved' && price.setup.enabled) return selected;
  if (mode !== 'price_only') {
    const surplus = source.readPriceOptimizationSetup();
    if (surplus.state !== 'resolved' || !mode) return unknown;
    const ids = surplus.setup.solarSurplusDeviceIds;
    if (ids.length && !devices) return unknown;
    if (ids.some((id) => devices?.has(id))) return selected;
  }
  return price.state === 'unavailable' ? unknown
    : optional('Set an export price or choose a device to use solar surplus in PELS settings.');
}

export function readInsightsConfiguration(
  context: InsightsContext, source: InsightsSource, market: SettingsUiHubMarketRead,
): InsightsConfiguration {
  const mode = readHomeOperatingMode(context.homey.settings)?.mode;
  const price = source.readPriceSetup();
  const devices = mainDevices(context);
  return {
    setup: setupStep(mode, source.mainTracker.readMeterSetup, price),
    groups: {
      modeDevices: selected,
      power: whenEnabled(mode && mode === 'metered', priceOnly),
      prices: price.state === 'resolved' ? selected : unknown,
      solar: solarGroup(source, mode, devices),
      ...capacityGroups(context, source, mode, market),
    },
  };
}
