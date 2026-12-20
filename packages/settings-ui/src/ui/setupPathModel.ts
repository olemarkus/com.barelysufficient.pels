import type { CapacityPeriodMinutes, MainFuse } from '../../../contracts/src/capacitySettings.ts';
import type { SettingsUiHubMarketRead } from '../../../contracts/src/settingsUi/webApp.ts';
import { formatMainFuseSize, type MainFuseEntryUnit } from './mainFuseKva.ts';

/**
 * The first-run setup path: what must be true before PELS manages a home's
 * devices, in the order a new owner meets it.
 *
 * It is state, not a tour. Each step is judged from what the app already holds,
 * so the path never claims progress the owner did not make and never asks for a
 * step that is already done. A returning owner who unmanages their last device
 * gets the Devices step back; nothing is remembered about having "finished".
 *
 * The four stages stay visible from the start: meter, devices, limits, prices.
 * Limits and prices depend on the devices chosen. Once that choice is known,
 * an unused stage completes without asking for settings that do not apply.
 * Limits still name the running default until the owner saves a choice.
 * Prices remain open while a source or Norway setting in use is unchosen.
 *
 * Priority is automatic; an optional page offers the order before review.
 *
 * Simulation is not a completion requirement. The explicit review surface
 * offers activation; a configured home may remain simulating indefinitely.
 *
 * Settings-UI-owned on purpose: the runtime has no use for it, so it lives
 * beside its one consumer rather than in shared-domain.
 */

export type SetupStepId = 'power' | 'hardCap' | 'devices' | 'prices' | 'goals';

/** `next` is the first step still open; every later open step is `later`. */
type SetupStepStatus = 'done' | 'next' | 'later' | 'unchecked';

export type SetupStep = {
  id: SetupStepId;
  status: SetupStepStatus;
  /** A noun that stays put across states, so the list reads the same every visit. */
  title: string;
  /** The step's current fact, or what doing it achieves while it is open. */
  detail: string;
  /** Settings panel the row opens, with the field it promises where one exists. */
  target: { panel: string; anchor?: string };
};

/**
 * The persisted hard cap, or the fact that none has been saved. The app runs on
 * a built-in 10 kW until the owner saves their own, and never writes that value
 * back, so an absent key is a true "not chosen yet".
 */
export type SetupCapacityLimit = (
  | { state: 'unset'; runningLimitKw: number; periodMinutes: CapacityPeriodMinutes }
  | { state: 'saved'; limitKw: number; marginKw: number; periodMinutes: CapacityPeriodMinutes }
) & { peakHoursTargetKw?: number };

/**
 * The limits step's fact. With a grid import limit on, the capacity limit is
 * either running alongside it or switched `off`; with both off the owner has
 * explicitly chosen no limit (`disabled`).
 */
export type SetupHardCap =
  | SetupCapacityLimit
  | { state: 'grid'; limitKw: number; capacity: SetupCapacityLimit | { state: 'off' } }
  | { state: 'disabled' };

/**
 * Whether a whole-home reading has ever arrived. While none has, `remedy` is the
 * no-readings banner's own sentence for this home's power source: the step
 * stands in for that banner where the card is on screen, so it must say exactly
 * what the banner would have.
 */
export type SetupPowerReadings =
  | { state: 'received' }
  | { state: 'never'; remedy: string };

/**
 * Whether anything in the home uses prices and, when something does, how far
 * the owner has set them up (`priceSetupStatus.ts`).
 */
export type SetupPrices =
  | { state: 'unused'; summary?: string }
  | { state: 'unread' }
  | { state: 'used'; complete: boolean; summary: string };

