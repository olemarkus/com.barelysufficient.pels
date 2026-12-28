import { peakHoursTargetKw } from '../../../shared-domain/src/settings/capacityTariff.ts';
import type { ResolvedPriceScheme } from '../../../contracts/src/settingsUi/prices.ts';
import type { PriceTimelineRead } from '../../../contracts/src/priceTimeline.ts';
import { currentPricePeriod } from './livePriceSignals.ts';
import type { SettingsUiDeviceListItem } from './deviceUtils.ts';
import type { ContinuousBatteryPlanConfigs } from '../../../contracts/src/continuousBatteryPlan.ts';
import type { CapacityScalarSettings, MainFuse } from '../../../contracts/src/capacitySettings.ts';
import { MAIN_HOME_ID } from '../../../shared-domain/src/settings/settingsKeys.ts';
import type { SettingsUiHubMarketRead } from '../../../contracts/src/settingsUi/webApp.ts';
import { resolveMainFuseFormUnit, type MainFuseEntryUnit } from './mainFuseKva.ts';
import {
  isBelgianHourlySetup,
  isSetupStepOpen,
  resolvePriceOnlySetupSteps,
  resolveSetupCapacityLimit,
  type SetupCapacityLimit,
  type SetupHardCap,
  type SetupPathState,
  type SetupPathFacts,
  resolveSetupSteps,
  type SetupPowerReadings,
  type SetupPrices,
} from './setupPathModel.ts';
import type { ResolvedPriceSetupStatus } from './priceSetupStatus.ts';
import { SOURCE_NAMES } from './priceSourcePresentation.ts';
import { supportsTemperatureAdjustments } from './deviceDetail/temperaturePolicy.ts';
import { resolveDeviceManageability } from './deviceListPresentation.ts';
import { readHomeMembership, subscribeToHomeScope } from './homeScope.ts';
import {
  hasActiveDeadlineObjective, isHomeBatteryDeviceId, resolveBatteryPowerLimitOn, resolveManagedState,
  resolveSurplusControlAvailable, state,
} from './state.ts';
import { hasBatteryPriceJob } from './setupBatteryPriceSchedule.ts';
import { isMainPriceOnly, readMainOperatingMode } from './operatingMode.ts';
import { currentSetupJourney } from './setupJourneyState.ts';
import { readSetupIntent, SETUP_INTENT_CHANGED } from './setupIntent.ts';

/**
 * Where the setup path's facts meet.
 *
 * A leaf module on purpose, for the same reason as `planMeasurementSignal.ts`:
 * the readings fact and the hard cap are read in `capacity.ts`, the path is
 * drawn by the Overview (`planRedesign.ts`) and the Setup page
 * (`recommendations.ts`), and `capacity → … → planRedesign` is already an import
 * chain. Publishing here keeps every edge pointing at a module that imports
 * none of them.
 *
 * Device and simulation facts are read from `state` at resolve time rather than
 * published: they already have one owner there, and a second copy would drift.
 */

type SetupFactsRead<T> =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'ready'; value: T };

let power: SetupFactsRead<SetupPowerReadings> = { state: 'loading' };
let hardCap: SetupFactsRead<SetupHardCap> = { state: 'loading' };
let mainFuse: MainFuse | null = null;
// How the owner enters the fuse on Limits & safety (`main_fuse_entry_unit`),
// `null` until they pick a unit. The form and setup both read it here.
let chosenMainFuseUnit: MainFuseEntryUnit | null = null;
let peakHoursTariffAvailable = false;
let swedishCatalogueUnavailable = false;
// Not part of the `loading` gate: `unavailable` is the market-neutral copy, which
// is always correct, so the path never waits for this. A resolved market only
// ever sharpens what is already on screen.
let market: SettingsUiHubMarketRead = { state: 'unavailable' };

/**
 * The prices read and the switches that decide whether anything uses it.
 * Which devices have Price-based control on and which have a Smart task are
 * read from `state` at resolve time, like the device facts.
 */
