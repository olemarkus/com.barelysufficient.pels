import type { BatteryEnergyPlanPeriod } from '../../packages/contracts/src/batteryPlan';
import type { PlannedContinuousBatteryRead } from '../../packages/contracts/src/continuousBatteryPlan';
import type { ContinuousStoragePlan } from '../../packages/planner-types/src/planInputDevice';
import { continuousReserveCeilingW } from '../battery/continuousBatteryReserve';
import { chargeCeilingAtLevelW } from '../battery/batteryVerification';
import type {
  PlanInputProjectionSource, StorageClusterFields, ToPlanDeviceInput, ToPlanDeviceOptions,
} from './planInputDeviceTypes';

const NO_STORAGE_CLUSTER: StorageClusterFields = {};

/**
 * The current period as the planner's storage intent. A selling period carries
 * the owner's export ceiling with its reason, so permission and bound travel
 * together, and a supply or hold period its answer to storing unforecast
 * export. A hold can also permit covering measured import. A sale is possible
 * only when the battery owner's read carries that plan and its export policy.
 */
const resolveContinuousStoragePlan = (
  period: BatteryEnergyPlanPeriod,
  read: PlannedContinuousBatteryRead,
): ContinuousStoragePlan => {
  const setpointW = period.batteryPowerKW * 1000;
  const validUntilMs = period.startsAtMs + period.durationMs;
  if (period.reason === 'supply_house' || period.reason === 'hold_energy') {
    const { storesSurplus, surplusChargeCeilingW } = period;
    const solar = surplusChargeCeilingW === undefined ? { storesSurplus } : { storesSurplus, surplusChargeCeilingW };
    const { deficitDischargeCeilingW, reason } = period;
    const deficit = reason === 'hold_energy' && deficitDischargeCeilingW !== undefined
      ? { deficitDischargeCeilingW } : {};
    return { setpointW, validUntilMs, reason, ...solar, ...deficit };
  }
  if (period.reason !== 'export_energy') return { setpointW, validUntilMs, reason: period.reason };
  if (!('exportDecision' in read) || read.exportDecision.kind !== 'selling') {
    throw new Error('Only a selling battery plan can sell');
  }
  // The ceiling the sale was planned within: the strictest any selling battery's owner set.
  const netExportCeilingW = read.exportDecision.netExportCeilingKW * 1000;
  return { setpointW, validUntilMs, reason: 'export_energy', netExportCeilingW };
};

/**
 * A home battery's storage cluster (`StoragePlanInputKind`), or none when the
 * plan has no lever on it this cycle. Found by presence, never by class: the
 * home's battery control owner must read a setpoint surface for it (Main only:
 * a meter area's binding is `none`).
 *
 * A battery whose own signed power is observed, and which Homey does not report
 * unavailable, is `observed`. One PELS holds a claim on but cannot read is
 * `missing`, so the planner can keep or release the hold rather than lose it
 * silently; one it does not hold and cannot read has no lever at all.
 *
 * A battery the owner reads no setpoint surface on (PELS can only observe it)
 * has no lever either, but one read this cycle is `watched`: its signed power
 * alone, so its discharge counts against surplus devices. Managed is not
 * asked here: a Managed-off battery, of either kind, is dropped by the plan's
 * managed filter (`isRuntimePlannedPlanDevice`) and never reaches the plan.
 * Its discharge still reaches surplus through `projectStorageDischargeObservations`,
 * independently of this control roster.
 *
 * The delivery and charge ceilings are the owner's resolved ones, so the
 * planner reads one number for each: the range, or less once an increase
 * plateaued short of it. Power-limit control is the device settings owner's
 * battery gate (`isBatteryPowerLimitEnabled`), never a load's command authority.
 */
export const resolveStorageCluster = (
  source: PlanInputProjectionSource,
  device: ToPlanDeviceInput,
  options: ToPlanDeviceOptions,
): StorageClusterFields => {
  if (options.storage.kind === 'none') return NO_STORAGE_CLUSTER;
  const { owner } = options.storage;
  const control = owner.readControl(device.id);
  const power = device.batteryPower;
  if (control.kind === 'none') {
    // Only a home battery carries `batteryPower`.
    return device.available && power !== undefined && owner.readControlCapability(device.id) !== 'device_only'
      ? { storage: { reading: 'watched', signedPowerW: power.signedW } }
      : NO_STORAGE_CLUSTER;
  }
  if (!device.available || power === undefined) {
    return control.claimHeld
      ? { storage: {
        reading: 'missing', claimHeld: true, admissible: control.admissible, handBackDeferred: control.handBackDeferred,
      } }
      : NO_STORAGE_CLUSTER;
  }
  const continuous = source.readContinuousBatteryPlan(device.id);
  const nowMs = source.getNow().getTime();
  // The minimum reserve limits capacity discharge, not just the economic target.
  // With planning on it is a one-hour energy bound and an unread level allows none.
  const reserveCeilingW = continuousReserveCeilingW(continuous, device.batteryLevel, control.deliveryCeilingW);
  const ownModeDischargeCeilingW = control.ownModeBalancesMeter
    ? continuousReserveCeilingW(continuous, device.batteryLevel, Infinity) : Infinity;
  const currentPeriod = continuous.status === 'planned'
    ? continuous.plan.periods.find(period => (
      period.startsAtMs <= nowMs && nowMs < period.startsAtMs + period.durationMs
    ))
    : undefined;
  return {
    storage: {
      reading: 'observed',
      range: control.range,
      handBackDeferred: control.handBackDeferred,
      signedPowerW: power.signedW,
      observedAtMs: power.observedAtMs,
      sent: control.sent,
      claimHeld: control.claimHeld,
      admissible: control.admissible,
      powerLimitControl: source.deviceControl.isBatteryPowerLimitEnabled(device.id),
      verdict: control.verdict,
      deliveryCeilingW: Math.min(control.deliveryCeilingW, reserveCeilingW),
      canSetDischargePower: control.response.kind === 'delivers_setpoint',
      ownModeBalancesMeter: control.ownModeBalancesMeter,
      ...(ownModeDischargeCeilingW === Infinity ? {} : { ownModeDischargeCeilingW }),
      chargeCeilingW: chargeCeilingAtLevelW(control.chargeCeiling, device.batteryLevel),
      ownModeGridCharge: control.ownModeGridCharge,
      ...(continuous.status === 'price_only' ? {
        priceOnlySchedule: { ...continuous.schedule, authority: continuous.authority },
      } : {}),
      ...(currentPeriod === undefined || continuous.status !== 'planned' ? {} : {
        continuousPlan: resolveContinuousStoragePlan(currentPeriod, continuous),
      }),
    },
  };
};
