import { randomUUID } from 'node:crypto';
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
    // The manifest pairs through Homey's device list, which adds the driver's
    // own readings. A device paired that way has no stored selection.
    session.setHandler('list_devices', () => this.onPairListDevices());
  }

  async onPairListDevices(): Promise<Array<{ name: string; data: { id: string } }>> {
    return [{
      name: this.homey.__('pels_insights.name') || 'PELS Insights',
      data: { id: `pels-insights-${randomUUID()}` },
    }];
  }

  onRepair(session: Homey.Driver.PairSession, device: PelsInsightsDevice): void {
    new InsightsSession(this, device).connect(session);
  }
}

export = PelsInsightsDriver;