export type SetupPriceUse = {
  /** Respond to prices, which every other price behaviour waits on. */
  respondToPrices: boolean;
  /** The daily budget is on and shapes toward cheaper hours. */
  budgetShapesByPrice: boolean;
  budgetEnabled?: boolean;
  source: ResolvedPriceScheme;
  swedishSummary?: string;
  status: ResolvedPriceSetupStatus;
  priceTimeline: PriceTimelineRead;
};

let prices: SetupFactsRead<SetupPriceUse> = { state: 'loading' };
let batteryPlans: SetupFactsRead<ContinuousBatteryPlanConfigs> = { state: 'loading' };
const listeners = new Set<() => void>();

// Several callers report "something the path reads may have moved" (a device
// list landing fires on every refresh tick), so listeners run only when the
// resolved path is actually different from the one they last drew.
let lastNotifiedPath = '';

const notify = (): void => {
  // The market is part of it: with setup complete the path is unchanged either way,
  // yet a market landing still changes which recommendations are drawn.
  const resolved = JSON.stringify([readSetupPath(), readSetupReview(), market, state.devicesReadState]);
  if (resolved === lastNotifiedPath) return;
  lastNotifiedPath = resolved;
  listeners.forEach((listener) => listener());
};

export const onSetupPathChange = (listener: () => void): void => {
  listeners.add(listener);
};

/**
 * A device list landed, or a device or simulation toggle changed `state`:
 * redraw the path's surfaces if that moved the path.
 */
export const notifySetupPathChange = (): void => notify();

subscribeToHomeScope(notifySetupPathChange);
document.addEventListener(SETUP_INTENT_CHANGED, notifySetupPathChange);

export const publishSetupPower = (next: SetupPowerReadings): void => {
  power = { state: 'ready', value: next };
  notify();
};

export const hasReceivedSetupPower = (): boolean => power.state === 'ready' && power.value.state === 'received';

/** A bounded first read failed; preserve a previously trusted value. */
export const publishSetupPowerUnavailable = (): void => {
  if (power.state === 'ready') return;
  power = { state: 'unavailable' };
  notify();
};

export const publishSetupPeakHoursTariffAvailable = (available: boolean): void => {
  if (peakHoursTariffAvailable === available) return;
  peakHoursTariffAvailable = available;
  notify();
};

export const publishSwedishCatalogueUnavailable = (unavailable: boolean): void => {
  if (swedishCatalogueUnavailable === unavailable) return;
  swedishCatalogueUnavailable = unavailable;
  notify();
};

export const publishSetupPrices = (next: SetupPriceUse): void => {
  prices = { state: 'ready', value: next };
  notify();
};

/** A bounded first read failed; preserve a previously trusted value. */
export const publishSetupPricesUnavailable = (): void => {
  if (prices.state === 'ready') return;
  prices = { state: 'unavailable' };
  notify();
};

// The saved-plan owner publishes here, so the facts module stays a leaf.
export const publishSetupBatteryPlans = (configs: ContinuousBatteryPlanConfigs): void => {
  batteryPlans = { state: 'ready', value: configs };
  notify();
};

export const publishSetupBatteryPlansUnavailable = (): void => {
  if (batteryPlans.state === 'ready') return;
  batteryPlans = { state: 'unavailable' };
  notify();
};

export const publishSetupMarket = (next: SettingsUiHubMarketRead): void => {
  market = next;
  notify();
};

/**
 * The home is in Belgium and holds an HOURLY average (`isBelgianHourly`). `false`
 * until the hard cap has been read: nothing is asked of the owner on a guess.
 */
export const isBelgianHomeOnHourlyPeriod = (): boolean => (
  hardCap.state === 'ready' && isBelgianHourlySetup(market, hardCap.value)
);

/**
 * A fresh home can go straight to prices. PELS manages a home battery by
 * itself, so a managed battery is not a sign that the owner has set PELS up.
 */
export const canStartPriceOnlyDuringSetup = (): boolean => (
  state.dryRun && state.devicesLoaded && power.state === 'ready' && power.value.state === 'never'
  && !state.latestDevices.some(({ id }) => resolveManagedState(id) && !isHomeBatteryDeviceId(id))
  && hardCap.state === 'ready' && (hardCap.value.state === 'unset' || hardCap.value.state === 'disabled')
  && mainFuse?.kind === 'off' && prices.state === 'ready' && prices.value.budgetEnabled === false
);

