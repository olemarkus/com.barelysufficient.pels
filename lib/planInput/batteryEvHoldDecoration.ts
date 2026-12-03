import type { DeviceSurfaces } from '../../packages/contracts/src/deviceSurfaces';
import type {
  DeferredDecorationBundle, DeferredDecorationInput,
} from '../../packages/planner-types/src/deferredDecoration';
import type { ContinuousBatteryEvHold } from '../battery/continuousBatteryEvHold';
import type { DeferredObjectiveDecorationController } from '../objectives/deferredObjectives/decorationController';
import { isObservedEvCharging } from '../observer/evChargingObservation';

/** Join the home's physical evidence to the battery policy after objectives establish booking. */
export function bindBatteryEvHoldDecoration(
  objectives: Pick<DeferredObjectiveDecorationController, 'decorate'>,
  battery: Pick<ContinuousBatteryEvHold, 'resolve'>,
  readHomeDevices: () => readonly DeviceSurfaces[],
): (input: DeferredDecorationInput, meterMeasured: boolean) => DeferredDecorationBundle {
  return (input, meterMeasured) => {
    const charging = meterMeasured && readHomeDevices().some(isObservedEvCharging);
    const evidence = meterMeasured ? observedEvidence(charging) : 'unmeasured';
    return objectives.decorate(input, (devices, booked) => battery.resolve(devices, booked, evidence, input.nowTs));
  };
}

const observedEvidence = (charging: boolean): 'charging' | 'quiet' => charging ? 'charging' : 'quiet';
