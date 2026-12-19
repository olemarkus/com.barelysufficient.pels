import Homey from 'homey';
import { getLogger } from '../../lib/logging/logger';
import type PelsInsightsDevice from './device';
import { InsightsSession } from './session';

const driverLogger = getLogger('driver/pels-insights');

class PelsInsightsDriver extends Homey.Driver {
  async onInit(): Promise<void> {
    driverLogger.info({ event: 'pels_insights_driver_initialized' });
  }

  onPair(session: Homey.Driver.PairSession): void {
    new InsightsSession(this).connect(session);
  }

  onRepair(session: Homey.Driver.PairSession, device: PelsInsightsDevice): void {
    new InsightsSession(this, device).connect(session);
  }
}

export = PelsInsightsDriver;