export const readSetupMarket = (): SettingsUiHubMarketRead => market;

export const publishSetupMainFuse = (fuse: MainFuse): void => {
  mainFuse = fuse;
  notify();
};

/** The unit the owner picked for Main fuse, read or just chosen. */
export const publishSetupMainFuseUnit = (unit: MainFuseEntryUnit): void => {
  chosenMainFuseUnit = unit;
  notify();
};

/** The unit the owner picked for Main fuse, or `null` while they have not. */
export const readChosenMainFuseUnit = (): MainFuseEntryUnit | null => chosenMainFuseUnit;

/** The unit the fuse is entered and named in (`resolveMainFuseFormUnit`). */
export const readMainFuseFormUnit = (): MainFuseEntryUnit => resolveMainFuseFormUnit(chosenMainFuseUnit, market);

/**
 * `configured` is the capacity owner's verdict from the SDK settings key list,
 * not an inference from a nullable value in the browser. `running` is the
 * independently resolved scalar block the app is actually enforcing, with the
 * owner's own grid import limit: Main fuse is its own fact (`publishSetupMainFuse`).
 */
export const publishSetupHardCapRead = (
  configured: boolean,
  running: CapacityScalarSettings,
): void => {
  hardCap = { state: 'ready', value: resolveSetupLimits(configured, running) };
  notify();
};

export const readUnchosenSetupHardCap = (): Extract<SetupCapacityLimit, { state: 'unset' }> | null => (
  hardCap.state === 'ready' && hardCap.value.state === 'unset' ? hardCap.value : null
);

const resolveSetupCapacity = (
  configured: boolean, running: CapacityScalarSettings,
): SetupCapacityLimit => {
  const { limitKw, marginKw, periodMinutes, capacityTariff } = running;
  const limit: SetupCapacityLimit = configured
    ? { state: 'saved', limitKw, marginKw, periodMinutes }
    : { state: 'unset', runningLimitKw: limitKw, periodMinutes };
  return capacityTariff ? { ...limit, peakHoursTargetKw: peakHoursTargetKw(limitKw, capacityTariff) } : limit;
};

const resolveSetupLimits = (
  configured: boolean, running: CapacityScalarSettings,
): SetupHardCap => {
  const capacity = running.capacityEnabled ? resolveSetupCapacity(configured, running) : null;
  if (running.gridImportLimitKw !== null) return {
    state: 'grid',
    limitKw: running.gridImportLimitKw,
    capacity: capacity ?? { state: 'off' },
  };
  return capacity ?? { state: 'disabled' };
};

/**
 * Whether a grid import limit, Capacity limit or Main fuse is in force, or
 * `null` until the running limits have been read. Main fuse alone sets a
 * whole-home ceiling the planner holds, so it counts as a limit.
 */
export const readSetupLimitsInForce = (): boolean | null => {
  if (isMainPriceOnly()) return false;
  if (mainFuse?.kind === 'on') return true;
  if (hardCap.state === 'ready' && hardCap.value.state !== 'disabled') return true;
  return hardCap.state === 'ready' && mainFuse !== null ? false : null;
};

/** The accepted active peak-hours policy, independent of grid and fuse limits. */
export const hasActivePeakHoursTarget = (): boolean => (
  !isMainPriceOnly() && hardCap.state === 'ready'
    && resolveSetupCapacityLimit(hardCap.value)?.peakHoursTargetKw !== undefined
);

/** Respond to prices, or `null` until the price settings have been read. */
export const readSetupRespondsToPrices = (): boolean | null => (
  prices.state === 'ready' ? prices.value.respondToPrices : null
);

/** A bounded first read failed; preserve a previously trusted value. */
export const publishSetupHardCapUnavailable = (): void => {
  if (hardCap.state === 'ready') return;
  hardCap = { state: 'unavailable' };
  notify();
};

export type SetupPathRead =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | SetupPathState;

/**
 * The Prices step applies once something uses prices: a managed device with
 * Price-based control on or a Smart task, or a daily budget that shapes toward
 * cheaper hours, all behind Respond to prices. Continuous battery plans use
 * prices independently of that switch. A read that failed asks for
 * nothing: the step is never judged on a guess.
 */
