import type { PriceSchemeSetting } from '../../../contracts/src/settingsUi/prices.ts';
import type { SettingsUiHubMarketRead } from '../../../contracts/src/settingsUi/webApp.ts';
import type { RecommendationDismissals, SetupRecommendation } from './recommendationsModel.ts';

/**
 * Optional features appear after first-run setup, using accepted facts from
 * this home. Flemish period advice also appears during setup and shares the
 * same dismissible recommendation on both surfaces.
 */

/** A managed device, reduced to what decides whether a suggestion applies. */
export type AfterSetupDevice = {
  /** Has a temperature target: the only kind Price can act on. */
  temperature: boolean;
  /** Has Limit on, so PELS may command it (solar surplus needs that). */
  limitable: boolean;
  /** Could take a temperature, charging or supported relay energy task. */
  taskCapable: boolean;
  /** A water heater, or a relay that takes an energy task: the overnight water-heater guide is for it. */
  heatsWaterOnTask: boolean;
  /** The owner made an explicit per-device Price choice, including Off. */
  priceConfigured: boolean;
  usesSolarSurplus: boolean;
};

/**
 * Where the home's prices come from, as far as `Choose what PELS does` needs it
 * to name the source and keep an assumed one: `priced` when PELS holds prices
 * from the source in force and nothing but
 * choosing that source is left to set up, and whether the owner chose it;
 * `powerhour_offered` when that source is Homey Energy, assumed, while Power by
 * the Hour has a price device that could price the home instead; `needs_setup`
 * when it holds none yet, or the source still needs settings only the prices
 * page asks for.
 */
export type AfterSetupPriceSource =
  | { kind: 'priced'; scheme: PriceSchemeSetting; chosen: boolean }
  | { kind: 'powerhour_offered' }
  | { kind: 'needs_setup' }
  | { kind: 'sweden_needs_setup'; summary: string }
  | { kind: 'sweden_source_offered' };

export type AfterSetupFacts = {
  setupComplete: boolean;
  /** Managed devices only; their Price and solar flags come from the price settings. */
  devices: readonly AfterSetupDevice[];
  /** Producer-resolved global owner choice; explicit Off leaves Price out of the suggestion. */
  priceOptimizationEnabled: boolean;
  priceSource: AfterSetupPriceSource;
  /**
   * The surplus engine can act on this home's solar (`resolveSurplusControlAvailable`),
   * the same fact that puts solar actions on `Choose what PELS does`: a home with
   * panels but a pool the runtime declines would be offered a toggle that cannot
   * engage. It includes a zero-export home that curtails.
   */
  solarSurplusAvailable: boolean;
  /** Unknown while the task roster is unavailable. */
  smartTaskConfigured: boolean | null;
  /** Where the hub is, from geography alone. `unavailable` = the neutral order. */
  market: SettingsUiHubMarketRead;
  /**
   * A Belgian home holding an HOURLY average. Flanders bills the 15-minute
   * peak; the rest of Belgium has no such tariff, and a country code cannot
   * tell them apart.
   */
  belgianHomeOnHourlyPeriod: boolean;
  /**
   * The home has solar (`resolveHomeExhibitsSolar`) and the published prices
   * hold no export price for any period. `false` until both have been read.
   */
  solarExportUnpriced: boolean;
  /** The owner's daily diagnostics report is off. `false` until the setting has been read. */
  dailyDiagnosticsReportOff: boolean;
};

const VERSION = 1;

/**
 * The one silent way to get capacity control wrong: a Flemish home left on the
 * hourly default protects an average its tariff does not bill. It cannot sit on
 * the setup path, because that step closes the moment a cap is saved, which is
 * exactly when the mistake becomes invisible.
 *
 * A real recommendation, not an optional feature, and deliberately a QUESTION:
 * the country says Belgium, only the owner knows whether that means Flanders.
 * Dismiss is a Walloon or Brussels owner saying it does not apply.
 */
