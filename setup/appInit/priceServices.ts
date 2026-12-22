import { usesHouseholdMeter } from '../../lib/app/mainControlMode';
import { CurrentPriceLevels } from '../../lib/price/currentPriceLevels';
import { PriceCoordinator } from '../../lib/price/priceCoordinator';
import type { ReadSwedishGridCharges } from '../../lib/price/swedenGridCharges';
import { PriceFlowTagPublisher } from '../../lib/price/priceFlowTags';
import { createPriceOptimizationSettingsStore } from '../../lib/price/priceOptimizationSettingsStore';
import { createPriceDataStore } from '../../lib/price/priceDataStore';
import { createPriceCacheStore } from '../../lib/price/priceCacheStore';
import { createHomeyWebApiGet } from '../homeyWebApi';
import { createHubMarketRead } from './hubMarketRead';
import { readHubCoordinates } from '../homeyLocationAdapter';
import type { AppContext } from '../../lib/app/appContext';
import { requirePriceCoordinator } from './contextGuards';

export { CurrentPriceLevels };

export function createPriceCoordinator(
  ctx: AppContext, readSwedishGridCharges: ReadSwedishGridCharges, currentPriceLevels: CurrentPriceLevels,
  isPowerHistoryRead: () => boolean,
): PriceCoordinator {
  const coordinator = new PriceCoordinator({
    homey: ctx.homey,
    flow: ctx.homey.flow,
    currentPriceLevels,
    priceOptimizationSettingsStore: createPriceOptimizationSettingsStore(ctx.homey.settings),
    priceDataStore: createPriceDataStore(createPriceCacheStore(ctx.getUserdataDatabase())),
    getTimeZone: () => ctx.getTimeZone(),
    usesHouseholdMeter: () => usesHouseholdMeter(ctx.homey.settings),
    getPowerTracker: () => ctx.powerTracker,
    isPowerHistoryRead,
    homeyWebApiGet: createHomeyWebApiGet(),
    readHubMarket: createHubMarketRead(),
    readSwedishGridCharges,
    readHubLocation: readHubCoordinates,
    error: (...args: unknown[]) => ctx.error(...args),
    structuredLog: ctx.getStructuredLogger('price'),
    onPricePeriod: () => { void ctx.planService?.rebuildPlanFromCache('price_period'); },
    onCombinedPricesUpdated: (reason) => {
      const publisher = ctx.priceFlowTagPublisher;
      if (!publisher) return;
      publisher.publish(reason).catch((error) => ctx.error('PriceFlowTagPublisher.publish failed', error));
    },
  });
  // The settings UI's account of why a Homey-priced home may show no prices,
  // answered by the component that builds those prices. Same seam shape as
  // `getPvForecastSourceUiStatus`: the context is how a wired component is
  // reached, and the assignment is the wiring.
  // eslint-disable-next-line functional/immutable-data, no-param-reassign
  ctx.getHomeyPriceFormulaUiStatus = () => coordinator.getHomeyPriceFormulaUiStatus();
  // Same seam, same reason: what the Power by the Hour app answered is known
  // only to the component that asked it.
  // eslint-disable-next-line functional/immutable-data, no-param-reassign
  ctx.getPowerhourSourceUiStatus = () => coordinator.getPowerhourSourceUiStatus();
  // Same seam: the payload-fed sources' days now live in the price cache, which
  // only the coordinator reaches.
  // eslint-disable-next-line functional/immutable-data, no-param-reassign
  ctx.getPriceSourcePayloadsForUi = () => coordinator.getPriceSourcePayloadsForUi();
  // Native task periods alongside the hourly combined-prices view.
  // eslint-disable-next-line functional/immutable-data, no-param-reassign
  ctx.getTaskPricePeriodsForUi = () => coordinator.getTaskPricePeriodsForUi();
  // And the combined prices, for the settings UI and the plan widget.
  // eslint-disable-next-line functional/immutable-data, no-param-reassign
  ctx.getCombinedPricesForUi = () => coordinator.getCombinedPricesForUi();
  return coordinator;
}

export function createPriceFlowTagPublisher(ctx: AppContext): PriceFlowTagPublisher {
  return new PriceFlowTagPublisher({
    homey: ctx.homey,
    getTimeZone: () => ctx.getTimeZone(),
    combinedPricesReader: requirePriceCoordinator(ctx).combinedPricesReader,
  });
}