/** What the settings UI knows about how far setup has come, for the Main home. */
export type SetupPathFacts = {
  power: SetupPowerReadings;
  hardCap: SetupHardCap;
  /** The saved fuse, or null until it is read. */
  mainFuse: MainFuse | null;
  /** The unit the owner enters the fuse in (`resolveMainFuseFormUnit`), which names its size. */
  mainFuseUnit: MainFuseEntryUnit;
  /**
   * Managed devices PELS can act on: every managed load, and a home battery
   * only while PELS can drive it. A battery PELS can only watch stays managed
   * but does not finish the Devices step on its own.
   */
  actionableDeviceCount: number;
  /**
   * EV chargers PELS could run that the owner has not managed, counted only
   * while the home is simulating and every actionable managed device is a home
   * battery. PELS manages a battery by itself, so that battery is not the
   * owner's choice: the Devices step stays open while a charger waits unchosen.
   */
  unchosenBesideBatteryCount: number;
  /** Managed devices that also have Limit on: the ones PELS may actually turn down. */
  limitableDeviceCount: number;
  simulating: boolean;
  prices: SetupPrices;
  swedishPriceSetup: 'not_applicable' | 'offered' | 'incomplete' | 'configured';
  swedishCatalogueUnavailable: boolean;
  peakPowerGoal?: boolean;
  peakHoursTariffAvailable?: boolean;
  /**
   * Where the hub is, from geography alone (never its language). `unavailable`
   * draws the market-neutral copy, which is always correct; a resolved market
   * only ever sharpens it.
   */
  market: SettingsUiHubMarketRead;
};

export type SetupPath = {
  steps: readonly SetupStep[];
  doneCount: number;
  priceOnly?: true;
  offersPriceOnly?: 'new' | 'review';
  offersEvCharger: boolean;
  offersMainFuse: boolean;
  /**
   * The Main fuse offer follows the Limits step's own detail (peak hours, or
   * a limit already in force) rather than standing alone in its place.
   */
  mainFuseOfferBesideLimit?: true;
  offersPeakHours?: true;
  offersSwedishPrices?: 'source' | 'peakHours';
  swedishCatalogueUnavailable?: true;
  offersSwedishManualTarget?: true;
  pricesBeforeLimits?: true;
  lede: string;
  /** Whether the path should name the simulation posture below its steps. */
  simulating: boolean;
};

export type SetupPathState =
  | { state: 'complete' }
  | { state: 'open'; path: SetupPath };

type SetupPathVisibility = SetupPathState | { state: 'loading' };

const formatKw = (value: number): string => `${Number(value.toFixed(1))} kW`;

const countDevices = (count: number): string => (count === 1 ? '1 device' : `${count} devices`);

const resolvePowerDetail = (power: SetupPowerReadings): string => (
  // A reading that has gone quiet is the no-readings banner's job; the meter was
  // connected once, and that is all this step asks.
  power.state === 'received' ? 'Meter connected' : power.remedy
);

// The same words as the Capacity period options on Limits & safety, so the
// owner can find the setting the row is describing.
const formatPeriod = (periodMinutes: CapacityPeriodMinutes): string => (
  periodMinutes === 15 ? '15-minute average' : 'hourly average'
);

// Flanders bills the 15-minute peak; Wallonia and Brussels have no such tariff,
// and a country code cannot tell them apart. So this names Flanders and leaves
// the rest of Belgium alone, rather than telling a Walloon to change a setting
// that does not apply to them.
export const isBelgianHourly = (
  market: SettingsUiHubMarketRead,
  periodMinutes: CapacityPeriodMinutes,
): boolean => market.state === 'resolved' && market.country === 'BE' && periodMinutes === 60;

/** The capacity limit in force, whether alone or beside a grid import limit. */
export const resolveSetupCapacityLimit = (hardCap: SetupHardCap): SetupCapacityLimit | null => {
  if (hardCap.state === 'disabled') return null;
  if (hardCap.state !== 'grid') return hardCap;
  return hardCap.capacity.state === 'off' ? null : hardCap.capacity;
};

const formatCapacityDetail = (capacity: SetupCapacityLimit): string => {
  if (capacity.peakHoursTargetKw !== undefined) {
    const outsideKw = capacity.state === 'saved' ? capacity.limitKw : capacity.runningLimitKw;
    const peak = formatKw(capacity.peakHoursTargetKw);
    const margin = capacity.state === 'saved' ? ` · ${formatKw(capacity.marginKw)} safety margin` : '';
    return `Peak demand target · ${peak} during peak hours · ${formatKw(outsideKw)} outside peak hours`
      + ` · hourly averages${margin}`;
  }
  const period = formatPeriod(capacity.periodMinutes);
  return capacity.state === 'saved'
    ? `Peak demand target · ${formatKw(capacity.limitKw)} ${period}, ${formatKw(capacity.marginKw)} safety margin`
    : `Peak demand target · ${formatKw(capacity.runningLimitKw)} ${period} until you set yours`;
};