const usesPrices = (deviceId: string): boolean => {
  const device = state.latestDevices.find((candidate) => candidate.id === deviceId);
  const priceControlled = state.priceOptimizationSettings[deviceId]?.enabled === true;
  return (priceControlled && supportsTemperatureAdjustments(device ?? null)) || hasActiveDeadlineObjective(deviceId);
};

const resolveSetupPrices = (managedIds: readonly string[]): SetupPrices => {
  if (prices.state !== 'ready') return { state: 'unread' };
  const { respondToPrices, budgetShapesByPrice, status, source, swedishSummary } = prices.value;
  const configs = batteryPlans.state === 'ready' ? batteryPlans.value : null;
  const batteryUsesPrices = managedIds.some((id) => isHomeBatteryDeviceId(id)
    && isSetupDeviceLimitable(id) && configs?.[id]?.enabled === true);
  const used = batteryUsesPrices || (respondToPrices && (budgetShapesByPrice || managedIds.some(usesPrices)));
  if (!used) {
    if (swedishSummary) return { state: 'unused', summary: swedishSummary };
    if (source.basis.kind === 'hub_location' && source.basis.country === 'SE') {
      return { state: 'unused', summary: 'Choose prices and your Swedish grid tariff' };
    }
    if (market.state === 'resolved' && market.country === 'SE' && source.basis.kind === 'chosen') {
      return { state: 'unused', summary: SOURCE_NAMES[source.scheme].short };
    }
    return { state: 'unused' };
  }
  const summary = swedishSummary && status.state === 'open' ? `${swedishSummary}. ${status.summary}` : status.summary;
  return { state: 'used', complete: status.state === 'complete', summary };
};

/**
 * Whether PELS may turn this managed device down. A home battery counts by its
 * own gate (absent = on) and only while PELS can drive it; a load by its
 * Power-limit control switch.
 */
export const isSetupDeviceLimitable = (deviceId: string): boolean => {
  if (!isHomeBatteryDeviceId(deviceId)) return state.controllableMap[deviceId] === true;
  const device = state.latestDevices.find((candidate) => candidate.id === deviceId);
  return device?.batteryControl === 'drivable' && resolveBatteryPowerLimitOn(deviceId);
};

/**
 * Whether this managed device gives PELS something to do. A battery PELS can
 * only watch is managed by default so PELS reads it, but a home with only that
 * battery has still to choose a device PELS can act on.
 */
const isSetupDeviceActionable = (deviceId: string): boolean => {
  if (!isHomeBatteryDeviceId(deviceId)) return true;
  const device = state.latestDevices.find((candidate) => candidate.id === deviceId);
  return device?.batteryControl === 'drivable';
};

/**
 * EV chargers PELS could run that the owner left unmanaged, while the home is
 * still simulating and the only actionable managed devices are home batteries
 * (managed by default, so not the owner's choice); 0 once the owner has chosen
 * any other device. A home already running live is set up: leaving its charger
 * unmanaged is the owner's choice, so its setup path does not reopen.
 */
const countUnchosenBesideBattery = (knownIds: ReadonlySet<string>, actionableIds: readonly string[]): number => {
  if (!state.dryRun || actionableIds.length === 0 || !actionableIds.every(isHomeBatteryDeviceId)) return 0;
  return state.latestDevices.filter((device) => knownIds.has(device.id) && device.isEvCharger === true
    && !resolveManagedState(device.id) && resolveDeviceManageability(device).canManage).length;
};

const readSwedishSetup = ({ source, status }: SetupPriceUse): SetupPathFacts['swedishPriceSetup'] => {
  if (source.scheme === 'sweden') return status.state === 'complete' ? 'configured' : 'incomplete';
  return source.basis.kind === 'hub_location' && source.basis.country === 'SE' ? 'offered' : 'not_applicable';
};

