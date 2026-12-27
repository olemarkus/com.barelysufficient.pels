import { getCurrentDrawKw, getHighestKnownPowerKw } from '../observer/observedPower';
import { resolveHighestPermittedStep } from '../plan/planSteppedLoad';
import type { ChargerTargetEvCharge } from '../objectives/deferredObjectives/chargerTargetEvCharge';
import { resolveChargerStopPercent } from '../../packages/shared-domain/src/everydayTarget';
import { isSteppedLoadSnapshot } from '../../packages/shared-domain/src/steppedLoadObservedState';
import type { PriceOptimizationConfig } from '../../packages/contracts/src/priceOptimizationSettings';
import type { SurplusOnlyLoad, SurplusOnlyLoadSource } from '../ports/managedLoadForecast';
import {
  createDefaultToPlanDeviceOptions, projectPlanInputDevice,
  type PlanInputProjectionSource, type ToPlanDeviceInput,
} from './projectPlanInputDevice';
import type { DeviceControlProjection } from './deviceControlProjection';

/** The objective owner's answer for a charger's car (`ChargerTargetEvCharge`). */
export type SurplusChargerSizing = Pick<ChargerTargetEvCharge, 'towardChargerTarget'>;

/**
 * Those of `devices` that run only on solar surplus (`SurplusOnlyLoadSource`,
 * `notes/managed-load-forecast.md`). Two settings make a device surplus-only:
 * - "Run on solar surplus" on an on/off device (the `surplusOnly` posture): its
 *   draw is its known draw, the figure the surplus allocator reserves for it;
 * - "Charge on solar surplus" on an EV charger with "Charge from the grid when
 *   the panels stop" off: its draw is its highest permitted step while a car is
 *   plugged in, and 0 without one.
 * A plugged-in car stops where the objective owner says it does, toward the
 * level the charger's own charge target stops it at (`resolveChargerStopPercent`),
 * from the charger as projected here (`ChargerTargetEvCharge`).
 */
export function readSurplusOnlyLoads(
  source: PlanInputProjectionSource,
  devices: readonly ToPlanDeviceInput[],
  evCharge: SurplusChargerSizing,
): ReadonlyMap<string, SurplusOnlyLoad> {
  const options = createDefaultToPlanDeviceOptions();
  return new Map(devices.flatMap((device): [string, SurplusOnlyLoad][] => {
    const planDevice = projectPlanInputDevice(source, device, options);
    if (planDevice.surplusOnly === true) {
      const drawKW = getHighestKnownPowerKw({ ...planDevice, currentDrawKw: getCurrentDrawKw(device) }).kw;
      return [[device.id, { kind: 'daily_history', drawKW }]];
    }
    if (!planDevice.surplusTracking || !planDevice.isEvCharger || !isSteppedLoadSnapshot(device)
      || source.getPriceOptimizationSettings(device.id)?.gridWhenPanelsStop !== false) return [];
    if (planDevice.objectiveSessionInactive) return [[device.id, { kind: 'daily_history', drawKW: 0 }]];
    const { maximumStepId, maximumStepPowerW } = planDevice;
    const step = resolveHighestPermittedStep({
      steppedLoadProfile: device.steppedLoadProfile, maximumStepId, maximumStepPowerW,
    });
    const stopPercent = resolveChargerStopPercent(source.deviceControl.getEvChargeTargetConfig(device.id));
    return [[device.id, {
      kind: 'car',
      drawKW: (step?.planningPowerW ?? 0) / 1000,
      charge: evCharge.towardChargerTarget(planDevice, stopPercent),
    }]];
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
    private readonly evCharge: SurplusChargerSizing,
  ) {}

  read(deviceIds: ReadonlySet<string>): ReadonlyMap<string, SurplusOnlyLoad> {
    if (deviceIds.size === 0) return new Map();
    const settings = this.readPriceOptimizationSettings();
    const willing = [...deviceIds].filter((id) => settings[id]?.surplusWilling === true);
    if (willing.length === 0) return new Map();
    return readSurplusOnlyLoads(
      this.source, willing.flatMap((id) => this.devices.getRuntimeControlDevice(id) ?? []), this.evCharge,
    );
  }
}
