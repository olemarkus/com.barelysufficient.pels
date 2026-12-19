import type { EvSmartTaskSettings } from '../../../packages/shared-domain/src/settings/evSmartTaskSettings';
import type { CarChargeRange, EvChargeEnergySource } from '../../ports/evChargeEnergy';
import type { ObjectiveProfiles } from '../profileLadder';
import { resolveProfileEnergy } from './profileEnergyResolution';

/** The usable battery capacity an EV task is sized with: the car's setting, else the charger's. */
export const resolveUsableEvBatteryKWh = (
  evSmartTaskSettings: (deviceId: string) => EvSmartTaskSettings | undefined,
  chargerId: string,
  carId: string | null,
): number | undefined => (
  (carId === null ? undefined : evSmartTaskSettings(carId)?.usableBatteryKWh)
  ?? evSmartTaskSettings(chargerId)?.usableBatteryKWh
);

/**
 * `EvChargeEnergySource` from the rate a Smart task sizes an EV task with
 * (`resolveProfileEnergy`): the configured capacity, the learned rate ladder,
 * or the bootstrap rate. The expected energy, without the planning buffer a
 * task books against: this is a forecast, not a commitment.
 */
export class SmartTaskEvChargeEnergy implements EvChargeEnergySource {
  constructor(
    private readonly getProfiles: () => ObjectiveProfiles,
    private readonly evSmartTaskSettings: (deviceId: string) => EvSmartTaskSettings | undefined,
  ) {}

  energyKWh(chargerId: string, { carId, associatedCarId, levelPercent, stopPercent }: CarChargeRange): number {
    const percent = stopPercent - levelPercent;
    if (percent <= 0) return 0;
    const usableEvBatteryKWh = resolveUsableEvBatteryKWh(this.evSmartTaskSettings, chargerId, associatedCarId);
    const { energyExpectedKWh } = resolveProfileEnergy(
      this.getProfiles(),
      { deviceId: chargerId, carId, ...(usableEvBatteryKWh === undefined ? {} : { usableEvBatteryKWh }) },
      'ev_soc', 'soft', percent, 'increasing', levelPercent,
    );
    // An EV task is always sized: the bootstrap rate is the last rung.
    if (energyExpectedKWh === null) throw new Error('An EV charge has no energy rate');
    return energyExpectedKWh;
  }
}
