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
    getPowerTracker: () => ctx.mainTracker.getState(),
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
  return coordinator;
}

/** The price Flow tags over the coordinator its caller has just built. */
export function createPriceFlowTagPublisher(
  homey: AppContext['homey'],
  getTimeZone: () => string,
  coordinator: PriceCoordinator,
): PriceFlowTagPublisher {
  return new PriceFlowTagPublisher({
    homey,
    getTimeZone,
    combinedPricesReader: coordinator.combinedPricesReader,
  });
}