/** `loading` until every fact has arrived once, so no step is judged on a guess. */
const readSetupFacts = (): SetupFactsRead<SetupPathFacts> => {
  const membership = readHomeMembership();
  const roster = state.deferredObjectiveSettingsReadState;
  if (state.devicesReadState === 'unavailable' || roster === 'unavailable') return { state: 'unavailable' };
  if (power.state === 'loading' || hardCap.state === 'loading' || prices.state === 'loading'
    || !state.devicesLoaded || membership.state === 'loading' || roster === 'loading') return { state: 'loading' };
  if (power.state === 'unavailable' || hardCap.state === 'unavailable'
    || membership.state === 'unavailable') return { state: 'unavailable' };
  const knownIds = new Set(state.latestDevices
    .filter((device) => (membership.membershipByDeviceId[device.id] ?? MAIN_HOME_ID) === MAIN_HOME_ID)
    .map((device) => device.id));
  const managedIds = [...knownIds].filter(resolveManagedState);
  // An unread battery plan must not let Review offer activation without its Prices step.
  const limitableIds = managedIds.filter(isSetupDeviceLimitable);
  if (batteryPlans.state !== 'ready' && limitableIds.some(isHomeBatteryDeviceId)) return { state: batteryPlans.state };
  const actionableIds = managedIds.filter(isSetupDeviceActionable);
  return { state: 'ready', value: {
    power: power.value,
    hardCap: hardCap.value,
    mainFuse,
    mainFuseUnit: readMainFuseFormUnit(),
    market,
    actionableDeviceCount: actionableIds.length,
    unchosenBesideBatteryCount: countUnchosenBesideBattery(knownIds, actionableIds),
    limitableDeviceCount: limitableIds.length,
    simulating: state.dryRun,
    prices: resolveSetupPrices(managedIds),
    swedishPriceSetup: prices.state === 'ready' ? readSwedishSetup(prices.value) : 'not_applicable',
    swedishCatalogueUnavailable,
    peakHoursTariffAvailable,
    peakPowerGoal: readSetupIntent() === 'quarter-hour',
  } };
};

export const readSetupPriceBatteryConfig = (id: string) => (
  batteryPlans.state === 'ready' ? batteryPlans.value[id] : undefined
);

const followsSolarSurplus = (device: SettingsUiDeviceListItem): boolean => (
  resolveSurplusControlAvailable() && state.priceOptimizationSettings[device.id]?.surplusWilling === true
);

export const hasEnrolledPriceJob = (
  device: SettingsUiDeviceListItem, job: 'temperature' | 'task' | 'solar',
): boolean => {
  if (job === 'task') return hasActiveDeadlineObjective(device.id);
  if (job === 'solar') return followsSolarSurplus(device);
  const respondsToPrices = readSetupRespondsToPrices() === true
    && state.priceOptimizationSettings[device.id]?.enabled === true;
  return (respondsToPrices || followsSolarSurplus(device)) && supportsTemperatureAdjustments(device);
};

export const isPriceOnlySetupJob = (device: SettingsUiDeviceListItem): boolean => {
  if (isHomeBatteryDeviceId(device.id)) {
    return device.batteryControl === 'drivable'
      && hasBatteryPriceJob(readSetupPriceBatteryConfig(device.id)?.priceOnly, Date.now());
  }
  return (['temperature', 'task', 'solar'] as const).some((job) => hasEnrolledPriceJob(device, job));
};

/**
 * PELS manages a home battery by itself, so while setup is open a managed
 * battery without a price plan does not finish the Devices step when the home
 * has other devices to choose from.
 */
const awaitsPriceOnlyDeviceChoice = (managed: readonly SettingsUiDeviceListItem[]): boolean => (
  state.dryRun && managed.every(({ id }) => isHomeBatteryDeviceId(id)) && !managed.some(isPriceOnlySetupJob)
    && state.latestDevices.some((device) => !isHomeBatteryDeviceId(device.id)
      && !resolveManagedState(device.id) && resolveDeviceManageability(device).canManage)
);

const readMeteredSetupSteps = (): SetupFactsRead<ReturnType<typeof resolveSetupSteps>> => {
  const facts = readSetupFacts();
  if (facts.state !== 'ready') return facts;
  const path = resolveSetupSteps(facts.value);
  if (readMainOperatingMode()?.mode === 'metered' && facts.value.power.state === 'never') {
    path.offersPriceOnly = canStartPriceOnlyDuringSetup() ? 'new' : 'review';
  }
  return { state: 'ready', value: path };
};