const formatLimitsSummary = (hardCap: SetupHardCap): string => {
  if (hardCap.state === 'disabled') return 'Power limits off';
  if (hardCap.state !== 'grid') return formatCapacityDetail(hardCap);
  const grid = `${formatKw(hardCap.limitKw)} grid import limit`;
  return hardCap.capacity.state === 'off' ? grid : `${grid}, ${formatCapacityDetail(hardCap.capacity)}`;
};

// Main fuse is a limit of its own beside the two `SetupHardCap` holds, so the
// fact names it with them, by its size (`formatMainFuseSize`).
const formatLimitsFact = (facts: SetupPathFacts): string => {
  if (facts.mainFuse?.kind !== 'on') return formatLimitsSummary(facts.hardCap);
  const size = formatMainFuseSize(facts.mainFuse, facts.mainFuseUnit);
  // The fuse leads so it never reads as a field of the limit before it.
  return facts.hardCap.state === 'disabled'
    ? `Main fuse ${size}` : `Main fuse ${size}, ${formatLimitsSummary(facts.hardCap)}`;
};

/** A Belgian home whose capacity limit, in force, runs on the hourly average. */
export const isBelgianHourlySetup = (market: SettingsUiHubMarketRead, hardCap: SetupHardCap): boolean => {
  const capacity = resolveSetupCapacityLimit(hardCap);
  return capacity !== null && capacity.peakHoursTargetKw === undefined
    && isBelgianHourly(market, capacity.periodMinutes);
};

// Ask about measured peaks: connection-capacity charges use similar names.
const MEASURED_PEAK_QUESTION = 'Charged for your highest hourly or 15-minute average grid import? '
  + 'Set a target for your tariff, or turn off Peak demand target.';

// Outside Norway and Belgium a new install starts with Capacity limit off, and
// whether the home pays for its peaks depends on the grid company, so the step
// says how to turn it on. In Norway and Belgium it starts on: a home there with
// it off turned it off itself.
const MEASURED_PEAK_OFFER = 'Charged for your highest hourly or 15-minute average grid import? '
  + 'Turn on Peak demand target and choose a value for your tariff.';

// Main fuse protection works without a peak demand target, so a home that
// starts with the target off is offered the fuse. Many homes there pay by fuse
// size rather than measured peaks. The Dutch Overview names the same next step
// in these words.
export const MAIN_FUSE_OFFER = 'Set your main fuse so PELS can keep charging and heating from tripping it.';

// The optional Limits visit, in every market, leads with what the fuse saves the owner from.
const OPTIONAL_MAIN_FUSE_OFFER = 'Set your main fuse so PELS can keep charging and heating at the same time '
  + 'from tripping it. PELS lowers or pauses managed devices to stay under it.';

// Beside peak hours or a limit in force the fuse offer follows the step's detail.
const OPTIONAL_MAIN_FUSE_BESIDE_LIMIT = 'You can also set your main fuse so PELS keeps your home under it '
  + 'by lowering or pausing managed devices.';

// Dutch and French homes are offered Main fuse in place of a grid import limit
// (owner ruling for the Netherlands): what the connection carries, or the power
// the contract subscribes, is the limit they think in. They get the same fuse
// offer as everyone; each market says why measured peaks do not apply there,
// and France adds that its contracts state the fuse as a subscribed power.
type ConnectionChargeCopy = { tariff: string; fuseNote?: string };
const CONNECTION_CHARGE_COPY: Readonly<Record<string, ConnectionChargeCopy>> = {
  NL: {
    tariff: 'Dutch household grid charges depend on connection size, not measured peaks. '
      + 'You can turn off Peak demand target and still use prices and solar.',
  },
  FR: {
    tariff: 'French household grid charges depend on your subscribed power, not measured peaks. '
      + 'You can turn off Peak demand target and still use prices and solar.',
    fuseNote: 'Enter it as your subscribed power in kVA.',
  },
};

const startsWithCapacityOff = (market: SettingsUiHubMarketRead): boolean => (
  market.state === 'resolved' && market.country !== 'NO' && market.country !== 'BE'
);

