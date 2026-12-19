import type { InitializedAppContext } from '../../lib/app/appContext';
import { SmartTaskEvChargeEnergy } from '../../lib/objectives/deferredObjectives/evChargeEnergy';
import type { EvChargeEnergySource } from '../../lib/ports/evChargeEnergy';

/** Construct the objective owner's EV charge sizing for the managed-load forecast. */
export function createEvChargeEnergySource(ctx: InitializedAppContext): EvChargeEnergySource {
  return new SmartTaskEvChargeEnergy(
    () => ctx.powerTracker,
    (deviceId) => ctx.deviceControlSettings.getEvSmartTaskSettings(deviceId),
  );
}
