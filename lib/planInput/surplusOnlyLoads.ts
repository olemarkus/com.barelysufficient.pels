import { getCurrentDrawKw, getHighestKnownPowerKw } from '../observer/observedPower';
import { resolveHighestPermittedStep } from '../plan/planSteppedLoad';
import { isSteppedLoadSnapshot } from '../../packages/shared-domain/src/steppedLoadObservedState';
import { hasObservedStateOfCharge } from '../../packages/shared-domain/src/stateOfChargeObservedState';
import type { PriceOptimizationConfig } from '../../packages/contracts/src/priceOptimizationSettings';
import type { SurplusOnlyFill, SurplusOnlyLoad, SurplusOnlyLoadSource } from '../ports/managedLoadForecast';
import {
  createDefaultToPlanDeviceOptions, projectPlanInputDevice,
  type PlanInputProjectionSource, type ToPlanDeviceInput,
} from './projectPlanInputDevice';
import type { DeviceControlProjection } from './deviceControlProjection';

const DAILY_HISTORY: SurplusOnlyFill = { kind: 'daily_history' };

/**
 * Those of `devices` that run only on solar surplus (`SurplusOnlyLoadSource`,
 * `notes/managed-load-forecast.md`). Two settings make a device surplus-only:
 * - "Run on solar surplus" on an on/off device (the `surplusOnly` posture): its
 *   draw is its known draw, the figure the surplus allocator reserves for it;
 * - "Charge on solar surplus" on an EV charger with "Charge from the grid when
 *   the panels stop" off: its draw is its highest permitted step while a car is
 *   plugged in, and 0 without one.
 * A car whose level and stop level are known fills by charging to its stop
 * level (`resolveCarFill`); every other device by its own daily history.
 */
export function readSurplusOnlyLoads(
  source: PlanInputProjectionSource,
  devices: readonly ToPlanDeviceInput[],
): ReadonlyMap<string, SurplusOnlyLoad> {
  const options = createDefaultToPlanDeviceOptions();
  return new Map(devices.flatMap((device): [string, SurplusOnlyLoad][] => {
    const planDevice = projectPlanInputDevice(source, device, options);
    if (planDevice.surplusOnly === true) {
      const drawKW = getHighestKnownPowerKw({ ...planDevice, currentDrawKw: getCurrentDrawKw(device) }).kw;
      return [[device.id, { drawKW, fill: DAILY_HISTORY }]];
    }
    if (!planDevice.surplusTracking || !planDevice.isEvCharger || !isSteppedLoadSnapshot(device)
      || source.getPriceOptimizationSettings(device.id)?.gridWhenPanelsStop !== false) return [];
    if (planDevice.objectiveSessionInactive) return [[device.id, { drawKW: 0, fill: DAILY_HISTORY }]];
    const { maximumStepId, maximumStepPowerW } = planDevice;
    const step = resolveHighestPermittedStep({
      steppedLoadProfile: device.steppedLoadProfile, maximumStepId, maximumStepPowerW,
    });
    return [[device.id, { drawKW: (step?.planningPowerW ?? 0) / 1000, fill: resolveCarFill(source, device) }]];
  }));
}

/**
 * A plugged-in car stops at the charger's own charge target when one is set,
 * and at the limit its Homey app reports otherwise; with both, at the lower,
 * where the car stops. A limit inferred from where the car stopped before is
 * not used, as a Smart task does not plan from one. Without a known level, or
 * without either stop level, the charger fills by its daily history.
 */
const resolveCarFill = (source: PlanInputProjectionSource, device: ToPlanDeviceInput): SurplusOnlyFill => {
  const level = hasObservedStateOfCharge(device) ? device.stateOfCharge.level : undefined;
  if (level?.kind !== 'known') return DAILY_HISTORY;
  const stops = [source.deviceControl.getEvChargeTargetConfig(device.id)?.targetPercent, level.carChargeLimitPercent]
    .filter((percent) => percent !== undefined);
  if (stops.length === 0) return DAILY_HISTORY;
  return {
    kind: 'car_charge',
    charge: {
      carId: level.carId,
      associatedCarId: device.associatedCar?.carId ?? null,
      levelPercent: level.percent,
      stopPercent: Math.min(...stops),
    },
  };
};

/**
 * The `SurplusOnlyLoadSource` the managed-load forecast reads on every battery
 * horizon read. Both surplus-only settings require the owner's solar-surplus
 * opt-in (`surplusWilling`), so only the devices with it are read and projected,
 * each on its own; a home without one reads no device at all. The answer is
 * `readSurplusOnlyLoads` over those devices.
 */
export class SurplusOnlyLoadReader implements SurplusOnlyLoadSource {
  constructor(
    private readonly source: PlanInputProjectionSource,
    /** The whole map `source.getPriceOptimizationSettings` answers from, read once per call. */
    private readonly readPriceOptimizationSettings: () => Readonly<Record<string, PriceOptimizationConfig>>,
    private readonly devices: Pick<DeviceControlProjection, 'getRuntimeControlDevice'>,
  ) {}

  read(deviceIds: ReadonlySet<string>): ReadonlyMap<string, SurplusOnlyLoad> {
    if (deviceIds.size === 0) return new Map();
    const settings = this.readPriceOptimizationSettings();
    const willing = [...deviceIds].filter((id) => settings[id]?.surplusWilling === true);
    if (willing.length === 0) return new Map();
    return readSurplusOnlyLoads(this.source, willing.flatMap((id) => this.devices.getRuntimeControlDevice(id) ?? []));
  }
}