const connectionChargeCopy = (market: SettingsUiHubMarketRead): ConnectionChargeCopy | null => (
  market.state === 'resolved' ? CONNECTION_CHARGE_COPY[market.country] ?? null : null
);

/**
 * A market whose Limits step says household grid charges follow the connection
 * or subscribed power, not measured peaks: the Netherlands and France. Main fuse
 * is offered wherever Peak demand target starts off; this decides only that
 * copy and what goes with it (the step opens on the Main fuse switch and offers
 * turning Peak demand target off rather than keeping the running target).
 */
export const hasConnectionChargeCopy = (market: SettingsUiHubMarketRead): boolean => (
  connectionChargeCopy(market) !== null
);

const withFuseNote = (offer: string, copy: ConnectionChargeCopy | null): string => (
  copy?.fuseNote === undefined ? offer : `${offer} ${copy.fuseNote}`
);

/** The lead of the optional Main fuse visit (`SetupPath.offersMainFuse`) for this market and path. */
export const resolveOptionalMainFuseOffer = (market: SettingsUiHubMarketRead, path: SetupPath): string => {
  const lead = path.mainFuseOfferBesideLimit ? OPTIONAL_MAIN_FUSE_BESIDE_LIMIT : OPTIONAL_MAIN_FUSE_OFFER;
  return withFuseNote(lead, connectionChargeCopy(market));
};

// What an unchosen cap adds after the running default. Every Norwegian household
// pays for its measured hourly peaks, so asking would only make the owner answer
// the same yes; the step names the running default and stops. Dutch and French
// bills charge by connection or subscription size, so those markets get the
// distinction spelled out. Everywhere else the answer depends on the grid company.
const resolveUnsetCapacityGuidance = (market: SettingsUiHubMarketRead): string | null => {
  if (market.state !== 'resolved') return MEASURED_PEAK_QUESTION;
  if (market.country === 'NO') return null;
  const copy = connectionChargeCopy(market);
  return copy ? `${withFuseNote(MAIN_FUSE_OFFER, copy)} ${copy.tariff}` : MEASURED_PEAK_QUESTION;
};

const resolveHardCapDetail = (facts: SetupPathFacts): string => {
  const { hardCap, market } = facts;
  // Only while the step is open: beside a grid import limit the step is done.
  if (hardCap.state === 'unset') {
    const guidance = resolveUnsetCapacityGuidance(market);
    const running = formatCapacityDetail(hardCap);
    return guidance === null ? running : `${running}. ${guidance}`;
  }
  if (hardCap.state !== 'disabled' || facts.mainFuse?.kind === 'on') return formatLimitsFact(facts);
  // A fresh install outside Norway and Belgium has both limits off, so the offer belongs here too.
  const copy = connectionChargeCopy(market);
  if (copy) return `${formatLimitsSummary(hardCap)}. ${withFuseNote(MAIN_FUSE_OFFER, copy)}`;
  if (startsWithCapacityOff(market)) {
    return `${formatLimitsSummary(hardCap)}. ${MAIN_FUSE_OFFER} ${MEASURED_PEAK_OFFER}`;
  }
  return formatLimitsSummary(hardCap);
};

const BATTERY_ONLY_DEVICES_DETAIL = 'Your home battery is managed. You can also choose an EV charger.';

// A fact, never an instruction. Devices that cannot be limited (no power
// reading) or that the owner chose not to limit are a finished choice; telling
// that owner to go turn Limit on asks for something they did not come for.
const resolveDevicesDetail = (facts: SetupPathFacts): string => {
  if (facts.actionableDeviceCount === 0) return 'Choose one device to start';
  if (facts.unchosenBesideBatteryCount > 0) return BATTERY_ONLY_DEVICES_DETAIL;
  return facts.limitableDeviceCount > 0
    ? `${countDevices(facts.limitableDeviceCount)} PELS may limit`
    : `${countDevices(facts.actionableDeviceCount)} managed`;
};

const offersPeakHours = (facts: SetupPathFacts): true | undefined => (
  facts.peakHoursTariffAvailable === true && facts.power.state === 'received'
    && facts.simulating && facts.limitableDeviceCount > 0
    ? true : undefined
);