const readSetupSteps = (): SetupFactsRead<ReturnType<typeof resolveSetupSteps>> => {
  if (!isMainPriceOnly()) return readMeteredSetupSteps();
  const membership = readHomeMembership();
  if (membership.state !== 'resolved') return { state: membership.state };
  if (prices.state !== 'ready') return { state: prices.state };
  if (state.devicesReadState === 'unavailable' || state.deferredObjectiveSettingsReadState === 'unavailable') {
    return { state: 'unavailable' };
  }
  if (!state.devicesLoaded || state.deferredObjectiveSettingsReadState === 'loading') return { state: 'loading' };
  const managed = state.latestDevices.filter((device) => resolveManagedState(device.id)
    && (membership.membershipByDeviceId[device.id] ?? MAIN_HOME_ID) === MAIN_HOME_ID
    && isSetupDeviceActionable(device.id));
  if (batteryPlans.state !== 'ready' && managed.some((device) => isHomeBatteryDeviceId(device.id))) {
    return { state: batteryPlans.state };
  }
  const jobs = managed.filter(isPriceOnlySetupJob);
  const { status, priceTimeline } = prices.value;
  const priceStatus = status.state === 'complete' && !currentPricePeriod(priceTimeline, Date.now())
    ? { state: 'open' as const, summary: 'Waiting for a price for the current period.' } : status;
  const chosenCount = awaitsPriceOnlyDeviceChoice(managed) ? 0 : managed.length;
  return { state: 'ready', value: resolvePriceOnlySetupSteps(priceStatus, chosenCount, jobs.length, state.dryRun) };
};

export const readSetupPath = (): SetupPathRead => {
  const read = readSetupSteps();
  if (read.state !== 'ready') return read;
  return read.value.steps.some((step) => step.status === 'next')
    ? { state: 'open', path: read.value } : { state: 'complete' };
};

export const readSetupReview = () => {
  const read = readSetupSteps();
  return read.state === 'ready' ? read.value : null;
};

// While the setup path is open, the card stands in for two global banners.
// Single-home only (`knownSingleHome`: the roster has been read and holds no
// meter areas): once areas exist the banners also speak for them, the Overview
// can be showing an area with no card on it, and an area's devices are not this
// path's to count. An unread roster is not "no areas".
const SETUP_PATH_PANELS: ReadonlySet<string> = new Set(['overview', 'recommendations']);

const readOpenPath = (knownSingleHome: boolean): SetupPathState => {
  if (!knownSingleHome) return { state: 'complete' };
  const read = readSetupPath();
  return read.state === 'open' ? read : { state: 'complete' };
};

const isCardOnScreen = (): boolean => SETUP_PATH_PANELS.has(state.activePanel);

// The simulation banner stands down in two cases.
//
// Nothing managed, on every panel: there is no device for simulation to hold
// still. Setup leads to review once the essential settings are ready.
//
// On a panel that shows the path card: the card carries its own simulation
// note a few pixels below. Same reasoning as the Simulation page, where the
// page's own toggle is the single control.
//
// Once the path closes the banner is the whole surface again — a configured
// home left simulating is exactly what it is for.
export const isSimulationCarriedBySetupPath = (knownSingleHome: boolean): boolean => {
  const path = readOpenPath(knownSingleHome);
  if (path.state === 'complete') return false;
  return isCardOnScreen() || isSetupStepOpen(path, 'devices');
};

// Before the first reading, the path card and guided meter step carry the
// same remedy as the banner. Show it once. Stopped readings still use the
// banner: that is an alert about a previously working meter.
export const isNoReadingsCarriedBySetupPath = (knownSingleHome: boolean): boolean => {
  const step = currentSetupJourney();
  const powerStepVisible = state.activePanel === 'limits'
    && (step === 'power' || (step === 'hardCap' && !hasReceivedSetupPower()));
  return (isCardOnScreen() || powerStepVisible) && isSetupStepOpen(readOpenPath(knownSingleHome), 'power');
};