const FLANDERS_PERIOD: SetupRecommendation = {
  id: 'market:flanders-capacity-period',
  version: VERSION,
  category: 'recommendation',
  title: 'Check your averaging period',
  body: 'In Flanders? Use the 15-minute average for measured peaks.',
  actionLabel: 'Use 15-minute average',
  target: { kind: 'quarter-hour' },
};

const EXPORT_PRICE_QUESTION = 'Paid for power you send to the grid? Tell PELS what export pays, so its solar '
  + 'and battery plans can use it.';

/**
 * A solar home without an export price: an offer to tell PELS what export
 * pays. Like the Flanders question it appears during setup too, and it is
 * deliberately a QUESTION: only the owner knows what they are paid. Dismiss is
 * an owner saying they are not paid for export.
 */
const resolveExportPriceQuestion = (facts: AfterSetupFacts): SetupRecommendation[] => {
  if (!facts.solarExportUnpriced) return [];
  return [{
    id: 'prices:export-price',
    version: VERSION,
    category: 'recommendation',
    title: 'Set your export price',
    body: EXPORT_PRICE_QUESTION,
    actionLabel: 'Set export price',
    target: { kind: 'panel', panelId: 'electricity-prices' },
  }];
};

const PRICE_SOURCE_NAMES: Record<PriceSchemeSetting, string> = {
  norway: 'the Norway source',
  sweden: 'Swedish spot price + grid tariff',
  homey: 'Homey Energy',
  powerhour: 'Power by the Hour',
  flow: 'your Flow',
};

/** How a price source is named in a sentence. */
export const namePriceSource = (scheme: PriceSchemeSetting): string => PRICE_SOURCE_NAMES[scheme];

const usesAny = (devices: readonly AfterSetupDevice[], flag: 'priceConfigured' | 'usesSolarSurplus'): boolean => (
  devices.some((device) => device[flag])
);

// Outcomes, not features. The solar one never says "export": it must be true of
// a zero-export home that curtails as well as one that exports.
const OUTCOMES = {
  prices: 'heat in cheap hours',
  solar: 'use more of your own solar',
  smartTasks: 'have something ready by a set time',
} as const;

type Offer = keyof typeof OUTCOMES;

const joinOutcomes = (outcomes: readonly string[]): string => (
  outcomes.length < 2 ? outcomes.join('') : `${outcomes.slice(0, -1).join(', ')} or ${outcomes[outcomes.length - 1]}`
);

// The card each offer had before they became one. An owner who dismissed one
// said that offer is not for them, so the one card leaves it out.
const RETIRED_CARD_IDS: Record<Offer, string> = {
  prices: 'after-setup:prices',
  solar: 'after-setup:solar',
  smartTasks: 'after-setup:smart-tasks',
};

const dismissedBefore = (dismissals: RecommendationDismissals, offer: Offer): boolean => (
  dismissals[RETIRED_CARD_IDS[offer]] === VERSION
);

// Whether each offer applies to this home and is not in use yet.
const OFFER_APPLIES: Record<Offer, (facts: AfterSetupFacts) => boolean> = {
  prices: (facts) => facts.priceOptimizationEnabled
    && facts.devices.some((device) => device.temperature)
    && !usesAny(facts.devices, 'priceConfigured'),
  solar: (facts) => facts.solarSurplusAvailable
    && facts.devices.some((device) => device.limitable)
    && !usesAny(facts.devices, 'usesSolarSurplus'),
  smartTasks: (facts) => facts.smartTaskConfigured === false && facts.devices.some((device) => device.taskCapable),
};

// What the page offers that is not in use yet, in the order the card names it.
// Dutch households pay no measured-peak tariff, so solar self-consumption is
// what they come to PELS for, and solar leads there.
const resolveGoalOffers = (facts: AfterSetupFacts, dismissals: RecommendationDismissals): Offer[] => {
  const solarFirst = facts.market.state === 'resolved' && facts.market.country === 'NL';
  const order: Offer[] = solarFirst ? ['solar', 'prices', 'smartTasks'] : ['prices', 'solar', 'smartTasks'];
  return order.filter((offer) => OFFER_APPLIES[offer](facts) && !dismissedBefore(dismissals, offer));
};

