import type { ChargingCurrentControl } from './chargingCurrentControl';
import { DeviceConfigurationStore } from './deviceConfiguration';
import {
  EvChargingCurrentLimitPolicy, type CarOfferCapRead, type ChargingCarIdentity, type ChargingCurrentRanges,
} from './evChargingCurrentLimitPolicy';
import type { TransportSnapshotStore } from './transport/transportSnapshotStore';

/** Runtime configuration and command admission share one live charging-range policy owner. */
export class RuntimeDeviceConfiguration extends DeviceConfigurationStore {
  readonly currentLimits: EvChargingCurrentLimitPolicy;

  constructor(
    settings: ChargingCurrentRanges,
    cars: ChargingCarIdentity,
    snapshots: TransportSnapshotStore,
    installations: ChargingCurrentControl,
    carOffers: CarOfferCapRead,
  ) {
    const currentLimitPolicy = new EvChargingCurrentLimitPolicy(settings, cars, snapshots, installations, carOffers);
    super(currentLimitPolicy);
    this.currentLimits = currentLimitPolicy;
  }
}

