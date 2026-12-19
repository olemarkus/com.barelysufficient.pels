/**
 * A car's charge from its level now to the level it stops at: the charger's own
 * charge target when set, otherwise the limit the car's Homey app reports.
 * `carId` is the car the level was read off, `null` when the level arrived on
 * the charger (`ObservedStateOfCharge` `level.carId`): its learned rate sizes
 * the charge. `associatedCarId` is the car linked to the charger, `null` without
 * one: its configured battery capacity sizes the charge, as a Smart task's does.
 */
export type CarChargeRange = {
  carId: string | null;
  associatedCarId: string | null;
  levelPercent: number;
  stopPercent: number;
};

/**
 * The energy a car takes on a charger to charge across a range, kWh, sized as
 * a Smart task sizes an EV task: the configured battery capacity, the learned
 * rate ladder, or the bootstrap rate. Owned by `lib/objectives/`.
 */
export type EvChargeEnergySource = {
  energyKWh(chargerId: string, charge: CarChargeRange): number;
};