/**
 * One card for everything `Choose what PELS does` offers. Price-based control,
 * solar surplus and Smart tasks were a card each, offering again what the setup
 * page offers, so an owner who skipped the page met the same offer twice more.
 * The body names only what applies and is not in use yet; in the Netherlands
 * solar leads. Dismissed, it stays away: the owner has seen the offer.
 */
const resolveGoalsSuggestion = (
  facts: AfterSetupFacts,
  dismissals: RecommendationDismissals,
): SetupRecommendation[] => {
  const offers = resolveGoalOffers(facts, dismissals);
  if (offers.length === 0) return [];
  return [{
    id: 'after-setup:goals',
    version: VERSION,
    category: 'optional',
    title: 'Choose what PELS does',
    body: `PELS can ${joinOutcomes(offers.map((offer) => OUTCOMES[offer]))}. Choose for each device.`,
    actionLabel: 'Choose',
    target: { kind: 'setup-goals' },
    ...(offers.includes('smartTasks')
      && facts.devices.some((device) => device.heatsWaterOnTask && device.taskCapable) ? {
      guideLink: {
        label: 'Heat a water heater overnight',
        href: 'https://pels.barelysufficient.org/smart-tasks#heat-a-water-heater-on-a-relay-overnight',
      },
    } : {}),
  }];
};

/**
 * After setup, the daily report and where Report a problem lives. The button
 * names exactly what it turns on, so pressing it is the owner's consent; the
 * switch in Settings → Advanced turns it off again. It asks something of the
 * owner rather than offering their home anything, so it waits on the page.
 * Dismissed, or with the daily report on, it stays away.
 */
const DIAGNOSTICS_REPORTS: SetupRecommendation = {
  id: 'after-setup:diagnostics-reports',
  version: VERSION,
  category: 'optional',
  title: 'Send a daily report',
  body: 'Every day or two, PELS sends the developer a diagnostics report, so problems with your devices are '
    + 'found and fixed sooner. If something looks wrong, use Report a problem in Settings.',
  actionLabel: 'Send daily reports',
  target: { kind: 'daily-report' },
  waitsOnPage: true,
};

const resolveSwedishPriceAdvice = (facts: AfterSetupFacts): SetupRecommendation[] => {
  const source = facts.priceSource;
  if (source.kind === 'sweden_needs_setup') return [{
    id: 'prices:sweden-needs-setup', version: VERSION, category: 'recommendation',
    title: 'Check Swedish prices', body: source.summary, actionLabel: 'Review prices',
    target: { kind: 'panel', panelId: 'electricity-prices' },
  }];
  const inSweden = facts.market.state === 'resolved' && facts.market.country === 'SE';
  const assumedSource = source.kind === 'sweden_source_offered' || source.kind === 'powerhour_offered'
    || (source.kind === 'priced' && (source.scheme === 'homey' || source.scheme === 'powerhour') && !source.chosen);
  if (!inSweden || !assumedSource) return [];
  return [{
    id: 'prices:sweden-source', version: VERSION, category: 'recommendation',
    title: 'Use Swedish spot price and grid tariff',
    body: 'Choose the Swedish source to include your grid tariff and supplier markup in Electricity prices.',
    actionLabel: 'Review price sources', target: { kind: 'panel', panelId: 'electricity-prices' },
  }];
};

/** `dismissals` are the owner's, read for the cards the one suggestion replaced. */
export const resolveAfterSetupRecommendations = (
  facts: AfterSetupFacts,
  dismissals: RecommendationDismissals,
): SetupRecommendation[] => {
  // No cap is in force, so none can be wrong, unless PELS may limit something.
  const flanders = facts.belgianHomeOnHourlyPeriod && facts.devices.some((device) => device.limitable)
    ? [FLANDERS_PERIOD] : [];
  const questions = [...flanders, ...resolveExportPriceQuestion(facts), ...resolveSwedishPriceAdvice(facts)];
  if (!facts.setupComplete) return questions;
  const reports = facts.dailyDiagnosticsReportOff ? [DIAGNOSTICS_REPORTS] : [];
  return [...questions, ...resolveGoalsSuggestion(facts, dismissals), ...reports];
};
