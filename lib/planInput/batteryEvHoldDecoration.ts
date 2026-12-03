import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type {
  DeferredDecorationBundle, DeferredDecorationInput,
} from '../../packages/planner-types/src/deferredDecoration';
import type { ContinuousBatteryEvHold, EvChargingCycleEvidence } from '../battery/continuousBatteryEvHold';
import type { DeferredObjectiveDecorationController } from '../objectives/deferredObjectives/decorationController';
import { isObservedEvCharging } from '../observer/evChargingObservation';

/** Join the home's physical evidence to the battery policy after objectives establish booking. */
export function bindBatteryEvHoldDecoration(
  objectives: Pick<DeferredObjectiveDecorationController, 'decorate'>,
  battery: Pick<ContinuousBatteryEvHold, 'resolve'>,
  readHomeDevices: () => readonly DeviceSurfaces[],
): (input: DeferredDecorationInput, meterMeasured: boolean) => DeferredDecorationBundle {
  return (input, meterMeasured) => {
    let evidence: EvChargingCycleEvidence = 'unmeasured';
    if (meterMeasured) evidence = readHomeDevices().some(isObservedEvCharging) ? 'charging' : 'quiet';
    return objectives.decorate(input, (devices, booking) => battery.resolve(devices, booking, evidence, input.nowTs));
  };
}
