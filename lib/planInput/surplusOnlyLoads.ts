import { getCurrentDrawKw, getHighestKnownPowerKw } from '../observer/observedPower';
import { resolveHighestPermittedStep } from '../plan/planSteppedLoad';
import { isSteppedLoadSnapshot } from '../../packages/shared-domain/src/steppedLoadObservedState';
import type { PriceOptimizationConfig } from '../../packages/contracts/src/priceOptimizationSettings';
import type { SurplusOnlyLoadSource } from '../ports/managedLoadForecast';
import {
  createDefaultToPlanDeviceOptions, projectPlanInputDevice,
  type PlanInputProjectionSource, type ToPlanDeviceInput,
} from './projectPlanInputDevice';
import type { DeviceControlProjection } from './deviceControlProjection';

/**
 * Those of `devices` that run only on solar surplus, each with the draw it takes while
 * the surplus covers it, kW (`SurplusOnlyLoadSource`,
 * `notes/managed-load-forecast.md`). Two settings make a device surplus-only:
 * - "Run on solar surplus" on an on/off device (the `surplusOnly` posture): its
 *   known draw, the figure the surplus allocator reserves for it;
 * - "Charge on solar surplus" on an EV charger with "Charge from the grid when
 *   the panels stop" off: its highest permitted step while a car is plugged in,
 *   and 0 without one.
 */
export function readSurplusOnlyLoads(
  source: PlanInputProjectionSource,
  devices: readonly ToPlanDeviceInput[],
): ReadonlyMap<string, number> {
  const options = createDefaultToPlanDeviceOptions();
  return new Map(devices.flatMap((device): [string, number][] => {
    const planDevice = projectPlanInputDevice(source, device, options);
    if (planDevice.surplusOnly === true) {
      return [[device.id, getHighestKnownPowerKw({ ...planDevice, currentDrawKw: getCurrentDrawKw(device) }).kw]];
    }
    if (!planDevice.surplusTracking || !planDevice.isEvCharger || !isSteppedLoadSnapshot(device)
      || source.getPriceOptimizationSettings(device.id)?.gridWhenPanelsStop !== false) return [];
    if (planDevice.objectiveSessionInactive) return [[device.id, 0]];
    const { maximumStepId, maximumStepPowerW } = planDevice;
    const step = resolveHighestPermittedStep({
      steppedLoadProfile: device.steppedLoadProfile, maximumStepId, maximumStepPowerW,
    });
    return [[device.id, (step?.planningPowerW ?? 0) / 1000]];
  }));
}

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

  read(deviceIds: ReadonlySet<string>): ReadonlyMap<string, number> {
    if (deviceIds.size === 0) return new Map();
    const settings = this.readPriceOptimizationSettings();
    const willing = [...deviceIds].filter((id) => settings[id]?.surplusWilling === true);
    if (willing.length === 0) return new Map();
    return readSurplusOnlyLoads(this.source, willing.flatMap((id) => this.devices.getRuntimeControlDevice(id) ?? []));
  }
}
