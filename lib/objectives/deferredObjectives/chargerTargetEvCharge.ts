import type { ObjectiveDeviceSource } from '../types';
import type { EvChargeRead, EvChargeToStop } from '../../ports/evChargeEnergy';
import { resolveEvChargeTowardTarget } from './evChargeTowardTarget';
import type { TaskEvaluationSource } from './taskEvaluationCoordinator';
import { resolveTaskDeviceInputs } from './taskEvaluationSnapshot';

const FULL_PERCENT = 100;
const NO_STOP: EvChargeRead = { kind: 'no_stop' };

/**
 * A charger's car toward the charger's own charge target
 * (`ev_charge_target_settings`), for the managed-load forecast
 * (`notes/managed-load-forecast.md`). The charger's Smart task input comes
 * from the producer Smart tasks use (`resolveTaskDeviceInputs`), over the
 * charger as planner input projected it. Without a stop from the charger's
 * target (none set, or 100 %, the car's own limit) the car stops at the limit it
 * reports, and has no known stop when it reports none. The energy is the
 * expected one: a forecast books nothing, so it carries no planning buffer.
 */
export class ChargerTargetEvCharge {
  constructor(
    private readonly source: Pick<
      TaskEvaluationSource,
      'getPowerTracker' | 'getThermalDirection' | 'evSmartTaskSettings' | 'getChargingPhaseControl'
    >,
  ) {}

  /** Sized when read, so a charger the forecast never asks is never sized. */
  towardChargerTarget(charger: ObjectiveDeviceSource, chargerStopPercent: number | undefined): EvChargeToStop {
    return { read: () => this.read(charger, chargerStopPercent) };
  }

  private read(charger: ObjectiveDeviceSource, chargerStopPercent: number | undefined): EvChargeRead {
    const [device] = resolveTaskDeviceInputs(this.source, [charger]);
    if (device === undefined) return NO_STOP;
    const charge = resolveEvChargeTowardTarget(
      this.source.getPowerTracker(), device, chargerStopPercent ?? FULL_PERCENT, 'soft',
    );
    if (charge.reasonCode !== null) return NO_STOP;
    if (chargerStopPercent === undefined && !charge.stop.atCarLimit) return NO_STOP;
    if (charge.remainingPercent <= 0) return { kind: 'toward_stop', energyKWh: 0 };
    // An EV charge is always sized (the bootstrap rate is the last rung); the
    // type still admits no rate, which knows no stop.
    const { energyExpectedKWh } = charge.energy;
    return energyExpectedKWh === null ? NO_STOP : { kind: 'toward_stop', energyKWh: energyExpectedKWh };
  }
}
