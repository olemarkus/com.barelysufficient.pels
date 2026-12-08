import type { PriceSchemeSetting } from '../../../contracts/src/settingsUi/prices.ts';
import type { SettingsUiHubMarketRead } from '../../../contracts/src/settingsUi/webApp.ts';

// The source as the Keep button names it, and as the hint above it does.
export const SOURCE_NAMES: Record<PriceSchemeSetting, { short: string; inSentence: string }> = {
  norway: { short: 'Norway', inSentence: 'the Norway source' },
  sweden: { short: 'Sweden', inSentence: 'the Swedish source' },
  flow: { short: 'Flow', inSentence: 'Flow' },
  homey: { short: 'Homey Energy', inSentence: 'Homey Energy' },
  powerhour: { short: 'Power by the Hour', inSentence: 'Power by the Hour' },
};

const PRICE_SOURCE_OPTIONS = [
  { value: 'homey', label: 'Homey Energy (dynamic prices)' },
  { value: 'powerhour', label: 'Power by the Hour (app)' },
  { value: 'flow', label: 'Flow (prices from a Flow card)' },
  { value: 'norway', label: 'Norway (spot + grid tariff)' },
  { value: 'sweden', label: 'Sweden (spot + grid tariff)' },
] as const;

const LOCAL_PRICE_SOURCES: Partial<Record<string, PriceSchemeSetting>> = { NO: 'norway', SE: 'sweden' };

export const orderedPriceSources = (market: SettingsUiHubMarketRead) => {
  const country = market.state === 'resolved' ? market.country : '';
  const preferred = LOCAL_PRICE_SOURCES[country];
  return preferred ? PRICE_SOURCE_OPTIONS.filter((source) => source.value === preferred)
    .concat(PRICE_SOURCE_OPTIONS.filter((source) => source.value !== preferred)) : PRICE_SOURCE_OPTIONS;
};