const resolveLimitsStageDetail = (facts: SetupPathFacts): string => {
  if (resolveSetupCapacityLimit(facts.hardCap)?.peakHoursTargetKw !== undefined)
    return formatLimitsFact(facts);
  if (facts.actionableDeviceCount === 0) return 'Depends on the devices you choose';
  if (facts.limitableDeviceCount === 0) return 'Not needed for your devices';
  if (offersPeakHours(facts)) {
    const action = resolveSetupCapacityLimit(facts.hardCap) === null ? 'turn on Peak demand target, then set' : 'set';
    return `${formatLimitsFact(facts)}. Your tariff has peak hours. You can ${action}`
      + ' a target for peak hours and one for outside peak hours.';
  }
  return resolveHardCapDetail(facts);
};

const resolvePricesStageDetail = (facts: SetupPathFacts): string => {
  if (facts.actionableDeviceCount === 0) return 'Depends on the devices you choose';
  if (facts.prices.state === 'used') return facts.prices.summary;
  if (facts.prices.state === 'unread') return 'Price settings could not be read. Check Electricity prices.';
  return facts.prices.summary ?? 'Not needed for your devices';
};

const resolvePricesStageStatus = (facts: SetupPathFacts): SetupStepStatus => {
  if (facts.actionableDeviceCount === 0) return 'later';
  if (facts.prices.state === 'unread') return 'unchecked';
  return facts.prices.state === 'unused' || facts.prices.complete ? 'done' : 'later';
};

export const nextSetupStep = (path: SetupPath): SetupStep | undefined => (
  path.steps.find((step) => step.status === 'next')
);

const optionalSwedishPriceVisit = (facts: SetupPathFacts): SetupPath['offersSwedishPrices'] => {
  if (facts.swedishPriceSetup !== 'offered' && facts.swedishPriceSetup !== 'incomplete') return undefined;
  if (!facts.simulating || facts.actionableDeviceCount === 0 || facts.power.state !== 'received') return undefined;
  const peakTarget = resolveSetupCapacityLimit(facts.hardCap)?.peakHoursTargetKw;
  return facts.peakPowerGoal && facts.limitableDeviceCount > 0 && peakTarget === undefined ? 'peakHours' : 'source';
};

const swedishVisits = (facts: SetupPathFacts) => {
  const inSweden = facts.market.state === 'resolved' && facts.market.country === 'SE';
  const usesSwedishPrices = facts.swedishPriceSetup === 'configured' || facts.swedishPriceSetup === 'incomplete';
  const hasLimitableDevices = facts.limitableDeviceCount > 0 && facts.power.state === 'received';
  const canSetManualTarget = inSweden && facts.simulating && hasLimitableDevices
    && resolveSetupCapacityLimit(facts.hardCap) === null;
  return {
    pricesBeforeLimits: inSweden || usesSwedishPrices || facts.swedishPriceSetup === 'offered' ? true : undefined,
    offersSwedishPrices: optionalSwedishPriceVisit(facts),
    offersSwedishManualTarget: canSetManualTarget ? true : undefined,
    swedishCatalogueUnavailable: facts.swedishCatalogueUnavailable ? true : undefined,
  } as const;
};

/** Keep the resolved steps available for the explicit review, even after setup closes. */
export const resolveSetupSteps = (facts: SetupPathFacts): SetupPath => {
  const devicesChosen = facts.actionableDeviceCount > 0;
  const hardCapApplies = facts.limitableDeviceCount > 0;
  const steps: [SetupStep, SetupStep, SetupStep, SetupStep] = [
    {
      id: 'power',
      status: facts.power.state === 'received' ? 'done' : 'later',
      title: 'Power meter',
      detail: resolvePowerDetail(facts.power),
      target: { panel: 'limits', anchor: '#settings-power-source' },
    },
    {
      id: 'devices',
      status: devicesChosen ? 'done' : 'later',
      title: 'Devices',
      detail: resolveDevicesDetail(facts),
      target: { panel: 'devices' },
    },
    {
      id: 'hardCap',
      status: devicesChosen && (!hardCapApplies || facts.hardCap.state !== 'unset') ? 'done' : 'later',
      title: 'Limits',
      detail: resolveLimitsStageDetail(facts),
      target: hasConnectionChargeCopy(facts.market)
        ? { panel: 'limits', anchor: '#settings-main-fuse-enabled' }
        : { panel: 'limits' },
    },
    {
      id: 'prices',
      status: resolvePricesStageStatus(facts),
      title: 'Prices',
      detail: resolvePricesStageDetail(facts),
      target: { panel: 'electricity-prices', anchor: '#price-source-select' },
    },
  ];

  const visits = swedishVisits(facts);
  const ordered = visits.pricesBeforeLimits ? [steps[0], steps[1], steps[3], steps[2]] : steps;
  const firstOpen = ordered.find((step) => step.status === 'later');
  if (firstOpen) firstOpen.status = 'next';

  return {
    steps: ordered,
    offersEvCharger: facts.unchosenBesideBatteryCount > 0,
    offersPeakHours: offersPeakHours(facts),
    ...visits,
    ...resolveMainFuseOffer(facts),
    doneCount: steps.filter((step) => step.status === 'done').length,
    lede: 'Connect your meter, choose a device, then review your settings.',
    simulating: facts.simulating,
  };
};

// Wherever the peak demand target starts off, Main fuse is the limit a home may
// still need; the Limits page offers it until the fuse is on, also once the
// owner has turned on a target there. A Dutch or French step still open on its
// running target already offers the fuse in its own detail.
const resolveMainFuseOffer = (
  facts: SetupPathFacts,
): Pick<SetupPath, 'offersMainFuse' | 'mainFuseOfferBesideLimit'> => {
  const offersMainFuse = startsWithCapacityOff(facts.market)
    && facts.simulating && facts.limitableDeviceCount > 0 && facts.mainFuse?.kind === 'off'
    && !(facts.hardCap.state === 'unset' && hasConnectionChargeCopy(facts.market));
  if (!offersMainFuse) return { offersMainFuse };
  return offersPeakHours(facts) || facts.hardCap.state !== 'disabled'
    ? { offersMainFuse, mainFuseOfferBesideLimit: true } : { offersMainFuse };
};

/** The meter-independent path starts with prices and requires a real device job before Review. */
export function resolvePriceOnlySetupSteps(
  prices: { state: 'complete' | 'open'; summary: string },
  managedCount: number,
  jobCount: number,
  simulating: boolean,
): SetupPath {
  let goalDetail = simulating
    ? 'Set up Price-based control, a Smart task or a battery plan.' : 'No active price controls.';
  if (jobCount > 0) goalDetail = `${countDevices(jobCount)} set up for prices`;
  const steps: SetupStep[] = [
    { id: 'prices', status: prices.state === 'complete' ? 'done' : 'later',
      title: 'Electricity prices', detail: prices.summary, target: { panel: 'electricity-prices' } },
    { id: 'devices', status: managedCount > 0 ? 'done' : 'later',
      title: 'Devices',
      detail: managedCount > 0 ? `${countDevices(managedCount)} managed` : 'Choose one device to start',
      target: { panel: 'devices' } },
    { id: 'goals', status: jobCount > 0 || !simulating ? 'done' : 'later',
      title: 'Choose what PELS does', detail: goalDetail, target: { panel: 'devices' } },
  ];
  const next = steps.find((step) => step.status === 'later');
  if (next) next.status = 'next';
  return {
    priceOnly: true, simulating, steps, doneCount: steps.filter((step) => step.status === 'done').length,
    offersEvCharger: false, offersMainFuse: false,
    lede: 'Choose your prices and devices, then preview what PELS will do.',
  };
}

export const resolveSetupPath = (facts: SetupPathFacts): SetupPathState => {
  const path = resolveSetupSteps(facts);
  return nextSetupStep(path) ? { state: 'open', path } : { state: 'complete' };
};

/** Whether the path is open AND still waiting on this step. */
export const isSetupStepOpen = (read: SetupPathVisibility, id: SetupStepId): boolean => (
  read.state === 'open' && read.path.steps.some((step) => (
    step.id === id && (step.status === 'next' || step.status === 'later')
  ))
);

/** Completed stages out of the fixed four-stage path. */
export const formatSetupProgress = (path: SetupPath): string => (
  `${path.doneCount} of ${path.steps.length}`
);
